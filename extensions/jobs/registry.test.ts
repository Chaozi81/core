import { test } from "node:test";
import assert from "node:assert/strict";
import { JobStore } from "./store.ts";
import { JobRegistry } from "./registry.ts";
import type { JobRecord } from "./store.ts";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function make(maxConcurrent = 8) {
  const finished: JobRecord[] = [];
  const store = new JobStore({ now: () => 10 });
  const registry = new JobRegistry({
    store,
    maxConcurrent,
    onFinished: (r) => finished.push(r),
    now: () => 10,
  });
  return { store, registry, finished };
}

const norm = (res: unknown) => ({ content: String(res), isError: false });

test("registry: reserve/release 与 activeCount 正确", () => {
  const { registry } = make(2);
  assert.equal(registry.activeCount(), 0);
  assert.equal(registry.reserve(), true);
  assert.equal(registry.reserve(), true);
  assert.equal(registry.reserve(), false);
  assert.equal(registry.activeCount(), 2);
  registry.releaseReservation();
  assert.equal(registry.activeCount(), 1);
  assert.equal(registry.reserve(), true);
});

test("registry: startInBackground 把 racing 名额转为 running，activeCount 不变", () => {
  const { registry, store } = make(2);
  assert.equal(registry.reserve(), true);
  const d = deferred<string>();
  const ac = new AbortController();
  const job = registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "sleep 1" },
    controller: ac,
    promise: d.promise,
    normalizeResult: norm,
    normalizeError: (e) => ({ content: `后台任务失败：${e}`, isError: true }),
  });
  assert.equal(registry.activeCount(), 1);
  assert.equal(registry.reserve(), true); // 再占一个窗口名额 → 满
  assert.equal(registry.reserve(), false);
  assert.equal(store.get(job.id)?.status, "running");
  d.resolve("done");
  return d.promise.then(() => {}).then(() => {
    // microtask 给 .then 处理
  });
});

test("registry: 完成 → store done、移出运行表、onFinished 一次；失败 → failed 且带前缀", async () => {
  const { registry, store, finished } = make();
  const d1 = deferred<string>();
  const j1 = registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    controller: new AbortController(),
    promise: d1.promise,
    normalizeResult: norm,
    normalizeError: () => ({ content: "x", isError: true }),
  });
  registry.reserve(); // 占名额再转后台无影响，仅验证计数
  assert.equal(registry.activeCount(), 2);
  d1.resolve("ok");
  await d1.promise;
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(registry.get(j1.id), undefined);
  assert.equal(store.get(j1.id)?.status, "done");
  assert.equal(store.get(j1.id)?.content, "ok");
  assert.equal(finished.length, 1);
});

test("registry: 失败路径 normalizeError 归一", async () => {
  const { registry, store, finished } = make();
  const d = deferred<string>();
  const j = registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    controller: new AbortController(),
    promise: d.promise,
    normalizeResult: norm,
    normalizeError: (e) => ({ content: `后台任务失败：${(e as Error).message}`, isError: true }),
  });
  d.reject(new Error("boom"));
  await d.promise.catch(() => {});
  await new Promise((r) => setImmediate(r));

  assert.equal(registry.get(j.id), undefined);
  assert.equal(store.get(j.id)?.status, "failed");
  assert.ok(store.get(j.id)?.content?.includes("后台任务失败：boom"));
  assert.equal(finished.length, 1);
  assert.equal(finished[0].id, j.id);
});

test("registry: cancel 写 cancel op、abort controller、移出运行表；后续 reject 不产生 finish", async () => {
  const { registry, store, finished } = make();
  const d = deferred<string>();
  const ac = new AbortController();
  const j = registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    controller: ac,
    promise: d.promise,
    normalizeResult: norm,
    normalizeError: () => ({ content: "failed", isError: true }),
  });
  const out = registry.cancel(j.id, "tool");
  assert.equal(out.ok, true);
  assert.equal(ac.signal.aborted, true);
  assert.equal(store.get(j.id)?.status, "cancelled");
  assert.equal(registry.get(j.id), undefined);

  d.reject(new Error("aborted"));
  await d.promise.catch(() => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(store.get(j.id)?.status, "cancelled");
  assert.equal(finished.length, 0);
});

test("registry: cancel 未知/终态返回文本不抛", () => {
  const { registry } = make();
  const unknown = registry.cancel("job-9");
  assert.equal(unknown.ok, false);
  assert.ok(unknown.message.includes("未知"));

  const d = deferred<string>();
  const j = registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    controller: new AbortController(),
    promise: d.promise,
    normalizeResult: norm,
    normalizeError: () => ({ content: "x", isError: true }),
  });
  d.resolve("ok");
  return d.promise
    .then(() => new Promise((r) => setImmediate(r)))
    .then(() => {
      const out = registry.cancel(j.id);
      assert.equal(out.ok, false);
      assert.ok(out.message.includes("已结束"));
    });
});

test("registry: shutdown abort 全部并标 lost、清空计数", () => {
  const { registry, store, finished } = make();
  const ac = new AbortController();
  const d = deferred<string>();
  const j = registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    controller: ac,
    promise: d.promise,
    normalizeResult: norm,
    normalizeError: () => ({ content: "x", isError: true }),
  });
  registry.reserve();
  registry.shutdown();
  assert.equal(ac.signal.aborted, true);
  assert.equal(store.get(j.id)?.status, "lost");
  assert.equal(registry.activeCount(), 0);
  assert.equal(registry.get(j.id), undefined);

  d.reject(new Error("aborted"));
  return d.promise
    .catch(() => {})
    .then(() => new Promise((r) => setImmediate(r)))
    .then(() => {
      assert.equal(store.get(j.id)?.status, "lost");
      assert.equal(finished.length, 0);
    });
});

test("registry: onFinished 收到终态记录（先完成后等 setImmediate）", async () => {
  const { registry, finished } = make();
  const d = deferred<string>();
  registry.startInBackground({
    toolCallId: "c1",
    toolName: "bash",
    input: {},
    controller: new AbortController(),
    promise: d.promise,
    normalizeResult: norm,
    normalizeError: () => ({ content: "x", isError: true }),
  });
  d.resolve("ok");
  await d.promise;
  await new Promise((r) => setImmediate(r));
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, "done");
});
