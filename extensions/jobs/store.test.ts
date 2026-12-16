import { test } from "node:test";
import assert from "node:assert/strict";
import { JobStore, replay, capText, idNumber, type JobOp } from "./store.ts";

test("capText: 未超限原样；超限保头尾 + 元数据", () => {
  const small = capText("hello", 100);
  assert.equal(small.content, "hello");
  assert.equal(small.truncated, undefined);

  const text = "a".repeat(1000);
  const cap = capText(text, 100);
  assert.equal(cap.truncated?.total, 1000);
  assert.ok(cap.content.includes("truncated"));
  assert.ok(cap.content.startsWith("aaa"));
  assert.ok(cap.content.endsWith("aaa"));
  assert.ok(Buffer.byteLength(cap.content, "utf8") <= 150);
});

test("capText: 多字节字符不产生替换符", () => {
  const text = "中".repeat(500);
  const cap = capText(text, 100);
  assert.ok(!cap.content.includes("\uFFFD"));
  assert.ok(cap.content.includes("truncated"));
});

test("replay: start/finish/cancel/deliver/clear/lost", () => {
  const ops: JobOp[] = [
    { op: "start", job: { id: "job-1", toolName: "bash", input: { command: "a" }, startedAt: 1, status: "running" } },
    { op: "finish", id: "job-1", content: "ok", isError: false, endedAt: 2, exitCode: 0 },
    { op: "start", job: { id: "job-2", toolName: "bash", input: { command: "b" }, startedAt: 3, status: "running" } },
    { op: "deliver", ids: ["job-1"], at: 4 },
    { op: "start", job: { id: "job-3", toolName: "bash", input: { command: "c" }, startedAt: 5, status: "running" } },
    { op: "cancel", id: "job-3", at: 6, by: "tool" },
  ];
  const { records, maxId, lostIds } = replay(ops);
  assert.equal(maxId, 3);
  assert.deepEqual(lostIds, ["job-2"]);
  assert.equal(records.get("job-1")?.status, "done");
  assert.equal(records.get("job-1")?.delivered, true);
  assert.equal(records.get("job-2")?.status, "lost");
  assert.equal(records.get("job-3")?.status, "cancelled");
});

test("replay: 结束仍 running → lost 且在 lostIds；未知 id 幂等；畸形跳过", () => {
  const ops = [
    { op: "start", job: { id: "job-2", toolName: "bash", input: {}, startedAt: 1, status: "running" } },
    { op: "finish", id: "job-99", content: "x", isError: false, endedAt: 1 },
    { op: "cancel", id: "job-99", at: 1, by: "user" },
    { op: "lost", id: "job-99", at: 1 },
    { op: "deliver", ids: ["job-99"], at: 1 },
    { op: "bogus" },
    null,
    42,
  ] as unknown as JobOp[];
  const { records, maxId, lostIds } = replay(ops);
  assert.equal(maxId, 2);
  assert.deepEqual(lostIds, ["job-2"]);
  assert.equal(records.get("job-2")?.status, "lost");
  assert.equal(records.get("job-2")?.delivered, false);
  assert.equal(records.size, 1);
});

test("replay: clear 清记录但 maxId 不回退", () => {
  const ops: JobOp[] = [
    { op: "start", job: { id: "job-7", toolName: "bash", input: {}, startedAt: 1, status: "done" } },
    { op: "clear" },
    { op: "start", job: { id: "job-8", toolName: "bash", input: {}, startedAt: 2, status: "running" } },
  ];
  const { records, maxId } = replay(ops);
  assert.equal(maxId, 8);
  assert.equal(records.size, 1);
  assert.ok(records.has("job-8"));
});

test("JobStore: start 分配单调 id；finish 截断并写 op；未知 id 幂等", () => {
  const ops: JobOp[] = [];
  const store = new JobStore({ persist: (op) => ops.push(op), now: () => 100, maxOutputBytes: 100 });
  const j1 = store.start({ toolName: "bash", input: { command: "x" } });
  assert.equal(j1.id, "job-1");
  assert.equal(j1.status, "running");
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, "start");

  const done = store.finish("job-1", { content: "y".repeat(1000), isError: false, exitCode: 0 });
  assert.equal(done?.status, "done");
  assert.ok(done?.truncated);
  assert.equal(ops[1].op, "finish");

  // 未知 id
  assert.equal(store.finish("job-99", { content: "x", isError: false }), undefined);
  assert.equal(store.cancel("job-99"), undefined);
  assert.equal(store.lost("job-99"), undefined);

  // 第二个 job：cancel 后 finish 不覆盖
  const j2 = store.start({ toolName: "bash", input: {} });
  assert.equal(j2.id, "job-2");
  store.cancel("job-2", "tool");
  const after = store.finish("job-2", { content: "late", isError: false });
  assert.equal(after?.status, "cancelled");
  assert.equal(after?.content, undefined);
});

