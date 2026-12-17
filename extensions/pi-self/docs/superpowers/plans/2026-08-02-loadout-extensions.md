# pi-loadout 扩展修改实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 基于 pi-loadout 0.0.35 扩展：(1) 彻底移除变更日志；(2) 修复 read 禁用时技能块丢失（无块则注入）；(3) 去掉分支持久化。

**架构：** 单文件扩展 `extensions/index.ts`。把技能过滤逻辑提取为纯函数 `filterSkillPrompt`/`injectSkillsBlock` 并导出，用 bun 内置测试（零依赖）覆盖分支矩阵。事件处理器保持薄壳。日志与分支持久化相关函数/常量/监听器整块删除。

**技术栈：** TypeScript、bun（运行时 + `bun test`）、@earendil-works/pi-coding-agent SDK。

**规格：** `docs/superpowers/specs/2026-08-02-loadout-extensions-design.md`

---

## 文件结构

- 修改：`extensions/index.ts` —— 纯函数提取与导出、`before_agent_start` 重构、日志/分支持久化删除（此文件是全部实现所在）
- 创建：`tests/filter-skill-prompt.test.ts` —— bun test，覆盖技能块分支矩阵
- 修改：`package.json` —— 版本 0.0.35 → 0.1.0
- 修改：`README.md` —— 删除日志与分支持久化描述
- 修改：`.gitignore` —— 追加 `package-lock.json`（dev 环境产物，不提交）

---

### 任务 0：环境准备

**文件：**
- 修改：`.gitignore`

- [ ] **步骤 1：忽略 package-lock.json**

```bash
cd /root/pi-loadout-dev
echo "package-lock.json" >> .gitignore
```

- [ ] **步骤 2：确认依赖可用**

运行：`ls node_modules/@earendil-works/` 与 `bun --version`
预期：`pi-coding-agent`、`pi-tui` 目录存在；bun 输出版本号（无报错）

- [ ] **步骤 3：Commit**

```bash
git add .gitignore && git commit -m "chore: ignore package-lock.json"
```

---

### 任务 1：提取纯函数（TDD）

**文件：**
- 创建：`tests/filter-skill-prompt.test.ts`
- 修改：`extensions/index.ts`（提取 `filterSkillPrompt`、`injectSkillsBlock`；正则提升为模块级 `SKILL_BLOCK_PATTERN`；两处函数加 `export`）

- [ ] **步骤 1：编写失败的测试**

创建 `tests/filter-skill-prompt.test.ts`：

