# 任务线程与会话复用设计

日期：2026-12-22
状态：待批

## 意图

路由层每派一个任务就在 herdr 里新建一个 tab，并给 worker 起一个全新 pi 会话。结果：tab 越堆越多占屏；后继任务（如「先定位问题 → 确认后修复」）拿不到前一个任务积累的上下文，worker 每次从零开始。

本设计加入「会话线（thread）」：一条 thread = 一个 pi session + 一个可复用的 worker（tab/pane），任务挂在 thread 上串行执行。后继任务续用同一会话，上下文延续；thread 空闲一段时间后自动关闭 tab。

## 目标 / 非目标

目标：

- 同一 thread 里的后继任务复用同一 pi 会话与同一 herdr tab，不新建 tab。
- 无活跃任务的 thread 在 TTL 后自动关 tab；再次触发时用 `--session-id` 把会话重新拉起。
- 状态仍以文件为准，thread 不依赖 herdr 的存活；文件状态机仍是唯一权威。

非目标：

- 不做会话分支/并行（`--fork` 以后再说）。
- 不跨 cwd、不跨 profile 复用会话（pi 的 session 按 cwd 分组，profile 决定工具/系统提示）。
- 不改 pi-feed、不改 report 回传通道。

## 约束

- pi 会话按 cwd 分组存储；`--session-id <id>` 在「当前目录已存在该 id 的会话」时续用，否则新建。session id 允许字母数字 `._-`，首尾为字母数字。
- 一个 pi 进程同一时刻只能处理一个 turn；往正在工作的会话里注入新任务会打断/串话。因此同 thread 必须串行。
- herdr 只在 `HERDR_ENV=1` 下可用；tab 可能被用户手关，pane 可能只剩空壳（agent 已退出）。
- worker 的 system prompt/工具白名单只在会话启动时生效，续作任务沿用 thread 创建时的 profile。

## 方案选择

考虑过三条路：

1. **thread 归一：thread 复用 tab + 活会话 `herdr agent prompt` 注入，进程不在了用 `--session-id` 兜底。**（选中）
   上下文最完整（不重启），tab 数 = 活跃 thread 数。代价是依赖 `herdr agent prompt` 的可用性，需要判断 pane 是否空闲。
2. **每任务重启重放：不管活着与否，都在原 tab 里 `pi --session-id` 重启。**
   实现简单、不依赖 prompt 注入，但每次续作都要冷启动+重放整段历史，慢且丢内存态（MCP 连接等）。
3. **后台 `--print` worker，不占 tab。**
   屏幕最干净，但看不到实时过程，herdr 也失去 agent 状态跟踪，与现有「herdr 内 worker」模式偏离大。

## 设计

### thread 与 task 的关系

- thread 目录：`state/threads/<thread-id>/`，`thread-id` 建议等同首个任务的 task id（`t-YYYYMMDD-HHMMSS-<4hex>`）。
- thread 的 `thread-id` 直接作为 pi 的 session id 传给 `--session-id`，不另行维护 session 文件路径（不解析 JSONL）。
- task 的 `meta.json` 增加字段 `thread_id`。`task_create` 不传 `thread_id` 时：根任务（无 parent_id）新建 thread（thread_id = 新 task id）；带 `parent_id` 且未指定 thread 时继承父任务的 thread。
- 一个 thread 绑定一个 profile 和一个 cwd（取首个任务的 meta）。后继任务若 cwd/profile 与 thread 不同，router 应新建 thread，而不是续用。

### thread 状态文件

`state/threads/<thread-id>/meta.json`：

| 字段 | 含义 |
| --- | --- |
| thread_id | 同目录名，也是 session id |
| profile / cwd | 绑定值，创建后不变 |
| status | `active`（有任务在跑/排队）\| `idle`（无活跃任务） |
| current_task | 当前 running 的 task id 或 null |
| tab_id / pane_id / agent | 最近一次使用的 herdr 资源；tab 关闭后清空（或保留 `tab_closed_at`） |
| session_started | 是否已启动过 pi（决定首次启动是否走新建） |
| last_used_at / last_done_at | 毫秒时间戳，TTL 判定用 |

thread 目录同样追加 `status.log`（`ts\tevent\tnote`），事件：`created / task_attached / task_started / task_done / tab_closed / revived`。状态权威仍是最后一条事件。

### task 状态机改动

现有状态机不变。新增的约束只在 spawn 层：

- 同一 thread 上只允许一个任务处于 `running`。thread.current_task 非空且进程活着时，`task_activate` 对新任务不 spawn，返回 `thread_busy`（带正在跑的任务 id），路由器可以等或告诉用户。
- 任务 `done`/`failed`/`cancelled` 之后，thread 回到 `idle`，`current_task=null`。

### spawn-worker.sh 行为（核心改动）

入口逻辑从「按任务找 tab」变成「按 thread 找 tab」：

