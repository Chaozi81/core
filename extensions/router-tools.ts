// router-tools.ts — 路由层的任务表工具（唯一行动能力）
// 只包装 core/bin/task.sh 的确定性原语；分类、复用、分层判断归 LLM。

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, StringEnum } from "@earendil-works/pi-ai";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = resolve(HERE, "..");
const TASK_SH = resolve(CORE, "bin", "task.sh");
const SPAWN_SH = resolve(CORE, "bin", "spawn-worker.sh");
const TASKS_DIR = resolve(CORE, "state", "tasks");

/** Git Bash 优先（Windows 上 PATH 里的 bash 常是 WSL bash） */
function bashPath(): string {
  const found = ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files (x86)/Git/bin/bash.exe"];
  for (const p of found) if (existsSync(p)) return p;
  return "bash";
}

function winPath(p: string): string {
  return p.replace(/\\/g, "/");
}

async function run(pi: ExtensionAPI, script: string, args: string[]) {
  const r = await pi.exec(bashPath(), [winPath(script), ...args], { cwd: CORE });
  return r;
}

function ok(text: string, details: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function fail(text: string, details: unknown) {
  return { content: [{ type: "text" as const, text: `ERROR: ${text}` }], details, isError: true };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "task_query",
    label: "Task Query",
    description: "查询任务表：按 hash 精确查重、列活跃任务、按 id 读详情（meta/brief/report 摘要）。",
    parameters: Type.Object({
      hash: Type.Optional(Type.String({ description: "任务内容 sha256，用于精确查重" })),
      active: Type.Optional(Type.Boolean({ description: "列出所有活跃任务（queued/activated/running）" })),
      status: Type.Optional(Type.String({ description: "按状态过滤" })),
      parent: Type.Optional(Type.String({ description: "列出某任务的子任务" })),
      id: Type.Optional(Type.String({ description: "读单个任务详情" })),
    }),
    async execute(_toolCallId, params) {
      if (params.id) {
        const id = params.id;
        const meta = await run(pi, TASK_SH, ["get", id]);
        if (meta.code !== 0) return fail(meta.stderr || `任务不存在: ${id}`, { id });
        const dir = resolve(TASKS_DIR, id);
        const readFile = (p: string) => {
          try { return existsSync(p) ? readFileSync(p, "utf8") : null; } catch { return null; }
        };
        const brief = readFile(resolve(dir, "brief.md"));
        const report = readFile(resolve(dir, "report.md"));
        const summary = {
          meta: JSON.parse(meta.stdout),
          brief: brief ? brief.slice(0, 1500) : null,
          report: report ? report.slice(0, 3000) : null,
        };
        return ok(JSON.stringify(summary, null, 2), summary);
      }
      if (params.hash) {
        const r = await run(pi, TASK_SH, ["query", "--hash", params.hash]);
        if (r.code === 0) return ok(r.stdout.trim(), { hit: true, line: r.stdout.trim() });
        return ok("no_match", { hit: false });
      }
      const args = ["list"];
      if (params.active) args.push("--active");
      if (params.status) args.push("--status", params.status);
      if (params.parent) args.push("--parent", params.parent);
      const r = await run(pi, TASK_SH, args);
      if (r.code !== 0) return fail(r.stderr || r.stdout, { args });
      return ok(r.stdout.trim() || "(none)", { args });
    },
  });

  pi.registerTool({
    name: "task_create",
    label: "Task Create",
    description: "新建任务（写 task.md + meta.json）。profile 省略时统一为 worker-wide（唯一 worker profile）。",
    parameters: Type.Object({
      kind: StringEnum(["wide", "narrow"] as const),
      task: Type.String({ description: "任务原始描述（写入 task.md）" }),
      brief: Type.String({
        description: "给 worker 的简报：目标、验收标准、报告路径、边界。写入 brief.md",
      }),
      profile: Type.Optional(StringEnum(["worker-wide"] as const)),
      parent_id: Type.Optional(Type.String({ description: "挂到父任务下" })),
      cwd: Type.Optional(Type.String({ description: "worker 工作目录，默认当前目录" })),
      source: Type.Optional(Type.String({ description: "来源标识，默认 user" })),
      hash: Type.Optional(Type.String({ description: "任务内容 sha256，默认自动算" })),
    }),
    async execute(_toolCallId, params) {
      const tmp = resolve(tmpdir(), `router-task-${process.pid}-${Date.now()}.md`);
      writeFileSync(tmp, params.task);
      const args = ["create", "--kind", params.kind, "--task-file", tmp, "--source", params.source || "user"];
      if (params.profile) args.push("--profile", params.profile);
      if (params.parent_id) args.push("--parent", params.parent_id);
      if (params.cwd) args.push("--cwd", params.cwd);
      if (params.hash) args.push("--hash", params.hash);
      const r = await run(pi, TASK_SH, args);
      try { unlinkSync(tmp); } catch {}
      if (r.code !== 0) return fail(r.stderr || r.stdout, { args });
      const id = r.stdout.trim();
      const briefTmp = resolve(tmpdir(), `router-brief-${process.pid}-${Date.now()}.md`);
      writeFileSync(briefTmp, params.brief);
      const br = await run(pi, TASK_SH, ["write-brief", id, "--file", briefTmp]);
      try { unlinkSync(briefTmp); } catch {}
      if (br.code !== 0) {
        return fail(br.stderr || br.stdout, { id, note: "任务已建但 brief 写入失败" });
      }
      return ok(id, { id });
    },
  });

  pi.registerTool({
    name: "task_activate",
    label: "Task Activate",
    description: "激活并派发任务：set-status activated → spawn-worker.sh（成功后置 running）→ 确认 running。spawn 失败回 failed。",
    parameters: Type.Object({
      id: Type.String({ description: "任务 id" }),
    }),
    async execute(_toolCallId, params) {
      const id = params.id;
      // failed 状态先 reset 回 queued，再 activated（避免一次失败后无法重派）
      const st = await run(pi, TASK_SH, ["get", id, "--field", "status"]);
      const curStatus = st.code === 0 ? st.stdout.trim() : "";
      if (curStatus === "failed") {
        await run(pi, TASK_SH, ["set-status", id, "reset", "--note", "router retry"]);
      }
      if (curStatus === "running") {
        return fail(`任务已在 running（tab 可能仍活着），用 --reattach 重试；先 task_check ${id} 确认`, { id });
      }
      const act = await run(pi, TASK_SH, ["set-status", id, "activated", "--note", "router activate"]);
      if (act.code !== 0) {
        // 失败分支里若已 activated 则不重复报错（幂等：已 activated 视为成功）
        const cur = await run(pi, TASK_SH, ["get", id, "--field", "status"]);
        if (!(cur.code === 0 && cur.stdout.trim() === "activated")) {
          return fail(act.stderr || act.stdout, { id });
        }
      }
      const sp = await run(pi, SPAWN_SH, [id]);
      if (sp.code !== 0) {
        await run(pi, TASK_SH, ["set-status", id, "failed", "--note", "spawn failed"]);
        return fail(sp.stdout || sp.stderr, { id, spawn: sp.stdout, stderr: sp.stderr });
      }
      // spawn-worker.sh 成功时已把状态写成 running；只在尚未 running 时补写（幂等，避免 running→running 非法迁移）
      const after = await run(pi, TASK_SH, ["get", id, "--field", "status"]);
      const afterStatus = after.code === 0 ? after.stdout.trim() : "";
      if (afterStatus !== "running") {
        const runr = await run(pi, TASK_SH, ["set-status", id, "running", "--note", "worker spawned"]);
        if (runr.code !== 0) return fail(runr.stderr || runr.stdout, { id, spawn: sp.stdout });
      }
      return ok(sp.stdout.trim(), { id, spawn: sp.stdout.trim() });
    },
  });

  pi.registerTool({
    name: "task_check",
    label: "Task Check",
    description: "收尾确认：读 status.log 尾部、看 report.md 是否存在。不传 id 则列活跃任务。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "任务 id" })),
    }),
    async execute(_toolCallId, params) {
      if (!params.id) {
        const r = await run(pi, TASK_SH, ["list", "--active"]);
        return r.code === 0
          ? ok(r.stdout.trim() || "(none)", { active: r.stdout.trim() })
          : fail(r.stderr || r.stdout, {});
      }
      const id = params.id;
      const meta = await run(pi, TASK_SH, ["get", id]);
      if (meta.code !== 0) return fail(meta.stderr || `任务不存在: ${id}`, { id });
      const dir = resolve(TASKS_DIR, id);
      const statusLog = resolve(dir, "status.log");
      const reportFile = resolve(dir, "report.md");
      const log = existsSync(statusLog) ? readFileSync(statusLog, "utf8").split("\n").filter(Boolean).slice(-10) : [];
      const report = existsSync(reportFile) ? readFileSync(reportFile, "utf8") : null;
      const summary = {
        id,
        meta: JSON.parse(meta.stdout),
        status_log_tail: log,
        report_exists: report !== null,
        report: report ? report.slice(0, 4000) : null,
      };
      return ok(JSON.stringify(summary, null, 2), summary);
    },
  });
}
