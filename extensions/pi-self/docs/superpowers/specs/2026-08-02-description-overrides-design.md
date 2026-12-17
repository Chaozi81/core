# 工具定义整体替换（tool definition overrides）设计

日期：2026-08-02
状态：修订中（用户最终确认：提供完整 JSON 整体替换）

## 背景

为 pi-self 扩展添加"工具覆盖"功能：用户为工具提供一份**完整的工具定义 JSON**，直接整体替换 LLM 看到的原工具定义。用途：

1. **汉化**：工具描述、参数描述换成中文，帮助 agent 更好理解工具
2. **ban 参数**：参数 schema 里删掉不想让 agent 用的参数（模型看不到 schema 之外的参数，自然无法使用）
3. 顺带可改参数结构（type/required/enum）——用户自己掌控，后果自负

范围演变（用户多轮澄清）：

- ~~技能覆盖~~——放弃
- ~~只改描述文本、结构保留~~——不够（"我还想 ban 掉某些参数"）
- **最终**：`overrides.tools.<工具名>` = 完整工具定义 JSON，**整体替换**（"我最后直接给一个完整的 json 使用我的 json 直接替换整体"）

## 覆盖语义

对命中的工具，用户 JSON 中的键**整体替换**对应字段；未提供的键保持原值：

| 用户 JSON 键 | 替换位置 | 说明 |
|---|---|---|
| `description` | payload 工具定义 description + 提示词 snippet（压单行）+ TUI 行描述 | 汉化工具描述 |
| `parameters` | payload 参数 schema（整体替换） | 汉化参数描述 / **删参数 = ban** / 改结构 |
| `strict` | payload strict | 可选 |

- `name` 由配置键强制（工具身份，运行时绑定），用户 JSON 里写不写都行、写了也以配置键为准
- 工具必须保持启用（loadout 开关独立，本功能不改启用状态）

**provider 形状适配**（用户 JSON 用统一形状 `{description?, parameters?, strict?}` 编写，扩展负责适配）：

| provider | payload 形状 | 替换目标 | 参数适配 |
|---|---|---|---|
| OpenAI / Mistral | `tools[].function.{name, description, parameters, strict}` | `function` 对象 | `parameters` |
| Anthropic | `tools[].{name, description, input_schema}` | 工具对象 | `parameters` → `input_schema` |
| Gemini | `tools[].functionDeclarations[].{name, description, parameters}` | functionDeclarations 项 | `parameters` |

真实日志验证（`/root/llm-context-20260802-221300.json`，OpenAI-completions 形状，`tools[].function.{name, description, parameters, strict}`）；命中对象都含 `name`，递归遍历统一处理。

## 第1节 · 配置 schema 与解析

```jsonc
// ~/.pi/agent/loadout-config.json
// 工作流：/loadout export 导出真实 payload → 复制某工具的 function JSON → 汉化描述、
// 删掉要 ban 的参数 → 粘贴到配置
{
  "version": 1,
  "export": { "dir": "/path" },
  "overrides": {
    "tools": {
      "bash": {
        "description": "在 shell 中执行 bash 命令，返回 stdout 和 stderr。输出超长时截断，完整输出存临时文件。",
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

上面例子里 `timeout` 参数不在 schema 中 → 模型看不到、无法使用（ban 掉）。

- `LoadoutConfig.overrides = { tools?: Record<string, ToolOverride> }`，`ToolOverride = { description?: string; parameters?: unknown; strict?: boolean }`
- `parseLoadoutConfig` 扩展解析：`description` 只保留字符串；`parameters` 只保留对象；`strict` 只保留布尔；其余丢弃；JSON 损坏仍回退空结构（不抛异常）
- 空字符串 description 忽略
- 按工具名精确匹配，与来源无关（builtin / sdk / 扩展路径均适用）
- `parameters` 必须为合法 JSON schema，否则 provider 拒绝请求（README 提示）

## 第2节 · 纯函数（新文件 `extensions/overrides.ts`）

```ts
// 工具 snippet 行替换：`Available tools:` 段内 `- name: xxx` → `- name: 覆盖描述(压单行)`。
// 仅替换段内行（头 `Available tools:` → 尾 `In addition to the tools above` 行），
// 避免误中 Guidelines 等后续 `- ` 子弹行；工具名正则转义；仅 description 被覆盖的工具才改；
// 返回新 prompt 或 undefined（无变更）
overrideToolSnippets(systemPrompt: string, overrides: Record<string, ToolOverride>): string | undefined

