# 任务线程与会话复用设计

日期：2026-12-22
状态：已确认（访谈已完成，frontier 为空，用户确认按此实现）

## 意图

路由层每派一个任务就在 herdr 里新建一个 tab，并给 worker 起一个全新 pi 会话。结果：tab 越堆越多占屏；后继任务（如「先定位问题 → 确认后修复」）拿不到前一个任务积累的上下文，worker 每次从零开始。

本设计加入「会话线（thread）」：一条 thread = 一个 pi session + 一个可复用的 worker（tab/pane），任务挂在 thread 上。后继任务续用同一会话，上下文延续；同线程有新任务时直接注入活着的会话（pi 在运行中会把用户消息排队为 followUp，不会打断当前 turn）。pi 扩展每 5 分钟扫一次自己的空闲时间，超过 TTL 就关闭自己的 tab；下次再触发时用 `--session-id` 把会话重新拉起，历史仍在。

## 目标 / 非目标 / 反目标

目标：

- 同一 thread 里的后继任务复用同一 pi 会话与同一 herdr tab，不新建 tab。
- 空转的 thread 在 TTL（默认 60 分钟）后由 worker 扩展自动关 tab；再次触发时用 `--session-id` 重新拉起会话。
- 状态仍以文件为准，thread 不依赖 herdr 的存活；文件状态机仍是唯一权威。
- 断线自愈：worker 中途死掉，任务停在 running 时，下一次激活自动接上，不需要人工敲命令。

非目标：

- 不做会话分支/并行（`--fork` 以后再说）。
- 不跨 cwd、不跨 profile 复用会话（pi 的 session 按 cwd 分组，profile 决定工具/系统提示）。
- 不改 pi-feed、不改 report 回传通道。
- 不做死 tab 自动清理（pi 退出后只剩 shell 的 tab 留给人工关；worker 扩展随 pi 进程消失，没人扫）。

反目标：

- 不给用户增加手动操作开关（`--reattach` / `--fresh` 全部删除）。
- 不在 thread meta 里持久化 TTL 计时（纯内存，进程重启重新给满 60 分钟）。

## 约束

- pi 会话按 cwd 分组存储；`--session-id <id>` 在「当前目录已存在该 id 的会话」时续用，否则新建。session id 允许字母数字 `._-`，首尾为字母数字。
- pi 在运行中收到的用户消息（`herdr agent prompt` 注入）自动排队为 followUp，等当前 turn 结束才执行，不交错、不打断。
- herdr 只在 `HERDR_ENV=1` 下可用；tab 可能被用户手关，pane 可能只剩空壳（agent 已退出）。
- worker 的 system prompt/工具白名单只在会话启动时生效，续作任务沿用 thread 创建时的 profile。
- 任务状态机不变：`queued → activated → running → done | failed | cancelled`；`reset` 把 running/failed 打回 queued。

## 方案选择

考虑过三条路：

1. **thread 归一：thread 复用 tab + 活会话 `herdr agent prompt` 注入，进程不在了用 `--session-id` 兜底。**（选中）
   上下文最完整（不重启），tab 数 = 活跃 thread 数。代价是依赖 `herdr agent prompt` 的可用性。
2. **每任务重启重放：不管活着与否，都在原 tab 里 `pi --session-id` 重启。**
   实现简单、不依赖 prompt 注入，但每次续作都要冷启动+重放整段历史，慢且丢内存态。
3. **后台 `--print` worker，不占 tab。**
   屏幕最干净，但看不到实时过程，herdr 也失去 agent 状态跟踪，与现有「herdr in herdr」模式偏离大。

## 设计

### thread 与 task 的关系

- thread 目录：`state/threads/<thread-id>/`，`thread-id` 取首个任务的 task id（`t-YYYYMMDD-HHMMSS-<4hex>`）。
- thread 的 `thread-id` 直接作为 pi 的 session id 传给 `--session-id`，不另行维护 session 文件路径（不解析 JSONL）。
- task 的 `meta.json` 增加字段 `thread_id`。
- `task_create` 的 `thread_id` 解析规则（按序）：
  1. 显式传 `thread_id: "new"` → 新开 thread（id = 新 task id）。
  2. 显式传 `thread_id: <id>` → 校验 thread 存在且 cwd/profile 与任务一致；不一致直接报错，由 router 决策。
  3. 未传且带 `parent_id` → 继承父任务的 thread；**若 cwd 或 profile 与 thread 不一致，自动新开 thread**，并在返回里带上新 thread_id 告知 router。
  4. 未传且无 `parent_id` → 新开 thread（id = 新 task id）。
- 返回：`task_create` 同时返回任务 id 和 thread_id。
- 一个 thread 绑定一个 profile 和一个 cwd（取首个任务），创建后不变。

### thread 状态文件

`state/threads/<thread-id>/meta.json`：

