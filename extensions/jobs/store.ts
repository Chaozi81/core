export type JobStatus = "running" | "done" | "failed" | "cancelled" | "lost";

export interface TruncatedMeta {
  kept: number;
  total: number;
}

export interface JobRecord {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  startedAt: number;
  endedAt?: number;
  status: JobStatus;
  content?: string;
  isError?: boolean;
  exitCode?: number;
  truncated?: TruncatedMeta;
  delivered?: boolean;
}

export type JobOp =
  | { op: "start"; job: JobRecord }
  | {
      op: "finish";
      id: string;
      content: string;
      isError: boolean;
      endedAt: number;
      exitCode?: number;
      truncated?: TruncatedMeta;
    }
  | { op: "cancel"; id: string; at: number; by: "user" | "tool" }
  | { op: "lost"; id: string; at: number }
  | { op: "deliver"; ids: string[]; at: number }
  | { op: "edit"; id: string; content: string; at: number }
  | { op: "clear" };

export interface ReplayResult {
  records: Map<string, JobRecord>;
  maxId: number;
  /** replay 末尾从 running 归一为 lost 的 id（调用方决定是否落盘 lost op） */
  lostIds: string[];
}

export function idNumber(id: string): number {
  const m = /^job-(\d+)$/.exec(id);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : 0;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 保留头 70% + 尾 30%，中间插截断标记；未超限原样返回 */
export function capText(text: string, maxBytes: number): { content: string; truncated?: TruncatedMeta } {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= maxBytes) return { content: text };
  const headBytes = Math.floor(maxBytes * 0.7);
  const tailBytes = maxBytes - headBytes;
  const buf = Buffer.from(text, "utf8");
  const head = buf
    .subarray(0, headBytes)
    .toString("utf8")
    .replace(/\uFFFD+$/u, "");
  const tail = buf
    .subarray(buf.length - tailBytes)
    .toString("utf8")
    .replace(/^\uFFFD+/u, "");
  const removed = total - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  const content = `${head}\n… [truncated ${removed} bytes] …\n${tail}`;
  return { content, truncated: { kept: Buffer.byteLength(content, "utf8"), total } };
}

/** 纯函数：按 op 序列重建 job 表；running 在末尾归一为 lost */
export function replay(ops: readonly JobOp[]): ReplayResult {
  const records = new Map<string, JobRecord>();
  let maxId = 0;
  const bump = (id: string) => {
    const n = idNumber(id);
    if (n > maxId) maxId = n;
  };

  for (const raw of ops) {
    if (!isObj(raw) || typeof raw.op !== "string") continue;
    switch (raw.op) {
      case "start": {
        const job = raw.job;
        if (!isObj(job) || typeof job.id !== "string") break;
        if (typeof job.toolName !== "string" || typeof job.startedAt !== "number" || typeof job.status !== "string") break;
        bump(job.id);
        records.set(job.id, {
          ...(job as unknown as JobRecord),
          input: isObj(job.input) ? (job.input as Record<string, unknown>) : {},
        });
        break;
      }
      case "finish": {
        if (typeof raw.id !== "string" || typeof raw.content !== "string") break;
        const r = records.get(raw.id);
        if (!r) break;
        r.status = raw.isError ? "failed" : "done";
        r.content = raw.content;
        r.isError = raw.isError === true;
        r.endedAt = typeof raw.endedAt === "number" ? raw.endedAt : r.endedAt;
        if (typeof raw.exitCode === "number") r.exitCode = raw.exitCode;
        if (isObj(raw.truncated)) {
          const t = raw.truncated;
          if (typeof t.kept === "number" && typeof t.total === "number") r.truncated = { kept: t.kept, total: t.total };
        }
        break;
      }
      case "cancel": {
        if (typeof raw.id !== "string") break;
        const r = records.get(raw.id);
        if (!r) break;
        r.status = "cancelled";
        r.endedAt = typeof raw.at === "number" ? raw.at : r.endedAt;
        break;
      }
      case "lost": {
        if (typeof raw.id !== "string") break;
        const r = records.get(raw.id);
        if (!r) break;
        r.status = "lost";
        r.endedAt = typeof raw.at === "number" ? raw.at : r.endedAt;
        break;
      }
      case "deliver": {
        if (!Array.isArray(raw.ids)) break;
        for (const id of raw.ids) {
          if (typeof id !== "string") continue;
          const r = records.get(id);
          if (r) r.delivered = true;
        }
        break;
      }
      case "edit": {
        if (typeof raw.id !== "string" || typeof raw.content !== "string") break;
        const r = records.get(raw.id);
        if (!r) break;
        r.content = raw.content;
        // 手动改过正文 → 视为用户重新决定投递，允许再次回灌
        r.delivered = false;
        break;
      }
      case "clear": {
        records.clear();
        break;
      }
      default:
        break;
    }
  }

  const lostIds: string[] = [];
  for (const r of records.values()) {
    if (r.status === "running") {
      r.status = "lost";
      r.delivered = false;
      lostIds.push(r.id);
    }
  }
  return { records, maxId, lostIds };
}

