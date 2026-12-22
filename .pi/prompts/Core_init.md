---
description: 在新工作区初始化 core 项目（profile 接线、依赖检查、状态目录）
argument-hint: "[--check-only]"
---
在本工作区初始化本项目的可运行状态。工作区 = core 仓库根（含 `bin/`、`profiles/`、`extensions/`）。
脚本同时支持 Linux/macOS 与 Windows(Git Bash)；下面的命令默认 POSIX，Windows 差异随步骤标出。

## 步骤

1. **查环境** — 确认 `node --version >= 22`、`pi --version`、`git --version`、`bash --version` 可用；在 Windows 上确认 Git Bash 位于 `C:/Program Files/Git/bin/bash.exe`。
   **完成标准**：四项都有输出，缺项列出缺什么。

2. **查仓库** — `ls bin profiles extensions`，确认 `bin/task.sh`、`bin/thread.sh`、`bin/start-router.sh`、`bin/spawn-worker.sh`、`bin/pi-feed.sh`、`extensions/pi-feed/bin/pi-feed.sh` 可执行（`test -x`；缺则 `chmod +x`），`profiles/{router,worker-wide}/settings.json` 与 `APPEND_SYSTEM.md` 存在。
   **完成标准**：文件齐全且可执行；缺的补或报。

3. **接 auth / models / 运行态文件** — 从 `~/.pi/agent/` 为每个 profile（router、worker-wide）建**硬链接**（`ln -f`，同分区失败则 `cp`）到 `profiles/<name>/`，并同步到 `.pi/`，四份文件：
   - `auth.json`（凭证）
   - `models.json`（模型目录）
   - `models-store.json`（模型运行时状态）
   - `jobs.json`（jobs 扩展配置）
   另外每个 profile 需要 `trust.json`（信任工作区根，否则 pi 启动会弹 “Trust project folder?” 卡住，worker 永远不干活）：内容为 `{"<core 绝对路径>": true}`（JSON 键用双反斜杠，如 `C:\\self\\learn\\core`）。
   路径解析统一用 `$HOME/.pi/agent`（Windows Git Bash 下 `$HOME` = `C:/Users/<user>`，不要写死盘符）。
   **同步模型**：读取 `~/.pi/agent/settings.json` 的 `defaultProvider` / `defaultModel`，把 `profiles/*/settings.json` 与 `.pi/settings.json` 的这两项统一改成同样的值（保留各 profile 原有的 `defaultThinkingLevel`、`extensions` 等字段，只改模型两项）。用 `node -e` 读写 JSON，避免手改格式。
   **完成标准**：每个 profile 与 `.pi/` 下各有上述四份文件且与源同 inode（`stat -c %i` 或 `ls -li` 验证）；`profiles/*/settings.json` 与 `.pi/settings.json` 的 `defaultProvider` / `defaultModel` 全部等于 `~/.pi/agent/settings.json` 的值；`pi --agent-dir <profile> --list-models` 能列出模型。

4. **建状态目录** — `mkdir -p state/tasks state/threads tmp`，确认 `.gitignore` 覆盖 `state/`、`tmp/`、`.pi/auth.json`、`.pi/models.json`、`.pi/models-store.json`、`.pi/jobs.json`、`profiles/*/auth.json`、`profiles/*/models.json`、`profiles/*/models-store.json`、`profiles/*/jobs.json`、`profiles/*/sessions/`。
   **完成标准**：目录存在、git status 不显示敏感文件。

5. **自检任务表** — `bin/task.sh create --kind narrow --task-file <临时文件> --source init` → `get`（看 `thread_id`）→ `bin/thread.sh get <thread_id>` → `set-status activated` → `set-status running` 不报错。
   **完成标准**：create 返回任务 id，get 输出 meta.json。

6. **报告** — 列出已完成的步骤与任何缺口（缺 auth、缺 herdr 等）。不要自动启动 `bin/start-router.sh`，除非用户要求。
   **完成标准**：用户知道哪些可用、哪些缺什么。

若参数含 `--check-only`，只做 1、2、3、4 的检查并报告，不创建任何文件。
