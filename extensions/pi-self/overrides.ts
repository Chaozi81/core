// 工具覆盖：配置里为工具提供的完整定义 JSON（键可选，只替换提供的键，其余保持原值）

export type ToolOverride = {
  description?: string; // 替换工具描述（驱动提示词 snippet 与 TUI 显示）
  parameters?: unknown; // 整体替换参数 JSON schema（删参数 = ban）
  strict?: boolean; // 替换 strict（仅 openai 形状有该键）
};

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
    // 正向判别：工具定义必含 description/parameters/input_schema 之一；
    // 会话历史中的 tool_call / tool_use / functionCall 等记录均不含（防污染历史）
    const looksLikeToolDefinition =
      "description" in obj || "parameters" in obj || "input_schema" in obj;
    if (typeof obj.name === "string" && looksLikeToolDefinition && Object.hasOwn(overrides, obj.name)) {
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
