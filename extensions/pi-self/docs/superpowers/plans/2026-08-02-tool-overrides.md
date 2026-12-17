# 工具定义覆盖（tool definition overrides）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 为 pi-loadout 增加工具覆盖功能：用户在 `~/.pi/agent/loadout-config.json` 的 `overrides.tools.<工具名>` 提供完整工具定义 JSON（description / parameters / strict 键可选），整体替换 LLM 看到的工具定义——汉化描述、删参数即 ban。TUI 选择器中覆盖工具显示覆盖描述并带「已覆盖」标记。

**架构：** 新增 `extensions/overrides.ts` 三个纯函数：`overrideToolSnippets`（系统提示词 Available tools 段内单行替换）、`overrideToolDefinitionsInPayload`（递归改写 provider payload，适配 anthropic/openai/gemini 形状）、`resolveDescription`（TUI 显示）。`extensions/index.ts` 扩展 `parseLoadoutConfig` 解析 overrides；`before_agent_start` 链式应用 snippet 覆盖；现有 `before_provider_request` 处理器改造为先覆盖后捕获；`buildToolItems` 显示覆盖描述 + 「已覆盖」标记。

**技术栈：** TypeScript、bun:test、`@earendil-works/pi-coding-agent` ExtensionAPI（`before_agent_start`、`before_provider_request`）。

**规格：** `docs/superpowers/specs/2026-08-02-description-overrides-design.md`

---

## 文件结构

- 创建：`extensions/overrides.ts` — `ToolOverride` 类型 + 三个纯函数（无依赖导入）
- 修改：`extensions/index.ts` — 导入 overrides；`LoadoutConfig`/`parseLoadoutConfig` 扩展；`before_agent_start` 链式；`before_provider_request` 合并（先覆盖后捕获）；`buildToolItems` 显示
- 创建：`tests/overrides.test.ts` — 纯函数单测（bun:test，与 `tests/filter-skill-prompt.test.ts` 同风格）
- 修改：`README.md` — 「工具定义覆盖」小节

测试命令：`bun test tests/overrides.test.ts`；全量回归：`bun test`（项目无 npm scripts，直接 bun test）

---

### 任务 1：parseLoadoutConfig 扩展 overrides 解析（index.ts）

**文件：**
- 修改：`extensions/index.ts:156`（LoadoutConfig 类型）、`extensions/index.ts:200`（parseLoadoutConfig）
- 创建：`tests/overrides.test.ts`

- [ ] **步骤 1：编写失败的测试**

创建 `tests/overrides.test.ts`（先只含 parseLoadoutConfig 用例，后续任务追加）：

```ts
import { describe, expect, test } from "bun:test";
import { parseLoadoutConfig } from "../extensions/index";

describe("parseLoadoutConfig overrides", () => {
	test("parses valid tool overrides", () => {
		expect(
			parseLoadoutConfig(
				'{"version":1,"overrides":{"tools":{"bash":{"description":"d","parameters":{"type":"object"},"strict":false}}}}',
			),
		).toEqual({
			version: 1,
			overrides: {
				tools: {
					bash: { description: "d", parameters: { type: "object" }, strict: false },
				},
			},
		});
	});

	test("drops non-string description", () => {
		expect(
			parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":123,"strict":false}}}}'),
		).toEqual({ overrides: { tools: { bash: { strict: false } } } });
	});

	test("drops non-object parameters", () => {
		expect(
			parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":"d","parameters":"nope"}}}}'),
		).toEqual({ overrides: { tools: { bash: { description: "d" } } } });
	});

	test("drops non-boolean strict", () => {
		expect(
			parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":"d","strict":"yes"}}}}'),
		).toEqual({ overrides: { tools: { bash: { description: "d" } } } });
	});

	test("drops tool entries with no valid keys", () => {
		expect(parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":1}}}}')).toEqual({});
	});

	test("returns empty on invalid json", () => {
		expect(parseLoadoutConfig("not json")).toEqual({});
	});

	test("still ignores unknown namespaces", () => {
		expect(parseLoadoutConfig('{"overrides":{"x":1},"prompt":{"y":2}}')).toEqual({});
	});
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test tests/overrides.test.ts`
预期：FAIL（parseLoadoutConfig 目前忽略 overrides，返回 `{}`）

