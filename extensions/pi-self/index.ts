// node:fs —— 文件读写与目录创建
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os"; // 获取用户主目录
import { basename, join } from "node:path"; // 路径拼接与目录名提取
import type { ExtensionAPI, ExtensionContext, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import {
  Container, // 容器：垂直堆叠多个 UI 组件
  fuzzyMatch, // 模糊匹配：用于搜索过滤
  Input, // 文本输入框
  Key, // 键盘按键常量
  matchesKey, // 判断输入数据是否匹配某个按键
  SettingsList, // 设置列表：支持多值切换的列表组件
  Text, // 单行文本组件
  type SettingItem, // 设置列表条目类型
  type SettingsListTheme, // 设置列表主题样式
} from "@earendil-works/pi-tui";
import { overrideToolDefinitionsInPayload, overrideToolSnippets, resolveDescription, type ToolOverride } from "./overrides";

// 全局默认 loadout 的持久化文件路径（~/.pi/agent/loadout.json）
const GLOBAL_LOADOUT_PATH = join(homedir(), ".pi", "agent", "loadout.json");
// 用户预设配置文件路径（~/.pi/agent/loadout-profiles.json）
const PROFILES_PATH = join(homedir(), ".pi", "agent", "loadout-profiles.json");
// 扩展配置文件路径（~/.pi/agent/loadout-config.json），独立于 loadout.json / loadout-profiles.json
const LOADOUT_CONFIG_PATH = join(homedir(), ".pi", "agent", "loadout-config.json");
// 启动预设环境变量名：PI_LOADOUT=<预设名>
const STARTUP_PRESET_ENV = "PI_LOADOUT";
// 预设名称校验规则：以字母或数字开头，1-64 位，可含字母/数字/点/下划线/短横线
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// StoredState —— 写入 loadout.json 的持久化状态：启用的工具/技能列表，以及当前使用的预设名
type StoredState = {
  enabledTools: string[]; // 启用的工具名列表
  enabledSkills?: string[]; // 启用的技能名列表（可选：旧版本数据可能没有）
  profileName?: string; // 当前关联的预设名
};

// Profile —— 单个预设（内置 full/minimal 或用户保存的预设）快照
type Profile = {
  enabledTools: string[]; // 该预设启用的工具
  enabledSkills: string[]; // 该预设启用的技能
  updatedAt: string; // 最后更新时间（ISO 字符串）
};

// ProfilesFile —— 预设配置文件整体结构
export type ProfilesFile = {
  defaultProfile?: string; // 默认预设名（可选）
  dirPresets?: Record<string, string>; // 目录名(basename) -> 预设名（可选）
  profiles: Record<string, Profile>; // 用户预设名 -> 预设内容
};

// ToolGroup —— 按来源（内置/SDK/路径等）分组的工具集合
type ToolGroup = {
  key: string; // 分组唯一键（即来源标签）
  label: string; // 分组显示名
  tools: ToolInfo[]; // 组内工具列表
};

// SkillInfo —— 技能信息（从命令系统转换而来）
type SkillInfo = {
  name: string; // 技能名
  commandName: string; // 对应的完整命令名（skill:xxx）
  description?: string; // 技能描述
  sourceInfo?: { source?: string; path?: string }; // 来源信息：来源类型/文件路径
};

// SkillGroup —— 按来源分组的技能集合
type SkillGroup = {
  key: string; // 分组唯一键
  label: string; // 分组显示名
  skills: SkillInfo[]; // 组内技能列表
};

// Pane —— 选择器中的三个页签：工具 / 技能 / 预设
type Pane = "tools" | "skills" | "presets";
// LoadoutPresetName —— 内置预设：full（全部）与 minimal（仅内置）
type LoadoutPresetName = "full" | "minimal";
// RowId —— 列表每一行的唯一 ID，带前缀以区分类型
type RowId =
  | `group:${string}` // 工具分组行
  | `tool:${string}` // 单个工具行
  | `skillgroup:${string}` // 技能分组行
  | `skill:${string}` // 单个技能行
  | `preset:${string}`; // 预设行

// RowRef —— RowId 对应的行引用，kind 区分行类型，便于事件处理
// source: builtin=内置预设(default 预设/full/minimal)，default=全局默认，user=用户保存的预设
type RowRef =
  | { kind: "toolGroup"; group: ToolGroup }
  | { kind: "tool"; group: ToolGroup; tool: ToolInfo }
  | { kind: "skillGroup"; group: SkillGroup }
  | { kind: "skill"; group: SkillGroup; skill: SkillInfo }
  | { kind: "preset"; name: string; source: "builtin" | "default" | "user"; profile?: Profile };

// LoadoutResult —— 交互式选择器关闭后返回的结果
type LoadoutResult = {
  enabledTools: Set<string>; // 用户最终选择的工具集合
  enabledSkills: Set<string>; // 用户最终选择的技能集合
};

// LoadoutDiff —— 切换前后差异，用于提示用户哪些工具/技能被增减
type LoadoutDiff = {
  toolsAdded: string[]; // 新增启用的工具
  toolsRemoved: string[]; // 被禁用的工具
  skillsAdded: string[]; // 新增启用的技能
  skillsRemoved: string[]; // 被禁用的技能
};

// 匹配系统提示词中已有的技能块（`<available_skills>...</available_skills>` 及其引言段）
const SKILL_BLOCK_PATTERN = /\n?The following skills provide specialized instructions for specific tasks\.[\s\S]*?<\/available_skills>/;

/**
 * 用新的技能列表替换系统提示词中的技能块。
 * 若提示词中存在技能块则整体替换；不存在则原样返回。
 */
export function replaceSkillsBlock(systemPrompt: string, nextSkills: Skill[]): string {
    const nextBlock = formatSkillsForPrompt(nextSkills); // 将技能列表格式化为提示词块
    if (SKILL_BLOCK_PATTERN.test(systemPrompt)) return systemPrompt.replace(SKILL_BLOCK_PATTERN, nextBlock ? `\n${nextBlock}` : "");
    return systemPrompt;
}

/** 在 Pi 原生位置（CWD 行之前）插入技能块；若找不到锚点则追加到末尾。 */
export function injectSkillsBlock(systemPrompt: string, block: string): string {
    const anchor = "Current working directory:"; // 锚点：系统提示词中的工作目录行
    const index = systemPrompt.lastIndexOf(anchor);
    if (index === -1) return `${systemPrompt}\n${block}`; // 锚点不存在，追加到末尾
    return `${systemPrompt.slice(0, index)}${block}\n${systemPrompt.slice(index)}`;
}

/**
 * 对系统提示词应用 loadout 技能过滤。
 * 返回过滤后的新提示词；无需修改时返回 undefined。
 * 过滤逻辑：只保留 enabledNames 中仍然可用的技能。
 */
export function filterSkillPrompt(
    systemPrompt: string,
    skills: Skill[],
    enabledNames: Set<string>,
): string | undefined {
    // 当前可用技能名集合
    const availableNames = new Set(skills.map((skill) => skill.name));
    // 归一化：只保留既被启用又实际可用的技能名
    const normalized = new Set([...enabledNames].filter((name) => availableNames.has(name)));
    // 过滤后的技能列表
    const filteredSkills = skills.filter((skill) => normalized.has(skill.name));

    if (SKILL_BLOCK_PATTERN.test(systemPrompt)) {
        // 提示词已有技能块：若无变化则无需修改
        if (filteredSkills.length === skills.length) return undefined;
        return replaceSkillsBlock(systemPrompt, filteredSkills);
    }
    // 提示词没有技能块：插入新块
    const block = formatSkillsForPrompt(filteredSkills);
    if (!block) return undefined;
    return injectSkillsBlock(systemPrompt, block);
}

// LoadoutConfig —— 扩展配置文件（loadout-config.json）结构。version 保留给未来 schema 迁移；
// overrides.tools 为工具定义覆盖（description/parameters/strict 键可选，整体替换工具定义）
export type LoadoutConfig = {
  version?: number;
  overrides?: { tools?: Record<string, ToolOverride> };
};

/** 解析 loadout-config.json 内容：JSON 损坏/类型不符时回退空结构，不抛异常。未知命名空间忽略。 */
export function parseLoadoutConfig(raw: string): LoadoutConfig {
  try {
    const parsed = JSON.parse(raw) as Partial<LoadoutConfig>;
    if (!parsed || typeof parsed !== "object") return {};
    const version = typeof parsed.version === "number" ? parsed.version : undefined;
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
        if (typeof v.description === "string" && v.description.trim() !== "") override.description = v.description;
        if (v.parameters && typeof v.parameters === "object" && !Array.isArray(v.parameters))
          override.parameters = v.parameters;
        if (typeof v.strict === "boolean") override.strict = v.strict;
        if (Object.keys(override).length > 0) parsedTools[name] = override;
      }
      if (Object.keys(parsedTools).length > 0) tools = parsedTools;
    }
    const result: LoadoutConfig = {};
    if (version !== undefined) result.version = version;
    if (tools) result.overrides = { tools };
    return result;
  } catch {
    return {};
  }
}


