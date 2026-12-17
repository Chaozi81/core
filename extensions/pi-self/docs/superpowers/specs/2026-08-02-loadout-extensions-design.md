# pi-loadout 扩展修改设计

日期：2026-08-02
状态：已批准（用户确认三节设计）

## 背景

用户基于 pi-loadout 0.0.35 扩展，三个目标：

1. **彻底移除变更日志**：`/loadout` 每次变更会通过 `pi.sendMessage` 写入会话历史（`pi-loadout:loadout changed`），切换会话树时可见，干扰阅读。
2. **修复 read 禁用时技能块丢失**：Pi 的 `buildSystemPrompt`（`dist/core/system-prompt.js`）写死 `if (hasRead && skills.length > 0)` 才注入 `<available_skills>` 块。用户用 loadout 禁用 read 后，Pi 不生成该块，而 loadout 的 `replaceSkillsBlock` 只能"替换已存在块"（正则匹配失败则原样返回），导致技能永不注入。
3. **去掉分支持久化**：`pi-loadout:selection` 的 session branch 写入与恢复不再需要——会话选择不再跨 resume/分支继承。

## 第1节 · 彻底移除变更日志

### 删除项（全部在 `extensions/index.ts`）

- 常量 `LOG_CUSTOM_TYPE`
- 类型 `LoadoutLogDetails`
- 函数 `logAppliedLoadout()`、`formatLoadoutLog()`、`formatInlineDiff()`、`isLoadoutLogItem()`、`filterLoadoutLogItemsInPlace()`
- 事件监听器 `session_before_compact`、`session_before_tree`、`context`
- `commitLoadout()` 内 `logAppliedLoadout(diff, commandSource)` 调用
- `commitLoadout()` 的 `commandSource` 参数及其全部调用点传参（`applyPreset`、`applyDefaultLoadout`、`applyNamedLoadout`、picker 收尾处）

### 保留项

- `setDifference`、`computeDiff`、`hasDiff`、`LoadoutDiff` 类型——`commitLoadout` 的空 diff 判断和 picker 的 cache 提示仍使用
- 其他所有功能不变

### 净效果

loadout 变更不再产生任何会话消息。resume/export/tree 中零残留。（分支持久化 `pi-loadout:selection` 的移除见第3节。）

## 第2节 · read 禁用时技能块注入

### 现状问题

`before_agent_start` 的短路路径：

```js
if (filteredSkills.length === skills.length) return;  // 过滤无变化直接退出
return { systemPrompt: replaceSkillsBlock(event.systemPrompt, filteredSkills) };  // 只能替换已存在块
```

两个缺陷：
1. 过滤无变化时 loadout 完全退出，prompt 中是否有块完全由 Pi 的 `hasRead` 决定
2. `replaceSkillsBlock` 是"替换"不是"创建"，块不存在时正则匹配失败，原样返回

### 新逻辑

```
1. skills 为空 → return
2. !skillLoadoutExplicit → return（未显式配置，保持 Pi 原生行为）
3. 计算 filteredSkills（enabledSkills ∩ 实际存在技能）
4. 标准块已存在？（SKILL_BLOCK_PATTERN.test(event.systemPrompt)）
   ├─ 存在 → filteredSkills 与 skills 完全一致 → return（Pi 块已正确，避免无谓 prompt 变更/缓存失效）
   │        → 有差异 → return { systemPrompt: replaceSkillsBlock(event.systemPrompt, filteredSkills) }（现状逻辑不变）
   └─ 不存在 → block = formatSkillsForPrompt(filteredSkills)
              → block 为空 → return
              → 否则 return { systemPrompt: injectSkillsBlock(event.systemPrompt, block) }
```

### 新增纯函数 `injectSkillsBlock`

```ts
function injectSkillsBlock(systemPrompt: string, block: string): string {
    const anchor = "Current working directory:";
    const index = systemPrompt.lastIndexOf(anchor);
    if (index === -1) return `${systemPrompt}\n${block}`;
    return `${systemPrompt.slice(0, index)}${block}\n${systemPrompt.slice(index)}`;
}
```

- 锚点取 Pi `buildSystemPrompt` 尾部固定串 `\nCurrent working directory: ${cwd}`（custom prompt 与非 custom prompt 两种模式均以此结尾），插入位置与 Pi 原生注入位置一致
- 锚点缺失（异常 prompt 结构）则追加末尾兜底
- 块内容用 Pi 标准 `formatSkillsForPrompt` 原样生成，不改文案（用户明确要求）

### 验证矩阵

| 场景 | Pi 块 | 新逻辑 |
|---|---|---|
| read 可用 + 部分禁用 | 有 | 替换 ✅ |
| read 可用 + 全启用 | 有 | 无差异退出 ✅ |
| read 禁用 + 部分禁用 | 无 | 生成并注入 ✅ |
| read 禁用 + 全启用 | 无 | 生成并注入 ✅（用户报的 bug） |

## 第3节 · 去掉分支持久化

### 删除项（全部在 `extensions/index.ts`）

- 常量 `STATE_CUSTOM_TYPE`（`pi-loadout:selection`）
- 函数 `persistEnabled()`（`pi.appendEntry` 写 branch）
- 函数 `readBranchLoadout()`（读 branch 恢复）
- `commitLoadout`、`saveUserProfile`、`deleteUserProfile` 内的 `persistEnabled()` 调用

### 修改项

- `restoreFromBranch()` 改为只读全局默认：`readBranchLoadout(ctx) ?? readGlobalLoadout()` → `readGlobalLoadout()`，函数改名 `restoreFromGlobal()`（`session_start`/`session_tree` 监听器保留，调用新函数）

### 保留项

- 全局默认 `loadout.json`（`Ctrl+S` 写入，session_start 时作为回退基线）
- 用户 preset `loadout-profiles.json`（全局文件，非分支持久化）
- `toStoredState`/`StoredState`（`saveGlobalLoadout` 仍用其写 loadout.json）

### 净效果

resume 或切换分支时，loadout 选择不再从 branch 恢复，统一回退到全局默认（无默认则全启用）。行为更可预测：新会话、resume 会话、分支会话起点一致。

## 第4节 · 部署与验证

- 副本位于 `/root/pi-loadout-dev`（保留 .git）
- 仅改 `extensions/index.ts`
- 版本号 0.0.35 → 0.1.0（package.json）
- 纯函数验证：bun 脚本直接 import 模块中的纯函数，覆盖用例：
  - 标准块存在 + 部分技能 → 替换正确
  - 标准块存在 + 全启用 → 返回 undefined（不干预）
  - 无块 + read 禁用 → 注入块，位于 CWD 锚点前
  - 无块 + custom prompt 无锚点 → 追加末尾
  - 空技能列表 → 退出
- 集成验证：确认当前 loadout 注册方式（settings.json packages 中未注册，npm 目录有 0.0.35 副本），改用本地路径注册后重启 pi 实测
  - 验证 resume/分支切换后 loadout 不再恢复旧选择，回退全局默认
  - 验证 `/loadout save`/`delete` 后 branch 无新条目产生
- README.md 同步更新：删除 "Branch-persisted on close"、"resumes or branching the session restores it"、"Persisted selection persists in the current session branch" 等描述，改为全局默认回退语义
- 不做：不改块文案、不加测试框架、不重构其他功能（YAGNI）

## 非目标

- 不修改 `replaceSkillsBlock` 现有替换行为
- 不添加用户 preset 之外的新功能
- 不迁移/兼容既有 `pi-loadout:selection` branch 条目（旧条目残留于旧会话树，不影响新逻辑）
