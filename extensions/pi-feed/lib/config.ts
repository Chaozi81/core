import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  dbPath: string;
  attachmentsDir: string;
  pollIntervalMs: number;
}

const DEFAULTS: Config = {
  dbPath: "~/.pi/agent/pi-feed.db",
  attachmentsDir: "~/.pi/agent/pi-feed/attachments",
  pollIntervalMs: 30_000,
};

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** 读 ~/.pi/agent/pi-feed.json; 缺失/损坏/类型不符回退默认值; PI_FEED_DB 覆盖 dbPath。不抛异常。 */
export function loadConfig(path = join(homedir(), ".pi", "agent", "pi-feed.json")): Config {
  const cfg: Config = { ...DEFAULTS };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    for (const key of Object.keys(DEFAULTS) as (keyof Config)[]) {
      const v = raw[key];
      if (typeof v === typeof cfg[key]) (cfg as Record<string, unknown>)[key] = v;
    }
  } catch {
    // 缺失或损坏 → 保持默认
  }
  if (process.env.PI_FEED_DB) cfg.dbPath = process.env.PI_FEED_DB;
  cfg.dbPath = expandHome(cfg.dbPath);
  cfg.attachmentsDir = expandHome(cfg.attachmentsDir);
  return cfg;
}
