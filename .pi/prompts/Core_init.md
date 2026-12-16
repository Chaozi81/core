---
description: 在新工作区初始化 core 项目（profile 接线、依赖检查、状态目录）
argument-hint: "[--check-only]"
---
在本工作区初始化本项目的可运行状态。工作区 = core 仓库根（含 `bin/`、`profiles/`、`extensions/`）。

## 步骤

1. **查环境** — 确认 `node --version >= 22`、`pi --version`、`git --version` 可用；在 Windows 上确认 Git Bash 位于 `C:/Program Files/Git/bin/bash.exe`。
   **完成标准**：四项都有输出，缺项列出缺什么。

2. **查仓库** — `ls bin profiles extensions`，确认 `bin/task.sh`、`bin/start-router.sh`、`bin/spawn-worker.sh`、`bin/pi-feed.sh` 可执行，`profiles/{router,worker-wide,worker-narrow}/settings.json` 与 `APPEND_SYSTEM.md` 存在。
   **完成标准**：文件齐全且可执行；缺的补或报。

3. **接 auth / models** — 从 `~/.pi/agent/auth.json`、`~/.pi/agent/models.json` 为每个 profile 建硬链接（`ln`，Windows 失败则 `cp`）到 `profiles/<name>/`，并同步到 `.pi/`。
   **完成标准**：三个 profile 下各有 auth.json、models.json，`pi --agent-dir <profile> --list-models` 能列出模型。

4. **建状态目录** — `mkdir -p state/tasks tmp`，确认 `.gitignore` 覆盖 `state/`、`tmp/`、`.pi/auth.json`、`.pi/models.json`、`profiles/*/auth.json`、`profiles/*/models.json`。
   **完成标准**：目录存在、git status 不显示敏感文件。

5. **自检任务表** — `bin/task.sh create --kind narrow --task-file <临时文件> --source init` → `get` → `set-status activated` → `set-status running` → `set-status done` 不报错（done 需先 write-report，可跳过）。
   **完成标准**：create 返回任务 id，get 输出 meta.json。

6. **报告** — 列出已完成的步骤与任何缺口（缺 auth、缺 herdr 等）。不要自动启动 `bin/start-router.sh`，除非用户要求。
   **完成标准**：用户知道哪些可用、哪些缺什么。

若参数含 `--check-only`，只做 1、2、3、4 的检查并报告，不创建任何文件。
