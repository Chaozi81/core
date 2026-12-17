# profiles

每个子目录是一个 `--agent-dir` profile，启动时 `pi --agent-dir profiles/<name>`。
除 `settings.json` 外的文件都是共享/继承的（auth.json、models.json、models-store.json、jobs.json 硬链到 `.pi/`；`npm/`、`git/`、`bin/` 是指向 `~/.pi/agent/` 的目录链接；`APPEND_SYSTEM.md` 是追加提示词）。

## 内置 profile

| profile | 用途 | 启动方式 |
| --- | --- | --- |
| `router` | 路由层：收单、查重、分层、派发、收尾 | `bin/start-router.sh` |
| `worker-wide` | 工作层大而全：设计、跨文件、调研、集成 | `bin/spawn-worker.sh <task-id>`（meta 里 profile=worker-wide） |
> 2026-12-17 起只保留 `router` + 最强 `worker-wide`；`worker-narrow` 已删除，以后需要再按「新建一个 profile」生成。

两者统一模型 `workbuddy/deepseek-v4.1-flash`；thinking：router low、wide xhigh。

## 新建一个 profile

复制任意已有 profile，改 `settings.json` 即可。最小步骤：

```bash
cp -r profiles/worker-wide profiles/<name>
rm profiles/<name>/{auth.json,models.json,models-store.json,jobs.json}   # 下面重新链接
for f in auth.json models.json models-store.json jobs.json; do
  ln -f "$HOME/.pi/agent/$f" profiles/<name>/$f     # 同分区失败: cp
  ln -f "$HOME/.pi/agent/$f" .pi/$f
done
for d in npm git bin; do
  rm -rf profiles/<name>/$d
  ln -s "$HOME/.pi/agent/$d" profiles/<name>/$d       # Windows: mklink /J
  ln -s "$HOME/.pi/agent/$d" .pi/$d
done
# 编辑 profiles/<name>/settings.json 和 APPEND_SYSTEM.md
```

然后在 `bin/spawn-worker.sh` 或调用方按名字引用（需通过 `task.sh set-profile` / `meta.json` 的 `profile` 字段）。

## settings.json 可调项

```json
{
  "defaultProvider": "workbuddy",
  "defaultModel": "deepseek-v4.1-flash",
  "defaultThinkingLevel": "low",
  "defaultTools": ["read", "edit", "write", "grep", "find", "ls", "task_report"],
  "extensions": ["../../extensions/state-reporter.ts"],
  "skills": [],
  "hideThinkingBlock": true
}
```

- `defaultProvider` / `defaultModel`：模型选择（可用 `pi --list-models` 查）
- `defaultThinkingLevel`：`off|minimal|low|medium|high|xhigh|max`
- `defaultTools`：模型可用的工具白名单；工具名来自内置（read/bash/edit/write/grep/find/ls/powershell）或扩展注册的（task_query、task_create、task_activate、task_check、task_report、feed_read、feed_archive、ask_user_question）
- `extensions`：显式扩展文件路径（避免自动发现导致全员加载；路径相对 profile 目录（即 `agentDir`），如 `../../extensions/state-reporter.ts`）
- `skills`：技能目录列表，`[]` 表示不挂

完整字段见 `docs/spec/routing-design.md` 和 pi 官方 `docs/settings.md`。

## 约定

- 每个 profile 必须有 `settings.json` 和 `APPEND_SYSTEM.md`；缺 `APPEND_SYSTEM.md` 启动时告警
- 不放 `extensions/` 子目录（避免 `--agent-dir` 自动发现把另一个 profile 的扩展也加载进来）
- `auth.json` / `models.json` / `models-store.json` / `jobs.json` 从 `.pi/` 硬链；`npm/` `git/` `bin/` 目录链接到 `~/.pi/agent/`（pi 按 agentDir 找这些目录，不链接会重装/缺工具）
- 扩展职责不混：router 只挂 `router-tools.ts` + `pi-feed/index.ts`；worker 只挂 `state-reporter.ts`

## 边界

`task.sh` 的 `set-profile` 只接受已注册的 `worker-wide|router`。新 profile 若要被派发使用，需同时扩展该白名单和 `router-tools.ts` 的 `profile` 枚举。
