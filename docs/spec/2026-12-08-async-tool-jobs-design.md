# 异步工具执行（async tool jobs）— 设计规格

- 日期：2026-12-08
- 状态：待用户审查
- 路径：`docs/superpowers/specs/2026-12-08-async-tool-jobs-design.md`（`docs/` 在 `.gitignore` 中，本文件默认不进 git）
- 产出物：新扩展 `core/extensions/jobs/`（`C:/self/learn/core/extensions/jobs/`，由 profile `settings.json` 的 `extensions` 显式加载）

---

## 1. 目标

让模型发起的长耗时工具调用不再阻塞整个 turn：**超过等待窗口仍在跑的命令转入后台，模型拿到一张票据继续干别的活，任务跑完后结果以 `steer` 消息回灌上下文。**

典型场景：

| 场景 | 无本扩展 | 有本扩展 |
| --- | --- | --- |
| 模型跑 `npm run build`（90s） | 整个 turn 卡 90s | 15s 后拿到 `job#1 已转后台`，继续读文件、改代码；build 完成后结果送达 |
| 模型并行跑 3 个测试套件 | 串行等待累积 | 3 个都转后台，一个 turn 内交付 3 条结果 |
| 模型自己知道要等 | — | 给 bash 传足够小的 `timeout`（按 `syncTimeoutFactor × thresholdMs` 判定）→ 同步等完，不转后台 |

核心机制是**同一执行流的续流**，不是"取消后重启"：

```
真执行启动一次 ──┬─ 15s 内完成 ─→ 原样返回（模型完全无感）
                └─ 超窗 ───────→ 票据返回 + 同一条执行继续在后台跑
                                    ↑ 永不重启，副作用只发生一次
```

## 2. 非目标（YAGNI）

- 不做跨会话任务（会话关掉，job 走 `lost`）。
- 不做进程池/守护进程；后台任务活在本 pi 进程内，进程退出即终止。
- 不做进度流式回灌（`onUpdate` 输出不写 store，只在 `/jobs` 面板实时读内存）。
- 不改 `asset/drawer/`（manager 仓库）、不改 pi 内置工具实现、不改 core 其它扩展。
- 不做命令模式表/历史耗时统计（已评估并否决，见 §12）。
- 不做 `edit` / `write` / `read` 等短工具的异步化，只覆盖白名单。

## 3. 能力边界（实测，非文档推断）

2026-12-08 在本机 pi 包内实跑验证：

| 探测 | 结果 |
| --- | --- |
| `createBashToolDefinition(cwd)` | 返回完整 `AgentTool` 定义：`{ name:"bash", label:"bash", description, parameters, execute, renderCall, renderResult }` |
| `createBashTool(cwd).execute(id, params)` | 真执行；`sleep 3` 实测 3.09s 返回 `{content, structuredContent:{output,truncated,exit_code,wall_time_seconds}}` |
| `execute()` 不 `await` | **继续正常执行**；主流程 0.5s 即空闲，命令跑到 3.1s 才 resolve |
| `onUpdate` 回调 | 每行输出触发一次（`tick1` 49ms / `tick2` 1074ms / `tick3` 2094ms） |

推论：

1. **同名覆盖 + promise race 可行**：`pi.registerTool({ ...createBashToolDefinition(cwd), execute: wrapped })` 保留内置 schema 与渲染器，只换 `execute`。
2. **不需要 `block`**：`block` 会让模型看到一次失败、且若模型重试会重复执行副作用。续流方案两者都避免。
3. `tool_call` 预检串行（文档明确），因此任何在 `tool_call` 里 `await` 长任务的实现都会拖死同批工具 —— 本设计完全不用该钩子做等待。

根导出可用清单（`pi-coding-agent`）：`createBashTool`、`createBashToolDefinition`、`createPowerShellTool`、`createPowerShellToolDefinition`、`createCodingTools`、`isBashToolResult`、`isPowerShellToolResult`、`isToolCallEventType`。

## 4. 架构

```
                      ┌─ 窗口内完成 ──→ 原生结果（不落 store、不留痕）
tool_call(bash)       │
   ↓ 同名覆盖 execute ├─ 超窗 ────────→ 票据结果 + job 续流
                      │                   ↓ 完成
                      │                injector → steer 回灌
                      └─ 并发已满 ────→ 继续同步等待 + notify 一次

组件与依赖方向（单向）：

  index.ts        入口：覆盖 bash/powershell、注册 tool_job_cancel/list、/jobs 命令
      ↓
  wrapper.ts  [纯]  判定 + race，所有副作用注入
      ↓
  registry.ts [半纯] 运行中 job：{ id → { promise, controller, record } } + 并发名额（racing/running 计数）
      ↓
  store.ts    [纯]  JobStore 内存 Map + op 事件溯源 + replay
      ↓
  config.ts   [纯]  ~/.pi/agent/jobs.json 读取 + 默认值 + 坏文件回退

  injector.ts [半纯] 结果节流合并 + steer 交付 + 补发（只依赖 store）
```

