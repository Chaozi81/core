# LLM 上下文导出实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 为 pi-loadout 增加 `/loadout export [dir]` 子命令，把最近一次 LLM 调用的上下文（`context` 事件消息快照）导出为 JSON 文件，目录可配置（命令参数 > `~/.pi/agent/loadout-config.json` 的 `export.dir` > cwd 默认）。

**架构：** 扩展监听 `context` 事件（每次 LLM 调用前触发），`structuredClone` 保存最新消息快照到内存；`/loadout export` 读取快照，safeStringify 序列化后写入目标目录 `llm-context-YYYYMMDD-HHmmss.json`。纯函数（safeStringify、文件名、目录解析、配置解析）导出到模块顶层供测试。

**技术栈：** TypeScript、bun:test、`@earendil-works/pi-coding-agent` ExtensionAPI（`context` 事件、`registerCommand`）。

**规格：** `docs/superpowers/specs/2026-08-02-llm-context-export-design.md`

---

## 文件结构

- 修改：`extensions/index.ts` — 全部功能（捕获 + 导出命令 + 配置读取），遵循现有单文件扩展模式
- 创建：`tests/context-export.test.ts` — 纯函数单测（bun:test，与 `tests/filter-skill-prompt.test.ts` 同风格）
- 修改：`README.md` — Usage 与 Why 段落补 `/loadout export`

测试命令：`bun test tests/context-export.test.ts`（项目无 npm scripts，直接 bun test）

---

### 任务 1：纯函数（safeStringify / formatContextFilename / resolveExportDir / parseLoadoutConfig）

**文件：**
- 修改：`extensions/index.ts`（`export default function loadoutExtension` 之前）
- 创建：`tests/context-export.test.ts`

- [ ] **步骤 1：编写失败的测试**

创建 `tests/context-export.test.ts`：

```ts
import { describe, expect, test } from "bun:test";
import {
	formatContextFilename,
	parseLoadoutConfig,
	resolveExportDir,
	safeStringify,
} from "../extensions/index";

describe("safeStringify", () => {
	test("serializes plain objects", () => {
		expect(safeStringify({ a: 1, b: "x" })).toBe(JSON.stringify({ a: 1, b: "x" }, null, 2));
	});

	test("stringifies BigInt instead of throwing", () => {
		expect(safeStringify({ n: 123n })).toContain('"123"');
	});

	test("drops functions, symbols, undefined", () => {
		const result = safeStringify({ f: () => {}, s: Symbol("x"), u: undefined, keep: 1 });
		expect(JSON.parse(result)).toEqual({ keep: 1 });
	});

	test("handles circular references", () => {
		const obj: Record<string, unknown> = { name: "root" };
		obj.self = obj;
		const parsed = JSON.parse(safeStringify(obj));
		expect(parsed.self).toBe("[Circular]");
	});
});

describe("formatContextFilename", () => {
	test("formats timestamp", () => {
		expect(formatContextFilename(new Date(2026, 7, 2, 15, 30, 45))).toBe("llm-context-20260802-153045.json");
	});

	test("zero-pads single digits", () => {
		expect(formatContextFilename(new Date(2026, 0, 5, 9, 7, 3))).toBe("llm-context-20260105-090703.json");
	});
});

describe("resolveExportDir", () => {
	test("arg wins over config and fallback", () => {
		expect(resolveExportDir("/arg", "/cfg", "/fallback")).toBe("/arg");
	});

	test("config wins over fallback when no arg", () => {
		expect(resolveExportDir(undefined, "/cfg", "/fallback")).toBe("/cfg");
	});

	test("blank arg is ignored", () => {
		expect(resolveExportDir("  ", "/cfg", "/fallback")).toBe("/cfg");
	});

	test("fallback when nothing configured", () => {
		expect(resolveExportDir(undefined, undefined, "/fallback")).toBe("/fallback");
	});
});

describe("parseLoadoutConfig", () => {
	test("parses export dir", () => {
		expect(parseLoadoutConfig('{"version":1,"export":{"dir":"/tmp/x"}}')).toEqual({
			version: 1,
			export: { dir: "/tmp/x" },
		});
	});

	test("ignores unknown namespaces", () => {
		expect(parseLoadoutConfig('{"overrides":{"x":1},"prompt":{"y":2}}')).toEqual({});
	});

	test("returns empty on invalid json", () => {
		expect(parseLoadoutConfig("not json")).toEqual({});
	});

	test("returns empty on wrong types", () => {
		expect(parseLoadoutConfig('{"version":"1","export":{"dir":123}}')).toEqual({});
	});
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test tests/context-export.test.ts`
预期：FAIL，报错 `Cannot find module '../extensions/index'` 中无导出（safeStringify 等 undefined）

- [ ] **步骤 3：编写最少实现代码**