```ts
import { describe, expect, test } from "bun:test";
import {
	filterSkillPrompt,
} from "../extensions/index";

function skill(name: string) {
	return {
		name,
		description: `desc for ${name}`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: { source: "local", scope: "user", baseDir: `/skills/${name}` },
	};
}

const ALL = [skill("alpha"), skill("beta"), skill("gamma")];

function promptWithStandardBlock(skillNames: string[]): string {
	const block = skillNames
		.map((n) => `  <skill>\n    <name>${n}</name>\n    <description>desc for ${n}</description>\n    <location>/skills/${n}/SKILL.md</location>\n  </skill>`)
		.join("\n");
	return [
		"You are an expert coding assistant.",
		"",
		"The following skills provide specialized instructions for specific tasks.",
		"Use the read tool to load a skill's file when the task matches its description.",
		"",
		"<available_skills>",
		block,
		"</available_skills>",
		"",
		"Current working directory: /root",
	].join("\n");
}

function promptWithoutBlock(): string {
	return [
		"You are an expert coding assistant.",
		"",
		"Current working directory: /root",
	].join("\n");
}

describe("filterSkillPrompt", () => {
	test("block exists + partial enable: replaces with filtered skills only", () => {
		const prompt = promptWithStandardBlock(["alpha", "beta", "gamma"]);
		const result = filterSkillPrompt(prompt, ALL, new Set(["alpha", "beta"]));
		expect(result).toBeDefined();
		expect(result).toContain("<name>alpha</name>");
		expect(result).toContain("<name>beta</name>");
		expect(result).not.toContain("<name>gamma</name>");
		expect(result).toContain("</available_skills>");
	});

	test("block exists + all enabled: returns undefined (no intervention)", () => {
		const prompt = promptWithStandardBlock(["alpha", "beta", "gamma"]);
		const result = filterSkillPrompt(prompt, ALL, new Set(["alpha", "beta", "gamma"]));
		expect(result).toBeUndefined();
	});

	test("no block (read disabled) + partial enable: injects block before CWD anchor", () => {
		const result = filterSkillPrompt(promptWithoutBlock(), ALL, new Set(["alpha"]));
		expect(result).toBeDefined();
		const cwdIndex = result!.indexOf("Current working directory: /root");
		const blockIndex = result!.indexOf("<available_skills>");
		expect(blockIndex).toBeGreaterThan(-1);
		expect(blockIndex).toBeLessThan(cwdIndex);
		expect(result).toContain("<name>alpha</name>");
		expect(result).not.toContain("<name>beta</name>");
	});

	test("no block + no CWD anchor (custom prompt): appends to end", () => {
		const prompt = "custom prompt without cwd line";
		const result = filterSkillPrompt(prompt, ALL, new Set(["alpha", "beta", "gamma"]));
		expect(result).toBeDefined();
		expect(result!.startsWith(prompt)).toBe(true);
		expect(result!.endsWith("</available_skills>")).toBe(true);
	});

	test("empty skills list: returns undefined", () => {
		expect(filterSkillPrompt(promptWithoutBlock(), [], new Set())).toBeUndefined();
		expect(filterSkillPrompt(promptWithStandardBlock(["alpha"]), [], new Set())).toBeUndefined();
	});

	test("all skills disabled + no block: returns undefined", () => {
		expect(filterSkillPrompt(promptWithoutBlock(), ALL, new Set())).toBeUndefined();
	});
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`cd /root/pi-loadout-dev && bun test tests/filter-skill-prompt.test.ts`
预期：FAIL，报错 "module ... does not export filterSkillPrompt"

- [ ] **步骤 3：编写最少实现代码**

在 `extensions/index.ts` 中：

把现有 `replaceSkillsBlock` 上方的正则提升为模块级并复用。当前代码（约 700-710 行区域）：

```ts
function replaceSkillsBlock(systemPrompt: string, nextSkills: Skill[]): string {
    const skillBlockPattern = /\n?The following skills provide specialized instructions for specific tasks\.[\s\S]*?<\/available_skills>/;
    const nextBlock = formatSkillsForPrompt(nextSkills);
    if (skillBlockPattern.test(systemPrompt)) return systemPrompt.replace(skillBlockPattern, nextBlock ? `\n${nextBlock}` : "");
    return systemPrompt;
}
```

改为：

```ts
const SKILL_BLOCK_PATTERN = /\n?The following skills provide specialized instructions for specific tasks\.[\s\S]*?<\/available_skills>/;

export function replaceSkillsBlock(systemPrompt: string, nextSkills: Skill[]): string {
    const nextBlock = formatSkillsForPrompt(nextSkills);
    if (SKILL_BLOCK_PATTERN.test(systemPrompt)) return systemPrompt.replace(SKILL_BLOCK_PATTERN, nextBlock ? `\n${nextBlock}` : "");
    return systemPrompt;
}

/** Insert a skills block at Pi's native position (before the CWD line), appending if the anchor is absent. */
export function injectSkillsBlock(systemPrompt: string, block: string): string {
    const anchor = "Current working directory:";
    const index = systemPrompt.lastIndexOf(anchor);
    if (index === -1) return `${systemPrompt}\n${block}`;
    return `${systemPrompt.slice(0, index)}${block}\n${systemPrompt.slice(index)}`;
}

/**
 * Apply loadout skill filtering to a system prompt.
 * Returns the new prompt, or undefined when no change is needed.
 */