## 5. 数据流

```
1. 模型调用 bash / powershell
2. wrapper.decide({ toolName, input, enabledTools, activeCount, maxConcurrent, thresholdMs, syncTimeoutFactor })   纯函数
     ├ 不在白名单（含被禁用配置）        → { mode:"passthrough" }
     ├ 并发已达上限（running + racing）  → { mode:"passthrough", notice:"concurrency" }
     ├ params.timeout 存在且 timeout*1000 < syncTimeoutFactor*thresholdMs
     │                                    → { mode:"passthrough", notice:"sync-timeout" }  // 命令自带短超时=已知很快完，同步等
     └ 允许                                → { mode:"race" }
   （没传 timeout → 照常 race；timeout 判定只在 bash/powershell 的 timeout 参数存在时生效）
3. passthrough：直接 await 真实现，原样返回；并发已满时 notify 每会话一次（sync-timeout 情形不 notify）
4. race：
     registry.reserve(maxConcurrent)                 // 进入窗口前预占名额，防同批 20 个并发绕过上限
     own = new AbortController()
     unbind = bindUserAbort(signal, own)             // signal = execute 第 3 参（窗口内 Esc 生效）
     p = realExecute(id, params, own.signal, onUpdate, ctx)   // 启动一次，只启动一次
     r = await Promise.race([
            p.then(v => ({kind:"result", v}), e => ({kind:"error", e})),
            timerPromise,                            // clock.setTimeout，可注入
          ])
     ├ result → clearTimeout(timer); unbind(); releaseReservation(); return v
     ├ error  → clearTimeout(timer); unbind(); releaseReservation(); throw e
     │          （窗口内 Esc abort 也走这条：命令被杀、无 job、无记录）
     └ timer  → clearTimeout(timer) 已无意义；unbind()  // 后台不随 turn 死
                if (own.signal.aborted) { releaseReservation(); await p; throw }  // 同刻竞态
                job = registry.startInBackground({toolName, input, startedAt, controller:own, promise:p})
                return ticket(job)              // 成功结果，非错误
```

`registry.startInBackground` 内部：

```
store.start(record)（写 appendEntry，失败仅内存）
registry 表登记 { promise, controller }
racing 计数 -1，tracked 计数 +1（名额不释放）
p.then(
  res => { if (record.status === "cancelled") return;
           store.finish(id, {...截断后 content, isError, exitCode, truncated});
           registry 移出运行表; injector.push(id) },
  err => { if (record.status === "cancelled") return;   // cancel 触发的拒绝不回灌
           store.finish(id, {content:"后台任务失败：" + msg, isError:true, ...});
           registry 移出运行表; injector.push(id) },
)
// 两个分支都显式挂上，绝不产生 unhandled rejection
```

15s 内完成的调用**完全不写 store、不写 `appendEntry`**。会话文件不因每个 `ls` 膨胀。

补充（实测 pi 1.10.0）：

- 真实现用 `createBashToolDefinition(cwd)` / `createPowerShellToolDefinition(cwd)` 的 `.execute(id, params, signal, onUpdate, ctx)`，**必须把 `ctx` 作为第 5 参传入**，否则 `PI_SESSION_ID` / `PI_MODEL` 等环境变量注入失效（`resolveSpawnContext` 用 `ctx.model` / `ctx.sessionManager`）。
- 工厂加载时拿不到 `ctx.cwd`：注册时用 `process.cwd()` 构造 base definition 只取 schema/name/renderers；`execute` 内按 `ctx.cwd` 懒建真 definition（按 cwd 缓存）执行。
- 复用内置 settings：`pi.getSettings()` 的 `shellPath` / `shellCommandPrefix` 传给 `createBashToolDefinition(cwd, { shellPath, commandPrefix })`；powershell 用 `createPowerShellToolDefinition(cwd)`（其本地 operations 自行读 PowerShell 配置）。
- 票据返回对象补 `structuredContent`：`{ output: <ticket text>, truncated: false, exit_code: 0, wall_time_seconds: elapsed }`，与覆盖保留的 `outputSchema` 对齐，避免 codemode 调用 bash 时拿不到预期结构；details 额外带 `asyncCapable: true` 供覆盖生效自报。