- [ ] **步骤 3：实现——创建 `extensions/overrides.ts`（仅类型）**

创建 `extensions/overrides.ts`（任务 2 将追加函数）：

```ts
// 工具覆盖：配置里为工具提供的完整定义 JSON（键可选，只替换提供的键，其余保持原值）

export type ToolOverride = {
  description?: string; // 替换工具描述（驱动提示词 snippet 与 TUI 显示）
  parameters?: unknown; // 整体替换参数 JSON schema（删参数 = ban）
  strict?: boolean; // 替换 strict（仅 openai 形状有该键）
};
```

`extensions/index.ts` 顶部新增导入（与其他 import 放一起）：

```ts
import type { ToolOverride } from "./overrides";
```

`extensions/index.ts:154-158` 原类型与注释替换为：

```ts
// LoadoutConfig —— 扩展配置文件（loadout-config.json）结构。version 保留给未来 schema 迁移；
// overrides.tools 为工具定义覆盖（description/parameters/strict 键可选，整体替换工具定义）
export type LoadoutConfig = {
  version?: number;
  export?: { dir?: string };
  overrides?: { tools?: Record<string, ToolOverride> };
};
```

`extensions/index.ts:200` 的 parseLoadoutConfig 函数体整体替换为：

```ts
export function parseLoadoutConfig(raw: string): LoadoutConfig {
  try {
    const parsed = JSON.parse(raw) as Partial<LoadoutConfig>;
    if (!parsed || typeof parsed !== "object") return {};
    const version = typeof parsed.version === "number" ? parsed.version : undefined;
    const dir =
      parsed.export && typeof parsed.export === "object" && typeof parsed.export.dir === "string"
        ? parsed.export.dir
        : undefined;
    // overrides.tools.<name>：description 只保留字符串，parameters 只保留对象，strict 只保留布尔
    let tools: Record<string, ToolOverride> | undefined;
    const rawOverrides = parsed.overrides;
    if (
      rawOverrides &&
      typeof rawOverrides === "object" &&
      rawOverrides.tools &&
      typeof rawOverrides.tools === "object" &&
      !Array.isArray(rawOverrides.tools)
    ) {
      const parsedTools: Record<string, ToolOverride> = {};
      for (const [name, value] of Object.entries(rawOverrides.tools)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const v = value as Partial<ToolOverride>;
        const override: ToolOverride = {};
        if (typeof v.description === "string" && v.description !== "") override.description = v.description;
        if (v.parameters && typeof v.parameters === "object" && !Array.isArray(v.parameters))
          override.parameters = v.parameters;
        if (typeof v.strict === "boolean") override.strict = v.strict;
        if (Object.keys(override).length > 0) parsedTools[name] = override;
      }
      if (Object.keys(parsedTools).length > 0) tools = parsedTools;
    }
    const result: LoadoutConfig = {};
    if (version !== undefined) result.version = version;
    if (dir !== undefined) result.export = { dir };
    if (tools) result.overrides = { tools };
    return result;
  } catch {
    return {};
  }
}
```

注意：`tools` 集合为空的 `overrides` 结构不写入结果（避免 `{overrides:{tools:{}}}` 噪音）。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test tests/overrides.test.ts`
预期：PASS（6 个新用例）。同时运行 `bun test tests/context-export.test.ts`，确认原 parseLoadoutConfig 用例仍通过（"ignores unknown namespaces" 用 `{"overrides":{"x":1}}`——`x` 不是 tools，仍返回 `{}`）

- [ ] **步骤 5：Commit**

```bash
git add extensions/index.ts tests/overrides.test.ts
git commit -m "feat: parse tool overrides in loadout config"
```

---

### 任务 2：overrideToolSnippets（系统提示词段内替换）

**文件：**
- 创建：`extensions/overrides.ts`
- 修改：`tests/overrides.test.ts`（追加用例）

- [ ] **步骤 1：编写失败的测试**

`tests/overrides.test.ts` 追加（文件顶部 import 增加 `overrideToolSnippets` 与 `ToolOverride` 类型）：

```ts
import { overrideToolSnippets, type ToolOverride } from "../extensions/overrides";