1. 读 task meta（profile/cwd/thread_id），读或创建 thread meta。
2. **续作准备**：生成 prompt 文件。若 thread 已启动过会话，prompt 开头改成「新任务，继续本会话：读 @prompt.md 的 task.md + brief.md」；否则仍是完整初始 prompt。
3. **找活 worker**：
   - thread 有记录 tab/pane，且 `herdr agent list` 里该 pane 的 agent 仍在：
     - 用 `herdr agent get/wait` 确认状态是 `idle`/`done`（不 busy）；
     - `herdr agent prompt <agent> "<读 prompt 文件的指令>"` 注入新任务，不新建 tab；
   - pane 还在但 agent 已退出：在同一 pane 用 `pi --agent-dir <profile> --session-id <thread-id> @<prompt>` 重新拉起（`herdr agent start` 或 `pane run`）；
   - pane 不在：`herdr tab create --label <thread-id>` → `agent start ... -- --agent-dir <profile> --session-id <thread-id> @<prompt>`。
4. 更新 thread meta（tab/pane/agent/status=active/current_task），task 状态照常推进到 running。

`--reattach`、`--fresh` 语义保留，但作用于 thread：
- `--reattach`：thread 上当前任务还活着就复用，已死不重建 tab，只重启会话；
- `--fresh`：忽略 thread 上已有 worker，强制新起（仍用同一 session id 续会话，除非显式 `--new-session`）。

### 自动关 tab（TTL）

新增 router 侧扩展 `extensions/thread-reaper.ts`（只装 router profile）：

- 定时（默认 5 分钟）扫 `state/threads/*`：`status=idle` 且 `now - last_done_at > TTL`（默认 1 小时，settings/环境变量 `THREAD_TTL_MINUTES` 可配）且有 tab 记录的 thread，执行：
  1. `herdr tab close <tab_id>`
  2. thread 记 `tab_closed` 事件，清 tab/pane/agent 字段（保留 session_started=true）
- 关闭前再查一次该 thread 是否有 queued/running 任务，有就跳过。
- tab 被用户手关的情况：thread meta 的 tab 记录在下次 spawn 时探测不到，按「pane 不在」分支重建。

### router 侧工具改动（`extensions/router-tools.ts`）

- `task_create`：新增可选 `thread_id`；缺省按 parent 继承 / 根任务新建。返回 id 的同时返回 thread_id。
- `task_query`：返回里带 thread 摘要（thread_id、是否 active、tab 是否还在、最后使用时间）。
- `task_activate`：spawn 失败分支新增识别 `thread_busy`，原样返回正在跑的任务 id。
- `task_check`：不变。
- `router` 的 APPEND_SYSTEM.md 步骤更新：建单时说明「同一问题线的后续任务应显式传 parent_id/thread_id，以便复用会话」。

### worker 侧提示词

`worker-wide/APPEND_SYSTEM.md` 的「读单」改为：prompt 里写明是新任务还是续作；续作时只需读新的 task.md/brief.md，之前上下文已在本会话中。回传仍是 `task_report`，但 `task_id` 换成新任务 id。

### 其它考虑

- `--session-id` 与 `--agent-dir` 组合：会话落在 `<profile>/sessions/` 下，同一 profile 内 id 不冲突；thread-id 全局唯一。
- 若 herdr 不可用（`SPAWN_FALLBACK=direct`）：仍然每任务前台起 pi，`--session-id` 续会话，thread 的 tab 字段为空。
- 首次启动用 `--session-id <thread-id>`：目录里没有该 id 的会话时 pi 会新建，所以首次和续作可以是同一条命令。

## 留给实现者决定

- thread meta 的具体字段命名和 `status.log` 事件名。
- prompt 注入文本用短指令（「读 @<prompt_windows_path>」）还是整段粘贴；优先短指令，避免重复入会话。
- `thread-reaper` 触发方式（router 扩展内定时器 vs 独立脚本 cron）。
- 是否给 tab label 加前缀区分 thread 与任务（如 `th:<id>`）。

## 实现顺序（建议）

1. `bin/thread.sh`（或 task.sh 增加 thread 子命令）：thread 建/读/更新/事件，单测。
2. `task.sh create` 支持 `--thread`，`meta.json` 写 `thread_id`。
3. `spawn-worker.sh` 改成按 thread 复用 tab + `--session-id` 续作 + 活会话 prompt 注入；保留 `--reattach/--fresh`。
4. `router-tools.ts` 传 `thread_id`、返回 thread 信息、识别 `thread_busy`。
5. `thread-reaper.ts` + router loadout/settings 注册 + APPEND_SYSTEM 更新。
6. 端到端：定位任务 done → 新任务续作同一 tab/会话不建新 tab → 放 1 小时（或调小 TTL）tab 自动关 → 再触发同线程任务，tab 重建且会话历史仍在。