## 6. job 状态机

```
running ──finish──→ done | failed
   ├──cancel──→ cancelled
   └──重启──→ lost        （不自动重跑，附原命令让用户决定）
```

op 集（写进 `appendEntry("jobs.op", op)`；读取只读 `ctx.sessionManager.getBranch()`，不是 `getEntries()`——pi 文档要求从当前分支重建）：

```ts
type JobOp =
  | { op: "start";   job: JobRecord }
  | { op: "finish";  id: string; content: string; isError: boolean; endedAt: number; exitCode?: number; truncated?: {kept: number; total: number} }
  | { op: "cancel";  id: string; at: number; by: "user" | "tool" }
  | { op: "lost";    id: string; at: number }
  | { op: "deliver"; ids: string[]; at: number }   // 已回灌标记，resume 后不再重发
  | { op: "edit"; id: string; content: string; at: number }   // /jobs 面板编辑正文；清 delivered 允许重发
  | { op: "clear" };                      // 只清内存视图，不删会话文件
```

```ts
interface JobRecord {
  id: string;              // job-1, job-2 …（会话内单调递增，replay 时取 max+1）
  toolName: string;
  input: Record<string, unknown>;
  startedAt: number;
  endedAt?: number;
  status: "running" | "done" | "failed" | "cancelled" | "lost";
  content?: string;        // §8 截断后的最终内容
  isError?: boolean;
  exitCode?: number;
  truncated?: { kept: number; total: number };
  delivered?: boolean;     // 是否已回灌
}
```

`replay(ops)` 语义（纯函数，返回 `{ records: Map<string, JobRecord>, maxId: number }`）：

- `start` 建条目；重复 id 后者覆盖；`maxId` 取所有历史 `start`（包括被 `clear` 清掉的）的数值最大者。
- `finish` / `cancel` / `lost` / `deliver` 命中未知 id → 忽略（幂等）；`deliver` 把对应记录标 `delivered:true`。
- `clear` 清空 records，但 `maxId` 不回退 → 清空后 id 仍从 `maxId+1` 继续，绝不重用。
- 畸形 op、未知 `op` 值 → 跳过。
- replay 结束后，仍为 `running` 的一律追加 `lost`（新 op，不改历史）；`status` 为 `running` 的还标 `delivered:false` 便于下次启动补发（见 §8）。
- 内存 store 维护 `nextId = maxId + 1`，`start` 分配后自增。

**不做 `progress` op**：`onUpdate` 的输出留在内存滚动，`/jobs` 实时读内存；只在 finish 写一次。理由：节流写入（一次 `npm i` 能出几千行）的复杂度换不来对应价值。

## 7. signal 归属（易错点，必须照做）

任务的生命周期与 turn 解耦，但窗口内仍要响应 Esc。

```ts
function bindUserAbort(userSignal: AbortSignal | undefined, own: AbortController): () => void {
  if (!userSignal) return () => {};
  if (userSignal.aborted) { own.abort(); return () => {}; }
  const onAbort = () => own.abort();
  userSignal.addEventListener("abort", onAbort, { once: true });
  return () => userSignal.removeEventListener("abort", onAbort);
}
```

- 窗口内：execute 第 3 参 `signal` abort → `own.abort()` → 命令被杀、`p` reject → 包装层清理（清 timer、解绑、释放预占名额）后**原样抛出**，不产生 job（与原生行为一致）。
- 转后台那一刻：`unbind()`，`own.signal` 与 turn 脱钩，模型结束 turn、用户 Esc 都不再影响后台任务。
- 取消后台任务只有两条路：`tool_job_cancel`（模型）、`/jobs` 面板（用户）→ 都调 `own.abort()`；同时先写 `cancel` op，promise rejection 回调见 `status==="cancelled"` 就丢弃，不再写 `finish`、不产生回灌。
- `session_shutdown`（quit/新会话/reload/fork/resume）：逐一 `abort()` 运行中的 controller、写 `lost` op（或 `cancelled`？统一 `lost`，与重启语义一致）、清空 registry、停止 injector 定时器、丢弃待发队列；此后任何 pi API 调用包 try/catch（relaod 后旧 runner 的 `assertActive()` 会直接抛错）。
- 严禁把 turn 的 `signal` 直接传给后台任务的 `execute`。

## 8. 结果截断与回灌

### 截断

沿用 `capture` 设计的规则：单条上限 `maxOutputBytes`（默认 8192），超限保留头 70% + 尾 30%，中间插 `\n… [truncated N bytes] …\n`，并记录 `truncated:{kept,total}`。只对写进 store 的 `content` 生效；窗口内返回的原生结果不截断。

