# Tool 回放台（tool replay console）— 设计规格

- 日期：2026-09-13
- 状态：待用户审查
- 路径：`docs/superpowers/specs/2026-09-13-tool-replay-design.md`（`docs/` 在 `.gitignore` 中，本文件默认不进 git）
- 产出物：新扩展 `asset/capture/`（junction 到 `.pi/extensions/capture`），复用已有 `asset/drawer/` 面板

---

## 1. 目标

给 pi 加一个**旁路的工具回放台**：拦截并归档每次工具调用，之后手动挑一条、**改参数、真跑一遍**，再决定是否把这次的结果注入上下文。

核心价值是主动权：

| | 正常工具调用 | 手动重跑 |
| --- | --- | --- |
| 结果进上下文 | 自动，无法挑选 | **不进**，由用户决定是否注入 |
| 参数 | 模型写定，改动需重新发起调用 | 用户改，改完立刻真跑 |
| 失败处理 | 模型自己消化 | 用户改命令重试到成功，再把好结果塞回去 |

典型用法：

1. 模型跑 `bash` 失败 → 用户在存档里改一下命令重跑成功 → 把成功结果注入上下文，让模型基于正确输出继续。
2. 模型 `read` 的文件内容已过时 → 重跑读取拿到新内容 → 注入。
3. 排查"模型当时到底看到了什么" → 查看存档原文。

## 2. 非目标（YAGNI）

- 不做实时改写 `tool_result`（模型当次看到的永远是真实结果，回放台完全旁路）。
- 不做跨会话共享存档（每个会话自己的）。
- 不做录制白名单（全量录制，靠删除管理）。
- 不做多选批量注入。
- 不做重跑扩展注册的自定义工具（见 §3 能力边界）。
- 不改 `asset/drawer/` 的任何文件。

## 3. 能力边界（已实测，非文档推断）

pi 根导出提供 8 个工具工厂，构造出的 `AgentTool` 可直接执行：

```ts
createReadTool(cwd, options?) / createBashTool / createPowerShellTool / createEditTool
createWriteTool / createGrepTool / createFindTool / createLsTool
// AgentTool.execute(toolCallId, params, signal?, onUpdate?) => Promise<{ content, details, usage? }>
```

2026-09-13 实测（`node` 直接调包内 `dist/index.js`）：

| 探测 | 结果 |
| --- | --- |
| `createBashTool(cwd).execute("manual-1", {command:"echo rerun-works; ls \| head -3"})` | 真执行，返回 `{content:[{type:"text",text:"rerun-works\nREADME.md\nasset\nbin\n"}]}` |
| `createReadTool(cwd).execute("manual-2", {path:"asset/drawer/index.ts", limit:3})` | 读到真文件内容 |
| `createReadTool(cwd).execute("manual-3", {path:"nope.txt"})` | **throw** `ENOENT: no such file or directory`（失败不编码进 content，必须自己 try/catch） |
| 根包导出清单 | 无 `createTool`、无 `allToolNames`（被 export map 挡在深层模块），故自建分发表 |

因此：

- **可重跑**：`read` `bash` `powershell` `edit` `write` `grep` `find` `ls` — 8 个。
- **不可重跑**：扩展用 `registerTool` 注册的自定义工具（如 `subagent`），实现不在本扩展手里。动作菜单里该项隐藏，并提示原因。
- 被其他扩展 `tool_call` 拦截（`{block:true}`）的调用不会产生 `tool_result`，因此不会被归档；这是可接受的行为。

## 4. 数据模型 `record.ts`（纯模块）

```ts
export type CaptureOrigin = "tool" | "manual";

export interface CaptureRecord {
  id: string;                      // tool 调用: pi 的 toolCallId；手动重跑: 新生成 id
  toolName: string;
  input: Record<string, unknown>;  // 原样参数（重跑的依据）
  content: string;                 // 展平文本；图片块存 "[image image/png]"
  isError: boolean;
  createdAt: number;
  origin: CaptureOrigin;
  parentId?: string;               // 手动重跑时指向被重跑的那条
  editedContent?: string;          // 用户改过的注入正文（不重跑，只改文本）
  truncated?: { keptBytes: number; totalBytes: number };
}
```