export function filterSkillPrompt(
    systemPrompt: string,
    skills: Skill[],
    enabledNames: Set<string>,
): string | undefined {
    const availableNames = new Set(skills.map((skill) => skill.name));
    const normalized = new Set([...enabledNames].filter((name) => availableNames.has(name)));
    const filteredSkills = skills.filter((skill) => normalized.has(skill.name));

    if (SKILL_BLOCK_PATTERN.test(systemPrompt)) {
        if (filteredSkills.length === skills.length) return undefined;
        return replaceSkillsBlock(systemPrompt, filteredSkills);
    }
    const block = formatSkillsForPrompt(filteredSkills);
    if (!block) return undefined;
    return injectSkillsBlock(systemPrompt, block);
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`cd /root/pi-loadout-dev && bun test tests/filter-skill-prompt.test.ts`
预期：PASS（6 个用例全过）

- [ ] **步骤 5：Commit**

```bash
git add extensions/index.ts tests/filter-skill-prompt.test.ts
git commit -m "feat: extract filterSkillPrompt pure functions with tests"
```

---

### 任务 2：重构 before_agent_start 接入纯函数

**文件：**
- 修改：`extensions/index.ts`（`before_agent_start` 处理器）

- [ ] **步骤 1：替换事件处理器**

当前代码：

```ts
pi.on("before_agent_start", async (event) => {
    const skills = event.systemPromptOptions.skills ?? [];
    if (skills.length === 0) return;

    if (!skillLoadoutExplicit) return;

    const availableNames = new Set(skills.map((skill) => skill.name));
    const normalized = new Set([...enabledSkills].filter((name) => availableNames.has(name)));
    const filteredSkills = skills.filter((skill) => normalized.has(skill.name));
    if (filteredSkills.length === skills.length) return;

    return { systemPrompt: replaceSkillsBlock(event.systemPrompt, filteredSkills) };
});
```

替换为：

```ts
pi.on("before_agent_start", async (event) => {
    const skills = event.systemPromptOptions.skills ?? [];
    if (skills.length === 0) return;

    if (!skillLoadoutExplicit) return;

    const result = filterSkillPrompt(event.systemPrompt, skills, enabledSkills);
    if (result === undefined) return;
    return { systemPrompt: result };
});
```

- [ ] **步骤 2：运行测试回归**

运行：`cd /root/pi-loadout-dev && bun test`
预期：PASS（全部用例）

- [ ] **步骤 3：Commit**

```bash
git add extensions/index.ts && git commit -m "feat: wire before_agent_start to filterSkillPrompt"
```

---

### 任务 3：彻底移除变更日志

**文件：**
- 修改：`extensions/index.ts`

- [ ] **步骤 1：删除日志相关代码**

删除以下项（按文件出现顺序）：

1. 第 19 行附近常量 `const LOG_CUSTOM_TYPE = "pi-loadout:loadout changed";`
2. 类型 `type LoadoutLogDetails = { ... };`（`LoadoutDiff` 之后的整块，含 `commandSource` 字段）
3. 函数 `formatInlineDiff(added, removed)`（`computeDiff` 之后）
4. 函数 `formatLoadoutLog(diff)`（`formatInlineDiff` 之后）
5. 函数 `logAppliedLoadout(diff, commandSource)`（`formatLoadoutLog` 之后）
6. 函数 `isLoadoutLogItem(item)` 与 `filterLoadoutLogItemsInPlace(items)`（`logAppliedLoadout` 之后）
7. `commitLoadout` 签名中删除 `commandSource: string` 参数，函数体删除 `if (hasDiff(diff)) logAppliedLoadout(diff, commandSource);` 一行
8. 事件监听器 `pi.on("session_before_compact", ...)`、`pi.on("session_before_tree", ...)`、`pi.on("context", ...)`（三个整块）
9. 更新 `commitLoadout` 的全部调用点，删除 `commandSource` 实参：
   - `applyPreset`：`commitLoadout(previousTools, previousSkills, targetTools, targetSkills, ctx, commandSource, name)` → 去掉 `commandSource`；同时该函数签名中 `commandSource: string` 参数一并删除，调用处 `applyPreset("full", ctx, ...)`/`applyPreset("minimal", ctx, ...)` 同步改（两处：`/loadout reset/full` 分支与 `/loadout minimal` 分支）
   - `applyDefaultLoadout`：签名删 `commandSource`；内部调用 `commitLoadout(previousTools, previousSkills, targetTools, targetSkills, ctx, state.profileName ?? null)`；调用处 `/loadout default` 分支改 `applyDefaultLoadout(ctx)`
   - `applyNamedLoadout`：签名删 `commandSource`；`commitLoadout(previousTools, previousSkills, targetTools, targetSkills, ctx, name)`；调用处 `/loadout use` 与 `/loadout preset` 分支改 `applyNamedLoadout(name, ctx)`
   - picker 收尾：`commitLoadout(initialEnabledTools, initialEnabledSkills, result?.enabledTools ?? draftEnabledTools, result?.enabledSkills ?? draftEnabledSkills, ctx, "/loadout")` → 去掉末尾 `"/loadout"`

- [ ] **步骤 2：运行测试回归**

运行：`cd /root/pi-loadout-dev && bun test`
预期：PASS

- [ ] **步骤 3：静态检查无残留**

运行：`cd /root/pi-loadout-dev && grep -n "loadout changed\|sendMessage\|LoadoutLog\|session_before" extensions/index.ts`
预期：无输出

- [ ] **步骤 4：Commit**

```bash
git add extensions/index.ts && git commit -m "feat: remove loadout change session log"
```

---

### 任务 4：去掉分支持久化

**文件：**
- 修改：`extensions/index.ts`

- [ ] **步骤 1：删除与修改持久化代码**

删除：

1. 第 18 行常量 `const STATE_CUSTOM_TYPE = "pi-loadout:selection";`
2. 函数 `persistEnabled()`（调用 `pi.appendEntry`）
3. 函数 `readBranchLoadout(ctx)`（遍历 `ctx.sessionManager.getBranch()`）
4. `commitLoadout` 内 `persistEnabled();` 一行
5. `saveUserProfile` 内 `persistEnabled();` 一行
6. `deleteUserProfile` 内 `persistEnabled();` 一行

修改：

1. `restoreFromBranch` 函数（当前 `const state = readBranchLoadout(ctx) ?? readGlobalLoadout();`）改为：

```ts
function restoreFromGlobal() {
    const state = readGlobalLoadout();
    // Built-in presets are dynamic: re-expand them against the currently available
    // tools/skills instead of replaying a frozen list, so they self-heal when the
    // installed tool/skill set changes between sessions.
    if (state?.profileName && isLoadoutPresetName(state.profileName)) {
        enabledTools = presetTools(state.profileName);
        enabledSkills = presetSkills(state.profileName);
        skillLoadoutExplicit = true;
        currentProfileName = state.profileName;
        pi.setActiveTools([...enabledTools]);
        return;
    }
    enabledTools = state ? normalizeEnabledTools(state.enabledTools) : new Set(allToolNames());
    skillLoadoutExplicit = !!state?.enabledSkills;
    enabledSkills = state?.enabledSkills ? normalizeEnabledSkills(state.enabledSkills) : new Set(allSkillNames());
    currentProfileName = state?.profileName;
    if (!currentProfileName) {
        const file = readProfilesFile();
        if (file.defaultProfile && file.profiles[file.defaultProfile]) {
            currentProfileName = file.defaultProfile;
        }
    }
    pi.setActiveTools([...enabledTools]);
}
```

2. 两处调用点（`session_start` 与 `session_tree` 处理器内）`restoreFromBranch(ctx);` → `restoreFromGlobal();`

- [ ] **步骤 2：运行测试回归**

运行：`cd /root/pi-loadout-dev && bun test`
预期：PASS

- [ ] **步骤 3：静态检查无残留**

运行：`cd /root/pi-loadout-dev && grep -n "pi-loadout:selection\|appendEntry\|getBranch\|restoreFromBranch\|persistEnabled" extensions/index.ts`
预期：无输出

- [ ] **步骤 4：Commit**

```bash
git add extensions/index.ts && git commit -m "feat: drop session branch persistence"
```

---

### 任务 5：版本号与 README 同步

**文件：**
- 修改：`package.json`
- 修改：`README.md`

- [ ] **步骤 1：版本号更新**

`package.json` 中 `"version": "0.0.35"` → `"version": "0.1.0"`

- [ ] **步骤 2：README 删除日志与分支持久化描述**

按行号（当前文件）修改：

1. 第 5 行：删 `, the session branch is updated on close` → 改为 "Toggles apply live as you change them, and you can save the current selection as a global default for future sessions."
2. 第 42 行（Esc 说明）：`(live changes are kept and persisted to the session branch)` → `(live changes are kept for the current session)`
3. 第 49 行：删 `Saved selection persists in the current session branch and is restored when you resume.` 整句（保留 "without uninstalling the package that provides them." 后接下一段）
4. 第 54 行：`which seeds new sessions until you override it per-branch` → `which seeds new sessions as the baseline`
5. 第 59 行 "Branch-persisted on close" 整条 bullet 删除
6. 第 62 行：`New sessions without their own branch entry read this file.` → `New sessions read this file as their baseline.`
7. 第 64 行 "Session log entries" 整条 bullet 删除
8. 第 78 行 Caveat "Mid-session changes are silent to the model." 整条删除（其内容全部围绕 log entries）

- [ ] **步骤 3：Commit**

```bash
git add package.json README.md && git commit -m "chore: bump 0.1.0, sync README with log/branch removal"
```

---

### 任务 6：集成验证（手动，需用户环境）

**文件：**
- 修改：`~/.pi/agent/settings.json`（注册本地扩展，需用户确认现有 loadout 加载方式后再执行）

- [ ] **步骤 1：确认现有 loadout 注册方式**

询问用户：settings.json `packages` 中未见 `pi-loadout`，但 `~/.pi/agent/npm/node_modules/pi-loadout/` 存在 0.0.35。确认它是如何被加载的（手动 `pi install npm:pi-loadout` 但随后从 settings 移除？还是通过其他机制）。

- [ ] **步骤 2：注册本地副本**

将本地路径加入 packages（候选，以确认结果为准）：

```json
"packages": [..., "/root/pi-loadout-dev"]
```

或 `cd /root/pi-loadout-dev && pi install -l /root/pi-loadout-dev`（项目级）。重启 pi。

- [ ] **步骤 3：功能验证**

1. `/loadout` 打开 picker，禁用 `read` 工具，关闭 picker
2. 开始一轮 agent 调用，检查系统提示词（`/context` 或 prompt 视图）：`<available_skills>` 块存在且只含启用技能
3. 切换会话树 / resume：确认无 `pi-loadout:loadout changed` 日志条目、无旧选择恢复（回退全局默认或全启用）
4. `/loadout status` 正常显示计数

- [ ] **步骤 4：最终 commit（如需）**

```bash
git add -A && git commit -m "chore: integration verified"
```

---

## 自检

**规格覆盖度：**
- 第1节（变更日志移除）→ 任务 3 ✅
- 第2节（技能注入修复）→ 任务 1 + 2 ✅（验证矩阵 6 用例全覆盖：块存在+部分/全启用、无块+部分/全启用、空列表、全禁用）
- 第3节（分支持久化移除）→ 任务 4 ✅
- 第4节（部署验证）→ 任务 0、5、6 ✅

**占位符扫描：** 无 TODO/待定；每个步骤含完整代码或精确删除清单。

**类型一致性：** `filterSkillPrompt(systemPrompt, skills, enabledNames)` 签名在任务 1 定义、任务 2 使用一致；`injectSkillsBlock` 返回 `string`，`filterSkillPrompt` 返回 `string | undefined`；`restoreFromGlobal()` 无参数，调用点同步。