### 回灌正文

```
[后台任务 job-1 已完成] bash · 发起于 14:03 · 耗时 42s · exit 0
说明：这是你在本 turn 早先发起、后被转入后台执行的任务结果，不是当前工具调用的结果。
────────────────────────────
<truncated content>
```

"不是当前工具调用的结果"这句是硬要求：否则模型会把旧结果当成刚跑出的新结果。

### 交付

```ts
pi.sendMessage(
  { customType: "jobs.result", content: body, display: true, details: { jobs: [ids] } },
  { deliverAs: "steer", triggerTurn: wakeOnIdle },
);
```

- `steer`：当前 turn 的工具批跑完、下一次 LLM 调用前插入 —— 模型在同一个 turn 内接上结果。
- 同一节流窗口（默认 500ms）内完成的多个 job 合并成一条消息，每个 job 一段（照抄 pi-feed injector 的去重/合并结构）。
- `triggerTurn: wakeOnIdle`：若模型已写完回答（空闲），插入的结果立即触发一轮。
- 注册 `registerMessageRenderer("jobs.result", …)` 渲染成卡片。
**实测约束（pi 1.10.0）**：`pi.sendMessage()` 签名返回 `void`，内部 `sendCustomMessage(...).catch(runner.emitError)` 吞掉异步错误，扩展拿不到 rejection（`agent-session.js` bindCore）。因此：
- `sendMessage` 调用不抛同步异常即视为已投递，写 `deliver` op 标 `delivered:true`；injector 的 `send` 端口实现只该在同步 throw（例如 reload 后旧 runner `assertActive()` 抛错、stale ctx）时返回失败。
- 同步 throw 才留 `delivered:false`，在下一 turn 开头（`turn_end` / `agent_settled`）或 `/jobs` 打开时重试一次，仍失败则 `notify` 一次后放弃。
- **不做异步失败重试**（拿不到该信号），仅保留「发送前未投递」的重试路径。
- resume 后 replay 出 `delivered:false` 且已是终态的 job（上次进程崩溃/退出前未回灌）：在 `session_start` 合并补发一次（同样走 throttle/injector），不重跑命令。
- 已在 store 里 `delivered:true` 的 job 不再补发，避免 resume 后重复回灌。

**决策记录 · `triggerTurn`：** 选 `true`（2026-12-08 确认）。理由：后台任务完成时用户通常已经离开或正在做别的事；`false` 会让结果静默积压，用户要么忘掉要么得主动打开 `/jobs`。代价是模型可能在对话结束后突然开口，接受。

两种状态的实际差异：

| 状态 | `true` | `false` |
| --- | --- | --- |
| 模型正在跑（还有活） | 无差别 —— steer 本来就插下一轮 | 无差别 |
| 模型已结束 run（空闲） | 立刻起一轮新请求 | 消息存着，等下次用户输入才生效 |

配置项 `wakeOnIdle`（默认 `true`）可随时关掉；关闭后 job 仍会 `steer`，只是空闲时不主动起 run。

### 票据（`execute` 返回值）

```ts
{
  content: [{
    type: "text",
    text: `命令已转入后台执行（job-1，已跑 ${sec}s，超过 ${threshold}s 等待窗口）。\n` +
          `它仍在同一进程内继续运行，结果完成后会自动送达（无需重试，不要用相同参数再次调用）。\n` +
          `不需要立刻拿到结果就继续做别的事；它对当前 turn 不再阻塞。`,
  }],
  details: { async: true, asyncCapable: true, jobId: "job-1", thresholdMs },
  // 保留 bash 的 outputSchema（output: string, truncated: bool, exit_code: number, wall_time_seconds: number），
  // 票据结果补结构化字段，codemode 等程序化调用方拿到预期形状：
  structuredContent: { output: <票据文本>, truncated: false, exit_code: 0, wall_time_seconds: elapsedSec },
}
```

写清"无需重试"是必须的：模型看到"已转后台"最容易犯的错就是重复执行一次。

## 9. 两个新工具

两个新工具都带 `promptSnippet` + `promptGuidelines`，否则模型不知道何时调用；`parameters` 用 `Type.Object`；实现永不 throw（异常归一为 `isError: true` 文本）。

