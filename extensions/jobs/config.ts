import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface JobsConfig {
  enabledTools: string[];
  thresholdMs: number;
  maxConcurrent: number;
  maxOutputBytes: number;
  injectThrottleMs: number;
  wakeOnIdle: boolean;
  syncTimeoutFactor: number;
}

export const DEFAULTS: JobsConfig = {
  enabledTools: ["bash", "powershell"],
  thresholdMs: 15000,
  maxConcurrent: 8,
  maxOutputBytes: 8192,
  injectThrottleMs: 500,
  wakeOnIdle: true,
  syncTimeoutFactor: 2,
};

/** 与 pi 的 getAgentDir() 同逻辑：PI_CODING_AGENT_DIR 优先，否则 ~/.pi/agent */
export function agentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (env) return env;
  return join(homedir(), ".pi", "agent");
}

export function configPath(): string {
  return join(agentDir(), "jobs.json");
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** 逐字段类型 + 范围校验，非法字段回退默认；绝不抛 */
export function parseConfig(raw: unknown): JobsConfig {
  const cfg: JobsConfig = { ...DEFAULTS, enabledTools: [...DEFAULTS.enabledTools] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return cfg;
  const r = raw as Record<string, unknown>;

  if (Array.isArray(r.enabledTools) && r.enabledTools.every((t) => typeof t === "string")) {
    cfg.enabledTools = [...new Set(r.enabledTools as string[])];
  }
  if (isFiniteNumber(r.thresholdMs) && r.thresholdMs > 0) cfg.thresholdMs = r.thresholdMs;
  if (isFiniteNumber(r.maxConcurrent) && r.maxConcurrent >= 1 && Number.isInteger(r.maxConcurrent)) {
    cfg.maxConcurrent = r.maxConcurrent;
  }
  if (isFiniteNumber(r.maxOutputBytes) && r.maxOutputBytes >= 256 && Number.isInteger(r.maxOutputBytes)) {
    cfg.maxOutputBytes = r.maxOutputBytes;
  }
  if (isFiniteNumber(r.injectThrottleMs) && r.injectThrottleMs >= 0) cfg.injectThrottleMs = r.injectThrottleMs;
  if (typeof r.wakeOnIdle === "boolean") cfg.wakeOnIdle = r.wakeOnIdle;
  if (isFiniteNumber(r.syncTimeoutFactor) && r.syncTimeoutFactor > 0) cfg.syncTimeoutFactor = r.syncTimeoutFactor;
  return cfg;
}

/** 读 <agent-dir>/jobs.json；缺失/损坏 → 全默认；不抛 */
export function loadConfig(path: string = configPath()): JobsConfig {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return parseConfig(raw);
  } catch {
    return parseConfig(undefined);
  }
}
