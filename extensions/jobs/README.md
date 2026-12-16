# jobs

pi 扩展：异步工具执行。长耗时 bash / powershell 超过等待窗口仍在跑时转入后台，模型拿票据继续干活；完成后结果以 `steer` 消息回灌上下文。

## 加载

profile 的 `settings.json` 显式加上（无自动发现）：

```json
{
  "extensions": [
    "C:/self/learn/core/extensions/jobs/index.ts"
  ],
  "defaultTools": ["bash", "+tool_job_cancel", "+tool_job_list"]
}
```

> 覆盖内置 `bash`/`powershell` 后它们依旧在 `defaultTools` 列表里；`tool_job_cancel` / `tool_job_list` 是新增工具，用 `+name` 追加或直接写进列表。

## 行为

```
调用 bash/powershell
 ├ 不在 enabledTools       → 原样执行
 ├ 并发已满（running+racing ≥ maxConcurrent）→ 原样同步等，notify 一次
 ├ 传了 timeout 且 timeout*1000 < syncTimeoutFactor*thresholdMs → 原样同步等（模型用 timeout 表达“我知道很快完”）
 └ 否则 → race(真执行, thresholdMs)
      ├ 窗口内完成/报错/Esc → 原生结果或原样抛错，无痕、无 store
      └ 超窗 → 票据（details.async=true, jobId），真 promise 续流
               完成/失败 → 截断写 store → 500ms 节流合并 → 一条 steer 消息
```

窗口内完成的调用不写 `appendEntry`；只有转后台的 job 记录 `jobs.op`（start/finish/cancel/lost/deliver/clear）。
`session_start` 从当前分支 `getBranch()` replay，`running` 归一为 `lost`，未投递终态补发一次。
`session_shutdown` abort 全部运行中 job、标 `lost`、清定时器。

## 工具与命令

| 名称 | 说明 |
| --- | --- |
| `tool_job_cancel {jobId}` | 取消运行中 job（先写 cancel op 再 abort，不回灌） |
| `tool_job_list {}` | 列出本会话所有 job（最新在前） |
| `/jobs` | TUI 面板：查看/编辑内容（Enter 保存，清 delivered 后可重发） / 取消 / 重发回灌；非 TUI 打一行摘要 |

## 配置 `<agent-dir>/jobs.json`

默认 `~/.pi/agent/jobs.json`，尊重 `PI_CODING_AGENT_DIR` / `--agent-dir`。非法字段回退默认，不抛。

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

`wakeOnIdle` → `sendMessage` 的 `triggerTurn`。`syncTimeoutFactor` 判定短 timeout 同步等待的倍数（`timeout*1000 < factor*thresholdMs`）。

## 分层

| 文件 | 说明 |
| --- | --- |
| `config.ts` [纯] | 解析 + 校验 jobs.json |
| `store.ts` [纯] | JobRecord/JobOp、replay、截断、JobStore |
| `wrapper.ts` [纯] | decide（白名单/并发/timeout 判定）+ raceExecute |
| `registry.ts` [半纯] | 运行表 + racing/running 并发名额、cancel、shutdown |
| `injector.ts` [半纯] | 节流合并、steer 发送、同步 throw 重试一次、resume 补发 |
| `app.ts` [半纯] | 组装 store/registry/injector，暴露 wrapExecute/sessionStart/sessionShutdown/list/cancel/resend/view |
| `index.ts` | 扩展入口：覆盖 bash/powershell、两个工具、`/jobs`、renderer、生命周期接线 |

依赖单向：`index → app → wrapper/registry/injector → store → config`。

## 测试

```bash
node --test extensions/jobs/*.test.ts
```

`[纯]`/`[半纯]` 模块全部依赖注入，纯 node 可测。真实现用 `createBashToolDefinition(cwd)`，`execute` 第 5 参必须传 `ctx`（否则丢 `PI_*` 环境变量）；`shellPath` / `shellCommandPrefix` 从 `pi.getSettings()` 透传。
