# loadout 清理 + 启动预设解析链 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 删除 `/loadout export` 导出功能；新增启动预设解析链（`PI_LOADOUT` 环境变量 > `dirPresets[basename(pwd)]` > 默认链），并修复 `defaultProfile` 只关联不应用的半成品逻辑。

**架构：** 删除导出功能涉及的 5 个工具函数/变量与命令分支；`ProfilesFile` 新增 `dirPresets` 字段；启动预设决策抽为纯函数 `resolveStartupProfile`（可单测），`restoreFromGlobal` 接入并应用结果。

**技术栈：** TypeScript、bun（`bun test`）、pi 扩展 API（`ExtensionAPI`/`ExtensionContext`）。

**规格：** `docs/superpowers/specs/2026-08-11-loadout-cleanup-default-profile-design.md`

---

## 文件结构

| 文件 | 职责 | 变更 |
|---|---|---|
| `extensions/index.ts` | loadout 扩展（命令/预设/覆盖/启动恢复） | §1 删除导出代码；§2 新增 `dirPresets` + `resolveStartupProfile`；§3 `restoreFromGlobal` 接入 |
| `tests/config.test.ts` | `parseLoadoutConfig` + `resolveStartupProfile` 单测 | 由 `context-export.test.ts` 改名收缩而来；新增解析链用例 |
| `README.md` | 扩展文档 | 删 export 段落；新增启动预设解析链段落 |

**注意：** 行号随任务推进漂移，所有删除/修改以代码块内容匹配为准，不依赖行号。

---

### 任务 1：删除导出功能

**文件：**
- 修改：`extensions/index.ts`
- 修改：`README.md`
- 测试：`tests/context-export.test.ts` → 重命名 `tests/config.test.ts` 并收缩

- [ ] **步骤 1：删除 `extensions/index.ts` 中的导出功能代码**

删除以下 5 处（按代码块匹配，勿依赖行号）：

1. `LoadoutConfig` 类型中的 `export` 字段（`export type LoadoutConfig = { version?: number; export?: { dir?: string }; overrides?... }` → 删 `export?: { dir?: string };` 行）：
```ts
export type LoadoutConfig = {
  version?: number;
  overrides?: { tools?: Record<string, ToolOverride> };
};
```

2. 三个模块级导出函数（整段删除，含 JSDoc 注释）：
   - `safeStringify`（含 `seen` WeakSet 与 JSON.stringify replacer 的整个函数体）
   - `formatContextFilename`（含 `pad` 与模板字符串）
   - `resolveExportDir`（含参数/回退逻辑）

3. `parseLoadoutConfig` 中的 export 解析（三处）：
   - 删 `const dir = parsed.export && ... : undefined;` 变量
   - 删 `if (dir !== undefined) result.export = { dir };` 行
   - 结果对象构造只剩 `version` 与 `tools` 赋值

4. 会话状态与 hook 捕获（在 `loadoutExtension` 内）：
   - 删 `let lastLlmPayload: unknown;` 变量声明
   - `before_provider_request` hook 改为（只保留工具覆盖，删捕获）：
```ts
  pi.on("before_provider_request", async (event) => {
    const toolOverrides = readLoadoutConfig().overrides?.tools;
    if (toolOverrides && Object.keys(toolOverrides).length > 0) {
      const rewritten = overrideToolDefinitionsInPayload(event.payload, toolOverrides);
      if (rewritten !== undefined) event.payload = rewritten;
    }
    return undefined;
  });
```
   （原实现是 `let payload = event.payload; ...; lastLlmPayload = structuredClone(payload); return undefined;`——原位修改语义不变，仅删快照。）

5. 命令面（三处）：
   - `RESERVED_PROFILE_NAMES` 集合中删 `"export"` 条目（不再是子命令，无需预留）
   - `loadoutHelp()` 中删 `  /loadout export [dir]  Export last LLM call context as JSON file (dir defaults to config export.dir or cwd)` 行
   - `LOADOUT_SUBCOMMANDS` 中删 `{ value: "export", label: "export", description: "Export last LLM context as JSON file" }` 条目
   - handler 中删除整个 `// export [path]：导出最近一次 LLM 调用的原始 provider payload 为 JSON 文件` + `if (subcommand === "export") { ... }` 块（含 `resolveExportDir`、`safeStringify`、`formatContextFilename`、`mkdirSync`、`writeFileSync`、messageCount 计算与两处 notify）

- [ ] **步骤 2：重命名并收缩测试文件**

