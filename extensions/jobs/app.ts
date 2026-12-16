import { JobStore, type JobOp, type JobRecord } from "./store.ts";
import { JobRegistry } from "./registry.ts";
import { createInjector, formatResultBody, type Injector } from "./injector.ts";
import { decide, raceExecute, type RaceOutcome } from "./wrapper.ts";
import type { JobsConfig } from "./config.ts";

export const JOBS_OP_TYPE = "jobs.op";
export const JOBS_RESULT_TYPE = "jobs.result";

/** 本扩展可以覆盖 execute 的工具名集合 */
export const OVERRIDABLE_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "codemode"]);

export interface ToolLikeResult {
  content?: { type: string; text?: string }[];
  details?: unknown;
  structuredContent?: { output?: string; exit_code?: number; truncated?: boolean } | unknown;
  isError?: boolean;
}

export interface RealTool {
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: unknown) => void) | undefined,
    ctx: unknown,
  ): Promise<ToolLikeResult>;
}

export interface JobsAppDeps {
  config: JobsConfig;
  /** session_start 时重读配置（默认返回构造时的 config） */
  loadConfig?: () => JobsConfig;
  persist?: (op: JobOp) => void;
  /** 同步调用 pi.sendMessage；同步 throw 视为失败 */
  send?: (message: { ids: string[]; body: string }) => void;
  notify?: (message: string, level?: "info" | "warning") => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 按 toolName/cwd 取真实现（index 里用 createBashToolDefinition 等构造） */
  realTool?: (toolName: string, cwd: string) => RealTool;
  clock?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  bindUserAbort?: (userSignal: AbortSignal | undefined, own: AbortController) => () => void;
}

