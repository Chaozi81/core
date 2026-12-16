# 需求：分层任务路由

来源：需求讨论（对话记录整理）

## 背景

想在启动 pi 时按任务类型用不同配置，把「收单派活」和「写代码干活」分开。

## 要求

1. **两种工作情况**
   - 路由层：一个任务过来，查询是否存在子任务，然后激活任务
   - 工作层：写代码等复杂任务，一个要求「大而全」，一个要求「小而精」

2. **分类判断**
   - 路由层使用纯 LLM 判断（不写规则表、不做关键词分支）

3. **任务存储**
   - 选文件状态机（方案 C）；脚本核心自包含在 `core/bin/`，不依赖即将废弃的 `manager/`

4. **pi-feed 的定位**
   - 提供给外部的信息源，给 router 层发事件使用
   - 迁入 `extensions/pi-feed/`，不再作为独立项目；router 携带这个能力

5. **配置隔离方式**
   - 用 `--agent-dir` + profile（router / worker-wide / worker-narrow）
   - 初始提示词统一放 `APPEND_SYSTEM.md`（不覆盖系统默认 SYSTEM.md）；profile 目录除 `settings.json` 外继承 `.pi/`
   - 扩展按 profile 显式装载，不能全员共享
   - 模型统一 `workbuddy/deepseek-v4.1-flash`

6. **启动与重启**
   - 提供启动 router 层的脚本（`bin/start-router.sh`）
   - worker 会话关闭后支持再次启动（`spawn-worker.sh --reattach`）

7. **文档**
   - `docs/` 分 `demand/`（需求）与 `spec/`（设计）
   - 新工作区初始化交给 agent 的 slash 命令：`.pi/prompts/Core_init.md`
