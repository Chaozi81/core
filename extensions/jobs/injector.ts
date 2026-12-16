import type { JobRecord, JobStore } from "./store.ts";

export interface InjectorDeps {
  store: JobStore;
  /** 同步调用 pi.sendMessage；同步 throw 视为失败（真实 pi 返回 void，异步错误被内部吞掉） */
  send: (message: { ids: string[]; body: string }) => void;
  notify?: (message: string, level?: "info" | "warning") => void;
  now?: () => number;
  throttleMs?: number | (() => number);
  wakeOnIdle?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function formatDoneTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** 单个 job 的回灌段落；正文含"不是当前工具调用的结果"硬要求 */
export function formatResultBody(record: JobRecord, now: number = Date.now()): string {
  const title = record.status === "failed" ? "后台任务失败" : "后台任务已完成";
  const elapsedSec = Math.max(0, Math.round(((record.endedAt ?? now) - record.startedAt) / 1000));
  const parts = [`[${title} ${record.id}] ${record.toolName} · 发起于 ${formatDoneTime(record.startedAt)} · 耗时 ${elapsedSec}s`];
  if (typeof record.exitCode === "number") parts[0] += ` · exit ${record.exitCode}`;
  parts.push("说明：这是你在本 turn 早先发起、后被转入后台执行的任务结果，不是当前工具调用的结果。");
  parts.push("────────────────────────────");
  parts.push(record.content ?? "(无输出)");
  return parts.join("\n");
}

export interface Injector {
  /** 终态 job 入队；节流窗口结束时合并发送 */
  push(id: string): void;
  /** 立即冲刷待发队列（/jobs 补发用） */
  flushNow(): void;
  /** 下一 turn 开头：重试一次同步失败的发送 */
  retryFailedOnce(): void;
  /** session_start：把已终态且 delivered !== true 的 job 入队补发 */
  recoverUndelivered(): void;
  /** session_shutdown：清定时器、丢队列 */
  stop(): void;
  pendingCount(): number;
}

export function createInjector(deps: InjectorDeps): Injector {
  const store = deps.store;
  const now = deps.now ?? (() => Date.now());
  const throttleMs = deps.throttleMs ?? 500;
  const throttle = () => (typeof throttleMs === "function" ? throttleMs() : throttleMs);
  const wakeOnIdle = deps.wakeOnIdle ?? (() => true);
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let queue: string[] = [];
  let timer: unknown = undefined;
  let stopped = false;
  /** 已经重试过一次仍失败的 id：再失败只 notify 一次后丢弃 */
  const retried = new Set<string>();
  const notified = new Set<string>();

  function clearPendingTimer(): void {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  }

  function flush(): void {
    clearPendingTimer();
    if (stopped) return;
    const ids = queue;
    queue = [];
    if (ids.length === 0) return;

    const records: JobRecord[] = [];
    for (const id of ids) {
      const r = store.get(id);
      if (r && r.status !== "running") records.push(r);
    }
    if (records.length === 0) return;

    const body = records.map((r) => formatResultBody(r, now())).join("\n\n");
    try {
      deps.send({ ids: records.map((r) => r.id), body });
      store.markDelivered(records.map((r) => r.id));
      for (const r of records) retried.delete(r.id);
    } catch {
      // 同步 throw：留 delivered:false，等下一 turn 或 /jobs 重试一次
      const retryable: string[] = [];
      for (const r of records) {
        if (retried.has(r.id)) {
          if (!notified.has(r.id)) {
            notified.add(r.id);
            deps.notify?.(`后台任务 ${r.id} 结果发送失败，已放弃（可在 /jobs 查看内容）`, "warning");
          }
        } else {
          retried.add(r.id);
          retryable.push(r.id);
        }
      }
      if (retryable.length > 0) {
        queue = [...retryable, ...queue];
      }
    }
  }

  function schedule(): void {
    if (stopped || timer !== undefined) return;
    timer = setTimer(() => {
      timer = undefined;
      flush();
    }, throttle());
  }

  return {
    push(id) {
      if (stopped) return;
      if (!queue.includes(id)) queue.push(id);
      schedule();
    },
    flushNow() {
      flush();
    },
    retryFailedOnce() {
      if (stopped) return;
      if (queue.length > 0) flush();
    },
    recoverUndelivered() {
      if (stopped) return;
      for (const r of store.list()) {
        if (r.status !== "running" && r.delivered !== true && !queue.includes(r.id)) {
          queue.push(r.id);
        }
      }
      if (queue.length > 0) schedule();
    },
    stop() {
      stopped = true;
      clearPendingTimer();
      queue = [];
    },
    pendingCount() {
      return queue.length;
    },
  };
}