export interface StoreDeps {
  persist?: (op: JobOp) => void;
  now?: () => number;
  maxOutputBytes?: number;
}

export interface FinishInput {
  content: string;
  isError: boolean;
  exitCode?: number;
  endedAt?: number;
}

/** 内存 job 表 + op 事件溯源；persist 失败（--no-session 等）不抛，纯内存降级 */
export class JobStore {
  private records = new Map<string, JobRecord>();
  private nextId = 1;
  private persist: (op: JobOp) => void;
  private now: () => number;
  private maxOutputBytes: number;

  constructor(deps: StoreDeps = {}) {
    this.persist = deps.persist ?? (() => {});
    this.now = deps.now ?? (() => Date.now());
    this.maxOutputBytes = deps.maxOutputBytes ?? 8192;
  }

  /** 用 replay 结果重建（session_start） */
  restore(ops: readonly JobOp[]): void {
    const { records, maxId, lostIds } = replay(ops);
    this.records = records;
    this.nextId = maxId + 1;
    for (const id of lostIds) this.persistSafe({ op: "lost", id, at: this.now() });
  }

  private persistSafe(op: JobOp): void {
    try {
      this.persist(op);
    } catch {
      // 写盘失败：纯内存降级
    }
  }

  start(input: { toolName: string; input: Record<string, unknown>; startedAt?: number }): JobRecord {
    const id = `job-${this.nextId++}`;
    const record: JobRecord = {
      id,
      toolName: input.toolName,
      input: input.input,
      startedAt: input.startedAt ?? this.now(),
      status: "running",
    };
    this.records.set(id, record);
    this.persistSafe({ op: "start", job: { ...record } });
    return record;
  }

  finish(id: string, input: FinishInput): JobRecord | undefined {
    const r = this.records.get(id);
    if (!r) return undefined;
    if (r.status !== "running") return r; // 已终态（cancelled 等）不覆盖
    const cap = capText(input.content, this.maxOutputBytes);
    const endedAt = input.endedAt ?? this.now();
    const isError = input.isError === true;
    r.status = isError ? "failed" : "done";
    r.content = cap.content;
    r.isError = isError;
    r.endedAt = endedAt;
    if (input.exitCode !== undefined) r.exitCode = input.exitCode;
    if (cap.truncated) r.truncated = cap.truncated;
    const op: JobOp = {
      op: "finish",
      id,
      content: cap.content,
      isError,
      endedAt,
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(cap.truncated ? { truncated: cap.truncated } : {}),
    };
    this.persistSafe(op);
    return r;
  }

  cancel(id: string, by: "user" | "tool" = "user"): JobRecord | undefined {
    const r = this.records.get(id);
    if (!r) return undefined;
    if (r.status !== "running") return r; // 已完成的不改
    const at = this.now();
    r.status = "cancelled";
    r.endedAt = at;
    this.persistSafe({ op: "cancel", id, at, by });
    return r;
  }

  lost(id: string): JobRecord | undefined {
    const r = this.records.get(id);
    if (!r) return undefined;
    if (r.status !== "running") return r;
    const at = this.now();
    r.status = "lost";
    r.delivered = false;
    this.persistSafe({ op: "lost", id, at });
    return r;
  }

  markDelivered(ids: string[]): void {
    const hit: string[] = [];
    for (const id of ids) {
      const r = this.records.get(id);
      if (!r) continue;
      r.delivered = true;
      hit.push(id);
    }
    if (hit.length > 0) this.persistSafe({ op: "deliver", ids: hit, at: this.now() });
  }

  /** 用户在 /jobs 面板编辑正文：覆盖 content、清 delivered（可再次重发），持久化 edit op */
  edit(id: string, content: string): JobRecord | undefined {
    const r = this.records.get(id);
    if (!r) return undefined;
    const cap = capText(content, this.maxOutputBytes);
    r.content = cap.content;
    r.delivered = false;
    if (cap.truncated) r.truncated = cap.truncated;
    this.persistSafe({ op: "edit", id, content: cap.content, at: this.now() });
    return r;
  }

  clear(): void {
    this.records.clear();
    this.persistSafe({ op: "clear" });
  }

  get(id: string): JobRecord | undefined {
    return this.records.get(id);
  }

  list(): JobRecord[] {
    return [...this.records.values()];
  }

  /** 最新在前，供 /jobs 与 tool_job_list */
  listNewestFirst(): JobRecord[] {
    return [...this.records.values()].sort((a, b) => idNumber(b.id) - idNumber(a.id));
  }

  maxId(): number {
    return this.nextId - 1;
  }
}
