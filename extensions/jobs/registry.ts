import type { JobRecord, JobStore } from "./store.ts";

export interface RunningJob {
  id: string;
  record: JobRecord;
  controller: AbortController;
  promise: Promise<unknown>;
}

export interface RegistryDeps {
  store: JobStore;
  maxConcurrent: number;
  onFinished: (record: JobRecord) => void;
  now?: () => number;
}

export type StartBackgroundArgs = {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  startedAt?: number;
  controller: AbortController;
  promise: Promise<unknown>;
  /** 真执行的结果归一为 {content, isError, exitCode}；由调用方注入（纯测试可自定义） */
  normalizeResult: (result: unknown) => { content: string; isError: boolean; exitCode?: number };
  normalizeError: (error: unknown) => { content: string; isError: true };
};

/**
 * 运行表 + 并发名额。
 * - activeCount = running（已转后台）+ racing（窗口内）之和
 */
export class JobRegistry {
  private running = new Map<string, RunningJob>();
  private racing = 0;
  private store: JobStore;
  private maxConcurrent: number;
  private onFinished: (record: JobRecord) => void;
  private now: () => number;

  constructor(deps: RegistryDeps) {
    this.store = deps.store;
    this.maxConcurrent = deps.maxConcurrent;
    this.onFinished = deps.onFinished;
    this.now = deps.now ?? (() => Date.now());
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = n;
  }

  activeCount(): number {
    return this.running.size + this.racing;
  }

  /** 进入窗口前预占一个名额；满了返回 false */
  reserve(): boolean {
    if (this.activeCount() >= this.maxConcurrent) return false;
    this.racing++;
    return true;
  }

  /** 窗口内结束/失败/abort：释放预占名额（不写 store、不进运行表） */
  releaseReservation(): void {
    if (this.racing > 0) this.racing--;
  }

  /** 窗口内完成 → 释放预占名额，不写 store、不留痕 */
  completeInWindow(): void {
    if (this.racing > 0) this.racing--;
  }

  /**
   * 超窗转后台：预占名额转为 running 名额（activeCount 不变）。
   * 写 start op、登记运行表、挂 promise 两分支（cancel 后丢弃）。
   */
  startInBackground(args: StartBackgroundArgs): RunningJob {
    // racing 名额转为 running 名额：若不释放 racing，activeCount 会多算 1；
    // 口径：activeCount = running.size + racing；转后台时 racing-- 且 running.size++ → 不变。
    if (this.racing > 0) this.racing--;
    const record = this.store.start({
      toolName: args.toolName,
      input: args.input,
      startedAt: args.startedAt ?? this.now(),
    });
    const job: RunningJob = {
      id: record.id,
      record,
      controller: args.controller,
      promise: args.promise,
    };
    this.running.set(job.id, job);

    args.promise.then(
      (res) => {
        if (record.status !== "running") return;
        const norm = args.normalizeResult(res);
        const finished = this.store.finish(job.id, norm);
        this.running.delete(job.id);
        if (finished) this.onFinished(finished);
      },
      (err) => {
        if (record.status !== "running") return;
        const norm = args.normalizeError(err);
        const finished = this.store.finish(job.id, norm);
        this.running.delete(job.id);
        if (finished) this.onFinished(finished);
      },
    );

    return job;
  }

  get(id: string): RunningJob | undefined {
    return this.running.get(id);
  }

  /** 取消运行中的 job：先写 cancel op（状态转 cancelled），再 abort。未知/终态不抛 */
  cancel(id: string, by: "user" | "tool" = "tool"): { ok: boolean; record?: JobRecord; message: string } {
    const running = this.running.get(id);
    const rec = this.store.get(id);
    if (!rec) return { ok: false, message: `未知 job: ${id}` };
    if (rec.status !== "running") {
      return { ok: false, record: rec, message: `job ${id} 已结束（${rec.status}），无需取消` };
    }
    this.store.cancel(id, by);
    running?.controller.abort();
    this.running.delete(id);
    return { ok: true, record: rec, message: `已取消 ${id}` };
  }

  /** 会话关闭：abort 所有运行中 job 并标 lost，清空运行表 */
  shutdown(): void {
    for (const job of this.running.values()) {
      job.controller.abort();
      this.store.lost(job.id);
    }
    this.running.clear();
    this.racing = 0;
  }

  list(): JobRecord[] {
    return this.store.listNewestFirst();
  }
}