```bash
cd /root/GuiJu/projects/pi-self
git mv tests/context-export.test.ts tests/config.test.ts
```

编辑 `tests/config.test.ts`：
- 删除 `safeStringify` / `formatContextFilename` / `resolveExportDir` 三个 describe 整块
- `parseLoadoutConfig` describe 中：
  - 删 `"parses export dir"` 用例
  - `"returns empty on wrong types"` 用例改为 `expect(parseLoadoutConfig('{"version":"1","overrides":{"tools":[]}}')).toEqual({})`
  - 删 `formatContextFilename`、`resolveExportDir` 的 import，保留 `parseLoadoutConfig`

- [ ] **步骤 3：运行测试确认删除后全过**

运行：`cd /root/GuiJu/projects/pi-self && bun test`
预期：PASS（用例数 < 51；无 import 错误、无未使用变量报错——bun 不报未使用变量，但确认无 `safeStringify` 等引用残留：`grep -n "safeStringify\|formatContextFilename\|resolveExportDir\|lastLlmPayload" extensions/index.ts tests/` 应无输出）

- [ ] **步骤 4：删除 README 中 export 段落**

`README.md` 中删除（按内容匹配）：
- 命令列表行 `- /loadout export [dir]  # 导出最近一次 LLM 调用原始 provider payload 为 JSON`
- `## /loadout export` 整节（`/loadout export` 将最近一次 LLM 调用……至"目标目录解析顺序……当前工作目录。"，含 `llm-context-YYYYMMDD-HHmmss.json` 与 `export.dir` 描述）
- 配置示例中 `"export": { "dir": "/path/to/dir" },` 行（两处：`loadout-config.json` 示例与 `overrides.tools` 示例）
- `工作流：/loadout export 导出真实 payload → ...` 段落
- 注意事项中 `- 若配置了工具覆盖，/loadout export 导出的是覆盖后的最终 payload（与模型实际收到一致）` 条目

- [ ] **步骤 5：Commit**

```bash
cd /root/GuiJu/projects/pi-self
git add extensions/index.ts tests/config.test.ts README.md
git commit -m "feat: remove /loadout export feature"
```

---

### 任务 2：`dirPresets` 数据 + `resolveStartupProfile` 纯函数（TDD）

**文件：**
- 修改：`extensions/index.ts`
- 测试：`tests/config.test.ts`

- [ ] **步骤 1：编写失败的测试**

在 `tests/config.test.ts` 追加（`ProfilesFile` 形状的构造数据用字面量）：

```ts
import { parseLoadoutConfig, resolveStartupProfile, type ProfilesFile } from "../extensions/index";

const file: ProfilesFile = {
  defaultProfile: "explore",
  dirPresets: { "proj-a": "explore", "proj-b": "modify" },
  profiles: {
    explore: { enabledTools: ["read", "grep"], enabledSkills: ["brainstorming"], updatedAt: "" },
    modify: { enabledTools: ["bash", "edit"], enabledSkills: [], updatedAt: "" },
  },
};

describe("resolveStartupProfile", () => {
  test("env preset wins", () => {
    expect(resolveStartupProfile("modify", "proj-a", file)).toEqual({
      name: "modify", tools: ["bash", "edit"], skills: [],
    });
  });

  test("blank env is ignored", () => {
    expect(resolveStartupProfile("  ", "proj-a", file)).toEqual({
      name: "explore", tools: ["read", "grep"], skills: ["brainstorming"],
    });
  });

  test("unknown env preset falls through to dirPresets", () => {
    expect(resolveStartupProfile("nope", "proj-b", file)).toEqual({
      name: "modify", tools: ["bash", "edit"], skills: [],
    });
  });

  test("dirPresets hit by basename", () => {
    expect(resolveStartupProfile(undefined, "proj-b", file)).toEqual({
      name: "modify", tools: ["bash", "edit"], skills: [],
    });
  });

  test("dirPresets miss and no env returns undefined", () => {
    expect(resolveStartupProfile(undefined, "other", file)).toBeUndefined();
  });

  test("dirPresets pointing to missing profile returns undefined", () => {
    const bad = { ...file, dirPresets: { "proj-a": "ghost" } };
    expect(resolveStartupProfile(undefined, "proj-a", bad)).toBeUndefined();
  });

  test("empty dirPresets file returns undefined", () => {
    expect(resolveStartupProfile(undefined, "proj-a", { profiles: {} })).toBeUndefined();
  });
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`cd /root/GuiJu/projects/pi-self && bun test tests/config.test.ts`
预期：FAIL——`resolveStartupProfile` 未定义（TS 编译错误或运行时 undefined）

- [ ] **步骤 3：实现数据层与纯函数**

`extensions/index.ts` 中：

1. `ProfilesFile` 类型加字段并**加 `export` 关键字**（测试要 import 该类型）：
```ts
export type ProfilesFile = {
  defaultProfile?: string;      // 默认预设名（可选）
  dirPresets?: Record<string, string>; // 目录名(basename) -> 预设名（可选）
  profiles: Record<string, Profile>;   // 用户预设名 -> 预设内容
};
```

2. `readProfilesFile()` 返回结构加 `dirPresets`（解析时只保留非空字符串值、跳过脏数据；`{}` 时省略该键保持输出稳定）：
```ts
    const dirPresets: Record<string, string> = {};
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.dirPresets &&
      typeof parsed.dirPresets === "object" &&
      !Array.isArray(parsed.dirPresets)
    ) {
      for (const [dir, name] of Object.entries(parsed.dirPresets)) {
        if (typeof name === "string" && name.trim() !== "") dirPresets[dir] = name;
      }
    }
    return {
      defaultProfile,
      ...(Object.keys(dirPresets).length > 0 ? { dirPresets } : {}),
      profiles,
    };