function promptWithTools(snippetLines: string[], withGuidelines = true): string {
	const lines = [
		"You are an expert coding assistant.",
		"",
		"Available tools:",
		...snippetLines,
		"In addition to the tools above, you may have access to other custom tools depending on the project.",
		"",
	];
	if (withGuidelines) lines.push("Guidelines:", "- Use tools carefully.", "- read: something that starts with a tool name");
	return lines.join("\n");
}

const BASH_OVERRIDE: ToolOverride = { description: "在 shell 中执行命令。" };

describe("overrideToolSnippets", () => {
	test("replaces snippet line within Available tools section", () => {
		const prompt = promptWithTools(["- bash: Execute bash commands (ls, grep, find, etc.)", "- ls: List directory contents"]);
		const result = overrideToolSnippets(prompt, { bash: BASH_OVERRIDE });
		expect(result).toBe(promptWithTools(["- bash: 在 shell 中执行命令。", "- ls: List directory contents"]));
	});

	test("collapses multi-line description to single line", () => {
		const prompt = promptWithTools(["- bash: old snippet"]);
		const result = overrideToolSnippets(prompt, { bash: { description: "第一行\n第二行  连续空格" } });
		expect(result).toContain("- bash: 第一行 第二行 连续空格");
	});

	test("does not touch Guidelines bullets that look like tool lines", () => {
		const prompt = promptWithTools(["- bash: old snippet"], true);
		const result = overrideToolSnippets(prompt, { bash: BASH_OVERRIDE });
		expect(result).toContain("- read: something that starts with a tool name");
		expect(result).toContain("- bash: 在 shell 中执行命令。");
	});

	test("escapes special characters in tool names", () => {
		const prompt = promptWithTools(["- web_search$: old snippet"]);
		const result = overrideToolSnippets(prompt, { "web_search$": BASH_OVERRIDE });
		expect(result).toContain("- web_search$: 在 shell 中执行命令。");
	});

	test("returns undefined when tool not in prompt", () => {
		const prompt = promptWithTools(["- ls: List directory contents"]);
		expect(overrideToolSnippets(prompt, { bash: BASH_OVERRIDE })).toBeUndefined();
	});

	test("returns undefined when override has no description", () => {
		const prompt = promptWithTools(["- bash: old snippet"]);
		expect(overrideToolSnippets(prompt, { bash: { parameters: { type: "object" } } })).toBeUndefined();
	});

	test("returns undefined when no Available tools section", () => {
		expect(overrideToolSnippets("no tools here", { bash: BASH_OVERRIDE })).toBeUndefined();
	});
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test tests/overrides.test.ts`
预期：FAIL（overrideToolSnippets 未定义，import 报错）

- [ ] **步骤 3：实现——扩展 `extensions/overrides.ts`（追加常量与函数）**

任务 1 已创建 `extensions/overrides.ts`（含 ToolOverride 类型）。保留类型，在其后追加：

```ts
const TOOLS_HEADER = "Available tools:";

/**
 * 工具 snippet 行替换：`Available tools:` 段内 `- name: xxx` → `- name: 覆盖描述(压单行)`。
 * 仅替换段内行（头 `Available tools:` 行之后、首个非 `- ` 非空行之前），避免误中
 * Guidelines 等后续 `- ` 子弹行；仅 description 被覆盖的工具才改；无变更返回 undefined。
 */
export function overrideToolSnippets(
  systemPrompt: string,
  overrides: Record<string, ToolOverride>,
): string | undefined {
  const lines = systemPrompt.split("\n");
  let headerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(TOOLS_HEADER)) {
      headerLine = i;
      break;
    }
  }
  if (headerLine === -1) return undefined;

  let changed = false;
  for (let i = headerLine + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("- ")) {
      if (line.trim() !== "") break; // 离开工具段（遇到非空非 `- ` 行，即页脚/下节）
      continue;
    }
    const rest = line.slice(2);
    const colon = rest.indexOf(":");
    if (colon === -1) continue;
    const name = rest.slice(0, colon).trim();
    const override = overrides[name];
    if (override && typeof override.description === "string" && override.description !== "") {
      const singleLine = override.description.replace(/\s+/g, " ").trim();
      if (line !== `- ${name}: ${singleLine}`) {
        lines[i] = `- ${name}: ${singleLine}`;
        changed = true;
      }
    }
  }
  return changed ? lines.join("\n") : undefined;
}