| 字段 | 含义 |
| --- | --- |
| thread_id | 同目录名，也是 session id |
| profile / cwd | 绑定值，创建后不变 |
| status | `active`（有在途任务）\| `idle`（无在途任务）\| `tab_closed`（tab 已关，会话仍可续）；读时计算，见下 |
| tasks | 挂到本 thread 的全部任务 id 列表（追加式，`thread.sh` 在 spawn 时追加） |
| tab_id / pane_id / agent | 最近一次使用的 herdr 资源；tab 关闭后清空并记 `tab_closed_at` |
| session_started | 是否已启动过 pi（决定首任务是初启还是续作） |
| last_used_at | 挂任务时更新（毫秒），供 `task_query {threads:true}` 展示，不用于 TTL 计时 |

thread 目录同样追加 `status.log`（`ts\tevent\tnote`），事件：`created / task_attached / task_started / task_done / tab_closed`。

**status 不落盘为独立字段的权威**：`meta.json` 里的 `status`、`tasks` 的在途集合由 `thread.sh` 在读取时按 `tasks` 列表 + 各 task 的 `state/tasks/<id>/meta.json` 当前状态实时计算（`active` = 有 activated/running；`idle` = 全 done/failed/cancelled 且有 tab；`tab_closed` = 无在途且 tab 已关）。避免 `task.sh write-report` 与 thread meta 两边写导致漂移；`task.sh write-report` 不需要调 thread.sh。

### thread 操作入口：`bin/thread.sh`

新增与 `bin/task.sh` 平级的确定性脚本：`create / get [--field] / set <id> <field> <value> / touch / log <id> <event> [--note] / list`。原子写（临时文件 + rename）、写操作加锁 `state/threads/.lock`（沿用 task.sh 的 mkdir 锁）。`spawn-worker.sh`、`router-tools`、worker 扩展都只通过它操作 thread。

### spawn-worker.sh 行为（核心改动）

**删除 `--reattach`、`--fresh`、`--keep-tab`**，只保留一条自动路径。用法仍是 `spawn-worker.sh <task-id>`。

1. 读 task meta（profile/cwd/thread_id/status）和 thread meta。
2. 状态门与自愈：
   - `queued|activated`：正常派发。
   - `running`（重复激活同一个任务）：查该 thread 的 pane 里 pi 是否活着；活着 → 返回 `thread_busy`（带在途任务）；已死 → 视为断线任务，自动在同一 thread 会话上重新拉起（`--session-id`，状态保持 running），不需要 reset。
   - `done|cancelled`：拒绝。
3. 断线自愈检查：thread 上有 `running` 但 pi 已死的任务时，看 `report.md` 是否已存在：存在就按已回传处理（补 `done` + 补发 internal 事件）；不存在则拉起会话后注入「上个任务 <id> 没回传，先查 report.md 是否存在，不存在就重做或续做并 task_report」。
4. 组 prompt：`state/tasks/<id>/prompt.md` = task.md + brief.md + 强制回传块（与现状同）。
   - **新进程启动**（含首次和 tab 关闭后的重启）一律 `@prompt.md` 传入完整 prompt。
   - **活会话注入**（`herdr agent prompt`）用短指令：指向 prompt.md 的路径并说明「新任务 <task-id>（续作）：读该文件执行，完成后 task_report {task_id}」，不粘贴全文。
5. 找 worker（按 thread）：
   - thread 记录 pane 且 `herdr agent list` 里该 pane 的 agent 仍在 → `herdr agent prompt <thread-id> "<短指令>"` 注入，不新建 tab（agent 正在工作时 pi 自动排队 followUp）。
   - pane 在但 agent 已退出 → 在同一 pane 用 `herdr agent start <thread-id> --kind pi --pane <pane> -- --agent-dir <profile> --session-id <thread-id> @<prompt>` 重新拉起。
   - 无 tab / pane 不在（被关或从没建过）→ `herdr tab create --label <thread-id>` → `agent start <thread-id> --kind pi --pane <pane> -- --agent-dir <profile> --session-id <thread-id> @<prompt>`。
   - tab label 与 herdr agent 名统一用 thread-id。
   - 注入/拉起失败 → 任务标 `failed`，stderr 原样给 router。
6. 更新 thread meta：tab/pane/agent、tasks 追加、session_started=true、touch（status 由读取时计算，不写）；task 状态照常推进（queued→activated→running）。
7. 首次启动与续作同一条命令（`--session-id <thread-id>`：会话已存在则续用，不存在则新建）。

`SPAWN_FALLBACK=direct` 仍保留：前台直启 `pi --agent-dir <profile> --session-id <thread-id> @<prompt>`，thread 的 tab 字段为空。

### 自动关 tab（worker 扩展，每 5 分钟）

新增 `extensions/thread-reaper.ts`，只装 worker-wide profile：

