# core

分层任务路由器：按任务类型用不同 pi profile 运行（路由层 + 工作层 worker-wide），任务状态落在文件里，不在会话里。

## 目录

| 路径 | 用途 |
| --- | --- |
| `bin/start-router.sh` | 启动路由层（固定 `--agent-dir profiles/router`，`--no-context-files`） |
| `bin/task.sh` | 任务表唯一读写入口（文件状态机：create/query/list/set-status/write-report/feed-report） |
| `bin/spawn-worker.sh` | 为任务派 worker（按 thread 复用 tab + pi 会话：活会话注入 / `--session-id` 重启 / 新建 tab） |
| `bin/thread.sh` | 会话线（thread）唯一读写入口（`state/threads/<id>/`；thread id = pi session id） |
| `bin/pi-feed.sh` | 转发到 `extensions/pi-feed/bin/pi-feed.sh`（事件源 CLI） |
| `extensions/router-tools.ts` | router 的任务工具：task_query（含 `threads:true`）/ task_create / task_activate / task_check |
| `extensions/thread-reaper.ts` | worker 空闲收尾：空转超 60 分钟自动关自己的 tab（每 5 分钟扫） |
| `extensions/state-reporter.ts` | worker 的 task_report 工具（写 report.md + done + pi-feed internal 事件） |
| `extensions/pi-feed/` | 事件源实现 + pi-feed 扩展（仅 router 加载） |
| `extensions/pi-self/` | `/loadout` 工具/技能 loadout 管理 + 启动预设链 + 工具定义覆盖（源码、测试、文档、LICENSE、package.json 全部归 core git 管理；`~/.pi/agent/extensions/pi-self` 是指向此目录的符号链接） |
| `profiles/<name>/` | 两套 per-定位 `--agent-dir`（router / worker-wide）：`settings.json` 配模型/思考度/扩展，`loadout.json` 是 pi-self 的工具白名单（`enabledTools`），另含 `APPEND_SYSTEM.md`、硬链接的 auth/models；新建方法见 `profiles/README.md` |
| `.pi/` | 共享 auth/models、slash 命令模板（`prompts/Core_init.md`） |
| `.pi/prompts/Core_init.md` | `/Core_init`：在新工作区初始化本项目的步骤 |
| `docs/spec/routing-design.md` | 设计文档 |
| `docs/demand/routing-requirements.md` | 需求来源 |
| `profiles/README.md` | 如何新建/定制 profile |
| `state/tasks/<id>/` | 任务状态：meta.json（含 thread_id）/ task.md / brief.md / report.md / status.log（gitignored） |
| `state/threads/<id>/` | 会话线：meta.json / status.log（gitignored；id = pi session id） |
| `tmp/` | 临时文件（gitignored） |

## 三层

| 层 | profile | 职责 |
| --- | --- | --- |
| 路由层 | `router` | 收单、查重、分类、派发、收尾；事件入口是 pi-feed |
| 工作层 | `worker-wide` | 设计、跨文件重构、调研、集成，以及单点修复（唯一 worker profile） |

模型统一 `workbuddy/deepseek-v4.1-flash`；thinking：router low、worker-wide xhigh。

> 2026-12-17 起 `worker-narrow` 已删除：只保留最强的 `worker-wide`，以后需要再生成（见 `profiles/README.md`）。任务的 `kind` 仍可写 `wide|narrow`，`narrow` 只是标签，实际都派给 `worker-wide`。

## 快速开始

```bash
# 初始化（新工作区）
/Core_init                                    # 在 pi 里运行 slash 命令

# 启动路由层
bin/start-router.sh                           # 或 bin/start-router.sh -c 继续上个会话
bin/start-router.sh --agent-dir profiles/router   # 等价（脚本已固定）

# 任务操作
bin/task.sh create --kind narrow --task-file tmp/t.md --source user
bin/task.sh list --active
bin/task.sh set-status <id> reset             # 把 running/failed 打回 queued
bin/task.sh get <id> --field status

# 事件源（外部 → router）
bin/pi-feed.sh add --trust external --source 张三 --task "问题摘要" --body "正文" --reply-cmd "..."
bin/pi-feed.sh add --trust internal --source <task-id> --task "worker 完成: ..." --body-file report.md
```

## 流程

1. 外部事件经 `pi-feed add` 写入 DB（默认 `~/.pi/agent/pi-feed.db`，`PI_FEED_DB` 可覆盖）
2. router 的 pi-feed 扩展在 turn 边界注入【pi-feed 待处理】→ `feed_read` → 查重/建任务/分层
3. `task_activate` → `spawn-worker.sh` 按 thread 复用 tab 与 pi 会话（活会话 `herdr agent prompt` 注入；pane 在则 `--session-id` 拉起；否则新建 tab）
4. worker 结束调 `task_report` → `task.sh write-report` 写 report.md + done + pi-feed internal 事件
5. router 收到 internal 事件 → `task_check` 读报告 → 汇报 → `feed_archive`
6. 空转 thread 超 TTL（60 分钟）→ worker 的 `thread-reaper` 扩展关自己的 tab；再派任务时 `--session-id` 续回原会话

详细设计见 `docs/spec/routing-design.md`。

## 依赖

- pi（`@earendil-works/pi-coding-agent`）；Windows 需 Git Bash 调 bash 脚本
- node >= 22（pi-feed 用 `node:sqlite`，Node 24 已实测）
- herdr（可选：`spawn-worker.sh` 建 tab 用；不在 herdr 内默认报错，`SPAWN_FALLBACK=direct` 可前台直启）
- `~/.pi/agent/auth.json`、`models.json`（复制/硬链到各 profile）

## 注意

- `state/`、`tmp/`、auth/models 已被 `.gitignore` 排除；`asset/` 已移除（pi-feed 并入 `extensions/`）
- `--agent-dir` 不会自动共享 auth/models → 每个 profile 需硬链或复制
- `extensions/pi-feed` 只被 `profiles/router/settings.json` 加载；worker 只写不读
- `extensions/pi-self` 的配置读当前 agent 目录（`--agent-dir` / `PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`）下的 `loadout.json` / `loadout-profiles.json` / `loadout-config.json`；不再读 `PI_LOADOUT` 环境变量
- 每个 profile 的可用工具由 pi-self 读 `<profile>/loadout.json` 控制（`session_start` 调 `setActiveTools`）；`settings.json` 不写 `defaultTools`。改工具白名单改 `profiles/<name>/loadout.json`
- `extensions/pi-self` 测试：`node --import ./extensions/pi-self/tests/hooks.mjs --test extensions/pi-self/tests/*.test.ts`