/**
 * payload 递归改写：遍历对象/数组，遇含 name 且名字命中覆盖的工具对象 → 应用提供的键：
 * description 直接替换；strict 仅当对象已有该键时替换（anthropic/gemini 无 strict 则忽略）；
 * parameters 整体替换（anthropic 形状映射为 input_schema，其余为 parameters）。
 * 未提供的键保持原值；循环引用安全；无变更返回 undefined。
 */
export function overrideToolDefinitionsInPayload(
  payload: unknown,
  overrides: Record<string, ToolOverride>,
): unknown | undefined {
  let changed = false;
  const seen = new WeakSet<object>();

  function applyOverride(obj: Record<string, unknown>, override: ToolOverride): void {
    if (override.description !== undefined) {
      obj.description = override.description;
      changed = true;
    }
    if (override.strict !== undefined && "strict" in obj) {
      obj.strict = override.strict;
      changed = true;
    }
    if (override.parameters !== undefined) {
      if ("input_schema" in obj) obj.input_schema = override.parameters;
      else obj.parameters = override.parameters;
      changed = true;
    }
  }

  function walk(node: unknown): void {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.name === "string" && Object.hasOwn(overrides, obj.name)) {
      applyOverride(obj, overrides[obj.name]);
    }
    for (const key of Object.keys(obj)) walk(obj[key]);
  }

  walk(payload);
  return changed ? payload : undefined;
}

/**
 * 描述解析：命中且有非空 description 返回覆盖值，否则返回原始描述（TUI 行显示用）。
 */
export function resolveDescription(
  name: string,
  original: string,
  overrides: Record<string, ToolOverride> | undefined,
): string {
  const override = overrides?.[name];
  if (override && typeof override.description === "string" && override.description !== "") {
    return override.description;
  }
  return original;
}
```

注意：步骤 3 已包含 `overrideToolDefinitionsInPayload` 与 `resolveDescription`（任务 3、4 复用），此时一并创建但暂不为其写测试。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test tests/overrides.test.ts`
预期：PASS（任务 1 的 6 个用例 + 任务 2 的 7 个用例）

- [ ] **步骤 5：Commit**

```bash
git add extensions/overrides.ts tests/overrides.test.ts
git commit -m "feat: override tool snippets in system prompt"
```

---

### 任务 3：overrideToolDefinitionsInPayload（payload 整体替换）

**文件：**
- 修改：`tests/overrides.test.ts`（追加用例；实现已在任务 2 步骤 3 创建）

- [ ] **步骤 1：编写失败的测试**

`tests/overrides.test.ts` 追加（import 增加 `overrideToolDefinitionsInPayload`）：

