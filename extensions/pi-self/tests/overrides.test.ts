import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLoadoutConfig } from "../index.ts";
import {
  overrideToolDefinitionsInPayload,
  overrideToolSnippets,
  resolveDescription,
  type ToolOverride,
} from "../overrides.ts";

/* ---------- parseLoadoutConfig overrides ---------- */

test("parseLoadoutConfig: parses valid tool overrides", () => {
  assert.deepEqual(
    parseLoadoutConfig(
      '{"version":1,"overrides":{"tools":{"bash":{"description":"d","parameters":{"type":"object"},"strict":false}}}}',
    ),
    {
      version: 1,
      overrides: {
        tools: {
          bash: { description: "d", parameters: { type: "object" }, strict: false },
        },
      },
    },
  );
});

test("parseLoadoutConfig: drops non-string description", () => {
  assert.deepEqual(
    parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":123,"strict":false}}}}'),
    { overrides: { tools: { bash: { strict: false } } } },
  );
});

test("parseLoadoutConfig: drops non-object parameters", () => {
  assert.deepEqual(
    parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":"d","parameters":"nope"}}}}'),
    { overrides: { tools: { bash: { description: "d" } } } },
  );
});

test("parseLoadoutConfig: drops non-boolean strict", () => {
  assert.deepEqual(
    parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":"d","strict":"yes"}}}}'),
    { overrides: { tools: { bash: { description: "d" } } } },
  );
});

test("parseLoadoutConfig: drops tool entries with no valid keys", () => {
  assert.deepEqual(parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":1}}}}'), {});
});

test("parseLoadoutConfig: returns empty on invalid json", () => {
  assert.deepEqual(parseLoadoutConfig("not json"), {});
});

test("parseLoadoutConfig: still ignores unknown namespaces", () => {
  assert.deepEqual(parseLoadoutConfig('{"overrides":{"x":1},"prompt":{"y":2}}'), {});
});

test("parseLoadoutConfig: drops whitespace-only description", () => {
  assert.deepEqual(parseLoadoutConfig('{"overrides":{"tools":{"bash":{"description":"   "}}}}'), {});
});

test("parseLoadoutConfig: drops tools when it is an array", () => {
  assert.deepEqual(parseLoadoutConfig('{"overrides":{"tools":["bash"]}}'), {});
});

test("parseLoadoutConfig: drops tool entries that are arrays or null", () => {
  assert.deepEqual(parseLoadoutConfig('{"overrides":{"tools":{"bash":["x"],"ls":null}}}'), {});
});

/* ---------- overrideToolSnippets ---------- */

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

test("overrideToolSnippets: replaces snippet line within Available tools section", () => {
  const prompt = promptWithTools([
    "- bash: Execute bash commands (ls, grep, find, etc.)",
    "- ls: List directory contents",
  ]);
  const result = overrideToolSnippets(prompt, { bash: BASH_OVERRIDE });
  assert.equal(
    result,
    promptWithTools(["- bash: 在 shell 中执行命令。", "- ls: List directory contents"]),
  );
});

test("overrideToolSnippets: collapses multi-line description to single line", () => {
  const prompt = promptWithTools(["- bash: old snippet"]);
  const result = overrideToolSnippets(prompt, { bash: { description: "第一行\n第二行  连续空格" } });
  assert.ok(result?.includes("- bash: 第一行 第二行 连续空格"));
});

test("overrideToolSnippets: does not touch Guidelines bullets that look like tool lines", () => {
  const prompt = promptWithTools(["- bash: old snippet"], true);
  const result = overrideToolSnippets(prompt, { bash: BASH_OVERRIDE });
  assert.ok(result?.includes("- read: something that starts with a tool name"));
  assert.ok(result?.includes("- bash: 在 shell 中执行命令。"));
});

test("overrideToolSnippets: handles special characters in tool names", () => {
  const prompt = promptWithTools(["- web_search$: old snippet"]);
  const result = overrideToolSnippets(prompt, { "web_search$": BASH_OVERRIDE });
  assert.ok(result?.includes("- web_search$: 在 shell 中执行命令。"));
});

test("overrideToolSnippets: returns undefined when tool not in prompt", () => {
  const prompt = promptWithTools(["- ls: List directory contents"]);
  assert.equal(overrideToolSnippets(prompt, { bash: BASH_OVERRIDE }), undefined);
});

test("overrideToolSnippets: returns undefined when override has no description", () => {
  const prompt = promptWithTools(["- bash: old snippet"]);
  assert.equal(overrideToolSnippets(prompt, { bash: { parameters: { type: "object" } } }), undefined);
});

test("overrideToolSnippets: returns undefined when no Available tools section", () => {
  assert.equal(overrideToolSnippets("no tools here", { bash: BASH_OVERRIDE }), undefined);
});

/* ---------- overrideToolDefinitionsInPayload ---------- */

const OPENAI_TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "Execute a bash command in the current working directory.",
      parameters: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", description: "Bash command to execute" },
          timeout: { type: "number", description: "Timeout in seconds" },
        },
      },
      strict: false,
    },
  },
  {
    type: "function",
    function: { name: "ls", description: "List directory contents", parameters: { type: "object", properties: {} }, strict: false },
  },
];

