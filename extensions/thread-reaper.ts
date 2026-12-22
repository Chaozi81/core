// thread-reaper.ts — worker 自己的空闲收尾：超过 TTL 空闲就关掉自己的 herdr tab
//
// 行为（见 docs/spec/2026-12-22-thread-session-reuse-design.md）：
//   - 会话启动读 session id = thread-id，自己的 tab 取 HERDR_TAB_ID
//   - lastActivity 只在内存里记：每次 agent_settled（一次 run + 排队消息彻底结束）重置为 now
//   - 每 5 分钟 tick：now - lastActivity > TTL 且 ctx.isIdle() 且 thread 无在途任务
//     → herdr tab close <自己的 tab>，记 thread 日志 + clear-herdr
//   - 忙碌期间绝不关；进程重启后重新给满 TTL
//
// 扩展只装 worker-wide profile（profiles/worker-wide/settings.json）。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = resolve(HERE, "..");
const THREAD_SH = resolve(CORE, "bin", "thread.sh");

/** 空闲多久后关自己的 tab（毫秒）。默认 60 分钟，按设计写在扩展里。 */
export const THREAD_IDLE_TTL_MS = 60 * 60 * 1000;
export const SCAN_INTERVAL_MS = 5 * 60 * 1000;

function bashPath(): string {
  for (const p of ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files (x86)/Git/bin/bash.exe"]) {
    if (existsSync(p)) return p;
  }
  return "bash";
}

function winPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** thread meta 里是否还有 activated|running 的任务（在途） */
export function hasActiveTask(coreDir: string, threadId: string): boolean {
  try {
    const threadsRoot = process.env.THREAD_ROOT || resolve(coreDir, "state", "threads");
    const tasksRoot = process.env.TASK_ROOT || resolve(coreDir, "state", "tasks");
    const metaPath = resolve(threadsRoot, threadId, "meta.json");
    if (!existsSync(metaPath)) return true; // 查不到就保守不关
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    const tasks: string[] = meta.tasks || [];
    for (const id of tasks) {
      try {
        const t = JSON.parse(readFileSync(resolve(tasksRoot, id, "meta.json"), "utf8"));
        if (t.status === "activated" || t.status === "running") return true;
      } catch {}
    }
    return false;
  } catch {
    return true;
  }
}

export interface ReaperOptions {
  ttlMs?: number;
  intervalMs?: number;
  now?: () => number;
  /** 测试注入：用假定时器收集 tick 回调 */
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (t: ReturnType<typeof setInterval>) => void;
  coreDir?: string;
}

export default function (pi: ExtensionAPI) {
  return install(pi, {});
}

export function install(pi: ExtensionAPI, opts: ReaperOptions) {
  const ttlMs = opts.ttlMs ?? THREAD_IDLE_TTL_MS;
  const intervalMs = opts.intervalMs ?? SCAN_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const coreDir = opts.coreDir ?? CORE;
  const setInt = opts.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearInt = opts.clearIntervalFn ?? clearInterval;

  let ctxRef: ExtensionContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastActivity = now();

  const sessionId = () => {
    try { return ctxRef?.sessionManager?.getSessionId?.() ?? ""; } catch { return ""; }
  };

  async function tick(): Promise<void> {
    try {
      const threadId = sessionId();
      if (!threadId) return;
      if (!ctxRef || !ctxRef.isIdle()) return;
      if (now() - lastActivity < ttlMs) return;
      if (hasActiveTask(coreDir, threadId)) return;
      const tabId = process.env.HERDR_TAB_ID || "";
      if (!tabId || process.env.HERDR_ENV !== "1") return;

      const runThreadSh = async (args: string[]) =>
        pi.exec(bashPath(), [winPath(resolve(coreDir, "bin", "thread.sh")), ...args], { cwd: coreDir });
      const getField = async (f: string) => (await runThreadSh(["get", threadId, "--field", f])).stdout.trim();
      const prevPane = await getField("pane_id");
      const prevAgent = await getField("agent");

      // 先记日志再关 tab，避免关掉后进程被杀来不及写
      await runThreadSh(["log", threadId, "tab_closed", "--note", `idle ${Math.round((now() - lastActivity) / 1000)}s`]);
      await runThreadSh(["clear-herdr", threadId]);
      const r = await pi.exec(process.env.HERDR_BIN_PATH || "herdr", ["tab", "close", tabId], { cwd: coreDir });
      if (r.code !== 0) {
        // 关失败：把 tab/pane/agent 恢复回去，下次继续重试，不吞错
        console.error("[thread-reaper] tab close failed:", r.stderr || r.stdout);
        await runThreadSh(["set", threadId, "tab_id", JSON.stringify(tabId)]);
        if (prevPane) await runThreadSh(["set", threadId, "pane_id", JSON.stringify(prevPane)]);
        if (prevAgent) await runThreadSh(["set", threadId, "agent", JSON.stringify(prevAgent)]);
        await runThreadSh(["set", threadId, "tab_closed_at", "null"]);
      }
    } catch (err) {
      console.error("[thread-reaper] tick failed:", err);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    lastActivity = now();
    if (timer) clearInt(timer);
    timer = setInt(() => void tick(), intervalMs);
  });

  // 每次 run 彻底结束（含排队消息）→ 更新最后一次活动时间
  pi.on("agent_settled", async () => {
    lastActivity = now();
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInt(timer);
    timer = null;
    ctxRef = null;
  });

  return { tick };
}