纯函数：

| 函数 | 职责 |
| --- | --- |
| `flattenContent(content)` | `(TextContent\|ImageContent)[] → string`；text 块按 `\n` 拼接，图片块转占位符 |
| `capText(text, maxBytes)` | 超限时保留头 70% + 尾 30%，中间插 `… [truncated N bytes] …` |
| `captureFromResult(event, meta)` | `tool_result` 事件 → `CaptureRecord`（含展平 + 截断 + 元数据） |
| `describeInput(toolName, input)` | 列表摘要：bash/powershell → `command` 首行；read/edit/write/ls → `path`（ls 缺省时显示 `(默认目录)`）；grep/find → `pattern`；其他 → 紧凑 JSON |

参数 schema 实测（2026-09-13，`create*Tool` 返回的 `parameters.properties`）：

| 工具 | 参数 |
| --- | --- |
| `read` | `path`(必), `offset`, `limit` |
| `bash` / `powershell` | `command`(必), `timeout` |
| `edit` | `path`(必), `edits`(必，数组；**不是** old_string/new_string) |
| `write` | `path`(必), `content`(必) |
| `grep` | `pattern`(必), `path`, `glob`, `ignoreCase`, `literal`, `context`, `limit` |
| `find` | `pattern`(必), `path`, `limit` |
| `ls` | `path`, `limit`（都可选） |
| `summaryOf(record)` | `bash · ls -la · 2.1KB · 14:03` 形式的一行摘要 |
| `toInjection(record)` | 生成注入正文（见 §8） |
| `applyEdit(record, text)` | 返回带 `editedContent` 的新记录；`text` 为空视为清空编辑 |
| `inputToEditableText(toolName, input)` | bash/powershell → 纯命令文本；其他 → pretty JSON |
| `editableTextToInput(toolName, text)` | 逆操作；JSON 解析失败返回 `{ok:false, error}`（不抛） |
| `toDrawerItem(record)` | → `DrawerItem`，`detail` 放 `error` / `edited` / `↻ 手动` 标记 |

列表顺序：`createdAt` 降序（最新在顶，抽屉默认选中 index 0 = 刚跑完那条）。JS 排序稳定，同毫秒按插入顺序。

## 5. 持久化 `store.ts`（纯模块，事件溯源）

`pi.appendEntry()` 是追加日志而非快照覆盖，正好对应事件溯源：

| 动作 | 写入会话 |
| --- | --- |
| add | `{op:"add", record}` |
| 改文本 | `{op:"update", id, editedContent}` |
| 删除 | `{op:"remove", id}` |

- 统一 `customType: "drawer.capture"`；`session_start` 时 `ctx.sessionManager.getEntries()` 过滤该类型 → `replayEntries(entries)` 重建。
- 每次变更后 `persist()` 只追加一条，不重写历史 → 会话文件增长与操作次数线性，可控。
- 单条记录上限 `MAX_STORED_BYTES = 8 * 1024`（超限走 `capText`，并在 `truncated` 记录原始大小）。理由：大输出（几次 `bash`）不截断会把会话文件顶到几十 MB。
- `--no-session` 等无持久化场景：store 仅在内存中工作，功能不降级（只是重启丢失）。

`CaptureStore` API：`add / list / get / update / remove / restore`，依赖注入 `{ persist, now, newId }` → 内存 + 假 persist 即可单测。

`replayEntries(entries)` 语义：按顺序应用 op；`update`/`remove` 遇到未知 id 静默忽略（幂等）；畸形 entry 跳过。

## 6. 重跑原语 `runner.ts`（半纯）

