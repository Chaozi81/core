import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decide,
  raceExecute,
  ticketResult,
  defaultBindUserAbort,
  type Clock,
  type RaceDeps,
} from "./wrapper.ts";

/* ---------- decide ---------- */

const base = {
  toolName: "bash",
  input: { command: "x" },
  enabledTools: ["bash", "powershell"],
  activeCount: 0,
  maxConcurrent: 8,
  thresholdMs: 15000,
  syncTimeoutFactor: 2,
};

test("decide: 白名单外 → passthrough", () => {
  assert.deepEqual(decide({ ...base, toolName: "read" }), { mode: "passthrough" });
  assert.deepEqual(decide({ ...base, enabledTools: ["powershell"] }), { mode: "passthrough" });
});

test("decide: 并发满 → passthrough + notice concurrency", () => {
  assert.deepEqual(decide({ ...base, activeCount: 8 }), { mode: "passthrough", notice: "concurrency" });
  assert.deepEqual(decide({ ...base, activeCount: 9 }), { mode: "passthrough", notice: "concurrency" });
});

test("decide: timeout 判定 < factor*threshold → sync-timeout；= / > / 无 / 非法 → race", () => {
  // 2 * 15000 = 30000ms；timeout 29s → 29000 < 30000
  assert.deepEqual(decide({ ...base, input: { timeout: 29 } }), { mode: "passthrough", notice: "sync-timeout" });
  assert.deepEqual(decide({ ...base, input: { timeout: 30 } }), { mode: "race" });
  assert.deepEqual(decide({ ...base, input: { timeout: 31 } }), { mode: "race" });
  assert.deepEqual(decide({ ...base, input: {} }), { mode: "race" });
  assert.deepEqual(decide({ ...base, input: { timeout: 0 } }), { mode: "race" });
  assert.deepEqual(decide({ ...base, input: { timeout: "10" } }), { mode: "race" });
  assert.deepEqual(decide({ ...base, input: { timeout: NaN } }), { mode: "race" });
  assert.deepEqual(decide({ ...base, input: { timeout: 1 } }), { mode: "passthrough", notice: "sync-timeout" });
});

test("decide: 并发满优先于 timeout 规则", () => {
  assert.deepEqual(
    decide({ ...base, activeCount: 8, input: { timeout: 1 } }),
    { mode: "passthrough", notice: "concurrency" },
  );
});

test("ticketResult: 含无需重试、asyncCapable、structuredContent 对齐 outputSchema", () => {
  const t = ticketResult({ jobId: "job-1", elapsedMs: 15000, thresholdMs: 15000 });
  const text = t.content[0].text;
  assert.ok(text.includes("job-1"));
  assert.ok(text.includes("无需重试"));
  assert.ok(text.includes("不要用相同参数再次调用"));
  assert.equal(t.details.async, true);
  assert.equal(t.details.asyncCapable, true);
  assert.equal(t.details.jobId, "job-1");
  assert.equal(t.details.thresholdMs, 15000);
  assert.equal(t.structuredContent.truncated, false);
  assert.equal(t.structuredContent.exit_code, 0);
  assert.equal(typeof t.structuredContent.output, "string");
  assert.equal(typeof t.structuredContent.wall_time_seconds, "number");
});

/* ---------- raceExecute 假时钟 ---------- */

interface FakeTimer {
  fn: () => void;
  ms: number;
  cleared: boolean;
}

function fakeClock() {
  const timers: FakeTimer[] = [];
  const clock: Clock = {
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout(h) {
      (h as FakeTimer).cleared = true;
    },
  };
  return {
    clock,
    timers,
    fireAll() {
      for (const t of [...timers]) if (!t.cleared) t.fn();
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDeps<T>(over: Partial<RaceDeps<T>> = {}) {
  const fc = fakeClock();
  const bg: { controller: AbortController; promise: Promise<T>; toolName: string; input: Record<string, unknown> }[] = [];
  let reservations = 0;
  let released = 0;
  let canReserve = true;
  const deps: RaceDeps<T> = {
    clock: fc.clock,
    now: () => 1000,
    bindUserAbort: defaultBindUserAbort,
    reserve: () => (canReserve ? (reservations++, true) : false),
    releaseReservation: () => released++,
    startInBackground: (args) => {
      bg.push(args);
      return { id: `job-${bg.length}` };
    },
    thresholdMs: 15000,
    ...over,
  };
  return {
    deps,
    fc,
    bg,
    stats: () => ({ reservations, released }),
    setCanReserve: (v: boolean) => (canReserve = v),
  };
}

test("race: 窗口内完成 → 原生结果、清 timer、解绑、释放名额、无后台", async () => {
  const h = makeDeps<string>();
  const d = deferred<string>();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "echo" },
    signal: undefined,
    realExecute: () => d.promise,
  });
  d.resolve("ok");
  const out = await p;
  assert.deepEqual(out, { kind: "result", value: "ok" });
  assert.equal(h.bg.length, 0);
  assert.equal(h.fc.timers.length, 1);
  assert.equal(h.fc.timers[0].cleared, true);
  assert.deepEqual(h.stats(), { reservations: 1, released: 1 });
});

