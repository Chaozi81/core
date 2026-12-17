# pi-loadout LLM 上下文导出设计

日期：2026-08-02
状态：已批准（单节设计 + 配置机制更新两轮确认）

## 背景

用户需要查看"上一轮调用 LLM 时上下文中都有什么"。Pi 在每个 provider 请求发出前触发 `before_provider_request` 事件（`sdk.js` 的 `onPayload` → `runner.emitBeforeProviderRequest`），事件携带**完整原始 payload**——即 provider 实际收到的 HTTP body，含系统提示词、工具定义、转换后的消息（`context` 事件只带对话消息，不含系统提示词与工具，不满足需求）。本功能捕获该 payload 快照，并通过 `/loadout export` 子命令导出为 JSON 文件。

## 功能

### 捕获

- 扩展监听 `before_provider_request` 事件，每次调用前用 `structuredClone` 深拷贝 `event.payload` 存入内存变量 `lastLlmPayload`，总是保留最近一次（含子代理/内部摘要调用）。
- 成本：每次 LLM 调用前一次克隆（毫秒级），可接受。
- 不落盘、不写会话、不影响 prompt 缓存。

### 导出

`/loadout export [path]` 子命令：

1. 无记录 → notify `No LLM call recorded yet`
2. 有记录 → 序列化为 JSON，写入目标目录 `llm-context-YYYYMMDD-HHmmss.json`（时间戳 = 导出时刻）
3. notify 文件路径 + 统计（payload.messages 数组长度（存在时）、总字符数）
4. 序列化用 safeStringify：BigInt / 循环引用降级处理，不崩

### 导出目录优先级

```
/loadout export [path] 命令参数  >  配置文件 export.dir  >  process.cwd()（默认）
```

## 配置机制（为未来扩展留位）

### 配置文件

`~/.pi/agent/loadout-config.json`，独立于 loadout.json / loadout-profiles.json，不被任何现有写入路径覆盖。

```json
{
  "version": 1,
  "export": { "dir": "/path/to/dir" }
}
```

- **version 字段**：顶层版本号，未来 schema 演进靠 version 迁移，不猜结构
- **命名空间顶层键**：`export` 已实现；`overrides`（技能/工具描述覆盖）、`subagents`（子代理模板：工具/技能启动范围）、`prompt`（prompt 控制，参考 pi-config-manager）**仅文档留位，不实现（YAGNI）**
- 解析容错：文件缺失 / JSON 损坏 / 字段类型不符 → 回退默认（cwd），不报错中断

### 未来扩展兼容性（不实现，仅约束设计）

- 启动参数：Pi 提供 `registerFlag`/`getFlag` API，未来可加 `--loadout-export-dir` 等 flag，优先级插入参数之上（flag > 命令参数 > 配置文件 > cwd）
- 描述覆盖 / subagent 模板 / prompt 控制：全部走同一配置文件新 namespace，加载器按 version 兼容旧文件

## 注册改动（全部在 `extensions/index.ts`）

- `RESERVED_PROFILE_NAMES` 加 `export`
- `LOADOUT_SUBCOMMANDS` 加 export 项（自动补全）
- `loadoutHelp()` 加一行
- handler 加 `export` 分支
- 新增配置读写函数：`readLoadoutConfig()` / 目录解析 `resolveExportDir(arg)`

### 测试

`tests/` 下加纯函数单测（bun:test）：safeStringify、文件名生成、目录优先级解析。

## 边界与排除

- 不做历史多份保存（YAGNI）
- 不做轮询/自动导出
- 不做 Markdown 版（用户选择仅 JSON）
- 不实现 overrides / subagents / prompt 命名空间（仅文档留位）
- 不实现启动 flag（Pi API 已具备，未来按需加）