```ts
const FACTORIES = { read: createReadTool, bash: createBashTool, powershell: createPowerShellTool,
                    edit: createEditTool, write: createWriteTool, grep: createGrepTool,
                    find: createFindTool, ls: createLsTool };

export const SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "edit", "write"]);

canRerun(toolName): boolean                       // 纯查表
rerunTool({ toolName, cwd, input, toolCallId, signal, factories }): Promise<RerunResult>
// RerunResult = { content: string; isError: boolean }
// 内部用 record.ts 的 flattenContent 把 content 块归一成字符串，flow 层只见字符串
```

- 未知工具 → `{content: "工具 X 不能重跑（扩展工具未暴露实现）", isError: true}`，不抛。
- `execute` 抛异常 → `{content: "重跑失败：<message>", isError: true}`，不抛。因为实测 execute 用 throw 报错。
- `factories` 可注入 → 用假工厂测分发、异常归一、未知工具三条路径。

## 7. 召回流程 `flow.ts`（半纯，端口注入）

依赖端口（生产实现包 pi + drawer，测试用假端口）：

```ts
type ActionId = "rerun" | "rerun-edited" | "inject" | "edit-inject" | "view" | "delete"
type ResultActionId = "inject" | "rerun-again" | "discard"

interface RecallPorts {
  openPanel(panel: { title: string; items: DrawerItem[] }): Promise<string | undefined>; // Esc → undefined
  edit(title: string, prefilled: string): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, level: "info" | "warning"): void;
  rerun(input: Record<string, unknown>): Promise<RerunResult>;
  inject(record: CaptureRecord, text: string): void;
}
```

流程：

```
/captures
└─ 抽屉① 存档列表（↻ = 手动重跑产生的）
     ⏎ → 抽屉② 动作菜单（按 canRerun 动态生成）
          ├ 重跑（原参数）        ⚠ 副作用工具 → confirm
          ├ 改参数重跑            → edit(参数文本) → 解析失败则报错重开 → ⚠ confirm → 真跑
          ├ 注入到上下文          （正文优先 editedContent，否则 content）
          ├ 编辑文本后注入        → edit(正文) → 有改动才 update → inject
          ├ 查看                  → edit(title, text) 打开编辑器（可顺手改，保存的改动存回记录，不注入）
          └ 删除                  → confirm → remove
     → 重跑后进抽屉③
└─ 抽屉③ 结果视图
     ├ 注入到上下文
     ├ 再改再跑
     └ 丢弃（结果保留在存档里，不动上下文）
```

规则：

- 任一层的 Esc → 取消，不产生任何副作用、不改状态。
- `ctx.mode !== "tui"` → `notify("需要 TUI 模式", "warning")` 后返回。
- 每层都**新建**抽屉组件（pi 关闭 overlay 时 dispose，禁止复用实例）。
- 重跑产生的新记录以 `origin:"manual"`、`parentId: 原 id` 存档 → 出现在列表顶部，可继续对它重跑。

## 8. 注入

```ts
pi.sendMessage(
  {
    customType: "drawer.capture",
    content: toInjection(record),
    display: true,
    details: { id, toolName, createdAt, origin },
  },
  { deliverAs: "nextTurn" },     // 不打断当前回答、不额外触发一轮
);
pi.registerMessageRenderer("drawer.capture", renderer);  // 渲染成一张卡片
```

`toInjection()` 正文结构必须让模型明白这不是它自己的工具结果：

```
[手动重跑] bash · 原调用 14:03 · 2026-09-13 14:07
说明：这是用户手动执行的结果，不是你自己发起的工具调用。
参数：ls -la
────────────────────────────
<内容>
```

原因：注入的是 `custom` 消息，若不加说明，模型可能误以为是它刚跑出的工具输出，从而与已过时的旧结果冲突而不自知。

交付模式默认 `nextTurn`（排到用户下一次提问时生效）；想立刻触发回答，改 `{ deliverAs: "steer", triggerTurn: true }` 一行即可。

## 9. 错误处理与安全