**不提供 `tool_job_wait`**：已移除。想要同步等待结果，模型在调用 bash 时给一个小 `timeout` 即可（规则见 §5 的 `syncTimeoutFactor`）；未给 timeout 的命令超过窗口自动转后台，结果由 steer 回灌。

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `tool_job_cancel` | `{ jobId: string }` | `own.abort()`，先写 `cancel` op 再 abort，状态转 `cancelled`，不产生回灌消息。已完成/未知 id → 返回说明文本，不报错 |
| `tool_job_list` | `{}` | 列出本会话所有 job（id / 工具 / 状态 / 耗时 / 首行命令），最新在前，供模型自己决策 |

## 10. `/jobs` 命令

core 仓库没有 `asset/drawer/`（那是 manager 仓库的扩展），改用 pi 内置的 `ctx.ui.select` 循环面板，不新增依赖：

```
job-3  bash   running  00:42  npm run build
job-2  bash   done     00:18  pytest -x
job-1  bash   cancelled 00:07  docker compose up
```

- `ctx.ui.select("jobs", lines)` → 选中某 job 进二级 `ctx.ui.select`：查看/编辑内容（`ctx.ui.editor(title, 展示文本)`；Enter 提交后剥离头部，正文与原来不同则存回 store 并清 `delivered`，可再重发回灌）／取消（running 时，confirm 后走 cancel）／重发回灌（终态且 `delivered:false` 时，调 injector 补发）。Esc/取消返回 → 退出，无副作用。
- 非 TUI 模式（`ctx.mode !== "tui"`）→ `ctx.ui.notify(summary, "info")` 打印一行摘要后返回，不报错。

## 11. 错误处理与安全