```ts
const OPENAI_TOOLS = [
	{
		type: "function",
		function: {
			name: "bash",
			description: "Execute a bash command in the current working directory.",
			parameters: {
				type: "object",
				required: ["command"],
				properties: { command: { type: "string", description: "Bash command to execute" }, timeout: { type: "number", description: "Timeout in seconds" } },
			},
			strict: false,
		},
	},
	{ type: "function", function: { name: "ls", description: "List directory contents", parameters: { type: "object", properties: {} }, strict: false } },
];

const ANTHROPIC_TOOLS = [
	{ name: "bash", description: "Execute a bash command.", input_schema: { type: "object", properties: { command: { type: "string" } } } },
];

const GEMINI_TOOLS = [{ functionDeclarations: [{ name: "bash", description: "Execute a bash command.", parameters: { type: "object", properties: {} } }] }];

type OpenAITools = { tools: Array<{ function: Record<string, unknown> }> };
type AnthropicTools = { tools: Array<Record<string, unknown>> };
type GeminiTools = { tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }> };

describe("overrideToolDefinitionsInPayload", () => {
	test("replaces description, parameters and strict on openai shape", () => {
		const payload = { tools: structuredClone(OPENAI_TOOLS) };
		const result = overrideToolDefinitionsInPayload(payload, {
			bash: {
				description: "在 shell 中执行命令。",
				parameters: { type: "object", properties: { command: { type: "string" } } },
				strict: true,
			},
		});
		expect(result).toBe(payload); // 原位改写，返回同一对象
		expect((result as OpenAITools).tools[0].function).toEqual({
			name: "bash",
			description: "在 shell 中执行命令。",
			parameters: { type: "object", properties: { command: { type: "string" } } },
			strict: true,
		});
	});

	test("ban parameter by omitting it from parameters", () => {
		const payload = { tools: structuredClone(OPENAI_TOOLS) };
		const result = overrideToolDefinitionsInPayload(payload, {
			bash: { parameters: { type: "object", properties: { command: { type: "string" } } } },
		});
		const fn = (result as OpenAITools).tools[0].function;
		expect(fn.parameters).toEqual({ type: "object", properties: { command: { type: "string" } } });
		expect(fn.description).toBe("Execute a bash command in the current working directory."); // 未提供键保持原值
	});

	test("maps parameters to input_schema on anthropic shape", () => {
		const payload = { tools: structuredClone(ANTHROPIC_TOOLS) };
		const result = overrideToolDefinitionsInPayload(payload, {
			bash: { description: "中文描述", parameters: { type: "object" } },
		});
		const tool0 = (result as AnthropicTools).tools[0];
		expect(tool0.description).toBe("中文描述");
		expect(tool0.input_schema).toEqual({ type: "object" });
	});

	test("replaces within gemini functionDeclarations", () => {
		const payload = { tools: structuredClone(GEMINI_TOOLS) };
		const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文描述" } });
		expect((result as GeminiTools).tools[0].functionDeclarations[0].description).toBe("中文描述");
	});

	test("ignores strict when object has no strict key, returns undefined", () => {
		const payload = { tools: structuredClone(ANTHROPIC_TOOLS) };
		const result = overrideToolDefinitionsInPayload(payload, { bash: { strict: true } });
		expect(result).toBeUndefined(); // strict 无处可放，视为无变更
	});

	test("returns undefined when no tool matches", () => {
		const payload = { tools: structuredClone(OPENAI_TOOLS) };
		expect(overrideToolDefinitionsInPayload(payload, { nope: { description: "x" } })).toBeUndefined();
	});

	test("handles circular references", () => {
		const payload: Record<string, unknown> = { tools: structuredClone(OPENAI_TOOLS) };
		payload.self = payload;
		const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文" } });
		expect(result).toBe(payload);
	});
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test tests/overrides.test.ts`
预期：任务 3 的 7 个用例 FAIL（overrideToolDefinitionsInPayload 在任务 2 步骤 3 已实现，若实现正确则 PASS——若 PASS 则跳过步骤 3，直接 commit；此检查用于确认实现与测试匹配）

- [ ] **步骤 3：核对实现**

`extensions/overrides.ts` 的 `overrideToolDefinitionsInPayload` 已在任务 2 步骤 3 创建。若步骤 2 有 FAIL，按失败用例修正实现（重点核对：`Object.hasOwn` 匹配、`input_schema` 分支、`strict` 仅在 `"strict" in obj` 时替换、`seen` WeakSet 防环）。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test tests/overrides.test.ts`
预期：PASS（全部用例）

- [ ] **步骤 5：Commit**

```bash
git add tests/overrides.test.ts extensions/overrides.ts
git commit -m "test: cover payload tool definition replacement"
```

---

### 任务 4：resolveDescription + TUI 显示（已覆盖标记）

**文件：**
- 修改：`tests/overrides.test.ts`（追加用例）
- 修改：`extensions/index.ts`（buildToolItems，约 1086 行）

- [ ] **步骤 1：编写失败的测试**

`tests/overrides.test.ts` 追加（import 增加 `resolveDescription`）：

```ts
describe("resolveDescription", () => {
	test("returns override description when present", () => {
		expect(resolveDescription("bash", "original", { bash: { description: "中文" } })).toBe("中文");
	});

	test("returns original when no description key", () => {
		expect(resolveDescription("bash", "original", { bash: { parameters: { type: "object" } } })).toBe("original");
	});

	test("returns original when overrides missing or no match", () => {
		expect(resolveDescription("bash", "original", undefined)).toBe("original");
		expect(resolveDescription("bash", "original", { ls: { description: "x" } })).toBe("original");
	});
});
```

- [ ] **步骤 2：运行测试验证通过（resolveDescription 已在任务 2 步骤 3 实现）**

运行：`bun test tests/overrides.test.ts`
预期：PASS（resolveDescription 用例）

- [ ] **步骤 3：TUI 集成——buildToolItems 显示覆盖描述与标记**

`extensions/index.ts` 顶部 import 改为：

```ts
import { overrideToolDefinitionsInPayload, overrideToolSnippets, resolveDescription, type ToolOverride } from "./overrides";
```

在 `extensions/index.ts` 的 picker 函数内、`function buildToolItems` 定义之前（约 1057 行 `let pane: Pane` 附近）新增：

```ts
      // 工具覆盖配置（TUI 行显示用，仅读一次）
      const toolOverrides = readLoadoutConfig().overrides?.tools;