test("JobStore: markDelivered 写 deliver op；restore 恢复 delivered 与 nextId", () => {
  const ops: JobOp[] = [];
  const store = new JobStore({ persist: (op) => ops.push(op), now: () => 1 });
  const j = store.start({ toolName: "bash", input: {} });
  store.finish(j.id, { content: "ok", isError: false });
  store.markDelivered([j.id]);
  assert.equal(store.get(j.id)?.delivered, true);
  const deliverOp = ops.find((o) => o.op === "deliver");
  assert.deepEqual(deliverOp && deliverOp.op === "deliver" ? deliverOp.ids : [], [j.id]);

  const store2 = new JobStore();
  store2.restore(ops);
  assert.equal(store2.get(j.id)?.delivered, true);
  const j2 = store2.start({ toolName: "bash", input: {} });
  assert.equal(j2.id, "job-2");
});

test("JobStore: restore 把 running 归 lost 并持久化 lost op", () => {
  const lostOps: JobOp[] = [];
  const ops: JobOp[] = [
    { op: "start", job: { id: "job-5", toolName: "bash", input: {}, startedAt: 1, status: "running" } },
  ];
  const store = new JobStore({ persist: (op) => lostOps.push(op), now: () => 9 });
  store.restore(ops);
  assert.equal(store.get("job-5")?.status, "lost");
  assert.equal(lostOps.length, 1);
  assert.equal(lostOps[0].op, "lost");
  assert.equal(store.start({ toolName: "bash", input: {} }).id, "job-6");
});

test("JobStore: persist 抛错不崩（纯内存降级）；clear 只清记录", () => {
  const store = new JobStore({
    persist: () => {
      throw new Error("no session");
    },
  });
  const j = store.start({ toolName: "bash", input: {} });
  assert.equal(store.get(j.id)?.status, "running");
  store.clear();
  assert.equal(store.list().length, 0);
  assert.equal(store.start({ toolName: "bash", input: {} }).id, "job-2");
});

test("JobStore: 已终态 finish 不覆盖（done 之后再 finish）", () => {
  const store = new JobStore();
  const j = store.start({ toolName: "bash", input: {} });
  store.finish(j.id, { content: "first", isError: false });
  store.cancel(j.id);
  assert.equal(store.get(j.id)?.status, "done");
  assert.equal(store.get(j.id)?.content, "first");
});

test("listNewestFirst 按 id 数字降序；idNumber 解析", () => {
  const store = new JobStore();
  const a = store.start({ toolName: "bash", input: {} });
  const b = store.start({ toolName: "bash", input: {} });
  assert.deepEqual(store.listNewestFirst().map((r) => r.id), [b.id, a.id]);
  assert.equal(idNumber("job-12"), 12);
  assert.equal(idNumber("nope"), 0);
});

/* ---------- edit op ---------- */

test("JobStore: edit 改正文、清 delivered、写 edit op；replay 恢复", () => {
  const ops: JobOp[] = [];
  const store = new JobStore({ persist: (op) => ops.push(op), now: () => 1 });
  const j = store.start({ toolName: "bash", input: {} });
  store.finish(j.id, { content: "old", isError: false });
  store.markDelivered([j.id]);
  assert.equal(store.get(j.id)?.delivered, true);

  const r = store.edit(j.id, "new content");
  assert.equal(r?.content, "new content");
  assert.equal(r?.delivered, false);
  const editOp = ops.find((o) => o.op === "edit");
  assert.ok(editOp && editOp.op === "edit" && editOp.content === "new content");

  const store2 = new JobStore();
  store2.restore(ops);
  assert.equal(store2.get(j.id)?.content, "new content");
  assert.equal(store2.get(j.id)?.delivered, false);
});

test("JobStore: edit 超限截断；未知 id 返回 undefined", () => {
  const store = new JobStore({ maxOutputBytes: 100 });
  const j = store.start({ toolName: "bash", input: {} });
  store.finish(j.id, { content: "x", isError: false });
  const r = store.edit(j.id, "y".repeat(1000));
  assert.ok(r?.truncated);
  assert.ok(r?.content?.includes("truncated"));
  assert.equal(store.edit("job-404", "x"), undefined);
});

test("replay: edit 对未知 id 幂等；畸形 edit 跳过", () => {
  const ops = [
    { op: "edit", id: "job-9", content: "x", at: 1 },
    { op: "edit", id: "job-1" },
    { op: "start", job: { id: "job-1", toolName: "bash", input: {}, startedAt: 1, status: "done", content: "a" } },
    { op: "edit", id: "job-1", content: "b", at: 2 },
  ] as unknown as JobOp[];
  const { records } = replay(ops);
  assert.equal(records.get("job-1")?.content, "b");
});
