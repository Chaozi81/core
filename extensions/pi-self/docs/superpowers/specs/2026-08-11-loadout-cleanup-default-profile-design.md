# 设计：loadout 清理（删除导出功能）+ 启动预设解析链

日期：2026-08-11
状态：已批准（用户确认 §1 删除导出、§3 启动预设解析链——环境变量 > 目录映射 > 默认链；§2 项目级配置覆盖已砍掉）

## 背景

`pi-self` 扩展（`extensions/index.ts`）提供 `/loadout` 命令：交互式选择器、内置/用户预设、全局默认 loadout、工具定义覆盖（`loadout-config.json` 的 `overrides.tools`）以及最近一次 LLM payload 导出（`/loadout export`）。

两个问题：

1. **导出功能不再需要**：`/loadout export` 及其支撑代码（payload 捕获、序列化工具函数、配置 `export.dir`）已无使用价值，需整体删除。
2. **启动预设选择是半成品**：`loadout-profiles.json` 支持 `defaultProfile` 字段，但 `restoreFromGlobal()` 只在无 `profileName` 时把它关联到 `currentProfileName`，**不应用**该预设的工具/技能列表。用户场景：同一项目下分“探索模式”（只读工具）与“修改模式”（全工具），希望启动时可控地进入对应模式——机制定为三级：环境变量 > 目录名映射（`dirPresets`） > 默认链（含修复后的 `defaultProfile` 应用）。

**明确不做**（§2，已砍掉）：项目级配置覆盖（`.pi/loadout-config.json`）。`loadout-config.json` 保持全局唯一（`~/.pi/agent/`）。

## §1 删除导出功能

### 改动清单（`extensions/index.ts`）

| 删除项 | 位置 | 说明 |
|---|---|---|
| `lastLlmPayload` 变量 | `loadoutExtension` 内（原 L255） | 会话内存 payload 快照 |
| `before_provider_request` 中 `structuredClone(payload)` 捕获 | hook 内（原 L824） | hook 本体保留——工具覆盖改写逻辑继续生效；只删捕获与赋值 |
| `safeStringify` | 模块级导出（原 L167） | 仅被 export 使用 |
| `formatContextFilename` | 模块级导出（原 L187） | 仅被 export 使用 |
| `resolveExportDir` | 模块级导出（原 L195） | 仅被 export 使用 |
| `/loadout export` 子命令分支 | handler 内（原 L958-991） | 整段删除 |
| help 文本 export 行 | `loadoutHelp()` | |
| `LOADOUT_SUBCOMMANDS` export 条目 | 补全列表 | |
| `LoadoutConfig.export` 字段 | 类型定义 | 类型收缩为 `{ version?; overrides? }` |
| `parseLoadoutConfig` 中 `export.dir` 解析 | 解析函数 | |

### 测试

- 删除 `tests/context-export.test.ts` 中 `safeStringify` / `formatContextFilename` / `resolveExportDir` 三个 describe，文件重命名为 `tests/config.test.ts`（剩余内容为 `parseLoadoutConfig` 测试，名不副实）。
- 该文件剩余的 `parseLoadoutConfig` describe 保留，但删除 `export.dir` 相关断言（`"parses export dir"`、`"returns empty on wrong types"` 中 export 部分），并同步 import 收缩。
- `bun test` 全量通过。

### 文档（README.md）

删除所有 export 相关内容：L30（命令列表）、L37-39（功能说明 + 目录解析顺序）、L44（配置示例 export 键）、L55（overrides 配置示例中的 export 键）、L74（工作流段落）、L82（覆盖后 payload 一致性说明）。

## §3 启动预设解析链（defaultProfile + 环境变量 + 目录映射）

### 行为

启动时（`session_start` / `session_tree` → `restoreFromGlobal`）按以下优先级解析要应用的预设：

```
0. 环境变量 PI_LOADOUT=<name>          → 用之（临时指定，最高优先）
1. 无 → dirPresets[basename(pwd)]      → 用之（按项目目录名映射）
2. 无 → 默认链：
   a. loadout.json.profileName         → 用之（保持现有逻辑：内置预设动态展开 / 用户预设 state 快照）
   b. loadout-profiles.json 的 defaultProfile 有效 → 用之（新增，原半成品修复）
   c. loadout.json 裸 state / 全部启用
```