```

`extensions/index.ts` 的 buildToolItems 内工具行（约 1119-1127 行）整体替换为：

```ts
          tools.forEach((tool, index) => {
            const toolId = `tool:${tool.name}` as RowId;
            const branch = index === tools.length - 1 ? "╰─" : "├─";
            rowRefs.set(toolId, { kind: "tool", group, tool });
            visibleRowIds.push(toolId);
            // 覆盖工具显示覆盖描述（无 description 键时回落原描述），并带「已覆盖」标记
            const overridden = toolOverrides !== undefined && Object.hasOwn(toolOverrides, tool.name);
            const displayed = resolveDescription(tool.name, tool.description, toolOverrides);
            items.push({
              id: toolId,
              label: `  ${branch} ${tool.name}`,
              description: `${overridden ? "已覆盖 · " : ""}${tool.description ? `${group.label} · ${displayed}` : group.label} · Space toggles tool`,
              currentValue: draftEnabledTools.has(tool.name) ? "enabled" : "disabled",
              values: ["enabled", "disabled"],
            });
          });
```

- [ ] **步骤 4：类型检查**

运行：`bun test tests/overrides.test.ts`
预期：PASS（bun 直接转译运行 TS，不做完整类型检查；类型正确性靠代码审查把关，运行时行为以测试为准）

- [ ] **步骤 5：Commit**

```bash
git add extensions/index.ts tests/overrides.test.ts
git commit -m "feat: show overridden tool description in loadout picker"
```

---

### 任务 5：挂点集成（before_agent_start 链式 + before_provider_request 合并）

**文件：**
- 修改：`extensions/index.ts:791-798`（before_provider_request）、`extensions/index.ts:796-804`（before_agent_start）

- [ ] **步骤 1：改造 before_agent_start——链式应用技能过滤 + snippet 覆盖**

`extensions/index.ts:795-804` 现有 before_agent_start 处理器整体替换为：

```ts
  // 代理（子会话）启动前：按 loadout 过滤技能块 + 应用工具 snippet 覆盖（链式）
  pi.on("before_agent_start", async (event) => {
    const toolOverrides = readLoadoutConfig().overrides?.tools;
    let next = event.systemPrompt;

    // 技能过滤（原有逻辑）：未显式设置技能 loadout 时不过滤
    const skills = event.systemPromptOptions.skills ?? [];
    if (skills.length > 0 && skillLoadoutExplicit) {
      const result = filterSkillPrompt(next, skills, enabledSkills);
      if (result !== undefined) next = result;
    }

    // 工具 snippet 覆盖
    if (toolOverrides && Object.keys(toolOverrides).length > 0) {
      const result = overrideToolSnippets(next, toolOverrides);
      if (result !== undefined) next = result;
    }

    if (next === event.systemPrompt) return; // 无变更
    return { systemPrompt: next }; // 返回修改后的提示词
  });
```

- [ ] **步骤 2：改造 before_provider_request——先覆盖后捕获**

`extensions/index.ts:789-793` 现有处理器整体替换为：

```ts
  // 每次 provider 请求发出前触发：先应用工具定义覆盖（整体替换），再深拷贝最终 payload 快照
  pi.on("before_provider_request", async (event) => {
    const toolOverrides = readLoadoutConfig().overrides?.tools;
    let payload = event.payload;
    if (toolOverrides && Object.keys(toolOverrides).length > 0) {
      const rewritten = overrideToolDefinitionsInPayload(payload, toolOverrides);
      if (rewritten !== undefined) payload = rewritten;
    }
    lastLlmPayload = structuredClone(payload); // 捕获最终 payload（含覆盖），导出=模型实际收到
    return payload === event.payload ? undefined : payload; // 有覆盖才替换 payload
  });