const ANTHROPIC_TOOLS = [
  {
    name: "bash",
    description: "Execute a bash command.",
    input_schema: { type: "object", properties: { command: { type: "string" } } },
  },
];

const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      { name: "bash", description: "Execute a bash command.", parameters: { type: "object", properties: {} } },
    ],
  },
];

type OpenAITools = { tools: Array<{ function: Record<string, unknown> }> };
type AnthropicTools = { tools: Array<Record<string, unknown>> };
type GeminiTools = { tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }> };

test("overrideToolDefinitionsInPayload: replaces description, parameters and strict on openai shape", () => {
  const payload = { tools: structuredClone(OPENAI_TOOLS) };
  const result = overrideToolDefinitionsInPayload(payload, {
    bash: {
      description: "在 shell 中执行命令。",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      strict: true,
    },
  });
  assert.equal(result, payload); // 原位改写，返回同一对象
  assert.deepEqual((result as OpenAITools).tools[0].function, {
    name: "bash",
    description: "在 shell 中执行命令。",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    strict: true,
  });
});

test("overrideToolDefinitionsInPayload: ban parameter by omitting it from parameters", () => {
  const payload = { tools: structuredClone(OPENAI_TOOLS) };
  const result = overrideToolDefinitionsInPayload(payload, {
    bash: { parameters: { type: "object", properties: { command: { type: "string" } } } },
  });
  const fn = (result as OpenAITools).tools[0].function;
  assert.deepEqual(fn.parameters, { type: "object", properties: { command: { type: "string" } } });
  assert.equal(fn.description, "Execute a bash command in the current working directory."); // 未提供键保持原值
  assert.equal(fn.strict, false); // 未提供 strict 键保持原值
});

test("overrideToolDefinitionsInPayload: maps parameters to input_schema on anthropic shape", () => {
  const payload = { tools: structuredClone(ANTHROPIC_TOOLS) };
  const result = overrideToolDefinitionsInPayload(payload, {
    bash: { description: "中文描述", parameters: { type: "object" } },
  });
  const tool0 = (result as AnthropicTools).tools[0];
  assert.equal(tool0.description, "中文描述");
  assert.deepEqual(tool0.input_schema, { type: "object" });
});

test("overrideToolDefinitionsInPayload: replaces within gemini functionDeclarations", () => {
  const payload = { tools: structuredClone(GEMINI_TOOLS) };
  const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文描述" } });
  assert.equal((result as GeminiTools).tools[0].functionDeclarations[0].description, "中文描述");
});

