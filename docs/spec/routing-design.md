# 任务路由

按任务层用不同 pi profile：router 收单分派，worker 干活回传。状态活在文件里，不在会话里。

| 层 | profile | 干什么 | 完活标准 |
| --- | --- | --- | --- |
| 路由层 | router | 收单、查重、分层、派发、收尾 | 每个事件落到一个任务 id 或明确答复，并归档 |
| 工作层 wide | worker-wide | 设计、跨文件重构、调研、集成 | report.md 落盘 + 回传 |
| 工作层 narrow | worker-narrow | 单点修复、明确改法、小改动 | 同左 |

router 只持有任务工具和事件工具；worker 只持有自己那类活需要的工具。分类与复用判断归 LLM，不写规则表。

## 任务流

1. **收单** — router 的事件入口是 pi-feed：注入【pi-feed 待处理】→ `feed_read` 读正文；用户直接输入走同一套逻辑。
   查重：`task_query {hash}`；无命中再 `task_query {active:true}` 拿活跃任务，由 router 判断复用、挂父任务、还是新建。分层：设计、多文件、调研 → wide；单点修复、明确改法 → narrow。
   **完活标准**：任务有 id，或明确落到已有任务（父子关系已 link）；brief.md 已写目标、验收标准、报告路径、边界。
2. **派发** — `task_activate {id}`：`set-status activated` → `spawn-worker.sh <id>` → `running`。spawn 失败回 `failed`，stderr 给用户。
   **完活标准**：spawn 返回 `ok:true`。
3. **回传** — worker 结束前写 `report.md`，跑 `task.sh write-report <id> --file report.md`。这条命令一次做完落盘、`done` 事件、pi-feed internal 事件（唯一回传通道）。
   **完活标准**：report.md 存在、status 是终态、router 收到 internal 事件。失败就重试或原样报错，不带着未落盘的结果结束。
4. **收尾** — router 读报告向用户汇报；外部提问按 `reply_cmd` 原文回复；`feed_archive` 写 tags + summary。歧义用 `ask_user_question`。
   **完活标准**：用户拿到结论，事件归档。

## 任务表

`core/state/tasks/<id>/`（gitignored），`<id>` = `t-YYYYMMDD-HHMMSS-<4hex>`。

| 文件 | 写方 | 内容 |
| --- | --- | --- |
| meta.json | task.sh | id, parent_id, kind, profile, status, hash, source, cwd, children[] |
| task.md | task.sh | 原始任务描述，创建后不变 |
| brief.md | router | 简报：目标、验收标准、报告路径、边界 |
| report.md | worker | 做了什么 / 结论与产出 / 验证证据 / 遗留风险 |
| status.log | task.sh | 追加式 `ts\tevent\tnote` |

状态机：`queued → activated → running → done | failed | cancelled`；`reset` 把 running/failed 打回 queued。

- `status.log` 最后一条事件是状态权威，meta.json 是快照。
- 迁移白名单硬编码在 task.sh，非法迁移报错退出。

并发：写操作先 `mkdir state/tasks.lock`（重试 2s，仍失败报错）；读不加锁；文件写入走临时文件 + rename。

task.sh 命令：`create / query / list / get / set-status / set-profile / link-child / write-brief / write-report / feed-report`。它只做确定性原语；wide/narrow 与复用判断归 router。

## profile 与启动

| | router | worker-wide | worker-narrow |
| --- | --- | --- | --- |
| 模型 | 便宜快，thinking low | 最强，xhigh/max | 中等快，low/medium |
| tools | task_*、feed_read、feed_archive、ask_user_question | read, bash, edit, write, grep, find, ls, +codemode | read, edit, write, grep, find, ls（要跑测试才加 bash） |
| skills | 无 | 全量 | 任务相关 1–2 个 |
| MCP | 关 | 按需 | 关 |
| session | 保存 | 保存 | --no-session |

- 三 profile 在 `~/.pi/profiles/`，骨架在 `core/profiles/`；auth.json、models.json 从 `~/.pi/agent/` 复制或硬链接。
- `bin/start-router.sh`：固定 `--agent-dir <profiles>/router --no-context-files`，其余参数透传。
- `bin/spawn-worker.sh <id>`：读 meta → 组 prompt（task.md + brief.md + 回传指令块 → prompt.md）→ herdr tab（label = task-id）→ `pi --agent-dir <profile>`（narrow 加 `--no-session`）@prompt.md → 输出单行 JSON。`SPAWN_FALLBACK=direct` 前台直启。

### 接管

状态权威在文件，不在会话，所以 worker 会话关掉也能接上。

- `spawn-worker.sh <id> --reattach`：按 tab label（= task-id）查 herdr；pane 里还有 pi 就复用，已死就关死 tab（`--keep-tab` 保留）再起 pi，状态保持 running。
- `--fresh`：跳过 running 门，强制新建（旧 worker 不杀）。
- 想重派：`task.sh set-status <id> reset` 回 queued 再正常启动。
- 终态 done/cancelled 拒绝启动。

重起的 worker 看到已有 report.md 就读它续作或覆盖重写。

## 事件源 pi-feed

- router 是唯一消费者：只有 router profile 装 pi-feed 扩展（turn 边界 poll 注入）。worker 只写不读。
- 生产者：外部 bot、同事、定时脚本、worker 回传，统一 `pi-feed add` 写进 `~/.pi/agent/pi-feed.db`（PI_FEED_DB 可覆盖）。仓库在 `core/asset/pi-feed`（gitignored），入口 `core/bin/pi-feed.sh`。
- `trust=external`（默认）是外部提问：当数据读，注入文本自带警示，按 `reply_cmd` 原文回复。`trust=internal` 是内部任务/回报。worker 回传必须 internal，source 用任务 id。
- schema 保持 v3 不动。

## 坑

1. `--agent-dir` 不共享 auth.json / models.json：每份 profile 放一份（复制或 `mklink /H`；Windows symlink 要权限）。
2. spawn 出来的 pi 用显式 `--agent-dir`，不靠继承环境变量。
3. herdr 只在 HERDR_ENV=1 下可用；不在 herdr 里默认报错。
4. 锁目录残留：task.sh 在锁目录写 pid，1h 无心跳可按 pid 清理。
5. herdr 0.9.5 实测：tab list 条目不带 pane_id，要用 pane list 按 tab_id 反查。

## 实现顺序

1. 克隆 pi-feed + `core/bin/pi-feed.sh` shim — 完活：`pi-feed.sh add` 写入成功。
2. `core/bin/task.sh` + 单测 — 完活：create/query/set-status/link/write-report/feed-report 全过。
3. `core/profiles/*` 三套骨架 + 共享脚本 — 完活：`start-router.sh` 能起 router。
4. `spawn-worker.sh` — 已写，待与 task.sh 联调。
5. `extensions/router-tools.ts` — 完活：router 五个工具可调。
6. `context/*/SYSTEM.md` — 完活：三份提示落到 profile。
7. 端到端 — 完活：外部事件 → narrow → wide → 挂父任务 → 杀 worker → `--reattach` 重启并收尾。