- **录制绝不打断主流程**：`tool_result` 钩子全程 try/catch；异常只 `notify(..., "warning")` 且**每次会话只报一次**，避免每个工具刷屏。
- **只读不写**：钩子从不返回补丁，模型看到的工具结果永远是真实结果。
- **副作用确认（不可关闭）**：重跑 `bash` / `powershell` / `edit` / `write` 前一律 `ctx.ui.confirm`，菜单文案写明「⚠ 会真实执行/修改文件」。只读工具 `read` / `grep` / `find` / `ls` 不弹确认。
- `/captures` 在非 TUI 下提示并退出（录制不受影响，任何模式都录）。
- 存储上限 8KB/条（§5），注入时用截断后内容。
- 敏感信息：存档会包含工具输出原文（可能含密钥），且写入会话文件；注入是用户显式动作，不做自动注入。这是设计取舍，不做脱敏（YAGNI）。

## 10. 测试策略

纯逻辑先测（TDD），`node --test asset/capture/*.test.ts`（Node 24 直跑 .ts）：

| 测试文件 | 覆盖 |
| --- | --- |
| `record.test.ts` | 展平（text / 多块 / image / 空）、截断（未超不动、超限保头尾、元数据）、`describeInput` 各工具、`summaryOf` 格式、`toInjection` 头与正文与 editedContent 优先、`applyEdit`、参数文本互转（含 JSON 解析失败）、`toDrawerItem` 标记 |
| `store.test.ts` | add/list（降序）/get/update/remove、`replayEntries`（add→update→remove 序列、未知 id 幂等、畸形跳过）、persist 调用次数、restore |
| `runner.test.ts` | `canRerun` 表、假工厂分发正确、未知工具不抛、execute 异常 → isError、参数透传 |
| `flow.test.ts` | 假端口：六个动作 + 结果视图三个动作各自落到正确调用、Esc 取消无副作用、副作用工具必须 confirm、`canRerun=false` 时重跑项不出现、注入用 editedContent、手动重跑后新记录 parentId 正确 |

`asset/drawer/` 现有 51 个测试不动。

端到端接线用一次性 spike（假 pi + 假 `pi-tui` shim，同上次做法）：`tool_result` → store → `/captures` → 动作 → `sendMessage`；重跑路径用真 `createBashTool` 跑一次 `echo`（已验证可行）。真实交互体验由用户在 `pi --tui-mode fullscreen` 下验收。

## 11. 交付物

```
asset/capture/
  index.ts      扩展入口：/captures 命令、tool_result 钩子、session_start 恢复、
                sendMessage 注入、registerMessageRenderer、端口实现（drawer/confirm/editor/notify）
  record.ts     [纯]  §4
  store.ts      [纯]  §5
  runner.ts     [半纯] §6
  flow.ts       [半纯] §7
  record.test.ts / store.test.ts / runner.test.ts / flow.test.ts
  README.md
```

- 新增 junction：`.pi/extensions/capture` → `asset/capture`（Windows 用 `mklink /J`，原生 symlink 需管理员权限，已踩过）。
- 依赖方向单向：`capture/* → drawer/*`（`import type { DrawerItem }`、复用 `surfaces/overlay.ts`）。`asset/drawer/` 零改动。

## 12. 未决与风险

| 项 | 说明 | 当前默认 |
| --- | --- | --- |
| 存档位置 | 会话文件（事件溯源）vs 跨会话 JSON 文件 | 会话内；跨会话需加锁，不做 |
| 单条上限 | 8KB | 头 70% / 尾 30% |
| 注入投递 | `nextTurn` vs `steer`+`triggerTurn` | `nextTurn` |
| 参数编辑器 | 现在只有 bash 命令文本 + JSON 两种通用形态 | 足够；后续可按工具定制 |
| 会话文件体积 | 条数与操作次数线性增长 | 靠删除管理；暂不做 `/captures-clear` |
| pi API 稳定性 | `create*Tool` 是根导出但非文档化扩展 API | 若未来消失，退化为"只能注入存档文本" |
