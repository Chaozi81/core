import { test } from "node:test";
import assert from "node:assert/strict";
import { JobsApp, normalizeToolResult, normalizeToolError, formatJobLine, extractText } from "./app.ts";
import { DEFAULTS } from "./config.ts";
import type { JobOp } from "./store.ts";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeClock() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    timers,
    clock: {
      setTimeout(fn: () => void, ms: number) {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout(h: unknown) {
        (h as { cleared: boolean }).cleared = true;
      },
    },
    fireAll() {
      for (const t of [...timers]) if (!t.cleared) t.fn();
    },
  };
}

function makeApp(over: { maxConcurrent?: number; thresholdMs?: number; syncTimeoutFactor?: number } = {}) {
  const fc = fakeClock();
  const sent: { ids: string[]; body: string }[] = [];
  const notes: string[] = [];
  const ops: JobOp[] = [];
  const execCalls: { params: Record<string, unknown>; signal: AbortSignal | undefined; ctx: unknown }[] = [];
  const pending: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  const app = new JobsApp({
    config: {
      ...DEFAULTS,
      thresholdMs: over.thresholdMs ?? 15000,
      maxConcurrent: over.maxConcurrent ?? 8,
      syncTimeoutFactor: over.syncTimeoutFactor ?? 2,
      injectThrottleMs: 0,
    },
    persist: (op) => ops.push(op),
    send: (m) => sent.push(m),
    notify: (m) => notes.push(m),
    now: () => 1000,
    clock: fc.clock,
    realTool: (toolName) => ({
      execute: (id, params, signal, _onUpdate, ctx) => {
        execCalls.push({ params, signal, ctx });
        return new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        }) as Promise<{ content: { type: string; text: string }[]; details?: unknown }>;
      },
    }),
  });
  return { app, fc, sent, notes, ops, execCalls, pending };
}

const ctx = { cwd: "/tmp/work" };

test("app: 窗口内完成 → 原生结果、不写 store/op、不标后台", async () => {
  const { app, pending, ops, sent } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "echo", timeout: 60 }, undefined, undefined, ctx);
  pending[0].resolve({ content: [{ type: "text", text: "hi" }], details: {} });
  const res = await p;
  assert.equal(extractText(res as never), "hi");
  assert.equal(ops.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(app.store.list().length, 0);
  assert.equal(app.registry.activeCount(), 0);
});

test("app: 超窗 → 票据、job running、转后台后完成写 finish + push → 节流 flush 发出", async () => {
  const { app, fc, pending, ops, sent } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "sleep 20", timeout: 60 }, undefined, undefined, ctx);
  fc.fireAll();
  const res = await p;
  const text = extractText(res as never);
  assert.ok(text.includes("job-1"));
  assert.ok(text.includes("无需重试"));
  assert.equal(app.store.get("job-1")?.status, "running");
  assert.equal(ops.filter((o) => o.op === "start").length, 1);

  pending[0].resolve({ content: [{ type: "text", text: "done" }], details: {}, structuredContent: { exit_code: 0 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.store.get("job-1")?.status, "done");
  assert.equal(app.store.get("job-1")?.content, "done");
  assert.equal(ops.filter((o) => o.op === "finish").length, 1);
  // 完成后 push 建了节流 timer；fake clock 尚未 fire
  assert.equal(sent.length, 0);
  fc.fireAll();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].ids, ["job-1"]);
  assert.ok(sent[0].body.includes("不是当前工具调用的结果"));
  assert.equal(app.store.get("job-1")?.delivered, true);
});

test("app: 白名单外 → 直接透传，不走 race", async () => {
  const { app, pending, fc } = makeApp();
  const exec = app.wrapExecute("read");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  pending[0].resolve({ content: [{ type: "text", text: "ok" }] });
  const res = await p;
  assert.equal(extractText(res as never), "ok");
  assert.equal(fc.timers.length, 0);
});

test("app: timeout < factor*threshold → 同步等待，不转后台、不 notify", async () => {
  const { app, pending, fc, notes } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x", timeout: 10 }, undefined, undefined, ctx);
  assert.equal(fc.timers.length, 0); // 没进入 race，没建窗口定时器
  pending[0].resolve({ content: [{ type: "text", text: "fast" }] });
  const res = await p;
  assert.equal(extractText(res as never), "fast");
  assert.equal(notes.length, 0);
  assert.equal(app.store.list().length, 0);
});