在 `extensions/index.ts` 中，`export default function loadoutExtension(pi: ExtensionAPI) {` 之前插入：

```ts
// LoadoutConfig —— 扩展配置文件（loadout-config.json）结构。version 保留给未来 schema 迁移；
// 顶层命名空间为未来能力留位（overrides/subagents/prompt 等），当前仅实现 export.dir。
export type LoadoutConfig = {
  version?: number;
  export?: { dir?: string };
};

/**
 * 安全序列化：JSON.stringify 失败项降级，不抛异常。
 * BigInt -> 数字字符串；function/symbol/undefined -> 丢弃；循环引用 -> "[Circular]"。
 */
export function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(
      value,
      (_key, item) => {
        if (typeof item === "bigint") return item.toString();
        if (typeof item === "function" || typeof item === "symbol" || item === undefined) return undefined;
        if (item !== null && typeof item === "object") {
          if (seen.has(item)) return "[Circular]";
          seen.add(item);
        }
        return item;
      },
      2,
    ) ?? "null"
  );
}

/** 生成导出文件名：llm-context-YYYYMMDD-HHmmss.json（本地时区，导出时刻） */
export function formatContextFilename(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const hms = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `llm-context-${ymd}-${hms}.json`;
}

/** 解析导出目录：命令参数 > 配置文件 export.dir > fallback（默认 process.cwd()）。空白参数视为未提供。 */
export function resolveExportDir(arg: string | undefined, configured: string | undefined, fallback = process.cwd()): string {
  if (arg && arg.trim() !== "") return arg.trim();
  if (configured && configured.trim() !== "") return configured.trim();
  return fallback;
}

/** 解析 loadout-config.json 内容：JSON 损坏/类型不符时回退空结构，不抛异常。未知命名空间忽略。 */
export function parseLoadoutConfig(raw: string): LoadoutConfig {
  try {
    const parsed = JSON.parse(raw) as Partial<LoadoutConfig>;
    if (!parsed || typeof parsed !== "object") return {};
    const version = typeof parsed.version === "number" ? parsed.version : undefined;
    const dir =
      parsed.export && typeof parsed.export === "object" && typeof parsed.export.dir === "string"
        ? parsed.export.dir
        : undefined;
    const result: LoadoutConfig = {};
    if (version !== undefined) result.version = version;
    if (dir !== undefined) result.export = { dir };
    return result;
  } catch {
    return {};
  }
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test tests/context-export.test.ts`
预期：PASS（14 个测试全绿）

- [ ] **步骤 5：Commit**

```bash
git add tests/context-export.test.ts extensions/index.ts
git commit -m "feat: pure helpers for llm context export with tests"
```

---

### 任务 2：context 事件捕获

**文件：**
- 修改：`extensions/index.ts`（import 块、会话状态区、事件监听区）

- [ ] **步骤 1：编写代码（无独立测试——集成行为由任务 3 的导出命令验证）**

改 import 块（第一行 `import type {` 处）：

```ts
import type { ContextEvent, ExtensionAPI, ExtensionContext, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
```

在会话状态声明区（`let currentProfileName: string | undefined;` 之后）加：

```ts
  // 最近一次 LLM 调用的上下文快照（context 事件捕获，仅内存，不落盘）
  let lastLlmContext: ContextEvent["messages"] | undefined;
```

在 `pi.on("session_tree", ...)` 监听器块之后加：

```ts
  // 每次 LLM 调用前触发：深拷贝消息快照，总是保留最近一次（含子代理调用）
  pi.on("context", async (event) => {
    lastLlmContext = structuredClone(event.messages);
  });
```

- [ ] **步骤 2：类型检查**

运行：`bun test tests/filter-skill-prompt.test.ts`
预期：PASS（确认 index.ts 可编译加载，无类型/语法错误）

- [ ] **步骤 3：Commit**

```bash
git add extensions/index.ts
git commit -m "feat: capture last LLM context snapshot on context event"
```

---

### 任务 3：`/loadout export` 子命令接线

**文件：**
- 修改：`extensions/index.ts`（常量区、readGlobalLoadout 附近、RESERVED_PROFILE_NAMES、LOADOUT_SUBCOMMANDS、loadoutHelp、handler 的 status 分支后）

- [ ] **步骤 1：加配置路径常量与读取函数**

常量区（`const PROFILES_PATH = ...` 之后）加：

```ts
// 扩展配置文件路径（~/.pi/agent/loadout-config.json），独立于 loadout.json / loadout-profiles.json
const LOADOUT_CONFIG_PATH = join(homedir(), ".pi", "agent", "loadout-config.json");
```

在 `readGlobalLoadout()` 函数之后加：

```ts
  // 读取扩展配置文件；文件缺失或损坏时回退空结构（导出目录回退 cwd）
  function readLoadoutConfig(): LoadoutConfig {
    try {
      return parseLoadoutConfig(readFileSync(LOADOUT_CONFIG_PATH, "utf8"));
    } catch {
      return {};
    }
  }
```

