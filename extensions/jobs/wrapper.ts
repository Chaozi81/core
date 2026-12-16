export interface DecideInput {
  toolName: string;
  input: Record<string, unknown>;
  enabledTools: readonly string[];
  /** 当前占名额数：running + racing */
  activeCount: number;
  maxConcurrent: number;
  thresholdMs: number;
  syncTimeoutFactor: number;
}

export type Decision =
  | { mode: "passthrough" }
  | { mode: "passthrough"; notice: "concurrency" | "sync-timeout" }
  | { mode: "race" };

/** 纯函数：判定本次工具调用走 passthrough 还是 race */
export function decide(d: DecideInput): Decision {
  if (!d.enabledTools.includes(d.toolName)) return { mode: "passthrough" };
  if (d.activeCount >= d.maxConcurrent) return { mode: "passthrough", notice: "concurrency" };
  const timeout = d.input.timeout;
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) {
    if (timeout * 1000 < d.syncTimeoutFactor * d.thresholdMs) {
      return { mode: "passthrough", notice: "sync-timeout" };
    }
  }
  return { mode: "race" };
}

export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultClock: Clock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface BindUserAbort {
  (userSignal: AbortSignal | undefined, own: AbortController): () => void;
}

export const defaultBindUserAbort: BindUserAbort = (userSignal, own) => {
  if (!userSignal) return () => {};
  if (userSignal.aborted) {
    own.abort();
    return () => {};
  }
  const onAbort = () => own.abort();
  userSignal.addEventListener("abort", onAbort, { once: true });
  return () => userSignal.removeEventListener("abort", onAbort);
};

export interface TicketParams {
  jobId: string;
  elapsedMs: number;
  thresholdMs: number;
}

export function ticketResult(p: TicketParams): {
  content: { type: "text"; text: string }[];
  details: { async: true; asyncCapable: true; jobId: string; thresholdMs: number };
  structuredContent: { output: string; truncated: false; exit_code: 0; wall_time_seconds: number };
} {
  const sec = Math.round(p.elapsedMs / 100) / 10;
  const thresholdSec = Math.round(p.thresholdMs / 100) / 10;
  const text =
    `命令已转入后台执行（${p.jobId}，已跑 ${sec}s，超过 ${thresholdSec}s 等待窗口）。\n` +
    `它仍在同一进程内继续运行，结果完成后会自动送达（无需重试，不要用相同参数再次调用）。\n` +
    `需要立刻拿到结果就继续做别的事；它对当前 turn 不再阻塞。`;
  return {
    content: [{ type: "text", text }],
    details: { async: true, asyncCapable: true, jobId: p.jobId, thresholdMs: p.thresholdMs },
    structuredContent: {
      output: text,
      truncated: false,
      exit_code: 0,
      wall_time_seconds: sec,
    },
  };
}

export interface RaceDeps<T> {
  clock: Clock;
  now: () => number;
  bindUserAbort: BindUserAbort;
  /** 预占名额：返回 false 表示满了（decide 之后又被抢满） */
  reserve: () => boolean;
  releaseReservation: () => void;
  /** 转后台：把 promise + controller + input 交给 registry，返回 job id */
  startInBackground: (args: {
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
    startedAt: number;
    controller: AbortController;
    promise: Promise<T>;
  }) => { id: string };
  thresholdMs: number;
}

export interface RaceArgs<T> {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** execute 第 3 参（窗口内 Esc） */
  signal: AbortSignal | undefined;
  realExecute: (signal: AbortSignal) => Promise<T>;
}

export type RaceOutcome<T> =
  | { kind: "result"; value: T }
  | { kind: "ticket"; value: ReturnType<typeof ticketResult> };

/**
 * 启动真执行一次并与超时窗口 race。
 * - 窗口内 resolve → 返回原生结果，释放名额，清 timer，解绑
 * - 窗口内 reject → 清理后原样抛出
 * - 超窗 → 解绑、预占转占用、交给 startInBackground，返回票据
 */
export async function raceExecute<T>(
  deps: RaceDeps<T>,
  args: RaceArgs<T>,
): Promise<RaceOutcome<T>> {
  if (!deps.reserve()) {
    // 并发在 decide 到 reserve 之间被抢满：退回同步执行路径由调用方处理；
    // 这里直接执行并释放（调用方会重新走 passthrough 分支）
    const own = new AbortController();
    const unbind = deps.bindUserAbort(args.signal, own);
    try {
      const value = await args.realExecute(own.signal);
      return { kind: "result", value };
    } finally {
      unbind();
    }
  }

  const own = new AbortController();
  const unbind = deps.bindUserAbort(args.signal, own);
  const startedAt = deps.now();
  let timerHandle: unknown = undefined;

  let realPromise: Promise<T>;
  try {
    realPromise = args.realExecute(own.signal);
  } catch (err) {
    unbind();
    deps.releaseReservation();
    throw err;
  }

  type RaceMsg = { kind: "result"; value: T } | { kind: "error"; error: unknown } | { kind: "timer" };

  const timerPromise = new Promise<RaceMsg>((resolve) => {
    timerHandle = deps.clock.setTimeout(() => resolve({ kind: "timer" }), deps.thresholdMs);
  });
  const realWrapped: Promise<RaceMsg> = realPromise.then(
    (value) => ({ kind: "result" as const, value }),
    (error) => ({ kind: "error" as const, error }),
  );

  const raceResult = await Promise.race([realWrapped, timerPromise]);
  if (timerHandle !== undefined) deps.clock.clearTimeout(timerHandle);

  if (raceResult.kind === "result") {
    unbind();
    deps.releaseReservation();
    return { kind: "result", value: raceResult.value };
  }

  if (raceResult.kind === "error") {
    unbind();
    deps.releaseReservation();
    throw raceResult.error;
  }

  // timer 胜出
  unbind();
  if (own.signal.aborted) {
    deps.releaseReservation();
    throw new Error("aborted");
  }
  // 避免 realPromise 未挂处理导致 unhandled rejection（startInBackground 会再挂自己的）
  realPromise.catch(() => {});
  const job = deps.startInBackground({
    toolCallId: args.toolCallId,
    toolName: args.toolName,
    input: args.input,
    startedAt,
    controller: own,
    promise: realPromise,
  });
  const ticket = ticketResult({
    jobId: job.id,
    elapsedMs: Math.max(0, deps.now() - startedAt),
    thresholdMs: deps.thresholdMs,
  });
  return { kind: "ticket", value: ticket };
}