test("race: 窗口内 reject → 原样抛出、释放名额、无后台", async () => {
  const h = makeDeps<string>();
  const d = deferred<string>();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "x" },
    signal: undefined,
    realExecute: () => d.promise,
  });
  d.reject(new Error("boom"));
  await assert.rejects(p, /boom/);
  assert.equal(h.bg.length, 0);
  assert.equal(h.fc.timers[0].cleared, true);
  assert.deepEqual(h.stats(), { reservations: 1, released: 1 });
});

test("race: 超窗 → 票据、名额不释放、真 promise 交给后台", async () => {
  const h = makeDeps<string>();
  const d = deferred<string>();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "sleep" },
    signal: undefined,
    realExecute: () => d.promise,
  });
  h.fc.fireAll();
  const out = await p;
  assert.equal(out.kind, "ticket");
  if (out.kind === "ticket") {
    assert.equal(out.value.details.jobId, "job-1");
    assert.equal(out.value.details.async, true);
  }
  assert.equal(h.bg.length, 1);
  assert.equal(h.bg[0].toolName, "bash");
  assert.deepEqual(h.bg[0].input, { command: "sleep" });
  assert.deepEqual(h.stats(), { reservations: 1, released: 0 });
  assert.equal(h.fc.timers[0].cleared, true);
  d.resolve("later"); // 不产生 unhandled
  assert.equal(await h.bg[0].promise, "later");
});

test("race: settle 顺序决定胜者 —— 真实结果先于 timer", async () => {
  const h = makeDeps<string>();
  const d = deferred<string>();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: undefined,
    realExecute: () => d.promise,
  });
  d.resolve("early");
  // 等 microtask 让 realWrapped 先 resolve
  await Promise.resolve();
  await Promise.resolve();
  h.fc.fireAll(); // timer 之后才触发
  const out = await p;
  assert.equal(out.kind, "result");
  assert.equal(h.bg.length, 0);
});

test("race: settle 顺序决定胜者 —— timer 先于真实结果", async () => {
  const h = makeDeps<string>();
  const d = deferred<string>();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: undefined,
    realExecute: () => d.promise,
  });
  h.fc.fireAll();
  const out = await p;
  assert.equal(out.kind, "ticket");
  d.resolve("late");
  assert.equal(h.bg.length, 1);
});

test("race: timer 胜出但 own 已 aborted（同刻竞态）→ 释放名额并抛错，无 job", async () => {
  const h = makeDeps<string>();
  const d = deferred<string>();
  const user = new AbortController();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: user.signal,
    realExecute: (sig) =>
      new Promise((_res, rej) => {
        sig.addEventListener("abort", () => rej(new Error("aborted")));
      }),
  });
  user.abort();
  h.fc.fireAll();
  await assert.rejects(p, /aborted/);
  assert.equal(h.bg.length, 0);
  assert.equal(h.stats().released, 1);
});

test("race: 窗口内用户 abort → own 收到 abort → realExecute reject → 无 job", async () => {
  const h = makeDeps<string>();
  const user = new AbortController();
  let sawAbort = false;
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: user.signal,
    realExecute: (sig) =>
      new Promise((_res, rej) => {
        sig.addEventListener("abort", () => {
          sawAbort = true;
          rej(new Error("aborted"));
        });
      }),
  });
  user.abort();
  await assert.rejects(p, /aborted/);
  assert.equal(sawAbort, true);
  assert.equal(h.bg.length, 0);
  assert.equal(h.stats().released, 1);
});

test("race: 转后台后 unbind 生效 —— 用户 abort 不影响 own", async () => {
  const h = makeDeps<string>();
  const user = new AbortController();
  const d = deferred<string>();
  let capturedOwn: AbortController | undefined;
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: user.signal,
    realExecute: (sig) => {
      void sig;
      return d.promise;
    },
  });
  h.fc.fireAll();
  const out = await p;
  assert.equal(out.kind, "ticket");
  capturedOwn = h.bg[0].controller;
  user.abort();
  assert.equal(capturedOwn.signal.aborted, false);
  d.resolve("done");
});

test("race: reserve 失败（decide 后被抢满）→ 同步执行原样返回、不占名额", async () => {
  const h = makeDeps<string>();
  h.setCanReserve(false);
  const out = await raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: undefined,
    realExecute: () => Promise.resolve("sync"),
  });
  assert.deepEqual(out, { kind: "result", value: "sync" });
  assert.equal(h.bg.length, 0);
  assert.deepEqual(h.stats(), { reservations: 0, released: 0 });
  assert.equal(h.fc.timers.length, 0);
});

test("race: realExecute 同步 throw 也能被捕获", async () => {
  const h = makeDeps<string>();
  const p = raceExecute(h.deps, {
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    signal: undefined,
    realExecute: (() => {
      throw new Error("sync boom");
    }) as unknown as (signal: AbortSignal) => Promise<string>,
  });
  await assert.rejects(p, /sync boom/);
  assert.equal(h.stats().released, 1);
});