| 场景 | 处置 |
| --- | --- |
| 同名覆盖注册抛错 | `registerTool` 调用包 try/catch。抛错 → 不重试、session_start notify 警告，降级为"只有工具族，无自动转后台"，功能不崩 |
| 覆盖静默未生效 | `getAllTools()` 来自 `Map<name, definition>`，同名覆盖后 `filter(t=>t.name==="bash").length` 恒为 1，不能作断言。改为 `session_start` 检查 `getAllTools().find(t=>t.name==="bash")?.sourceInfo.path`：若以 `builtin:` 开头说明仍是内置实现 → notify 警告；我们的包装首次调用返回 `details.asyncCapable:true`。仅告警，不阻断 |
| 多扩展同名 | pi 的 `getAllRegisteredTools()` 是**先注册者赢**，不是后覆盖；本扩展加载顺序需排在其它覆盖 bash 的扩展之前，否则被静默忽略（用上述 sourceInfo 断言可发现） |
| `jobs.json` 损坏/类型不符/越界 | 逐字段类型 + 范围校验（NaN/负数/非整数/0 → 回退默认），绝不抛；路径用 `getAgentDir()` 等价逻辑（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`），尊重 `--agent-dir` |
| `appendEntry` 失败（`--no-session`、写盘错） | 纯内存降级，`/jobs` 与 cancel/list 全部仍可用，只丢历史 |
| 后台任务抛异常 | 归一为 `{status:"failed", content:"后台任务失败：<msg>"}`，照常回灌，不静默 |
| `steer` 发送失败 | `pi.sendMessage` 返回 void 且内部吞异步错误（见 §8）；只有同步 throw 可捕获 → 标记 `delivered:false`，下次 `/jobs` 或下一 turn 开头重试一次，仍失败 notify 一次 |
| job 数达 `maxConcurrent` | 判定在进入窗口前**预占名额**（`running + racing` 计数），超限**不转后台**、继续同步等待（不丢任务），notify 每会话一次；窗口内完成/abort 释放名额，转后台则名额转为运行中 |
| 窗口内用户 Esc | 现有行为：`own.abort()` → `p` reject → 清 timer、解绑、释放名额、原样抛出；命令被杀，无 job、无记录 |
| timer 泄漏 | 窗口内完成/失败必须 `clearTimeout`；`session_shutdown` 清 injector 定时器 |
| 后台 promise rejection | 两个分支都显式挂 `.then(ok, err)`，无 unhandled rejection；cancel 后的 rejection 丢弃 |
| `session_shutdown` | abort 所有运行中 job + 写 `lost` op + 清 registry/injector 定时器/队列，所有 pi 调用包 try/catch（reload 后旧 runner `assertActive()` 会抛错） |
| 覆盖实现递归调用自身 | 真实现一律用 `createBashToolDefinition(cwd)` / `createPowerShellToolDefinition(cwd)` 的 `execute(..., ctx)`，**禁止**在包装里用 `ctx.executeTool` |
| `PI_*` 环境变量 | 真实现的 `execute` 第 5 参必须传 `ctx`，否则 `PI_SESSION_ID/PI_MODEL/PI_PROVIDER/PI_REASONING_LEVEL` 全部丢失 |
| settings 透传 | bash 真实现构造时传 `{ shellPath, commandPrefix } = pi.getSettings()`，与内置工具一致；powershell 用 `createPowerShellToolDefinition` |
| codemode / outputSchema | 覆盖保留内置 `outputSchema`，票据结果补 `structuredContent: { output, truncated:false, exit_code:0, wall_time_seconds }` 对齐 schema |
| 副作用 | 转后台不新增副作用：同一 promise 续流，命令只执行一次。若用户 `cancel`，后续回灌不产生 |
| 仓库纪律 | 新代码全部在 `core/extensions/jobs/`；不改 `bin/`、不改其它扩展 |

## 12. 配置 `<agent-dir>/jobs.json`（默认 `~/.pi/agent/jobs.json`）

```json
{
  "enabledTools": ["bash", "powershell"],
  "thresholdMs": 15000,
  "maxConcurrent": 8,
  "maxOutputBytes": 8192,
  "injectThrottleMs": 500,
  "wakeOnIdle": true,
  "syncTimeoutFactor": 2
}
```

`wakeOnIdle` → `sendMessage` 的 `triggerTurn`。`true` 时模型空闲会主动开口报告结果；`false` 时消息静默排队，等下次用户输入。

`syncTimeoutFactor`（默认 2）：bash/powershell 的 `params.timeout`（秒）满足 `timeout * 1000 < syncTimeoutFactor * thresholdMs` 时，**不进入 race、直接同步等待**。没传 `timeout` 的命令照常 race。`syncTimeoutFactor <= 0` 或非有限数 → 回退默认 2。

`config.ts` 逐字段校验：缺失/类型不符/范围非法（`thresholdMs` 非有限正数、`maxConcurrent` 非 ≥1 整数、`maxOutputBytes` 非 ≥256 整数、`injectThrottleMs` 非 ≥0 有限数）→ 用默认值；`enabledTools` 非数组或元素含非字符串 → 用默认数组（数组内未知工具名保留、去重）。文件整体不存在 → 全默认。路径解析：`process.env.PI_CODING_AGENT_DIR`（若设置）否则 `join(homedir(), ".pi", "agent")`，再拼 `jobs.json`，与 pi 的 `getAgentDir()` 行为一致，尊重 `--agent-dir`。配置在扩展加载时读取，`session_start` 时重读一次（不热跟踪文件变化）。

**已评估并否决的两个替代判定**（记录在此避免重复讨论）：

| 方案 | 否决原因 |
| --- | --- |
| 命令模式表（`npm run build`、`pytest` 等正则命中即 0ms 转后台） | 需要人维护规则，漏配等于没生效；规则与模型实际跑的命令经常错位 |
| 历史耗时统计（按命令估时，估时 > 阈值直接转后台） | 要持久化统计表 + 冷启动无历史；收益只是把 15s 预等待省掉，复杂度不成比例 |

当前选择：**只用 15s 等待窗口**。已知代价是长命令白等 15s，接受。

## 13. 测试策略

先测纯逻辑（TDD），`node --test extensions/jobs/*.test.ts`（Node 24 直跑 `.ts`）。

| 测试文件 | 覆盖 |
| --- | --- |
| `config.test.ts` | 文件缺失 → 默认；单字段类型错 → 该字段默认；范围非法（0/负数/NaN/非整数）→ 默认；`enabledTools` 非数组或含非字符串 → 默认；未知字段忽略；`PI_CODING_AGENT_DIR` 路径解析；`syncTimeoutFactor` 非法 → 回退 2 |
| `store.test.ts` | `start` 建条；`finish/cancel/lost/deliver` 未知 id 幂等；畸形/未知 op 跳过；replay 后 `running` → `lost`；id 单调递增（replay 取 max+1）；`clear` 只清内存且 maxId 不回退；`deliver` 标记持久化；截断与 `truncated` 元数据 |
| `wrapper.test.ts` | 假 execute + 假 clock 注入（不睡真时间）：<br>· 窗口内完成 → 返回原结果、store 为空、timer 已清、名额已释放<br>· 窗口内抛错/abort → 原样抛出、无 job、名额释放<br>· 超窗 → 返回票据（含 asyncCapable/structuredContent）且 store 有 running<br>· 两者同时 settle → 可控 deferred 显式控制 settle 顺序，断言先 settle 者胜（`Promise.race` 语义）<br>· 白名单外 → passthrough<br>· 并发满 → passthrough 且 notify 一次（第二次不 notify）<br>· 并发预占：同时进入 9 个 race，只有 8 个转后台<br>· timeout 判定：`timeout*1000 < syncTimeoutFactor*thresholdMs` → passthrough 不 notify；等于/大于 → race；无 timeout → race；powershell 同样生效<br>· signal：窗口内 abort 传播到 own；转后台后 unbind 生效<br>· 后台 reject → failed 且回灌；cancel 后 reject → 不写 finish、不回灌 |
| `registry.test.ts` | 假 promise：`cancel` 命中 controller 并先写 cancel op；`cancel` 已完成/未知 id 返回文本不抛；完成后从运行表移出；并发计数（racing+running）增减正确；`list` 字段与排序 |
| `injector.test.ts` | 节流窗口内多 job 合并成一条；正文含"不是当前工具调用"；`delivered` 标记与 `deliver` op；同步 throw → `delivered:false` 且下次重试一次；`maxOutputBytes` 截断生效；`wakeOnIdle:true` → `triggerTurn:true`，`false` → `triggerTurn:false`；resume 后未投递终态补发一次、已投递不重发 |
| `tools.test.ts` | 两个新工具的 `promptSnippet` 存在；`tool_job_list` 排序与字段；`tool_job_cancel` 已完成/未知 id 文本；工具实现不 throw |
| `lifecycle.test.ts` | 假 pi：`session_shutdown` abort 运行中 job + 写 lost + 清定时器；`session_start` 从 `getBranch()` replay + 补发 |

端到端（一次性 spike，不进测试集）：假 pi（stub `registerTool` / `sendMessage` / `appendEntry` / `getAllTools`）+ **真** `createBashToolDefinition` 跑 `sleep 20`，断言：15s 处返回票据 → 20s 处 `sendMessage` 被调用一次且 `deliverAs === "steer"`；再断言 `PI_SESSION_ID` 等环境变量在真执行里可见（ctx 透传正确）。

**不自动测**：真实 TUI 交互、`/jobs` 面板渲染、真实模型对票据的反应 —— 用户手动验收。

## 14. 交付物

```
extensions/jobs/
  index.ts          扩展入口：覆盖注册、两个新工具（cancel/list）、/jobs、session_start/shutdown、renderer、port 实现
  app.ts       [半纯] 组装 store/registry/injector + wrapExecute/sessionStart/sessionShutdown/list/cancel/resend/view
  wrapper.ts   [纯]  判定 + race，副作用全注入（realExecute / clock / notify）
  store.ts     [纯]  JobRecord、JobOp、JobStore、replay、截断
  registry.ts  [半纯] 运行表：reserve/startInBackground/get/remove/cancel/list、racing+running 计数、id 分配
  injector.ts  [半纯] 节流合并 + steer 发送 + 同步 throw 重试 + 补发
  config.ts    [纯]  §12
  config.test.ts / store.test.ts / wrapper.test.ts / registry.test.ts / injector.test.ts / app.test.ts
  README.md
```

- 不再建 junction：core 的扩展由 profile `settings.json` 的 `extensions` 显式加载（`C:/self/learn/core/extensions/jobs/index.ts`），无自动发现。
- 依赖方向单向：`index → app → wrapper/registry/injector → store → config`。
- `[纯]` = 只 `import type` pi，运行期依赖全部注入 → 纯 node 可测。
- 新增 `extensions/jobs` 后不改任何现有 profile；是否需要挂到 `profiles/worker-wide/settings.json` 由用户后续决定，交付说明里给出片段。

## 15. 未决与风险

| 项 | 说明 | 当前默认 |
| --- | --- | --- |
| 同名覆盖稳定性 | `registerTool` 同名覆盖是文档化行为（`tool-override.ts` 示例），但覆盖内置 `bash` 的影响面比覆盖 `read` 大 | 失败时降级为仅工具族模式，见 §11 |
| 前后台切换点 | 15s 是承诺给模型的窗口，调整会改变票据出现频率 | 15000；可在 `jobs.json` 改 |
| steer 语义 | 结果插在当前 turn 的下一轮 LLM 前；若模型已结束 turn 则 `triggerTurn` 另起一轮 | 保持 `steer` + `triggerTurn:true` |
| 并发上限 | 8。超限不转后台（继续等），不排队 | 8 |
| 进程退出 | 后台任务随之终止，replay 后标 `lost` | 不做守护进程 |
| `/jobs` 面板 | `ctx.ui.select` 循环（不依赖 drawer） | 列表 + 查看/取消/重发 |
| 与 capture 的关系 | capture = 事后重跑；本扩展 = 事前预跑。两者 store 格式可对齐但互不依赖 | 不做合并 |
| 已实测 API 约束 | `sendMessage` 返回 void 吞异步错；`getAllRegisteredTools` 先注册者赢；`execute` 第 5 参 `ctx` 必传；`getBranch()` 重建状态 | 见 §5 §8 §11 |
| 扩展工具 / MCP 代理 | 已调查，pi 无 API 可拿到其他扩展工具的原始 execute；同名覆盖受先注册者赢限制；详细结论与可选方案见 §16 | 暂不做，仅覆盖 bash/powershell/codemode |

## 16. 扩展工具 / MCP 异步化（已调查，暂不做）

目标：让用户自己写的扩展工具和 MCP 工具也能进 `enabledTools` 白名单、同样转后台。

### 实测约束（pi 1.10.0 源码）

| 事实 | 出处 | 后果 |
| --- | --- | --- |
| 扩展 ctx 只有 `ui` / `sessionManager` / `modelRegistry` / `cwd` / `model` / `signal` 等，**无接口读其他扩展的 tool definition** | `extensions/runner.js` `createContext()` | 拿不到第三方工具的原始 `execute` |
| `ctx.tools` 是当前注册表的 AgentTool 列表（含 execute），但它是 `_getCallableTools()` 从 `_toolRegistry` 映出来的；一旦同名覆盖，列表里就是我们的包装层 | `agent-session.js` `_getCallableTools` | 不能靠 `ctx.tools` 拿原实现，会递归 |
| `ctx.executeTool(name, args)` 走 `_executeNestedToolCall` → `runToolCall` → 同样从 `_toolRegistry` 按名字找 tool | `agent-session.js` `_executeNestedToolCall` | 同名覆盖后 `executeTool` 也调到包装层，递归 |
| `getAllRegisteredTools()` / `getToolDefinition()` 是先注册者赢，不是后覆盖 | `extensions/runner.js` | 若 MCP / 目标扩展先注册，我们后注册的同名覆盖被静默忽略 |
| `tool_call` 钩子只可改 `event.input` 或 `{ block: true }`，不能替换 execute | `agent-loop.js` `prepareToolCall` | 在 `tool_call` 里无法做"同 promise 续流"的 race |
| `tool_call` 里 `block: true` 会生成错误 toolResult，模型可见 | `agent-loop.js` | block 方案会让模型看到失败，且重试会重复副作用 |
| 内置 `bash`/`powershell`/`codemode` 有根导出工厂（`createBashToolDefinition` / `createPowerShellToolDefinition` / `createCodemodeExtension`），可拿到 definition 再 spread 改 execute | `dist/index.d.ts` | 目前只有这三个能覆盖 |
| 第三方扩展的工厂不在根导出；只能由作者自己导出/包装 | — | 需要约定 |

### 已考虑过的方案及结论

| 方案 | 做法 | 结论 |
| --- | --- | --- |
| A. `tool_call` 拦截 + block + `ctx.executeTool` 后台跑 + steer | 在 `tool_call` 里记下参数，block 后异步调 `executeTool`，超窗发 steer | 否决：block 产生错误 toolResult 模型可见（重复执行副作用风险）；且 `executeTool` 是嵌套调用路径（`parentToolCallId`、结果只进 `nestedCalls` 不进 transcript），语义不对 |
| B. 同名覆盖 `registerTool` | 像 bash 一样注册同名工具 | 否决：拿不到原 execute；且先注册者赢——目标工具若先注册，覆盖静默失效 |
| C. 白名单支持通配（`mcp__*` 等） | 只改配置 | 不够：通配也无法执行，仍受 A/B 限制 |
| D. 约定式 helper（推荐，未做） | 提供给第三方扩展作者一个 `wrapToolForJobs(tool)` 或 `defineBackgroundTool`，作者在 `registerTool` 时套上；jobs 的白名单只认套过且自报 `details.asyncCapable` 的工具 | 可行：绕过拿不到原 execute 的限制，但需要每个扩展作者配合改一行；对 MCP（第三方 MCP 扩展注册的工具）仍需 MCP 扩展配合 |
| E. 让 MCP 服务端自己异步（提交 + 轮询） | 不使用 jobs 机制 | 推荐给慢 MCP 工具：网络 RPC 的异步化放服务端更稳 |

### 当前状态

- 白名单 `enabledTools` 仅对 `OVERRIDABLE_TOOLS = {bash, powershell, codemode}` 生效（见 `app.ts`）；其它值保留在配置里但不做覆盖。
- 若以后要做，优先选 D：在 `extensions/jobs/` 导出一个 helper 供第三方扩展包装；同时 `config.enabledTools` 支持通配，`index.ts` 按“已包装的扩展工具”扫描注册。