```
   （`defaultProfile` 变量已是现有代码中的值；ENOENT 分支仍返回 `{ profiles: {} }`。）

3. 新增导出纯函数（放在 `profileForName` 附近）：
```ts
/**
 * 启动预设解析：环境变量 > 目录名映射。仅查用户预设（file.profiles）；
 * 未命中或指向不存在的预设返回 undefined，由调用方走默认链并提示。
 */
export function resolveStartupProfile(
  envPreset: string | undefined,
  dirName: string,
  file: ProfilesFile,
): { name: string; tools: string[]; skills: string[] } | undefined {
  // 0. 环境变量（最高优先；空白视为未提供）
  const envName = envPreset?.trim();
  if (envName) {
    const profile = file.profiles[envName];
    if (profile) return { name: envName, tools: profile.enabledTools, skills: profile.enabledSkills };
  }
  // 1. 目录名映射（basename 精确匹配）
  const dirPreset = file.dirPresets?.[dirName];
  if (dirPreset) {
    const profile = file.profiles[dirPreset];
    if (profile) return { name: dirPreset, tools: profile.enabledTools, skills: profile.enabledSkills };
  }
  return undefined;
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`cd /root/GuiJu/projects/pi-self && bun test tests/config.test.ts`
预期：PASS（全部用例）

- [ ] **步骤 5：Commit**

```bash
cd /root/GuiJu/projects/pi-self
git add extensions/index.ts tests/config.test.ts
git commit -m "feat: resolve startup preset from env and dirPresets"
```

---

### 任务 3：`restoreFromGlobal` 接入解析链 + defaultProfile 应用修复

**文件：**
- 修改：`extensions/index.ts`
- 修改：`README.md`

- [ ] **步骤 1：修改 `restoreFromGlobal` 与调用点**

`extensions/index.ts` 中：

1. `node:path` import 增加 `basename`：
```ts
import { basename, join } from "node:path";
```

2. 在 `loadoutExtension` 顶部加常量（`GLOBAL_LOADOUT_PATH` 附近）：
```ts
// 启动预设环境变量名：PI_LOADOUT=<预设名>
const STARTUP_PRESET_ENV = "PI_LOADOUT";
```

3. 重写 `restoreFromGlobal`：
```ts
  // 会话启动时解析并应用预设：环境变量 > 目录名映射 > 默认链
  function restoreFromGlobal(ctx?: ExtensionContext) {
    const state = readGlobalLoadout();
    const file = readProfilesFile();
    const envPreset = process.env[STARTUP_PRESET_ENV];
    const dirName = basename(ctx?.cwd ?? process.cwd());

    // 0/1 级：环境变量 / 目录名映射（仅用户预设）
    const startup = resolveStartupProfile(envPreset, dirName, file);
    if (startup) {
      enabledTools = normalizeEnabledTools(startup.tools);
      enabledSkills = normalizeEnabledSkills(startup.skills);
      skillLoadoutExplicit = true;
      currentProfileName = startup.name;
      pi.setActiveTools([...enabledTools]);
      return;
    }

    // 命中但指向无效预设 → 提示（不阻断启动）
    if (ctx) {
      const envName = envPreset?.trim();
      if (envName && !file.profiles[envName]) {
        ctx.ui.notify(`Unknown loadout preset "${envName}" from ${STARTUP_PRESET_ENV}. Falling back.`, "warning");
      } else {
        const dirPreset = file.dirPresets?.[dirName];
        if (dirPreset && !file.profiles[dirPreset]) {
          ctx.ui.notify(`Unknown loadout preset "${dirPreset}" for directory "${dirName}". Falling back.`, "warning");
        }
      }
    }

    // 默认链：内置预设动态展开（自愈）——原逻辑保留
    if (state?.profileName && isLoadoutPresetName(state.profileName)) {
      enabledTools = presetTools(state.profileName);
      enabledSkills = presetSkills(state.profileName);
      skillLoadoutExplicit = true;
      currentProfileName = state.profileName;
      pi.setActiveTools([...enabledTools]);
      return;
    }
    // 无全局 loadout 时默认启用全部工具
    enabledTools = state ? normalizeEnabledTools(state.enabledTools) : new Set(allToolNames());
    skillLoadoutExplicit = !!state?.enabledSkills;
    enabledSkills = state?.enabledSkills ? normalizeEnabledSkills(state.enabledSkills) : new Set(allSkillNames());
    currentProfileName = state?.profileName;
    // 修复：未关联预设时 defaultProfile 有效 → 真正应用（原逻辑只关联名字）
    if (!currentProfileName) {
      const name = file.defaultProfile;
      const profile = name ? file.profiles[name] : undefined;
      if (profile) {
        enabledTools = normalizeEnabledTools(profile.enabledTools);
        enabledSkills = normalizeEnabledSkills(profile.enabledSkills);
        skillLoadoutExplicit = true;
        currentProfileName = name;
      }
    }
    pi.setActiveTools([...enabledTools]);
  }
```

4. 两个调用点传 ctx：
```ts
  pi.on("session_start", async (_event, ctx) => {
    restoreFromGlobal(ctx);
    updateStatus(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => {
    restoreFromGlobal(ctx);
    updateStatus(ctx);
  });
```

- [ ] **步骤 2：确认现有测试仍全过**

运行：`cd /root/GuiJu/projects/pi-self && bun test`
预期：PASS（`resolveStartupProfile` 用例 + 既有用例；`restoreFromGlobal` 依赖 pi API 不单测）

- [ ] **步骤 3：README 新增启动预设解析链文档**

`README.md` 新增章节（放在 loadout-config.json 覆盖段落之后、合适位置）：

```markdown
## 启动预设

启动时按以下优先级自动应用预设（无需手动 `/loadout use`）：

1. 环境变量 `PI_LOADOUT=<预设名>` —— 临时指定，最高优先
2. `~/.pi/agent/loadout-profiles.json` 的 `dirPresets`（目录名 → 预设名）—— 按当前工作目录 basename 匹配
3. `loadout-profiles.json` 的 `defaultProfile` —— 兜底默认
4. `~/.pi/agent/loadout.json` 保存的状态 / 全部启用

示例：同一项目分"探索模式"（只读）与"修改模式"（全工具）：

```jsonc
// ~/.pi/agent/loadout-profiles.json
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

```bash
PI_LOADOUT=modify pi   # 本次启动用修改模式
pi                     # 无环境变量：按目录名 / 默认预设
```
```

（注意代码块嵌套：外层用 ```` ```markdown ````，内部示例用 ```` ```jsonc ```` 与 ```` ```bash ````。）

- [ ] **步骤 4：Commit**

```bash
cd /root/GuiJu/projects/pi-self
git add extensions/index.ts README.md
git commit -m "feat: apply startup preset chain in session restore"
```

---

## 验证清单（全部任务完成后）

- [ ] `cd /root/GuiJu/projects/pi-self && bun test` 全过
- [ ] `grep -n "safeStringify\|formatContextFilename\|resolveExportDir\|lastLlmPayload\|subcommand === \"export\"" extensions/index.ts tests/` 无输出
- [ ] `grep -n "export" extensions/index.ts` 仅剩 `export function` / `export default` / `export type` 关键字
- [ ] README 无 export 功能段落，含启动预设解析链文档
- [ ] 手动（可选）：临时给 `~/.pi/agent/loadout-profiles.json` 配 `dirPresets` 后启动 pi，状态栏显示对应预设名