```

注意：覆盖先于捕获执行，`/loadout export` 导出的是覆盖后的最终 payload——与模型实际收到一致（README 导出小节同步说明）。

- [ ] **步骤 3：运行全量测试**

运行：`bun test`
预期：PASS（全部现有 + 新增用例；两处处理器为纯集成代码，无新单测，靠类型检查与既有测试回归）

- [ ] **步骤 4：Commit**

```bash
git add extensions/index.ts
git commit -m "feat: apply tool overrides in agent start and provider request hooks"
```

---

### 任务 6：README 更新

**文件：**
- 修改：`README.md`（pi-loadout 扩展部分，「导出最近 LLM 上下文」小节之后新增「工具定义覆盖」小节）

- [ ] **步骤 1：新增「工具定义覆盖」小节**

`README.md` 中「导出最近 LLM 上下文」小节末尾（`/loadout export` 配置示例代码块之后）插入：

````markdown
### 工具定义覆盖

通过 `~/.pi/agent/loadout-config.json` 的 `overrides.tools` 为工具提供完整定义 JSON，整体替换 LLM 看到的工具定义——汉化工具/参数描述，或从 schema 中删掉参数以禁止 agent 使用（模型只能看到 schema 中的参数）。改文件后下一条消息即生效，无需重启。

```json
{
  "version": 1,
  "export": { "dir": "/path/to/dir" },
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

工作流：`/loadout export` 导出真实 payload → 复制某工具的 JSON → 修改 → 粘贴到配置。

说明：

- 按工具名精确匹配；`name` 不可覆盖（以配置键为准）
- `description` / `parameters` / `strict` 三键可选，只替换提供的键，其余保持原值
- `parameters` 必须为合法 JSON schema，否则 provider 拒绝请求
- `/loadout` 交互选择器中，被覆盖工具的行描述显示覆盖值并带「已覆盖」标记
- 若配置了工具覆盖，`/loadout export` 导出的是覆盖后的最终 payload（与模型实际收到一致）
````

- [ ] **步骤 2：核对 README 其余引用**

运行：`grep -n "overrides" README.md`——确认新小节无重复、`export` 小节示例与合并示例一致（`version` / `export` / `overrides` 三键并存）。

- [ ] **步骤 3：Commit**

```bash
git add README.md
git commit -m "docs: document tool definition overrides in README"
```

---

### 任务 7：全量回归与手工验证

**文件：**
- 无（验证任务）

- [ ] **步骤 1：全量测试**

运行：`bun test`
预期：PASS（全部用例：`tests/overrides.test.ts`、`tests/context-export.test.ts`、`tests/filter-skill-prompt.test.ts`）

- [ ] **步骤 2：手工冒烟（可选，需 pi 会话）**

1. 写配置：`~/.pi/agent/loadout-config.json` 加 `overrides.tools.bash`（description + parameters，删掉 timeout）
2. 重启 pi（或重载扩展）后发一条消息，观察：
   - 系统提示词 Available tools 段内 `- bash: <覆盖描述>`（单行）
   - `/loadout export` 导出 JSON 中 `tools[].function.description` 为覆盖值、`parameters` 无 timeout
   - `/loadout` 选择器 bash 行描述为覆盖值且带「已覆盖」前缀
3. 清掉配置里 bash 覆盖后同样验证回落原描述

- [ ] **步骤 3：Commit（如有验证期修复）**

```bash
git add -A
git commit -m "fix: address issues found during smoke test"
```

---

## 自检记录

- **规格覆盖度**：覆盖语义表（任务 2/3）✓；配置 schema（任务 1）✓；纯函数三个（任务 2/3/4）✓；挂点两处（任务 5）✓；TUI 显示 + 已覆盖标记（任务 4）✓；README（任务 6）✓；无 status 改动 ✓。
- **类型一致性**：`ToolOverride` 在 index.ts（parseLoadoutConfig）与 overrides.ts 同源；`resolveDescription(name, original, overrides)` 签名在 TUI 调用处一致；`overrideToolSnippets(systemPrompt, overrides)` / `overrideToolDefinitionsInPayload(payload, overrides)` 签名在挂点处一致。
- **既有测试兼容**：context-export.test.ts 的 `{"overrides":{"x":1}}` 用例——`x` 非 tools 结构，解析仍返回 `{}`，不受影响。
