import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, parseConfig, loadConfig, agentDir, configPath } from "./config.ts";

test("parseConfig: 非对象/数组/空 → 默认", () => {
  for (const v of [undefined, null, 1, "x", [], true]) {
    assert.deepEqual(parseConfig(v), DEFAULTS);
  }
});

test("parseConfig: 合法字段全保留，未知字段忽略", () => {
  const c = parseConfig({
    enabledTools: ["bash"],
    thresholdMs: 5000,
    maxConcurrent: 3,
    maxOutputBytes: 1024,
    injectThrottleMs: 0,
    wakeOnIdle: false,
    syncTimeoutFactor: 4,
    unknownField: "x",
  });
  assert.deepEqual(c, {
    enabledTools: ["bash"],
    thresholdMs: 5000,
    maxConcurrent: 3,
    maxOutputBytes: 1024,
    injectThrottleMs: 0,
    wakeOnIdle: false,
    syncTimeoutFactor: 4,
  });
});

test("parseConfig: 单字段类型/范围错 → 该字段默认，其余保留", () => {
  const c = parseConfig({
    enabledTools: "bash",
    thresholdMs: -1,
    maxConcurrent: 0,
    maxOutputBytes: 100,
    injectThrottleMs: NaN,
    wakeOnIdle: "yes",
    syncTimeoutFactor: 0,
  });
  assert.deepEqual(c, DEFAULTS);

  const c2 = parseConfig({ thresholdMs: 20000, maxConcurrent: 1.5 });
  assert.equal(c2.thresholdMs, 20000);
  assert.equal(c2.maxConcurrent, DEFAULTS.maxConcurrent);
});

test("parseConfig: enabledTools 含非字符串 → 默认；去重", () => {
  assert.deepEqual(parseConfig({ enabledTools: ["bash", 1] }).enabledTools, DEFAULTS.enabledTools);
  assert.deepEqual(parseConfig({ enabledTools: ["bash", "bash"] }).enabledTools, ["bash"]);
});

test("parseConfig: injectThrottleMs 允许 0；syncTimeoutFactor 非法回退", () => {
  assert.equal(parseConfig({ injectThrottleMs: 0 }).injectThrottleMs, 0);
  for (const bad of [0, -1, NaN, Infinity, "2"]) {
    assert.equal(parseConfig({ syncTimeoutFactor: bad }).syncTimeoutFactor, 2);
  }
});

test("loadConfig: 缺失文件 → 默认；坏 JSON → 默认", () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-cfg-"));
  try {
    assert.deepEqual(loadConfig(join(dir, "missing.json")), DEFAULTS);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    assert.deepEqual(loadConfig(bad), DEFAULTS);
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ thresholdMs: 1000 }));
    assert.equal(loadConfig(good).thresholdMs, 1000);
    assert.equal(loadConfig(good).wakeOnIdle, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agentDir/configPath 尊重 PI_CODING_AGENT_DIR", () => {
  const old = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "/tmp/custom-agent";
    assert.equal(agentDir(), "/tmp/custom-agent");
    assert.equal(configPath(), join("/tmp/custom-agent", "jobs.json"));
    delete process.env.PI_CODING_AGENT_DIR;
    assert.ok(agentDir().endsWith(join(".pi", "agent")));
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
  }
});