环境变量与目录映射可覆盖 loadout.json 的显式保存状态。命中但预设名无效（不存在/已删）→ 跳过该级继续往下 + `ctx.ui.notify` 警告，启动不崩溃。

### 数据（`loadout-profiles.json` 扩展）

```jsonc
{
  "defaultProfile": "explore",
  "dirPresets": {                 // 新增：目录名(basename) → 预设名
    "proj-a": "explore",
    "proj-b": "modify"
  },
  "profiles": {
    "explore": { "enabledTools": [...], "enabledSkills": [...] },
    "modify":  { "enabledTools": [...], "enabledSkills": [...] }
  }
}
```

- `ProfilesFile` 类型新增 `dirPresets?: Record<string, string>`。
- `readProfilesFile` 解析时校验：只保留字符串值、跳过脏数据。

### 改动（`restoreFromGlobal`）

现状“未关联预设”分支只关联名字：

```ts
if (!currentProfileName) {
  const file = readProfilesFile();
  if (file.defaultProfile && file.profiles[file.defaultProfile]) {
    currentProfileName = file.defaultProfile;
  }
}
```

改后：解析链核心逻辑抽为可导出纯函数（可单测），`restoreFromGlobal` 调用并应用：

```ts
export function resolveStartupProfile(
  envPreset: string | undefined,  // process.env.PI_LOADOUT
  dirName: string,                // basename(ctx.cwd)
  file: ProfilesFile              // dirPresets + profiles（仅查用户预设）
): { name: string; tools: string[]; skills: string[] } | undefined
```

说明：env/dirPresets 只解析用户预设（`file.profiles`）；`loadout.json` 状态（含内置预设动态展开）由调用方在默认链中处理，不在此函数内——内置预设展开依赖 `pi` API，纯函数不可及。

应用（命中时）：

```ts
enabledTools = normalizeEnabledTools(result.tools);
enabledSkills = normalizeEnabledSkills(result.skills);
skillLoadoutExplicit = true;      // 触发技能过滤
currentProfileName = result.name;
pi.setActiveTools([...enabledTools]);
```

环境变量名定 `PI_LOADOUT`（扩展内常量，便于改名）。

### 细节与边界

- **幂等**：`session_tree`（子会话）同样走全链，幂等无副作用。
- **状态栏**：应用后 `currentProfileName` 关联，状态栏显示 `explore · n/m tools · ...`；`isCurrentDirty()` 比较快照与预设内容 → 一致 → 不显示 `*`。
- **损坏/缺失**：预设文件损坏（`readProfilesFile` 返回 `{profiles:{}}`）→ 各预设名解析全落空 → 回退第 2 步默认链/全启用，不抛异常。
- **命中无效名**：env/dirPresets 指向不存在的预设 → 跳过该级（不报错终止），继续往下；最终落空时 notify 提示。
- **未显式保存过 loadout 的用户**（无 loadout.json）：同样会命中 defaultProfile/dirPresets——这是期望行为，配置声明即启动默认。

## 错误处理

- 全部沿用现有模式：同步 `readFileSync` + try/catch，ENOENT/JSON 损坏回退空结构，不抛异常，不影响会话启动。
- 删除导出功能不引入新错误路径；`before_provider_request` hook 保留工具覆盖的错误行为不变（无覆盖时返回 undefined，payload 原样）。

## 测试策略

- 删除/收缩 `tests/context-export.test.ts`（见 §1）。
- `restoreFromGlobal` 依赖 `pi` API 与文件系统，不直接单测；核心决策逻辑抽为可导出纯函数 `resolveStartupProfile`（env > dirPresets > 默认链），在 `tests/config.test.ts` 新增用例：env 优先、dirPresets 命中、默认链、无效预设名跳过、脏数据容错。
- `bun test` 全量通过作为完成门禁。

## 验证清单

- [ ] `bun test` 51 个用例（调整后）全过
- [ ] `grep -n "export" extensions/index.ts` 无导出功能残留（仅剩 `export function`/`export default` 关键字）
- [ ] README 无 export 段落
- [ ] 手动：`loadout-profiles.json` 配 `dirPresets` + `defaultProfile`，分别用 `PI_LOADOUT=xxx` 启动、普通启动，状态栏显示预设名且工具集合与预设一致