- 会话启动读 `ctx.sessionManager.getSessionId()` = thread-id；自己的 tab 取环境变量 `HERDR_TAB_ID`（herdr 注入到 pane 环境），在内存里记 `lastActivity = now`。
- 每 5 分钟 tick 一次（`setInterval`，`session_shutdown` 清掉）。
- 每次会话进入空闲（`agent_settled`，包括用户直接在该 tab 输入、被注入新任务、工具回合）更新 `lastActivity = now`。**计时只在内存，不落盘**；进程重启重新给满 60 分钟。
- tick 时：若 `now - lastActivity > TTL` 且 `ctx.isIdle()` 且 thread 的实际任务里没有在途任务 → `herdr tab close <自己 tab>`，`thread.sh log <id> tab_closed` 并清空 tab/pane/agent 字段、记 `tab_closed_at`（status 因此自然算出 `tab_closed`）。忙碌期间绝不关。
- TTL 常量写在扩展文件顶部：`const THREAD_IDLE_TTL_MS = 60 * 60 * 1000;`（不读环境变量、不进 settings）。
- 如果 pi 进程已退出（只剩 shell 的 tab），扩展随之消失，无人扫描 → 死 tab 不自动清，留人工关（已确认）。

### router 侧工具改动（`extensions/router-tools.ts`）

- `task_query` 新增 `threads: true` 分支，与任务查询**互斥**（为 true 时忽略 hash/active/status/parent/id，只列 thread）：返回最近 thread 的 `thread_id、最近任务、status、last_used_at、profile、cwd、tab 是否还在`。现有 `hash` / `active` / `status` / `parent` / `id` 行为原样保留，`id` 详情里带 `thread_id`。
- `task_create`：新增可选 `thread_id`（普通 id 或 `"new"`），按上述解析规则；返回 id + thread_id。
- `task_activate`：对已是 `running` 的任务，若 worker 活着返回 `thread_busy`（带在途任务 id）；`spawn` 的 `failed` 分支原有 reset 逻辑保留；错误提示去掉 `--reattach` 字样。
- `task_check`：不变。工具列表和 `profiles/router/loadout.json` 不变（`task_query` 已在白名单）。
- `profiles/router/APPEND_SYSTEM.md` 更新：建单时「同一问题线的后续任务显式传 `parent_id`（自动继承 thread）或按 `task_query {threads:true}` 选 `thread_id`；要并行另起传 `"new"`」。

### worker 侧提示词

`profiles/worker-wide/APPEND_SYSTEM.md` 的「读单」改为：prompt 写明是新任务还是续作；续作时之前上下文已在本会话中，只需读新的 task.md/brief.md；回传仍是 `task_report`，`task_id` 用新任务 id。

### 需要同步清理的旧文档/提示

`docs/spec/routing-design.md`、`README.md`、`.pi/prompts/Core_init.md` 里 `--reattach` / `--fresh` / `--keep-tab` 的描述全部删除，改为 thread 自动流程说明；`profiles/README.md` 若有涉及也同步。

## 留给实现者决定

- thread meta 的精确字段命名与 `status.log` 事件名（本文件已给建议）。
- 注入短指令的具体措辞与路径转义（Windows 路径空格/反斜杠）。
- `herdr agent prompt` 是否带 `--wait`（正在工作时应只确认提交成功，不等待 turn 结束）。
- 断线自愈里「补 done + 补发 internal 事件」的幂等写法。
- `thread-reaper.ts` 的单位：每个 worker pi 自己扫自己（推荐，因为只有它知道自己的空闲态）。

## 实现顺序（建议）

1. `bin/thread.sh`：thread 建/读/改/事件 + 原子写 + 锁。
2. `bin/task.sh create` 支持 `--thread`（`new` / 显式 id / 继承 / 自动），`meta.json` 写 `thread_id`；`router-tools.ts` 接上 `thread_id` 解析与报错。
3. `bin/spawn-worker.sh`：删 `--reattach/--fresh/--keep-tab`，改成按 thread 复用 tab + 活会话注入 + `--session-id` 兜底 + 断线自愈。
4. `extensions/thread-reaper.ts` + `profiles/worker-wide/settings.json` 注册（loadout 不变）。
5. `router-tools.ts` 的 `task_query {threads:true}`；router / worker 的 APPEND_SYSTEM 与旧文档清理。
6. 端到端验证：
   - 任务 A（定位）done → 挂 root 新任务 B 显式续用 thread → 同一 tab 同一会话注入，无新 tab，B 能引用 A 的结论。
   - 同一 thread 激活 B 时 A 还在 working → B 作为 followUp 排队，A 不被中断。
   - 杀掉 pi 进程 → 激活新任务自动 `--session-id` 拉起、历史仍在。
   - 置短 TTL（如改常量后临时验证）→ 空闲到时 tab 自动关、thread 记 `tab_closed`；再次挂任务 → 新建 tab 并续会话，历史仍在。
   - 显式 `thread_id` 与 cwd/profile 不一致 → 报错；继承的不一致 → 自动新开 thread 并在返回里给出。