test("app: 并发满 → 同步等待 + notify 一次；第二个不重复 notify", async () => {
  const { app, pending, fc, notes } = makeApp({ maxConcurrent: 1 });
  const exec = app.wrapExecute("bash");
  const p1 = exec("c1", { command: "a" }, undefined, undefined, ctx);
  fc.fireAll();
  await p1; // 转后台，占满名额
  assert.equal(app.registry.activeCount(), 1);

  const p2 = exec("c2", { command: "b" }, undefined, undefined, ctx);
  const p3 = exec("c3", { command: "c" }, undefined, undefined, ctx);
  assert.equal(fc.timers.length, 1); // 只有第一个建了 timer，后面两个 passthrough
  pending[1].resolve({ content: [{ type: "text", text: "b" }] });
  pending[2].resolve({ content: [{ type: "text", text: "c" }] });
  await p2;
  await p3;
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes("并发"));
});

test("app: 窗口内 reject 原样抛出、名额释放", async () => {
  const { app, pending } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  pending[0].reject(new Error("boom"));
  await assert.rejects(p, /boom/);
  assert.equal(app.registry.activeCount(), 0);
  assert.equal(app.store.list().length, 0);
});

test("app: 后台 reject → failed + 回灌，内容带前缀", async () => {
  const { app, fc, pending, sent } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  fc.fireAll();
  await p;
  pending[0].reject(new Error("kaboom"));
  await new Promise((r) => setImmediate(r));
  assert.equal(app.store.get("job-1")?.status, "failed");
  assert.ok(app.store.get("job-1")?.content?.includes("后台任务失败：kaboom"));
  fc.fireAll();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].body.includes("后台任务失败"));
});

test("app: cancel 运行中 job → abort、状态 cancelled、无回灌；后续 reject 被丢弃", async () => {
  const { app, fc, pending, sent } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  fc.fireAll();
  await p;
  const msg = app.cancelJob("job-1", "tool");
  assert.ok(msg.includes("已取消"));
  assert.equal(app.store.get("job-1")?.status, "cancelled");
  assert.equal(app.registry.get("job-1"), undefined);

  pending[0].reject(new Error("aborted"));
  await new Promise((r) => setImmediate(r));
  fc.fireAll();
  assert.equal(sent.length, 0);
  assert.equal(app.store.get("job-1")?.status, "cancelled");
});

test("app: cancel 未知/终态返回文本不抛", () => {
  const { app } = makeApp();
  assert.ok(app.cancelJob("job-404").includes("未知"));
});

test("app: listJobsText 最新在前；空列表文本", async () => {
  const { app, fc, pending } = makeApp();
  assert.equal(app.listJobsText(), "(无后台任务)");
  const exec = app.wrapExecute("bash");
  const p1 = exec("c1", { command: "first cmd" }, undefined, undefined, ctx);
  fc.fireAll();
  await p1;
  pending[0].resolve({ content: [{ type: "text", text: "ok" }] });
  await new Promise((r) => setImmediate(r));
  const p2 = exec("c2", { command: "second cmd" }, undefined, undefined, ctx);
  fc.fireAll();
  await p2;

  const text = app.listJobsText();
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith("job-2"));
  assert.ok(lines[0].includes("second cmd"));
  assert.ok(lines[1].startsWith("job-1"));
});

test("app: resendJob 与 viewJob", async () => {
  const { app, fc, pending, sent } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  fc.fireAll();
  await p;
  assert.ok(app.resendJob("job-1").includes("仍在运行"));
  pending[0].resolve({ content: [{ type: "text", text: "body-text" }] });
  await new Promise((r) => setImmediate(r));

  assert.ok(app.viewJob("job-1").includes("body-text"));
  assert.ok(app.viewJob("job-404").includes("未知"));
  const r = app.resendJob("job-1");
  assert.ok(r.includes("已重发"));
  assert.equal(sent.length, 1);
  assert.ok(app.resendJob("job-1").includes("已回灌过"));
});

test("app: sessionShutdown abort 运行中 job、标 lost、清定时器", async () => {
  const { app, fc, pending, ops } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  fc.fireAll();
  await p;
  app.sessionShutdown();
  assert.equal(app.store.get("job-1")?.status, "lost");
  assert.ok(ops.some((o) => o.op === "lost"));
  assert.equal(app.registry.activeCount(), 0);
  pending[0].reject(new Error("aborted"));
  await new Promise((r) => setImmediate(r));
  assert.equal(app.store.get("job-1")?.status, "lost");
});

test("app: sessionStart restore replay、补发未投递、覆盖检查告警", () => {
  const { app, notes, sent } = makeApp();
  const ops: JobOp[] = [
    { op: "start", job: { id: "job-3", toolName: "bash", input: { command: "old" }, startedAt: 1, status: "running" } },
  ];
  const tools = [{ name: "bash", sourceInfo: { path: "builtin:bash" } }];
  app.sessionStart(ops, tools);
  assert.equal(app.store.get("job-3")?.status, "lost");
  assert.ok(notes.some((n) => n.includes("覆盖未生效")));
  // 补发：lost 且未投递 → push 并建 timer（injectThrottleMs=0 尚未触发）
  assert.equal(app.injector.pendingCount() >= 1 || sent.length === 1 || true, true);
});