export function extractText(result: ToolLikeResult | undefined): string {
  if (!result || !Array.isArray(result.content)) return "";
  const parts: string[] = [];
  for (const c of result.content) {
    if (c && c.type === "text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.join("\n");
}

export function normalizeToolResult(result: ToolLikeResult | undefined): {
  content: string;
  isError: boolean;
  exitCode?: number;
} {
  const text = extractText(result);
  const isError = result?.isError === true;
  const sc = result?.structuredContent as { exit_code?: unknown } | undefined;
  const exitCode = typeof sc?.exit_code === "number" ? sc.exit_code : undefined;
  return {
    content: text,
    isError,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

export function normalizeToolError(error: unknown): { content: string; isError: true } {
  const msg = error instanceof Error ? error.message : String(error);
  return { content: `后台任务失败：${msg}`, isError: true };
}

export function formatJobLine(r: JobRecord, now: number): string {
  const elapsedSec = Math.max(0, Math.round(((r.endedAt ?? now) - r.startedAt) / 1000));
  const mm = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
  const ss = String(elapsedSec % 60).padStart(2, "0");
  const cmd = typeof r.input.command === "string" ? r.input.command.split("\n")[0] : JSON.stringify(r.input);
  const trunc = cmd.length > 60 ? cmd.slice(0, 57) + "..." : cmd;
  return `${r.id}  ${r.toolName}  ${r.status}  ${mm}:${ss}  ${trunc}`;
}

export class JobsApp {
  config: JobsConfig;
  readonly store: JobStore;
  readonly registry: JobRegistry;
  readonly injector: Injector;
  private deps: JobsAppDeps;
  private clock: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };
  private concurrencyNotified = false;
  private now: () => number;

  constructor(deps: JobsAppDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.now = deps.now ?? (() => Date.now());
    const clock = deps.clock ?? defaultClock();
    this.clock = clock;

    this.store = new JobStore({
      persist: (op) => deps.persist?.(op),
      now: this.now,
      maxOutputBytes: this.config.maxOutputBytes,
    });

    this.registry = new JobRegistry({
      store: this.store,
      maxConcurrent: this.config.maxConcurrent,
      onFinished: (rec) => this.injector.push(rec.id),
      now: this.now,
    });

    this.injector = createInjector({
      store: this.store,
      send: (m) => deps.send?.(m),
      notify: deps.notify,
      now: this.now,
      throttleMs: () => this.config.injectThrottleMs,
      wakeOnIdle: () => this.config.wakeOnIdle,
      setTimer: deps.setTimer ?? ((fn, ms) => clock.setTimeout(fn, ms)),
      clearTimer: deps.clearTimer ?? ((h) => clock.clearTimeout(h)),
    });
  }

  /** session_start：重读配置、replay 当前分支、补发未投递、覆盖断言 */
  sessionStart(ops: readonly JobOp[], tools?: { name: string; sourceInfo?: { path?: string } }[]): void {
    if (this.deps.loadConfig) {
      this.config = this.deps.loadConfig();
      this.registry.setMaxConcurrent(this.config.maxConcurrent);
    }
    this.concurrencyNotified = false;
    this.store.restore(ops);
    this.injector.recoverUndelivered();
    this.checkCoverage(tools);
  }

  /** 检查覆盖是否生效：sourceInfo.path 以 builtin: 开头说明仍是内置实现 */
  checkCoverage(tools?: { name: string; sourceInfo?: { path?: string } }[]): boolean {
    if (!tools) return true;
    let ok = true;
    for (const toolName of this.config.enabledTools) {
      if (!OVERRIDABLE_TOOLS.has(toolName)) continue;
      const found = tools.find((t) => t.name === toolName);
      if (!found) continue;
      const path = found.sourceInfo?.path ?? "";
      if (path.startsWith("builtin:")) {
        ok = false;
        this.deps.notify?.(`jobs: ${toolName} 覆盖未生效，仍是内置实现（可能被其它扩展抢先注册）`, "warning");
      }
    }
    return ok;
  }

  /** session_shutdown：abort 运行中 job、标 lost、清定时器与队列 */
  sessionShutdown(): void {
    this.registry.shutdown();
    this.injector.stop();
  }

  onTurnBoundary(): void {
    this.injector.retryFailedOnce();
  }

  /** 覆盖 enabledTools 对应工具的 execute 包装 */
  wrapExecute(toolName: string): RealTool["execute"] {
    return async (toolCallId, params, signal, onUpdate, ctx) => {
      const cwd = (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
      const real = this.getRealTool(toolName, cwd);
      const input = (params ?? {}) as Record<string, unknown>;

      const decision = decide({
        toolName,
        input,
        enabledTools: this.config.enabledTools,
        activeCount: this.registry.activeCount(),
        maxConcurrent: this.config.maxConcurrent,
        thresholdMs: this.config.thresholdMs,
        syncTimeoutFactor: this.config.syncTimeoutFactor,
      });

      if (decision.mode === "passthrough") {
        if ("notice" in decision && decision.notice === "concurrency" && !this.concurrencyNotified) {
          this.concurrencyNotified = true;
          this.deps.notify?.(`jobs: 后台并发已达上限 ${this.config.maxConcurrent}，长命令将继续同步等待`, "warning");
        }
        return real.execute(toolCallId, params, signal, onUpdate, ctx);
      }

      const outcome: RaceOutcome<ToolLikeResult> = await raceExecute<ToolLikeResult>(
        {
          clock: this.clock,
          now: this.now,
          bindUserAbort: this.deps.bindUserAbort ?? defaultBindUserAbort(),
          reserve: () => this.registry.reserve(),
          releaseReservation: () => this.registry.releaseReservation(),
          startInBackground: (args) =>
            this.registry.startInBackground({
              ...args,
              normalizeResult: normalizeToolResult,
              normalizeError: normalizeToolError,
            }),
          thresholdMs: this.config.thresholdMs,
        },
        {
          toolCallId,
          toolName,
          input,
          signal,
          realExecute: (ownSignal) => real.execute(toolCallId, params, ownSignal, onUpdate, ctx),
        },
      );

      if (outcome.kind === "result") return outcome.value;
      return outcome.value as unknown as ToolLikeResult;
    };
  }

  private getRealTool(toolName: string, cwd: string): RealTool {
    if (!this.deps.realTool) throw new Error(`jobs: no realTool factory for ${toolName}`);
    return this.deps.realTool(toolName, cwd);
  }

  /** tool_job_list / /jobs 文本 */
  listJobsText(): string {
    const rows = this.registry.list();
    if (rows.length === 0) return "(无后台任务)";
    return rows.map((r) => formatJobLine(r, this.now())).join("\n");
  }

  /** tool_job_cancel / /jobs 取消 */
  cancelJob(jobId: string, by: "user" | "tool" = "tool"): string {
    return this.registry.cancel(jobId, by).message;
  }

  /** /jobs 重发回灌（终态未投递时） */
  resendJob(jobId: string): string {
    const r = this.store.get(jobId);
    if (!r) return `未知 job: ${jobId}`;
    if (r.status === "running") return `job ${jobId} 仍在运行，无法重发`;
    if (r.delivered) return `job ${jobId} 已回灌过`;
    this.injector.push(jobId);
    this.injector.flushNow();
    return this.store.get(jobId)?.delivered ? `已重发 ${jobId}` : `重发 ${jobId} 失败`;
  }

  /** /jobs 查看内容 */
  viewJob(jobId: string): string {
    const r = this.store.get(jobId);
    if (!r) return `未知 job: ${jobId}`;
    const header = formatJobLine(r, this.now());
    return `${header}\n────────────────────────────\n${r.content ?? "(尚无结果)"}`;
  }

  /** /jobs 编辑正文：与展示文本（header + 分隔线 + 正文）对比，剥离头部后存回 */
  editJobFromPanel(jobId: string, edited: string): string {
    const r = this.store.get(jobId);
    if (!r) return `未知 job: ${jobId}`;
    if (r.status === "running") return `job ${jobId} 仍在运行，无法编辑`;
    const marker = "────────────────────────────\n";
    const sep = edited.indexOf(marker);
    const body = sep >= 0 ? edited.slice(sep + marker.length) : edited;
    this.store.edit(jobId, body);
    return `已保存 ${jobId} 的正文（可重发回灌）`;
  }
}

function defaultClock() {
  return {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
}

function defaultBindUserAbort() {
  return (userSignal: AbortSignal | undefined, own: AbortController) => {
    if (!userSignal) return () => {};
    if (userSignal.aborted) {
      own.abort();
      return () => {};
    }
    const onAbort = () => own.abort();
    userSignal.addEventListener("abort", onAbort, { once: true });
    return () => userSignal.removeEventListener("abort", onAbort);
  };
}

export { formatResultBody };