// 启动预设解析：环境变量 > 目录名映射。仅查用户预设（file.profiles）；
// 未命中或指向不存在的预设返回 undefined，由调用方走默认链并提示。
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

// 默认链兜底：已有 storedProfileName 关联时跳过（调用方用现有逻辑处理快照/内置展开）；
// 否则 defaultProfile 有效 → 返回要应用的预设内容。
export function resolveDefaultProfile(
  file: ProfilesFile,
  storedProfileName: string | undefined,
): { name: string; tools: string[]; skills: string[] } | undefined {
  if (storedProfileName) return undefined;
  const name = file.defaultProfile;
  const profile = name ? file.profiles[name] : undefined;
  if (!profile) return undefined;
  return { name, tools: profile.enabledTools, skills: profile.enabledSkills };
}

export default function loadoutExtension(pi: ExtensionAPI) {
  // 会话内存态：当前启用的工具集合（已按可用性归一化）
  let enabledTools = new Set<string>();
  // 会话内存态：当前启用的技能集合
  let enabledSkills = new Set<string>();
  // 是否显式设置了技能 loadout（false 时不过滤技能，全部启用）
  let skillLoadoutExplicit = false;
  // 当前关联的预设名（full/minimal/用户预设名/undefined）
  let currentProfileName: string | undefined;

  // 获取全部可用工具：按名称去重并按字母序排序
  function allTools(): ToolInfo[] {
    const byName = new Map<string, ToolInfo>();
    for (const tool of pi.getAllTools()) byName.set(tool.name, tool);
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // 全部可用工具名列表
  function allToolNames(): string[] {
    return allTools().map((tool) => tool.name);
  }

  // 当前会话激活的工具名列表（由 Pi 运行时维护）
  function activeToolNames(): string[] {
    return pi.getActiveTools();
  }

  // 获取全部技能：遍历命令系统，过滤出 skill 来源且以 skill: 开头的命令
  function allSkills(): SkillInfo[] {
    const byName = new Map<string, SkillInfo>();
    for (const command of pi.getCommands()) {
      if (command.source !== "skill" || !command.name.startsWith("skill:")) continue; // 跳过非技能命令
      const name = command.name.slice("skill:".length); // 去掉 skill: 前缀得到技能名
      byName.set(name, {
        name,
        commandName: command.name,
        description: command.description,
        sourceInfo: command.sourceInfo,
      });
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // 全部技能名列表
  function allSkillNames(): string[] {
    return allSkills().map((skill) => skill.name);
  }

  // 当前激活的技能名列表：未显式设置 loadout 时返回全部技能
  function activeSkillNames(): string[] {
    if (!skillLoadoutExplicit) return allSkillNames();
    const available = new Set(allSkillNames());
    return [...enabledSkills].filter((name) => available.has(name));
  }

  // 判断来源是否为内置（source 字段为 builtin，或路径以 <builtin: 开头）
  function isBuiltinSource(sourceInfo: { source?: string; path?: string } | undefined): boolean {
    return sourceInfo?.source === "builtin" || !!sourceInfo?.path?.startsWith("<builtin:");
  }

  // 根据来源信息生成分组标签：内置/SDK/其他/具体来源名或路径
  function sourceLabel(
    sourceInfo: { source?: string; path?: string } | undefined,
    labels: { fallback: string; builtin: string; sdk: string },
  ): string {
    const source = sourceInfo?.source;
    if (source === "builtin") return labels.builtin;
    if (source === "sdk") return labels.sdk;
    if (source && source !== "unknown") return source;

    const path = sourceInfo?.path;
    if (!path) return labels.fallback;
    if (isBuiltinSource(sourceInfo)) return labels.builtin;
    return path; // 其他来源直接使用路径作为分组名
  }

  // 按来源标签把工具分组；"Built-in tools" 组固定在列表最前
  function groupTools(tools: ToolInfo[]): ToolGroup[] {
    const byKey = new Map<string, ToolGroup>();

    for (const tool of tools) {
      const key = sourceLabel(tool.sourceInfo, {
        fallback: "Other tools",
        builtin: "Built-in tools",
        sdk: "SDK tools",
      });
      const group = byKey.get(key);
      if (group) group.tools.push(tool);
      else byKey.set(key, { key, label: key, tools: [tool] });
    }

    return [...byKey.values()].sort((a, b) => {
      if (a.label === "Built-in tools") return -1; // 内置组排最前
      if (b.label === "Built-in tools") return 1;
      return a.label.localeCompare(b.label);
    });
  }

  // 按来源标签把技能分组
  function groupSkills(skills: SkillInfo[]): SkillGroup[] {
    const byKey = new Map<string, SkillGroup>();

    for (const skill of skills) {
      const key = sourceLabel(skill.sourceInfo, {
        fallback: "Other skills",
        builtin: "Built-in skills",
        sdk: "SDK skills",
      });
      const group = byKey.get(key);
      if (group) group.skills.push(skill);
      else byKey.set(key, { key, label: key, skills: [skill] });
    }

    return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  // 内置预设的工具集合：full=全部工具；minimal=仅内置来源工具
  function presetTools(name: LoadoutPresetName): Set<string> {
    if (name === "full") return new Set(allToolNames());
    return new Set(allTools().filter((tool) => isBuiltinSource(tool.sourceInfo)).map((tool) => tool.name));
  }

  // 内置预设的技能集合：full=全部技能；minimal=仅内置来源技能
  function presetSkills(name: LoadoutPresetName): Set<string> {
    if (name === "full") return new Set(allSkillNames());
    return new Set(allSkills().filter((skill) => isBuiltinSource(skill.sourceInfo)).map((skill) => skill.name));
  }

  // 将内置预设转换为 Profile 快照（时间戳用 1970 年，表示静态内置预设）
  function presetProfile(name: LoadoutPresetName): Profile {
    return {
      enabledTools: sorted(presetTools(name)),
      enabledSkills: sorted(presetSkills(name)),
      updatedAt: new Date(0).toISOString(),
    };
  }

  // 判断名字是否为内置预设（full/minimal）
  function isLoadoutPresetName(name: string): name is LoadoutPresetName {
    return name === "full" || name === "minimal";
  }

  // 从持久化状态构造 Profile（enabledSkills 缺失时默认全部技能）
  function profileFromStoredState(state: StoredState): Profile {
    return {
      enabledTools: sorted(state.enabledTools),
      enabledSkills: sorted(state.enabledSkills ?? allSkillNames()),
      updatedAt: new Date(0).toISOString(),
    };
  }

  // 预留名称：这些名字不能用作自定义预设，避免与子命令/内置预设冲突
  const RESERVED_PROFILE_NAMES = new Set([
    "default",
    "delete",
    "full",
    "help",
    "list",
    "minimal",
    "preset",
    "reset",
    "rm",
    "save",
    "status",
    "use",
  ]);

  // 校验预设名：不合法/预留名时返回错误信息，合法返回 undefined
  function validateProfileName(name: string): string | undefined {
    if (!PROFILE_NAME_PATTERN.test(name)) return "Use 1-64 chars: letters, numbers, dot, underscore, dash; must start alphanumeric.";
    if (RESERVED_PROFILE_NAMES.has(name)) return `Reserved profile name: ${name}`;
    return undefined;
  }

  // 归一化工具集合：过滤掉当前不可用的工具名
  function normalizeEnabledTools(names: Iterable<string>): Set<string> {
    const available = new Set(allToolNames());
    return new Set([...names].filter((name) => available.has(name)));
  }

  // 归一化技能集合：过滤掉当前不可用的技能名
  function normalizeEnabledSkills(names: Iterable<string>): Set<string> {
    const available = new Set(allSkillNames());
    return new Set([...names].filter((name) => available.has(name)));
  }

  // 去重并字母序排序
  function sorted(names: Iterable<string>): string[] {
    return [...new Set(names)].sort((a, b) => a.localeCompare(b));
  }

  // 解析 loadout.json 的原始数据：结构不合法时返回 undefined
  function parseStoredState(value: unknown): StoredState | undefined {
    if (!value || typeof value !== "object") return undefined;
    const data = value as Partial<StoredState>;
    if (!Array.isArray(data.enabledTools)) return undefined; // enabledTools 必须是数组

    // 只保留字符串元素
    const enabledTools = data.enabledTools.filter((name): name is string => typeof name === "string");
    const enabledSkills = Array.isArray(data.enabledSkills)
      ? data.enabledSkills.filter((name): name is string => typeof name === "string")
      : undefined;
    const profileName = typeof data.profileName === "string" ? data.profileName : undefined;

    return { enabledTools, enabledSkills, profileName };
  }

  // 将内存状态序列化为可写入的 StoredState（排序后写入）
  function toStoredState(nextTools: Set<string>, nextSkills: Set<string>, profileName?: string): StoredState {
    const state: StoredState = {
      enabledTools: sorted(nextTools),
      enabledSkills: sorted(nextSkills),
    };
    if (profileName) state.profileName = profileName;
    return state;
  }

  // 读取用户预设配置文件；文件不存在或解析失败时返回空结构
  function readProfilesFile(): ProfilesFile {
    try {
      const parsed = JSON.parse(readFileSync(PROFILES_PATH, "utf8")) as Partial<ProfilesFile>;
      const profiles: Record<string, Profile> = {};
      if (parsed && typeof parsed === "object" && parsed.profiles && typeof parsed.profiles === "object") {
        for (const [name, value] of Object.entries(parsed.profiles)) {
          if (!value || typeof value !== "object") continue;
          const v = value as Partial<Profile>;
          if (!Array.isArray(v.enabledTools) || !Array.isArray(v.enabledSkills)) continue; // 跳过结构损坏的条目
          profiles[name] = {
            enabledTools: v.enabledTools.filter((n): n is string => typeof n === "string"),
            enabledSkills: v.enabledSkills.filter((n): n is string => typeof n === "string"),
            updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : new Date(0).toISOString(),
          };
        }
      }
      // defaultProfile 必须指向存在的预设才有效
      const defaultProfile =
        parsed && typeof parsed === "object" && typeof parsed.defaultProfile === "string" && profiles[parsed.defaultProfile]
          ? parsed.defaultProfile
          : undefined;
      // dirPresets：目录名(basename) -> 预设名，只保留非空字符串值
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
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return { profiles: {} }; // 文件不存在
      return { profiles: {} }; // 其他解析错误
    }
  }

  // 写入用户预设配置文件：键按字母序排序保证输出稳定
  function writeProfilesFile(file: ProfilesFile) {
    mkdirSync(join(homedir(), ".pi", "agent"), { recursive: true }); // 确保目录存在
    const ordered: ProfilesFile = { profiles: {} };
    if (file.defaultProfile) ordered.defaultProfile = file.defaultProfile;
    if (file.dirPresets && Object.keys(file.dirPresets).length > 0) ordered.dirPresets = file.dirPresets;
    for (const name of Object.keys(file.profiles).sort()) ordered.profiles[name] = file.profiles[name];
    writeFileSync(PROFILES_PATH, `${JSON.stringify(ordered, null, 2)}\n`, "utf8");
  }

  // 生成当前内存状态的快照（用于保存预设）
  function profileSnapshotFromCurrent(): Profile {
    return {
      enabledTools: sorted(enabledTools),
      enabledSkills: sorted(enabledSkills),
      updatedAt: new Date().toISOString(),
    };
  }

  // 按名字解析预设：内置预设动态展开，default 读取全局 loadout，其余查用户预设文件
  function profileForName(name: string): Profile | undefined {
    if (isLoadoutPresetName(name)) return presetProfile(name);
    if (name === "default") {
      const state = readGlobalLoadout();
      return state ? profileFromStoredState(state) : undefined;
    }
    return readProfilesFile().profiles[name];
  }

  // 判断是否为用户自定义预设名（非内置、非 default）
  function isUserProfileName(name: string | undefined): name is string {
    return !!name && !isLoadoutPresetName(name) && name !== "default";
  }

  // 当前会话状态是否与关联预设不一致（修改过但未重新保存）
  // 用 \u0001 连接排序后的名称进行比较，避免数组顺序差异造成误判
  function isCurrentDirty(): boolean {
    if (!currentProfileName) return false;
    const profile = profileForName(currentProfileName);
    if (!profile) return false;
    const tools = sorted(enabledTools).join("\u0001");
    const skills = sorted(enabledSkills).join("\u0001");
    return tools !== profile.enabledTools.join("\u0001") || skills !== profile.enabledSkills.join("\u0001");
  }

  // 把 ISO 时间格式化为相对时间（如 3m ago / 2h ago）
  function formatRelativeTime(iso: string): string {
    const then = Date.parse(iso);
    if (Number.isNaN(then)) return "unknown";
    const diffSec = Math.max(0, Math.floor((Date.now() - then) / 1000));
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }

  // 读取全局默认 loadout（loadout.json）；文件不存在或解析失败返回 undefined
  function readGlobalLoadout(): StoredState | undefined {
    try {
      return parseStoredState(JSON.parse(readFileSync(GLOBAL_LOADOUT_PATH, "utf8")));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      return undefined;
    }
  }

  // 读取扩展配置文件；文件缺失或损坏时回退空结构（导出目录回退 cwd）
  function readLoadoutConfig(): LoadoutConfig {
    try {
      return parseLoadoutConfig(readFileSync(LOADOUT_CONFIG_PATH, "utf8"));
    } catch {
      return {};
    }
  }

  // 写入全局默认 loadout
  function writeGlobalLoadout(state: StoredState) {
    mkdirSync(join(homedir(), ".pi", "agent"), { recursive: true });
    writeFileSync(GLOBAL_LOADOUT_PATH, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }

  // 集合差：next 中有而 previous 没有的元素（排序后返回）
  function setDifference(next: Set<string>, previous: Set<string>): string[] {
    return sorted([...next].filter((name) => !previous.has(name)));
  }

  // 计算新旧状态的差异
  function computeDiff(currentTools: Set<string>, targetTools: Set<string>, currentSkills: Set<string>, targetSkills: Set<string>): LoadoutDiff {
    return {
      toolsAdded: setDifference(targetTools, currentTools),
      toolsRemoved: setDifference(currentTools, targetTools),
      skillsAdded: setDifference(targetSkills, currentSkills),
      skillsRemoved: setDifference(currentSkills, targetSkills),
    };
  }

  // 差异是否非空
  function hasDiff(diff: LoadoutDiff): boolean {
    return diff.toolsAdded.length + diff.toolsRemoved.length + diff.skillsAdded.length + diff.skillsRemoved.length > 0;
  }

  // 仅内存生效：更新内存集合并同步给 Pi 运行时（不写盘）
  function applyEnabledInMemory(nextTools: Set<string>, nextSkills: Set<string>) {
    enabledTools = normalizeEnabledTools(nextTools);
    enabledSkills = normalizeEnabledSkills(nextSkills);
    skillLoadoutExplicit = true; // 一旦设置即视为显式启用技能过滤
    pi.setActiveTools([...enabledTools]);
  }

  // 提交 loadout 变更：归一化目标、计算差异、应用到内存、更新预设名与状态栏
  function commitLoadout(
    previousTools: Set<string>,
    previousSkills: Set<string>,
    nextTools: Set<string>,
    nextSkills: Set<string>,
    ctx: ExtensionContext,
    nextProfileName?: string | null,
  ): LoadoutDiff {
    const targetTools = normalizeEnabledTools(nextTools);
    const targetSkills = normalizeEnabledSkills(nextSkills);
    const diff = computeDiff(previousTools, targetTools, previousSkills, targetSkills);

    applyEnabledInMemory(targetTools, targetSkills);
    if (nextProfileName === null) currentProfileName = undefined; // 显式清除预设关联
    else if (typeof nextProfileName === "string") currentProfileName = nextProfileName;
    updateStatus(ctx);

    // 无变化且未指定预设名时，无需进一步处理
    if (!hasDiff(diff) && nextProfileName === undefined) return diff;

    return diff;
  }

  // 把当前选择保存为全局默认 loadout（写盘）
  function saveGlobalLoadout(nextTools: Set<string>, nextSkills: Set<string>, ctx: ExtensionContext) {
    const targetTools = normalizeEnabledTools(nextTools);
    const targetSkills = normalizeEnabledSkills(nextSkills);
    writeGlobalLoadout(toStoredState(targetTools, targetSkills, currentProfileName));
    ctx.ui.notify(
      `Saved default loadout: ${targetTools.size}/${allToolNames().length} tools, ${targetSkills.size}/${allSkillNames().length} skills enabled. Future sessions will use it.`,
      "info",
    );
  }

  // 应用内置预设（full/minimal）
  function applyPreset(name: LoadoutPresetName, ctx: ExtensionContext): LoadoutDiff {
    const previousTools = normalizeEnabledTools(activeToolNames());
    const previousSkills = normalizeEnabledSkills(activeSkillNames());
    const targetTools = presetTools(name);
    const targetSkills = presetSkills(name);
    const diff = commitLoadout(previousTools, previousSkills, targetTools, targetSkills, ctx, name);
    const label = name === "full" ? "Full" : "Minimal";
    const suffix = hasDiff(diff) ? " Next response may miss prompt cache." : " Nothing changed.";
    ctx.ui.notify(
      `${label} preset applied: ${targetTools.size}/${allToolNames().length} tools, ${targetSkills.size}/${allSkillNames().length} skills enabled.${suffix}`,
      "info",
    );
    return diff;
  }

  // 应用全局默认 loadout（loadout.json）；未保存时给出提示
  function applyDefaultLoadout(ctx: ExtensionContext): LoadoutDiff | undefined {
    const state = readGlobalLoadout();
    if (!state) {
      ctx.ui.notify(
        `No saved default loadout found. Checked ${GLOBAL_LOADOUT_PATH}. Use Ctrl+S in /loadout to save one.`,
        "warning",
      );
      return undefined;
    }

    const previousTools = normalizeEnabledTools(activeToolNames());
    const previousSkills = normalizeEnabledSkills(activeSkillNames());
    const targetTools = normalizeEnabledTools(state.enabledTools);
    // enabledSkills 缺失时回退为全部技能
    const targetSkills = state.enabledSkills ? normalizeEnabledSkills(state.enabledSkills) : new Set(allSkillNames());
    const diff = commitLoadout(previousTools, previousSkills, targetTools, targetSkills, ctx, state.profileName ?? null);
    const suffix = hasDiff(diff) ? " Next response may miss prompt cache." : " Nothing changed.";
    ctx.ui.notify(
      `Default loadout applied: ${targetTools.size}/${allToolNames().length} tools, ${targetSkills.size}/${allSkillNames().length} skills enabled.${suffix}`,
      "info",
    );
    return diff;
  }

  // 按名字应用预设：内置预设 / default / 用户预设分派
  function applyNamedLoadout(name: string, ctx: ExtensionContext): LoadoutDiff | undefined {
    if (isLoadoutPresetName(name)) return applyPreset(name, ctx);
    if (name === "default") return applyDefaultLoadout(ctx);

    const profile = readProfilesFile().profiles[name];
    if (!profile) {
      ctx.ui.notify(`Unknown loadout preset: ${name}. Try /loadout list.`, "warning");
      return undefined;
    }

    const previousTools = normalizeEnabledTools(activeToolNames());
    const previousSkills = normalizeEnabledSkills(activeSkillNames());
    const targetTools = normalizeEnabledTools(profile.enabledTools);
    const targetSkills = normalizeEnabledSkills(profile.enabledSkills);
    const diff = commitLoadout(previousTools, previousSkills, targetTools, targetSkills, ctx, name);
    const suffix = hasDiff(diff) ? " Next response may miss prompt cache." : " Nothing changed.";
    ctx.ui.notify(
      `Preset ${name} applied: ${targetTools.size}/${allToolNames().length} tools, ${targetSkills.size}/${allSkillNames().length} skills enabled.${suffix}`,
      "info",
    );
    return diff;
  }

  // 保存当前选择为用户预设（写预设文件），返回是否成功
  function saveUserProfile(name: string, nextTools: Set<string>, nextSkills: Set<string>, ctx: ExtensionContext) {
    const error = validateProfileName(name);
    if (error) {
      ctx.ui.notify(error, "warning");
      return false;
    }

    const file = readProfilesFile();
    file.profiles[name] = {
      enabledTools: sorted(normalizeEnabledTools(nextTools)),
      enabledSkills: sorted(normalizeEnabledSkills(nextSkills)),
      updatedAt: new Date().toISOString(),
    };
    writeProfilesFile(file);
    currentProfileName = name; // 保存后关联到当前预设
    updateStatus(ctx);
    ctx.ui.notify(`Saved loadout preset: ${name}`, "info");
    return true;
  }

  // 删除用户预设；内置预设不可删除
  function deleteUserProfile(name: string, ctx: ExtensionContext) {
    if (RESERVED_PROFILE_NAMES.has(name) || isLoadoutPresetName(name) || name === "default") {
      ctx.ui.notify(`Cannot delete built-in preset: ${name}`, "warning");
      return false;
    }

    const file = readProfilesFile();
    if (!file.profiles[name]) {
      ctx.ui.notify(`Unknown loadout preset: ${name}`, "warning");
      return false;
    }

    delete file.profiles[name];
    if (file.defaultProfile === name) delete file.defaultProfile; // 若被删预设是默认预设，一并清除
    writeProfilesFile(file);
    if (currentProfileName === name) currentProfileName = undefined; // 当前关联被删则解除关联
    updateStatus(ctx);
    ctx.ui.notify(`Deleted loadout preset: ${name}`, "info");
    return true;
  }

  // 格式化预设列表文本（/loadout list 输出）
  function formatProfileList(): string {
    const lines = ["Loadout presets:"];
    lines.push(`  full      built-in · ${allToolNames().length}/${allToolNames().length} tools · ${allSkillNames().length}/${allSkillNames().length} skills`);
    lines.push(`  minimal   built-in · ${presetTools("minimal").size}/${allToolNames().length} tools · ${presetSkills("minimal").size}/${allSkillNames().length} skills`);
    const defaultState = readGlobalLoadout();
    lines.push(
      defaultState
        ? `  default   global · ${normalizeEnabledTools(defaultState.enabledTools).size}/${allToolNames().length} tools · ${normalizeEnabledSkills(defaultState.enabledSkills ?? allSkillNames()).size}/${allSkillNames().length} skills`
        : "  default   global · not saved",
    );

    // 用户预设：名字后带 * 表示当前正在使用的预设
    const profiles = readProfilesFile().profiles;
    for (const name of Object.keys(profiles).sort()) {
      const profile = profiles[name];
      lines.push(
        `  ${name}${currentProfileName === name ? " *" : ""}  user · ${normalizeEnabledTools(profile.enabledTools).size}/${allToolNames().length} tools · ${normalizeEnabledSkills(profile.enabledSkills).size}/${allSkillNames().length} skills · updated ${formatRelativeTime(profile.updatedAt)}`,
      );
    }
    return lines.join("\n");
  }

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
    // 默认链兜底：未关联预设时 defaultProfile 有效 → 真正应用（原逻辑只关联名字）
    const fallback = resolveDefaultProfile(file, currentProfileName);
    if (fallback) {
      enabledTools = normalizeEnabledTools(fallback.tools);
      enabledSkills = normalizeEnabledSkills(fallback.skills);
      skillLoadoutExplicit = true;
      currentProfileName = fallback.name;
    }
    pi.setActiveTools([...enabledTools]);
  }

  // 更新状态栏：显示 当前/总数 与预设名（带 * 表示有未保存修改）
  function updateStatus(ctx: ExtensionContext) {
    const counts = `${activeToolNames().length}/${allToolNames().length} tools · ${activeSkillNames().length}/${allSkillNames().length} skills`;
    const prefix = currentProfileName ? `${currentProfileName}${isCurrentDirty() ? "*" : ""} · ` : "";
    ctx.ui.setStatus("loadout", `${prefix}${counts}`);
  }

  // 会话启动：恢复 loadout 并更新状态栏
  pi.on("session_start", async (_event, ctx) => {
    restoreFromGlobal(ctx);
    updateStatus(ctx);
  });

  // 会话树变化（如派生子会话）：同样恢复并更新
  pi.on("session_tree", async (_event, ctx) => {
    restoreFromGlobal(ctx);
    updateStatus(ctx);
  });

  // 每次 provider 请求发出前触发：应用工具定义覆盖（整体替换，原位修改）
  pi.on("before_provider_request", async (event) => {
    const toolOverrides = readLoadoutConfig().overrides?.tools;
    if (toolOverrides && Object.keys(toolOverrides).length > 0) {
      const rewritten = overrideToolDefinitionsInPayload(event.payload, toolOverrides);
      if (rewritten !== undefined) event.payload = rewritten;
    }
    return undefined; // 原位修改已作用于 event.payload，框架保留原引用（覆盖即生效）
  });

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

  // 格式化当前状态文本（/loadout status 输出）
  function formatStatus(): string {
    const activeTools = new Set(activeToolNames());
    const activeSkills = new Set(activeSkillNames());
    const lines: string[] = [];
    lines.push(
      `Active: ${activeTools.size}/${allToolNames().length} tools · ${activeSkills.size}/${allSkillNames().length} skills`,
    );

    // 按来源分组展示工具，●=启用 ○=禁用
    const toolGroups = groupTools(allTools());
    if (toolGroups.length > 0) {
      lines.push("", "Tools:");
      for (const group of toolGroups) {
        const on = group.tools.filter((t) => activeTools.has(t.name)).length;
        lines.push(`  ${group.label} (${on}/${group.tools.length})`);
        for (const t of group.tools) {
          lines.push(`    ${activeTools.has(t.name) ? "●" : "○"} ${t.name}`);
        }
      }
    }

    // 按来源分组展示技能
    const skillGroups = groupSkills(allSkills());
    if (skillGroups.length > 0) {
      lines.push("", "Skills:");
      for (const group of skillGroups) {
        const on = group.skills.filter((s) => activeSkills.has(s.name)).length;
        lines.push(`  ${group.label} (${on}/${group.skills.length})`);
        for (const s of group.skills) {
          lines.push(`    ${activeSkills.has(s.name) ? "●" : "○"} ${s.name}`);
        }
      }
    }

    return lines.join("\n");
  }

  // /loadout help 的帮助文本
  function loadoutHelp(): string {
    return [
      "/loadout commands:",
      "  /loadout          Open interactive picker",
      "  /loadout full     Enable every available tool and skill",
      "  /loadout minimal  Enable only built-in tools and skills",
      "  /loadout default  Apply saved global default loadout",
      "  /loadout save <name>    Save current loadout as user preset",
      "  /loadout use <name>     Apply built-in, default, or user preset",
      "  /loadout list           List built-in and user presets",
      "  /loadout delete <name>  Delete user preset",
      "  /loadout status   Print current active tools and skills",
      "  /loadout reset    Alias for /loadout full",
      "  /loadout help     Show this help",
    ].join("\n");
  }

  // /loadout 子命令自动补全列表
  const LOADOUT_SUBCOMMANDS: { value: string; label: string; description: string }[] = [
    { value: "full", label: "full", description: "Enable every available tool and skill" },
    { value: "minimal", label: "minimal", description: "Enable only built-in tools and skills" },
    { value: "default", label: "default", description: "Apply saved global default loadout" },
    { value: "save", label: "save", description: "Save current loadout as user preset" },
    { value: "use", label: "use", description: "Apply built-in, default, or user preset" },
    { value: "list", label: "list", description: "List built-in and user presets" },
    { value: "delete", label: "delete", description: "Delete user preset" },
    { value: "rm", label: "rm", description: "Delete user preset" },
    { value: "preset", label: "preset", description: "Apply a named preset" },
    { value: "preset full", label: "preset full", description: "Enable every available tool and skill" },
    { value: "preset minimal", label: "preset minimal", description: "Enable only built-in tools and skills" },
    { value: "preset default", label: "preset default", description: "Apply saved global default loadout" },
    { value: "status", label: "status", description: "Print current active tools and skills" },
    { value: "reset", label: "reset", description: "Alias for /loadout full" },
    { value: "help", label: "help", description: "Show /loadout subcommand list" },
  ];

  // 注册 /loadout 命令
  pi.registerCommand("loadout", {
    description: "Select active tools and skills for this session",
    // 参数自动补全：内置子命令 + 用户预设（use/preset/delete + 名字）
    getArgumentCompletions: (argumentPrefix: string) => {
      const prefix = argumentPrefix.toLowerCase();
      const profileItems = Object.keys(readProfilesFile().profiles).flatMap((name) => [
        { value: `use ${name}`, label: `use ${name}`, description: "Apply user preset" },
        { value: `preset ${name}`, label: `preset ${name}`, description: "Apply user preset" },
        { value: `delete ${name}`, label: `delete ${name}`, description: "Delete user preset" },
      ]);
      return [...LOADOUT_SUBCOMMANDS, ...profileItems].filter((item) => item.value.toLowerCase().startsWith(prefix));
    },
    // 命令处理器
    handler: async (args, ctx) => {
      // 解析子命令与参数
      const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const subcommand = words[0] ?? "";

      // 帮助
      if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
        ctx.ui.notify(loadoutHelp(), "info");
        return;
      }

      // 状态
      if (subcommand === "status") {
        ctx.ui.notify(formatStatus(), "info");
        return;
      }

      // full / reset（reset 是 full 的别名）
      if (subcommand === "reset" || subcommand === "full") {
        applyPreset("full", ctx);
        return;
      }

      // minimal
      if (subcommand === "minimal") {
        applyPreset("minimal", ctx);
        return;
      }

      // default：应用全局默认 loadout
      if (subcommand === "default") {
        applyDefaultLoadout(ctx);
        return;
      }

      // list：列出所有预设
      if (subcommand === "list") {
        ctx.ui.notify(formatProfileList(), "info");
        return;
      }

      // save <name>：保存当前选择为用户预设；省略名字时用当前预设名
      if (subcommand === "save") {
        const name = words[1] ?? (isUserProfileName(currentProfileName) ? currentProfileName : "");
        if (!name) {
          ctx.ui.notify("Usage: /loadout save <name>", "warning");
          return;
        }
        saveUserProfile(name, normalizeEnabledTools(activeToolNames()), normalizeEnabledSkills(activeSkillNames()), ctx);
        return;
      }

      // use <name>：应用内置/default/用户预设
      if (subcommand === "use") {
        const name = words[1] ?? "";
        if (!name) {
          ctx.ui.notify("Usage: /loadout use <name>", "warning");
          return;
        }
        applyNamedLoadout(name, ctx);
        return;
      }

      // delete/rm <name>：删除用户预设
      if (subcommand === "delete" || subcommand === "rm") {
        const name = words[1] ?? "";
        if (!name) {
          ctx.ui.notify(`Usage: /loadout ${subcommand} <name>`, "warning");
          return;
        }
        deleteUserProfile(name, ctx);
        return;
      }

      // preset <name>：应用命名预设（内置或用户）
      if (subcommand === "preset") {
        const presetName = words[1] ?? "";
        if (presetName) {
          applyNamedLoadout(presetName, ctx);
          return;
        }
        ctx.ui.notify("Usage: /loadout preset <name>", "warning");
        return;
      }

      // 未知子命令
      if (subcommand !== "") {
        ctx.ui.notify(
          `Unknown subcommand: "${subcommand}". Try /loadout, /loadout list, /loadout save <name>, /loadout use <name>, or /loadout help.`,
          "warning",
        );
        return;
      }

      // ---- 无参数：打开交互式选择器 ----
      const tools = allTools();
      const skills = allSkills();
      if (tools.length === 0 && skills.length === 0) {
        ctx.ui.notify("No tools or skills available.", "warning");
        return;
      }

      // 按来源分组，供树状列表使用
      const toolGroups = groupTools(tools);
      const skillGroups = groupSkills(skills);
      // 草稿状态：选择器关闭前临时修改的集合（初始为当前激活状态）
      const draftEnabledTools = normalizeEnabledTools(activeToolNames());
      const draftEnabledSkills = normalizeEnabledSkills(skillLoadoutExplicit ? enabledSkills : allSkillNames());
      // 行 ID -> 行引用，供事件回调查找
      const rowRefs = new Map<RowId, RowRef>();

      // 工具分组的三态值：全部启用/全部禁用/部分启用
      function toolGroupValue(group: ToolGroup): "enabled" | "disabled" | "partial" {
        const count = group.tools.filter((tool) => draftEnabledTools.has(tool.name)).length;
        if (count === 0) return "disabled";
        if (count === group.tools.length) return "enabled";
        return "partial";
      }

      // 技能分组的三态值
      function skillGroupValue(group: SkillGroup): "enabled" | "disabled" | "partial" {
        const count = group.skills.filter((skill) => draftEnabledSkills.has(skill.name)).length;
        if (count === 0) return "disabled";
        if (count === group.skills.length) return "enabled";
        return "partial";
      }

      // 折叠状态：默认展开，用户可折叠/展开分组
      const collapsedToolGroups = new Set<string>();
      const collapsedSkillGroups = new Set<string>();
      let searchQuery = ""; // 当前搜索词
      let pane: Pane = tools.length > 0 ? "tools" : "skills"; // 默认页签：有工具则从工具页开始
      // 工具覆盖配置（TUI 行显示用，仅读一次）
      const toolOverrides = readLoadoutConfig().overrides?.tools;

      // 搜索匹配
      function matchesQuery(text: string): boolean {
        return fuzzyMatch(searchQuery, text).matches;
      }
      let visibleRowIds: RowId[] = []; // 当前可见行（渲染与索引用）
      const paneSelectedIndex: Record<Pane, number> = { tools: 0, skills: 0, presets: 0 }; // 每个页签记住选中行

      // 工具分组行描述
      function toolGroupDescription(group: ToolGroup): string {
        const count = group.tools.filter((tool) => draftEnabledTools.has(tool.name)).length;
        const collapsed = collapsedToolGroups.has(group.key) ? "collapsed" : "expanded";
        return `${group.label} · ${count}/${group.tools.length} enabled · ${collapsed} · Space toggles group · Enter expands/collapses`;
      }

      // 技能分组行描述
      function skillGroupDescription(group: SkillGroup): string {
        const count = group.skills.filter((skill) => draftEnabledSkills.has(skill.name)).length;
        const collapsed = collapsedSkillGroups.has(group.key) ? "collapsed" : "expanded";
        return `${group.label} · ${count}/${group.skills.length} enabled · ${collapsed} · Space toggles group · Enter expands/collapses`;
      }

      // 构建工具页的列表条目：分组行 + 组内工具行（支持折叠/搜索过滤）
      function buildToolItems(): SettingItem[] {
        const items: SettingItem[] = [];
        const query = searchQuery.trim();

        for (const group of toolGroups) {
          // 搜索时：组名匹配则显示整组，否则只看组内工具名是否匹配
          const groupMatch = query === "" || matchesQuery(group.label);
          const tools =
            query === "" || groupMatch ? group.tools : group.tools.filter((tool) => matchesQuery(tool.name));
          if (query !== "" && !groupMatch && tools.length === 0) continue; // 搜索无结果则跳过

          const groupId = `group:${group.key}` as RowId;
          const collapsed = query === "" && collapsedToolGroups.has(group.key); // 搜索时强制展开
          rowRefs.set(groupId, { kind: "toolGroup", group });
          visibleRowIds.push(groupId);
          items.push({
            id: groupId,
            label: `${collapsed ? "▸" : "▾"} ${group.label}`,
            description: toolGroupDescription(group),
            currentValue: toolGroupValue(group),
            values: ["enabled", "disabled"],
          });

          if (collapsed) continue; // 折叠时不渲染子项

          // 组内工具行，用树状分支符缩进显示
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
        }

        return items;
      }

      // 构建技能页的列表条目（结构与工具页类似）
      function buildSkillItems(): SettingItem[] {
        const items: SettingItem[] = [];
        const query = searchQuery.trim();

        for (const group of skillGroups) {
          const groupMatch = query === "" || matchesQuery(group.label);
          const skills =
            query === "" || groupMatch ? group.skills : group.skills.filter((skill) => matchesQuery(skill.name));
          if (query !== "" && !groupMatch && skills.length === 0) continue;

          const groupId = `skillgroup:${group.key}` as RowId;
          const collapsed = query === "" && collapsedSkillGroups.has(group.key);
          rowRefs.set(groupId, { kind: "skillGroup", group });
          visibleRowIds.push(groupId);
          items.push({
            id: groupId,
            label: `${collapsed ? "▸" : "▾"} ${group.label}`,
            description: skillGroupDescription(group),
            currentValue: skillGroupValue(group),
            values: ["enabled", "disabled"],
          });

          if (collapsed) continue;

          skills.forEach((skill, index) => {
            const skillId = `skill:${skill.name}` as RowId;
            const branch = index === skills.length - 1 ? "╰─" : "├─";
            rowRefs.set(skillId, { kind: "skill", group, skill });
            visibleRowIds.push(skillId);
            items.push({
              id: skillId,
              label: `  ${branch} ${skill.name}`,
              description: `${skill.description ? `${group.label} · ${skill.description}` : group.label} · Space toggles skill`,
              currentValue: draftEnabledSkills.has(skill.name) ? "enabled" : "disabled",
              values: ["enabled", "disabled"],
            });
          });
        }

        return items;
      }

      // 构建预设页的列表条目：内置 full/minimal + default + 用户预设
      function buildPresetItems(): SettingItem[] {
        const items: SettingItem[] = [];
        const query = searchQuery.trim();
        const defaultState = readGlobalLoadout();
        const presets: Array<{ name: string; source: "builtin" | "default" | "user"; profile?: Profile }> = [
          { name: "full", source: "builtin", profile: presetProfile("full") },
          { name: "minimal", source: "builtin", profile: presetProfile("minimal") },
          { name: "default", source: "default", profile: defaultState ? profileFromStoredState(defaultState) : undefined },
          ...Object.entries(readProfilesFile().profiles).map(([name, profile]) => ({ name, source: "user" as const, profile })),
        ];

        for (const preset of presets) {
          if (query !== "" && !matchesQuery(preset.name) && !matchesQuery(preset.source)) continue;
          const presetId = `preset:${preset.name}` as RowId;
          const toolsCount = preset.profile ? normalizeEnabledTools(preset.profile.enabledTools).size : 0;
          const skillsCount = preset.profile ? normalizeEnabledSkills(preset.profile.enabledSkills).size : 0;
          rowRefs.set(presetId, { kind: "preset", ...preset });
          visibleRowIds.push(presetId);
          items.push({
            id: presetId,
            label: preset.name,
            // 描述按来源区分：用户预设显示更新时间/删除提示；default 显示是否已保存；内置显示数量
            description:
              preset.source === "user"
                ? `${toolsCount}/${allToolNames().length} tools · ${skillsCount}/${allSkillNames().length} skills · updated ${formatRelativeTime(preset.profile?.updatedAt ?? "")} · Space/Enter applies · Ctrl+D deletes`
                : preset.source === "default"
                  ? preset.profile
                    ? `${toolsCount}/${allToolNames().length} tools · ${skillsCount}/${allSkillNames().length} skills · saved global default · Space/Enter applies`
                    : `No global default saved at ${GLOBAL_LOADOUT_PATH} · Ctrl+S saves one`
                  : `${toolsCount}/${allToolNames().length} tools · ${skillsCount}/${allSkillNames().length} skills · built-in · Space/Enter applies`,
            // 当前正在使用的预设显示 active（有未保存修改时 active*）
            currentValue: currentProfileName === preset.name ? (isCurrentDirty() ? "active*" : "active") : preset.source,
            values: ["apply"],
          });
        }

        return items;
      }

      // 根据当前页签构建对应条目，并重建可见行索引
      function buildItems(): SettingItem[] {
        visibleRowIds = [];
        rowRefs.clear();
        if (pane === "tools") return buildToolItems();
        if (pane === "skills") return buildSkillItems();
        return buildPresetItems();
      }

      // 记录进入选择器前的初始状态，用于比较是否有变化
      const initialEnabledTools = normalizeEnabledTools(activeToolNames());
      const initialEnabledSkills = normalizeEnabledSkills(activeSkillNames());

      // 打开交互式选择器（自定义 TUI 组件）
      const result = await ctx.ui.custom<LoadoutResult | undefined>((tui, theme, _keybindings, done) => {
        let settingsList: SettingsList; // 主列表组件（延迟初始化，因为需要构建好的条目）
        let selectedIndex = paneSelectedIndex[pane]; // 当前选中行
        let helpVisible = false; // 快捷键帮助面板是否可见
        const items = buildItems(); // 当前条目列表
        const headerText = new Text("", 1, 0); // 页签标题
        const searchLabel = new Text("", 1, 0); // 搜索提示
        const searchInput = new Input(); // 搜索输入框
        searchInput.focused = true;
        const hintText = new Text("", 1, 0); // 底部快捷键提示
        const cacheNoteText = new Text("", 1, 0); // 提示缓存警告

        // 更新顶部标题与提示文字（随页签变化）
        function updateHeader() {
          const toolsLabel = pane === "tools" ? theme.fg("accent", theme.bold("[Tools]")) : theme.fg("dim", "Tools");
          const skillsLabel = pane === "skills" ? theme.fg("accent", theme.bold("[Skills]")) : theme.fg("dim", "Skills");
          const presetsLabel = pane === "presets" ? theme.fg("accent", theme.bold("[Presets]")) : theme.fg("dim", "Presets");
          headerText.setText(`${toolsLabel}  ${skillsLabel}  ${presetsLabel}`);
          // 预设页的搜索框兼作新预设名输入
          searchLabel.setText(theme.fg("dim", pane === "presets" ? "Filter presets, or type a name then Ctrl+P to save:" : "Search (filter by tool, skill, or extension name):"));
          hintText.setText(
            theme.fg(
              "dim",
              pane === "presets"
                ? "Type to filter or name • Tab switch pane • Space/Enter apply • Ctrl+P save • Ctrl+D delete • ? shortcuts • Esc clear/close"
                : "Type to search • Tab switch pane • Space toggle • Enter collapse • Ctrl+S save default • ? shortcuts • Esc clear/close",
            ),
          );
          cacheNoteText.setText(
            theme.fg(
              "warning",
              "Note: Changing loadout will make next response slower and cost more due to prompt cache miss.",
            ),
          );
        }

        // 钳制并同步选中索引（兼容列表重建后的边界）
        function setSettingsSelectedIndex() {
          selectedIndex = Math.max(0, Math.min(selectedIndex, Math.max(items.length - 1, 0)));
          paneSelectedIndex[pane] = selectedIndex;
          (settingsList as unknown as { selectedIndex: number }).selectedIndex = selectedIndex;
        }

        // 从列表内部同步选中索引
        function syncSelectedIndex() {
          selectedIndex = (settingsList as unknown as { selectedIndex: number }).selectedIndex;
          paneSelectedIndex[pane] = selectedIndex;
        }

        // 重建列表条目（折叠/搜索/切换页签后调用）；preferredId 用于把选中行定位到指定行
        function rebuildItems(preferredId?: RowId) {
          const nextItems = buildItems();
          items.splice(0, items.length, ...nextItems);

          selectedIndex = paneSelectedIndex[pane];
          if (preferredId) {
            const preferredIndex = visibleRowIds.indexOf(preferredId);
            if (preferredIndex !== -1) selectedIndex = preferredIndex;
          }

          updateHeader();
          setSettingsSelectedIndex();
          tui.requestRender();
        }

        // 刷新所有行的当前值/描述（勾选变化后调用）
        function refreshValues() {
          if (pane === "tools") {
            for (const group of toolGroups) {
              const groupId = `group:${group.key}`;
              settingsList.updateValue(groupId, toolGroupValue(group)); // 更新分组三态
              const item = items.find((item) => item.id === groupId);
              if (item) item.description = toolGroupDescription(group);

              for (const tool of group.tools) {
                settingsList.updateValue(
                  `tool:${tool.name}`,
                  draftEnabledTools.has(tool.name) ? "enabled" : "disabled",
                );
              }
            }
          } else if (pane === "skills") {
            for (const group of skillGroups) {
              const groupId = `skillgroup:${group.key}`;
              settingsList.updateValue(groupId, skillGroupValue(group));
              const item = items.find((item) => item.id === groupId);
              if (item) item.description = skillGroupDescription(group);

              for (const skill of group.skills) {
                settingsList.updateValue(
                  `skill:${skill.name}`,
                  draftEnabledSkills.has(skill.name) ? "enabled" : "disabled",
                );
              }
            }
          }
          tui.requestRender();
        }

        // Enter 键行为：折叠/展开选中的分组；预设行则直接应用
        function toggleSelectedGroupCollapse() {
          const selectedId = visibleRowIds[selectedIndex];
          const row = rowRefs.get(selectedId);
          if (!row) return;

          // 工具分组（选中工具行时定位到其所属分组）
          if (row.kind === "toolGroup" || row.kind === "tool") {
            const groupId = `group:${row.group.key}` as RowId;
            if (collapsedToolGroups.has(row.group.key)) collapsedToolGroups.delete(row.group.key);
            else collapsedToolGroups.add(row.group.key);
            rebuildItems(groupId);
            return;
          }

          // 技能分组
          if (row.kind === "skillGroup" || row.kind === "skill") {
            const groupId = `skillgroup:${row.group.key}` as RowId;
            if (collapsedSkillGroups.has(row.group.key)) collapsedSkillGroups.delete(row.group.key);
            else collapsedSkillGroups.add(row.group.key);
            rebuildItems(groupId);
            return;
          }

          applyPresetRow(row); // 预设行：直接应用
        }

        // 应用选中的预设行：把预设内容写入草稿并立即生效
        function applyPresetRow(row: Extract<RowRef, { kind: "preset" }>) {
          if (!row.profile) {
            ctx.ui.notify(`No saved ${row.name} loadout found.`, "warning");
            return;
          }

          // 清空草稿并填入预设的工具/技能
          draftEnabledTools.clear();
          for (const name of normalizeEnabledTools(row.profile.enabledTools)) draftEnabledTools.add(name);
          draftEnabledSkills.clear();
          for (const name of normalizeEnabledSkills(row.profile.enabledSkills)) draftEnabledSkills.add(name);
          applyEnabledInMemory(draftEnabledTools, draftEnabledSkills);
          // default 预设应用后，关联名恢复为全局 loadout 里记录的预设名
          if (row.source === "default") {
            currentProfileName = readGlobalLoadout()?.profileName;
          } else {
            currentProfileName = row.name;
          }
          updateStatus(ctx);
          cacheNoteText.setText(theme.fg("warning", "Applied preset. Local session save happens when selector closes; next response may miss prompt cache."));
          rebuildItems(`preset:${row.name}` as RowId);
        }

        // Tab 切换页签：tools -> skills -> presets -> tools
        function switchPane() {
          syncSelectedIndex(); // 先记住当前页签的选中行
          pane = pane === "tools" ? "skills" : pane === "skills" ? "presets" : "tools";
          selectedIndex = paneSelectedIndex[pane];
          rebuildItems();
        }

        // 搜索词变化后：回到列表顶部并重建
        function applySearch() {
          paneSelectedIndex[pane] = 0;
          selectedIndex = 0;
          rebuildItems();
        }

        // 列表主题：自定义光标、分组/工具行样式、值标签样式
        const listTheme: SettingsListTheme = {
          cursor: theme.fg("accent", "→ "),
          label: (text: string, selected: boolean) => {
            const trimmed = text.trimStart();
            if (trimmed.startsWith("▸") || trimmed.startsWith("▾")) {
              // 分组行：加粗并着色
              const styled = theme.bold(text);
              return selected ? theme.fg("accent", styled) : theme.fg("borderAccent", styled);
            }
            if (trimmed.startsWith("├") || trimmed.startsWith("╰")) {
              // 组内子行：普通文本
              return selected ? theme.fg("accent", text) : theme.fg("text", text);
            }
            return selected ? theme.fg("accent", text) : text;
          },
          value: (text: string, selected: boolean) => {
            // 值标签：enabled/partial/disabled 用不同颜色图标
            const trimmed = text.trim();
            if (trimmed === "enabled") return theme.fg(selected ? "accent" : "success", "● enabled");
            if (trimmed === "partial") return theme.fg(selected ? "accent" : "warning", "◐ partial");
            if (trimmed === "disabled") return theme.fg(selected ? "accent" : "dim", "○ disabled");
            return selected ? theme.fg("accent", text) : theme.fg("muted", text);
          },
          description: (text: string) => theme.fg("dim", text),
          hint: (text: string) =>
            theme.fg("dim", text.replace("Enter/Space to change", "Space to change · Enter collapse/expand")),
        };

        // 初始化列表：条目变化时同步草稿状态并立即生效（内存级）
        settingsList = new SettingsList(
          items,
          Math.min(Math.max(items.length, 1), 18), // 可见高度：至少 1 行，最多 18 行
          listTheme,
          (id, newValue) => {
            const row = rowRefs.get(id as RowId);
            if (!row) return;

            // 预设行：直接应用
            if (row.kind === "preset") {
              applyPresetRow(row);
              return;
            }

            // 分组行：整组启用/禁用；工具/技能行：单个切换
            if (row.kind === "toolGroup") {
              for (const tool of row.group.tools) {
                if (newValue === "enabled") draftEnabledTools.add(tool.name);
                else draftEnabledTools.delete(tool.name);
              }
            } else if (row.kind === "tool") {
              if (newValue === "enabled") draftEnabledTools.add(row.tool.name);
              else draftEnabledTools.delete(row.tool.name);
            } else if (row.kind === "skillGroup") {
              for (const skill of row.group.skills) {
                if (newValue === "enabled") draftEnabledSkills.add(skill.name);
                else draftEnabledSkills.delete(skill.name);
              }
            } else if (newValue === "enabled") {
              draftEnabledSkills.add(row.skill.name);
            } else {
              draftEnabledSkills.delete(row.skill.name);
            }

            // 立即生效到内存，刷新列表显示
            applyEnabledInMemory(draftEnabledTools, draftEnabledSkills);
            updateStatus(ctx);
            refreshValues();
            // 与初始状态相比有变化时，显示提示缓存警告
            if (hasDiff(computeDiff(initialEnabledTools, draftEnabledTools, initialEnabledSkills, draftEnabledSkills))) {
              cacheNoteText.setText(
                theme.fg(
                  "warning",
                  "Applied. Local session save happens when selector closes; next response may miss prompt cache.",
                ),
              );
            }
          },
          // 列表完成（关闭）时返回当前草稿
          () => done({ enabledTools: new Set(draftEnabledTools), enabledSkills: new Set(draftEnabledSkills) }),
        );

        // 主界面容器：标题/搜索/提示/列表垂直堆叠，上下加动态边框
        updateHeader();
        const container = new Container();
        container.addChild(new DynamicBorder((s: string) => theme.fg("borderAccent", s)));
        container.addChild(headerText);
        container.addChild(searchLabel);
        container.addChild(searchInput);
        container.addChild(hintText);
        container.addChild(cacheNoteText);
        container.addChild(settingsList);
        container.addChild(new DynamicBorder((s: string) => theme.fg("borderAccent", s)));

        // 快捷键帮助容器（按 ? 打开）
        const helpContainer = new Container();
        const helpTitle = new Text(theme.fg("accent", theme.bold("Loadout shortcuts")), 1, 0);
        const helpBody = new Text(
          [
            theme.fg("borderAccent", "Global"),
            `  ${theme.bold("Tab")}      Switch Tools / Skills / Presets`,
            `  ${theme.bold("↑ ↓")}      Navigate`,
            `  ${theme.bold("Type")}     Search / filter (Presets: also the new preset name)`,
            `  ${theme.bold("Ctrl+S")}   Save current selection as global default`,
            `  ${theme.bold("Esc")}      Clear search, or close picker`,
            "",
            theme.fg("borderAccent", "Tools / Skills"),
            `  ${theme.bold("Space")}    Toggle selected item or group`,
            `  ${theme.bold("Enter")}    Expand / collapse selected group`,
            "",
            theme.fg("borderAccent", "Presets"),
            `  ${theme.bold("Space")}    Apply selected preset`,
            `  ${theme.bold("Enter")}    Apply selected preset`,
            `  ${theme.bold("Ctrl+P")}   Save current selection as the typed preset name`,
            `  ${theme.bold("Ctrl+D")}   Delete selected user preset`,
          ].join("\n"),
          1,
          0,
        );
        const helpHint = new Text(theme.fg("dim", "? or Esc to close"), 1, 0);
        helpContainer.addChild(new DynamicBorder((s: string) => theme.fg("borderAccent", s)));
        helpContainer.addChild(helpTitle);
        helpContainer.addChild(helpBody);
        helpContainer.addChild(helpHint);
        helpContainer.addChild(new DynamicBorder((s: string) => theme.fg("borderAccent", s)));

        // 返回自定义组件：渲染 + 失效 + 输入处理
        return {
          render: (width: number) => (helpVisible ? helpContainer.render(width) : container.render(width)),
          invalidate: () => container.invalidate(),
          handleInput(data: string) {
            // 帮助面板打开时：? 或 Esc 关闭
            if (helpVisible) {
              if (data === "?" || matchesKey(data, Key.escape)) {
                helpVisible = false;
                tui.requestRender();
              }
              return;
            }

            // ? 打开帮助面板
            if (data === "?") {
              helpVisible = true;
              tui.requestRender();
              return;
            }

            // Ctrl+P：把当前选择保存为搜索框里输入的名字（预设页）
            if (matchesKey(data, Key.ctrl("p"))) {
              const name = searchInput.getValue().trim() || (isUserProfileName(currentProfileName) ? currentProfileName : "");
              if (!name) {
                ctx.ui.notify("Type a preset name in the search field, then press Ctrl+P to save.", "warning");
                return;
              }
              if (saveUserProfile(name, draftEnabledTools, draftEnabledSkills, ctx) && pane === "presets") {
                rebuildItems(`preset:${name}` as RowId);
              }
              return;
            }

            // Ctrl+D（仅预设页）：删除选中的用户预设
            if (pane === "presets" && matchesKey(data, Key.ctrl("d"))) {
              const selectedId = visibleRowIds[selectedIndex];
              const row = rowRefs.get(selectedId);
              if (!row || row.kind !== "preset") return;
              if (row.source !== "user") {
                ctx.ui.notify(`Cannot delete built-in preset: ${row.name}`, "warning");
                return;
              }
              if (deleteUserProfile(row.name, ctx)) rebuildItems();
              return;
            }

            // Ctrl+S：把当前选择保存为全局默认 loadout
            if (matchesKey(data, Key.ctrl("s"))) {
              try {
                applyEnabledInMemory(draftEnabledTools, draftEnabledSkills);
                updateStatus(ctx);
                saveGlobalLoadout(draftEnabledTools, draftEnabledSkills, ctx);
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                ctx.ui.notify(`Failed to save default loadout: ${message}`, "error");
              }
              return;
            }

            // Tab：切换页签
            if (matchesKey(data, Key.tab)) {
              switchPane();
              return;
            }

            // Esc：有搜索词时先清空搜索；否则关闭选择器
            if (matchesKey(data, Key.escape)) {
              if (searchQuery !== "") {
                searchInput.setValue("");
                searchQuery = "";
                applySearch();
                return;
              }
              done({ enabledTools: new Set(draftEnabledTools), enabledSkills: new Set(draftEnabledSkills) });
              return;
            }

            // 导航与切换键交给列表处理；其余按键（可打印字符、删除词等）进入搜索框
            if (matchesKey(data, Key.up) || matchesKey(data, Key.down) || data === " ") {
              settingsList.handleInput(data);
              syncSelectedIndex();
              tui.requestRender();
              return;
            }

            // Enter：折叠/展开分组（或应用预设）
            if (matchesKey(data, Key.enter)) {
              toggleSelectedGroupCollapse();
              return;
            }

            // 其他输入：交给搜索框，搜索词变化后重建列表
            const before = searchInput.getValue();
            searchInput.handleInput(data);
            const after = searchInput.getValue();
            if (after !== before) {
              searchQuery = after;
              applySearch();
            } else {
              tui.requestRender();
            }
          },
        };
      });

      // 选择器关闭后提交最终状态（与初始状态比较，有变化才真正生效）
      commitLoadout(
        initialEnabledTools,
        initialEnabledSkills,
        result?.enabledTools ?? draftEnabledTools,
        result?.enabledSkills ?? draftEnabledSkills,
        ctx,
      );
    },
  });
}