// payload 递归改写：遍历对象/数组，遇含 name 且名字命中覆盖的工具对象 →
// 提供 description 则替换；提供 strict 则替换（anthropic 无此键则忽略）；
// 提供 parameters 则整体替换 schema（anthropic 形状映射为 input_schema，其余为 parameters）。
// 覆盖 openai / anthropic / gemini 任一形状；未提供的键保持原值。
// 返回改写后的 payload 或 undefined（无变更）
overrideToolDefinitionsInPayload(payload: unknown, overrides: Record<string, ToolOverride>): unknown | undefined

// 描述解析：命中且有 description 返回覆盖值，否则返回原始描述（TUI 行显示用）
resolveDescription(name: string, original: string, overrides: Record<string, ToolOverride> | undefined): string
```

关键点：

- 全部"无变更返回 undefined"，不破坏 prompt cache
- 工具名正则转义（`escapeRegExp`）
- 递归 payload 遍历用 WeakSet 防循环引用
- **历史安全判别式**（最终审查发现并修复）：payload 递归匹配必须用正向判别式——工具定义必含 `description`/`parameters`/`input_schema` 之一，会话历史中的 tool_call / tool_use / functionCall / functionResponse 记录均不含；仅按 name 匹配会污染历史（向 assistant 历史注入 description/parameters，provider 可能 400）
- 不校验用户 schema 合法性（pass-through），风险 README 提示

## 第3节 · 挂点集成（index.ts）

`before_agent_start`（改造现有处理器）：

```
1. toolOverrides = readLoadoutConfig().overrides?.tools（每次调用现读，改文件下条消息即生效）
2. overrideToolSnippets(event.systemPrompt, toolOverrides)
3. 与现有技能过滤逻辑的结果链式合并（有变更才返回；无覆盖时走原逻辑不变）
```

`before_provider_request`（新挂点）：

```
- overrideToolDefinitionsInPayload(event.payload, toolOverrides)
- 返回新 payload 或 undefined
```

其他：

- **TUI 选择器显示覆盖（用户明确要求）**：`buildToolItems` 行描述改用 `resolveDescription(tool.name, tool.description, toolOverrides)`——命中且有 description 键显示覆盖值，否则原描述。**被覆盖工具行描述前缀加「已覆盖」标记**（如 `已覆盖 · <描述> · Space toggles tool`），让用户在选择器里一眼看出哪些工具被覆盖；无 description 键（只 ban 了参数）的工具也显示标记，描述回落原样。TUI 搜索只匹配名字，不受影响。不新增命令。

## 第4节 · 测试（tests/overrides.test.ts）

- `overrideToolSnippets`：替换段内行 / 覆盖值压单行 / 特殊字符工具名 / **Guidelines 段 `- ` 子弹行不被误替换（段边界验证）** / 无 description 键不改 snippet
- `overrideToolDefinitionsInPayload`：OpenAI function 嵌套 / Anthropic 形状（parameters→input_schema）/ Gemini functionDeclarations / 只给 description / 只给 parameters（**删参数=ban 验证**：schema 整体被替换）/ 只给 strict / 未提供键保持原值 / 无匹配返回 undefined / 循环引用防护
- `resolveDescription`：命中且 description 存在返回覆盖值 / 无 description 键或 overrides 缺失返回原始描述
- `parseLoadoutConfig`：overrides 解析 / description 非字符串丢弃 / parameters 非对象丢弃 / strict 非布尔丢弃 / 损坏 JSON 回退空结构

## 第5节 · README 更新

`README.md` 的 pi-loadout 扩展部分新增小节「工具定义覆盖（tool definition overrides）」：

- 说明：为工具提供完整定义 JSON，整体替换 LLM 看到的工具定义——汉化工具/参数描述，或从 schema 中删掉参数以禁止 agent 使用（模型只能看到 schema 中的参数）；改文件后下一条消息即生效，无需重启
- 工作流：`/loadout export` 导出真实 payload → 复制工具 JSON → 修改 → 粘贴到 `overrides.tools.<工具名>`
- 配置示例：与现有 `export.dir` 示例合并展示（同一文件），plain JSON 风格（无注释）
- 说明：按工具名匹配；`name` 不可覆盖（以配置键为准）；`parameters` 必须为合法 JSON schema，否则 provider 拒绝请求；未提供的键（description/parameters/strict）保持原值

README 提及 `/loadout` 交互选择器：被覆盖工具行描述显示覆盖值（汉化描述），并带「已覆盖」标记。

## 范围外（YAGNI）

- 技能覆盖——已放弃
- 占位符——纯替换
- 按来源（路径/SDK）粒度覆盖——只按名字
- 交互式选择器内编辑覆盖——只配置文件
- `promptGuidelines` 覆盖——不在范围内
- 用户 schema 校验/修复——pass-through，合法性用户自负