test("overrideToolDefinitionsInPayload: replaces parameters within gemini functionDeclarations", () => {
  const payload = { tools: structuredClone(GEMINI_TOOLS) };
  const result = overrideToolDefinitionsInPayload(payload, {
    bash: { parameters: { type: "object", properties: { command: { type: "string" } } } },
  });
  assert.deepEqual((result as GeminiTools).tools[0].functionDeclarations[0].parameters, {
    type: "object",
    properties: { command: { type: "string" } },
  });
});

test("overrideToolDefinitionsInPayload: does not touch assistant tool_call history records", () => {
  const payload = {
    tools: structuredClone(OPENAI_TOOLS),
    messages: [
      {
        role: "assistant",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
        ],
      },
    ],
  };
  const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文" } });
  // 历史记录不被污染：无 description / parameters 注入
  const fn = (result as { messages: Array<{ tool_calls: Array<{ function: Record<string, unknown> }> }> })
    .messages[0].tool_calls[0].function;
  assert.deepEqual(fn, { name: "bash", arguments: '{"command":"ls"}' });
  // tools 数组正常替换
  assert.equal((result as OpenAITools).tools[0].function.description, "中文");
});

test("overrideToolDefinitionsInPayload: does not touch anthropic tool_use history records", () => {
  const payload = {
    tools: structuredClone(ANTHROPIC_TOOLS),
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "bash", input: { command: "ls" } }] },
    ],
  };
  const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文" } });
  const toolUse = (result as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages[0].content[0];
  assert.deepEqual(toolUse, { type: "tool_use", id: "tu1", name: "bash", input: { command: "ls" } });
  assert.equal((result as AnthropicTools).tools[0].description, "中文");
});

test("overrideToolDefinitionsInPayload: does not touch gemini functionCall history records", () => {
  const payload = {
    tools: structuredClone(GEMINI_TOOLS),
    messages: [{ role: "model", parts: [{ functionCall: { name: "bash", args: { command: "ls" } } }] }],
  };
  const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文" } });
  const part = (result as { messages: Array<{ parts: Array<Record<string, unknown>> }> }).messages[0].parts[0];
  assert.deepEqual(part, { functionCall: { name: "bash", args: { command: "ls" } } });
  assert.equal((result as GeminiTools).tools[0].functionDeclarations[0].description, "中文");
});

test("overrideToolDefinitionsInPayload: ignores strict when object has no strict key, returns undefined", () => {
  const payload = { tools: structuredClone(ANTHROPIC_TOOLS) };
  const result = overrideToolDefinitionsInPayload(payload, { bash: { strict: true } });
  assert.equal(result, undefined); // strict 无处可放，视为无变更
});

test("overrideToolDefinitionsInPayload: returns undefined when no tool matches", () => {
  const payload = { tools: structuredClone(OPENAI_TOOLS) };
  assert.equal(overrideToolDefinitionsInPayload(payload, { nope: { description: "x" } }), undefined);
});

test("overrideToolDefinitionsInPayload: handles circular references", () => {
  const payload: Record<string, unknown> = { tools: structuredClone(OPENAI_TOOLS) };
  payload.self = payload;
  const result = overrideToolDefinitionsInPayload(payload, { bash: { description: "中文" } });
  assert.equal(result, payload);
});

/* ---------- resolveDescription ---------- */

test("resolveDescription: returns override description when present", () => {
  assert.equal(resolveDescription("bash", "original", { bash: { description: "中文" } }), "中文");
});

test("resolveDescription: returns original when no description key", () => {
  assert.equal(resolveDescription("bash", "original", { bash: { parameters: { type: "object" } } }), "original");
});

test("resolveDescription: returns original when overrides missing or no match", () => {
  assert.equal(resolveDescription("bash", "original", undefined), "original");
  assert.equal(resolveDescription("bash", "original", { ls: { description: "x" } }), "original");
});
