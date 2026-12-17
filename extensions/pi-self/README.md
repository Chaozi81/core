# pi-self

pi 扩展：交互式工具/技能 loadout 管理（`/loadout` 命令）+ 启动预设解析链 + 工具定义覆盖。core 的一部分，随 core 一起用 git 管理。

## 加载

`~/.pi/agent/extensions/pi-self` 是指向本目录的符号链接（pi 自动发现 `extensions/*/index.ts`）。也可在 profile 的 `settings.json` 显式写相对路径 `../../extensions/pi-self/index.ts`。

## 使用

```text
/loadout          # 打开交互式选择器
/loadout full     # 启用所有可用工具和技能
/loadout minimal  # 仅启用内置工具和技能
/loadout default  # 应用已保存的全局默认 loadout
/loadout save <name>    # 将当前 loadout 保存为用户预设
/loadout use <name>     # 应用内置、默认或用户预设
/loadout list           # 列出内置和用户预设
/loadout delete <name>  # 删除用户预设
/loadout status   # 打印当前启用的工具和技能
/loadout reset    # /loadout full 的别名
/loadout help     # 子命令列表
```

## 配置位置

三个配置文件都在**当前 agent 目录**（`--agent-dir` / `PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`），通过 pi 导出的 `getAgentDir()` 每次动态解析（pi 在模块加载后才应用 `--agent-dir`，不能在模块顶层缓存）：

| 文件 | 用途 |
| --- | --- |
| `<agent-dir>/loadout.json` | 当前会话默认 loadout 的持久化状态（`enabledTools` / `enabledSkills` / `profileName`） |
| `<agent-dir>/loadout-profiles.json` | 用户预设 + `dirPresets`（目录名 → 预设名）+ `defaultProfile` |
| `<agent-dir>/loadout-config.json` | 工具定义覆盖（`overrides.tools`） |

## 工具定义覆盖

通过 `<agent-dir>/loadout-config.json` 的 `overrides.tools` 为工具提供完整定义 JSON，整体替换 LLM 看到的工具定义——汉化工具/参数描述，或从 schema 中删掉参数以禁止 agent 使用（模型只能看到 schema 中的参数）。改文件后下一条消息即生效，无需重启。

```json
{
  "version": 1,
  "overrides": {
    "tools": {
      "bash": {
        "description": "在 shell 中执行 bash 命令，返回 stdout 和 stderr。",
        "parameters": {
          "type": "object",
          "required": ["command"],
          "properties": {
            "command": { "type": "string", "description": "要执行的 bash 命令" }
          }
        },
        "strict": false
      }
    }
  }
}
```

说明：

- 按工具名精确匹配；`name` 不可覆盖（以配置键为准）
- `description` / `parameters` / `strict` 三键可选，只替换提供的键，其余保持原值
- `parameters` 必须为合法 JSON schema，否则 provider 拒绝请求
- `/loadout` 交互选择器中，被覆盖工具的行描述显示覆盖值并带「已覆盖」标记

## 启动预设

启动时按以下优先级自动应用预设（无需手动 `/loadout use`）：

1. `<agent-dir>/loadout-profiles.json` 的 `dirPresets`（目录名 → 预设名）—— 按当前工作目录 basename 匹配
2. `loadout-profiles.json` 的 `defaultProfile` —— 兜底默认
3. `<agent-dir>/loadout.json` 保存的状态 / 全部启用

示例：同一项目分“探索模式”（只读）与“修改模式”（全工具）：

```jsonc
// <agent-dir>/loadout-profiles.json
{
  "defaultProfile": "explore",
  "dirPresets": {
    "proj-a": "explore",
    "proj-b": "modify"
  },
  "profiles": {
    "explore": { "enabledTools": ["read", "grep", "find", "ls"], "enabledSkills": [] },
    "modify":  { "enabledTools": ["bash", "edit", "write", "read"], "enabledSkills": [] }
  }
}
```

说明：

- 解析链在 `session_start` / `session_tree`（子会话）时执行，幂等；预设内容改动下次启动即生效
- `dirPresets` 指向不存在的预设 → 跳过该级继续回退，并提示警告（不阻断启动）
- `defaultProfile` 启动时**真正应用**其工具/技能列表；未显式保存过 loadout 的用户同样生效
- `/loadout save` / `/loadout delete` 不影响 `dirPresets` 配置（读写对称，不会抹掉）
- 会话中仍可用 `/loadout use <name>` 随时切换
- 不再支持 `PI_LOADOUT` 环境变量：临时切换用 `/loadout use <name>` 或改 `dirPresets`

## 开发

```bash
# core 没有 node_modules；测试通过 hooks 解析到全局安装的 pi
node --import ./extensions/pi-self/tests/hooks.mjs --test extensions/pi-self/tests/*.test.ts
```

`tests/hooks.mjs` 是仅测试用的模块解析 hook，把 `@earendil-works/pi-coding-agent` / `@earendil-works/pi-tui` 映射到全局 pi（`npm root -g`，可用 `PI_NODE_MODULES` 覆盖）。pi 自己加载扩展时用 jiti 别名，不需要这个 hook。

## 目录结构

```
index.ts             扩展主体（/loadout、启动预设链、工具覆盖）
overrides.ts         工具定义覆盖纯函数
tests/               扩展测试（node:test）
docs/superpowers/    设计文档与实施计划（历史，路径描述为独立仓库时期）
LICENSE              MIT
```

## License

MIT