- [ ] **步骤 2：预留名与自动补全**

`RESERVED_PROFILE_NAMES` 的 Set 字面量中 `"default",` 之后加 `"export",`。

`LOADOUT_SUBCOMMANDS` 数组的 `{ value: "status", ... }` 条目之后加：

```ts
    { value: "export", label: "export", description: "Export last LLM context as JSON file" },
```

- [ ] **步骤 3：帮助文本**

`loadoutHelp()` 数组的 `"  /loadout status   Print current active tools and skills",` 行之后加：

```ts
      "  /loadout export [dir]  Export last LLM call context as JSON file (dir defaults to config export.dir or cwd)",
```

- [ ] **步骤 4：handler 加 export 分支**

handler 中 `// status` 分支（`ctx.ui.notify(formatStatus(), "info"); return;`）之后加：

```ts
      // export [path]：导出最近一次 LLM 调用的上下文为 JSON 文件
      if (subcommand === "export") {
        const dir = resolveExportDir(words[1], readLoadoutConfig().export?.dir);
        if (!lastLlmContext) {
          ctx.ui.notify("No LLM call recorded yet in this session.", "warning");
          return;
        }
        let json: string;
        try {
          json = safeStringify(lastLlmContext);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Failed to serialize context: ${message}`, "error");
          return;
        }
        const filePath = join(dir, formatContextFilename(new Date()));
        try {
          mkdirSync(dir, { recursive: true });
          writeFileSync(filePath, `${json}\n`, "utf8");
          ctx.ui.notify(
            `Exported last LLM context (${lastLlmContext.length} messages, ${json.length} chars) to ${filePath}`,
            "info",
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Failed to export context: ${message}`, "error");
        }
        return;
      }
```

- [ ] **步骤 5：运行现有测试确认无回归**

运行：`bun test tests/`
预期：PASS（context-export.test.ts + filter-skill-prompt.test.ts 全绿）

- [ ] **步骤 6：Commit**

```bash
git add extensions/index.ts
git commit -m "feat: /loadout export subcommand with configurable dir"
```

---

### 任务 4：README 更新

**文件：**
- 修改：`README.md`

- [ ] **步骤 1：Usage 段落加命令**

`README.md` 的 `/loadout status   # print current active tools and skills` 行之后加：

```markdown
/loadout export [dir]  # export last LLM call context as JSON (dir > config export.dir > cwd)
```

- [ ] **步骤 2：新增配置说明小节**

在 `### Picker controls` 标题之前插入：

```markdown
### Exporting the last LLM context

`/loadout export` writes the messages sent in the most recent LLM call to
`llm-context-YYYYMMDD-HHmmss.json` (captured live via the `context` event).

The target directory resolves as: `/loadout export <dir>` argument, then the
`export.dir` key in `~/.pi/agent/loadout-config.json`, then the current working
directory. The config file is versioned and namespaced so future capabilities
(description overrides, subagent templates, prompt control) can add keys without
breaking existing configs:

```json
{
  "version": 1,
  "export": { "dir": "/path/to/dir" }
}
```
```

- [ ] **步骤 3：Commit**

```bash
git add README.md
git commit -m "docs: document /loadout export and config file"
```

---

## 自检

**1. 规格覆盖度：**
- 捕获（context 事件 + structuredClone）→ 任务 2 ✔
- 导出命令 + 文件名 + 统计 notify + safeStringify → 任务 1、3 ✔
- 目录优先级（arg > config > cwd）→ 任务 1 resolveExportDir + 任务 3 handler ✔
- 配置文件 version + namespace + 容错 → 任务 1 parseLoadoutConfig + 任务 3 readLoadoutConfig ✔
- 注册改动（RESERVED_PROFILE_NAMES / LOADOUT_SUBCOMMANDS / help / handler）→ 任务 3 ✔
- 测试（safeStringify / 文件名 / 目录优先级）→ 任务 1 ✔
- 排除项（不实现 overrides/subagents/prompt、不做历史多份、不写会话）→ 各任务均未涉及 ✔

**2. 占位符扫描：** 无 TODO/待定；每步含完整代码或精确指令。

**3. 类型一致性：**
- `resolveExportDir(arg, configured, fallback?)` 三参数签名：测试传 3 参，handler 传 2 参（fallback 默认 cwd）✔
- `parseLoadoutConfig(raw: string): LoadoutConfig`：测试与 readLoadoutConfig 调用一致 ✔
- `safeStringify(value: unknown): string`：handler 中 `${json}\n` 拼接，测试断言字符串 ✔
- `formatContextFilename(date: Date)`：handler 传 `new Date()` ✔
- `ContextEvent` 从 `@earendil-works/pi-coding-agent` 导出（已在 dist/index.d.ts 确认）✔
