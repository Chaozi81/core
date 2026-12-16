import { test } from "node:test";
import assert from "node:assert/strict";
import { JobStore } from "./store.ts";
import { createInjector, formatResultBody, formatDoneTime } from "./injector.ts";

function fakeTimer() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    timers,
    setTimer(fn: () => void, ms: number) {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer(h: unknown) {
      (h as { cleared: boolean }).cleared = true;
    },
  };
}

function make(opts: { throwOnSend?: number; wake?: boolean } = {}) {
  const store = new JobStore({ now: () => 1000 });
  const timer = fakeTimer();
  const sent: { ids: string[]; body: string }[] = [];
  const notes: string[] = [];
  let failTimes = opts.throwOnSend ?? 0;
  let wake = opts.wake ?? true;
  const injector = createInjector({
    store,
    send: (m) => {
      if (failTimes > 0) {
        failTimes--;
        throw new Error("send failed");
      }
      sent.push(m);
    },
    notify: (msg) => notes.push(msg),
    now: () => 5000,
    throttleMs: 500,
    wakeOnIdle: () => wake,
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
  });
  return { store, injector, sent, notes, timer, setWake: (v: boolean) => (wake = v) };
}

function finishJob(store: JobStore, content: string, isError = false) {
  const j = store.start({ toolName: "bash", input: { command: "npm run build" }, startedAt: 1000 });
  store.finish(j.id, { content, isError, exitCode: isError ? 1 : 0, endedAt: 43000 });
  return j.id;
}

test("formatResultBody: 标题/耗时/说明硬要求/正文", () => {
  const store = new JobStore();
  const j = store.start({ toolName: "bash", input: {}, startedAt: new Date(2026, 0, 1, 14, 3).getTime() });
  store.finish(j.id, { content: "build ok", isError: false, exitCode: 0, endedAt: j.startedAt + 42000 });
  const body = formatResultBody(store.get(j.id)!);
  assert.ok(body.includes("后台任务已完成 job-1"));
  assert.ok(body.includes("bash"));
  assert.ok(body.includes("发起于 14:03"));
  assert.ok(body.includes("耗时 42s"));
  assert.ok(body.includes("exit 0"));
  assert.ok(body.includes("不是当前工具调用的结果"));
  assert.ok(body.endsWith("build ok"));
});

test("formatResultBody: failed 标题带 exit code", () => {
  const store = new JobStore();
  const j = store.start({ toolName: "bash", input: {}, startedAt: 0 });
  store.finish(j.id, { content: "后台任务失败：boom", isError: true, exitCode: 2, endedAt: 5000 });
  const body = formatResultBody(store.get(j.id)!, 5000);
  assert.ok(body.includes("后台任务失败 job-1"));
  assert.ok(body.includes("exit 2"));
});

test("injector: 节流窗口内多个 job 合并成一条，标 delivered 并发 deliver op", () => {
  const { store, injector, sent, timer } = make();
  const a = finishJob(store, "A");
  const b = finishJob(store, "B");
  injector.push(a);
  injector.push(b);
  assert.equal(sent.length, 0);
  assert.equal(timer.timers.length, 1);
  assert.equal(timer.timers[0].ms, 500);
  timer.timers[0].fn();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].ids, [a, b]);
  assert.ok(sent[0].body.includes("A"));
  assert.ok(sent[0].body.includes("B"));
  assert.equal(store.get(a)?.delivered, true);
  assert.equal(store.get(b)?.delivered, true);
  assert.equal(injector.pendingCount(), 0);
});

test("injector: 同 id 重复 push 不重复入队", () => {
  const { store, injector, sent, timer } = make();
  const a = finishJob(store, "A");
  injector.push(a);
  injector.push(a);
  timer.timers[0].fn();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].ids, [a]);
});

test("injector: 同步 throw → 留 delivered:false，下 turn 重试一次，第三次通知一次后放弃", () => {
  const { store, injector, sent, notes, timer } = make({ throwOnSend: 99 });
  const a = finishJob(store, "A");
  injector.push(a);
  timer.timers[0].fn();
  assert.equal(sent.length, 0);
  assert.equal(store.get(a)?.delivered, undefined);
  assert.equal(notes.length, 0);

  // 第一次重试（下一 turn 开头）：仍失败 → 重试机会用完 → notify 一次并放弃
  injector.retryFailedOnce();
  assert.equal(sent.length, 0);
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes(a));

  // 再重试不再 notify、不再发送
  injector.retryFailedOnce();
  assert.equal(notes.length, 1);
  assert.equal(sent.length, 0);
});

test("injector: 首次失败后下一 turn 成功 → 标记 delivered", () => {
  const { store, injector, sent, timer } = make({ throwOnSend: 1 });
  const a = finishJob(store, "A");
  injector.push(a);
  timer.timers[0].fn();
  assert.equal(sent.length, 0);
  injector.retryFailedOnce();
  assert.equal(sent.length, 1);
  assert.equal(store.get(a)?.delivered, true);
});

test("injector: recoverUndelivered 只补发终态且未投递的；已投递不重发", () => {
  const { store, injector, sent, timer } = make();
  const a = finishJob(store, "A");
  store.markDelivered([a]);
  const b = finishJob(store, "B");
  const running = store.start({ toolName: "bash", input: {} });
  void running;
  injector.recoverUndelivered();
  assert.equal(injector.pendingCount(), 1);
  timer.timers[timer.timers.length - 1].fn();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].ids, [b]);
});

test("injector: stop 清定时器丢队列，之后 push 无效", () => {
  const { store, injector, sent, timer } = make();
  const a = finishJob(store, "A");
  injector.push(a);
  const t = timer.timers[0];
  injector.stop();
  assert.equal(t.cleared, true);
  injector.push(a);
  injector.flushNow();
  assert.equal(sent.length, 0);
});
