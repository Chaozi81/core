// state-reporter.ts — worker 收尾回传工具
// 把 report.md 落库、标 done、发 pi-feed internal 事件（唯一回传通道）。

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = resolve(HERE, "..");
const TASK_SH = resolve(CORE, "bin", "task.sh");

function bashPath(): string {
  for (const p of ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files (x86)/Git/bin/bash.exe"]) {
    if (existsSync(p)) return p;
  }
  return "bash";
}

function winPath(p: string): string {
  return p.replace(/\\/g, "/");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "task_report",
    label: "Task Report",
    description:
      "回传任务结果：写 report.md、标 done、发 pi-feed internal 事件。任务 id 见 prompt 尾部的“任务 id”。结束时必须调用。",
    parameters: Type.Object({
      task_id: Type.String({ description: "任务 id，见 prompt 里的 任务 id" }),
      report: Type.String({
        description: "报告正文：做了什么 / 结论与产出 / 验证证据 / 遗留问题与风险",
      }),
    }),
    promptSnippet: "Report task result by id (required before ending the task)",
    promptGuidelines: [
      "结束任务前必须调用 task_report 回传报告；task_report 失败时不要结束任务，重试或原样报错。",
    ],
    async execute(_toolCallId, params) {
      const tmp = resolve(tmpdir(), `worker-report-${process.pid}-${Date.now()}.md`);
      writeFileSync(tmp, params.report);
      const r = await pi.exec(
        bashPath(),
        [winPath(TASK_SH), "write-report", params.task_id, "--file", winPath(tmp)],
        { cwd: CORE },
      );
      try { unlinkSync(tmp); } catch {}
      if (r.code !== 0) {
        return {
          content: [{ type: "text", text: `ERROR: ${r.stderr || r.stdout}` }],
          details: { task_id: params.task_id, code: r.code },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: r.stdout.trim() }],
        details: { task_id: params.task_id, stdout: r.stdout.trim() },
      };
    },
  });
}