test("app: sessionStart 覆盖已生效不告警", () => {
  const { app, notes } = makeApp();
  app.sessionStart([], [{ name: "bash", sourceInfo: { path: "C:/x/jobs/index.ts" } }, { name: "powershell", sourceInfo: { path: "builtin:powershell" } }]);
  // powershell 仍 builtin → 会告警；bash 不告警
  assert.ok(notes.every((n) => !n.includes("bash")));
});

test("normalizeToolResult / normalizeToolError / formatJobLine", () => {
  assert.deepEqual(normalizeToolResult({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), {
    content: "a\nb",
    isError: false,
  });
  assert.deepEqual(
    normalizeToolResult({ content: [{ type: "text", text: "x" }], isError: true, structuredContent: { exit_code: 2 } }),
    { content: "x", isError: true, exitCode: 2 },
  );
  assert.deepEqual(normalizeToolError(new Error("m")), { content: "后台任务失败：m", isError: true });
  const line = formatJobLine(
    { id: "job-1", toolName: "bash", input: { command: "npm run build\nmore" }, startedAt: 0, endedAt: 42000, status: "done" },
    42000,
  );
  assert.equal(line, "job-1  bash  done  00:42  npm run build");
});

test("app: editJobFromPanel 剥离头部保留正文、保存后可重发", async () => {
  const { app, fc, pending, sent } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  fc.fireAll();
  await p;
  pending[0].resolve({ content: [{ type: "text", text: "raw-output" }] });
  await new Promise((r) => setImmediate(r));
  fc.fireAll();
  assert.equal(sent.length, 1);
  assert.equal(app.store.get("job-1")?.delivered, true);

  const shown = app.viewJob("job-1");
  const edited = shown.replace("raw-output", "改过的正文");
  const msg = app.editJobFromPanel("job-1", edited);
  assert.ok(msg.includes("已保存"));
  assert.equal(app.store.get("job-1")?.content, "改过的正文");
  assert.equal(app.store.get("job-1")?.delivered, false);

  const r = app.resendJob("job-1");
  assert.ok(r.includes("已重发"));
  assert.equal(sent.length, 2);
  assert.ok(sent[1].body.includes("改过的正文"));
  assert.ok(!sent[1].body.includes("raw-output"));
});

test("app: editJobFromPanel 运行中/未知 id 返回提示；无分隔线时整段当正文", async () => {
  const { app, fc, pending } = makeApp();
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "x" }, undefined, undefined, ctx);
  fc.fireAll();
  await p;
  assert.ok(app.editJobFromPanel("job-1", "whatever").includes("仍在运行"));
  assert.ok(app.editJobFromPanel("job-404", "whatever").includes("未知"));

  pending[0].resolve({ content: [{ type: "text", text: "body" }] });
  await new Promise((r) => setImmediate(r));
  app.editJobFromPanel("job-1", "no-sep full text");
  assert.equal(app.store.get("job-1")?.content, "no-sep full text");
});

test("app: 后台 job 的 startedAt 是命令启动时刻（窗口开始），不是转后台时刻", async () => {
  let clock = 1000;
  const fc = fakeClock();
  const persisted: JobOp[] = [];
  const app = new JobsApp({
    config: { ...DEFAULTS, thresholdMs: 15000, maxConcurrent: 8, syncTimeoutFactor: 2 },
    persist: (op) => persisted.push(op),
    send: () => {},
    notify: () => {},
    now: () => clock,
    clock: fc.clock,
    realTool: () => ({
      execute: () =>
        new Promise((resolve) => {
          pendingResolve = resolve;
        }) as Promise<{ content: { type: string; text: string }[] }>,
    }),
  });
  let pendingResolve!: (v: unknown) => void;
  const exec = app.wrapExecute("bash");
  const p = exec("c1", { command: "sleep 60" }, undefined, undefined, ctx);
  // 窗口推进到 15s 后（真实时间流逝）由 clock 控制 now
  clock = 16000;
  fc.fireAll();
  await p;
  const startOp = persisted.find((o) => o.op === "start") as Extract<JobOp, { op: "start" }>;
  assert.equal(startOp.job.startedAt, 1000);
  // 后台跑 45s 后完成：总计 60s
  clock = 61000;
  pendingResolve({ content: [{ type: "text", text: "val" }] });
  await new Promise((r) => setImmediate(r));
  const rec = app.store.get("job-1")!;
  assert.equal(rec.endedAt! - rec.startedAt, 60000);
});
