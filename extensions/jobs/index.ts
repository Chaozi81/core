/**
 * jobs — 异步工具执行扩展
 *
 * 覆盖 bash/powershell：超过等待窗口仍在跑的命令转入后台，模型拿到票据；
 * 结果完成后经 injector 节流合并为一条 steer 消息回灌。覆盖窗口内完成完全无痕。
 *
 * 工具：tool_job_cancel / tool_job_list；命令：/jobs；消息渲染：jobs.result。
 */

import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  createCodemodeExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { loadConfig, type JobsConfig } from "./config.ts";
import { JobsApp, JOBS_OP_TYPE, JOBS_RESULT_TYPE, formatJobLine, type RealTool } from "./app.ts";
import type { JobOp } from "./store.ts";

export default function jobsExtension(pi: any) {
  let config: JobsConfig = loadConfig();
  let app: JobsApp | null = null;
  let sessionCtx: any = null;

  /** 按 cwd + settings 构造真实现，缓存 */
  const realCache = new Map<string, RealTool>();
  let codemodeDef: any = null;

  /**
   * 捕获内置 codemode 扩展注册的 tool definition（并转发它的 before_agent_start 等钩子）。
   * 内置 codemode 扩展是 replaceable：我们注册同名 codemode 后它会被 pi 丢弃，
   * 所以必须自己调 createCodemodeExtension() 把它的定义和钩子接过来。
   */
  function captureCodemodeDefinition(): any {
    if (codemodeDef) return codemodeDef;
    const proxyPi = new Proxy(pi, {
      get(target: any, prop: string | symbol) {
        if (prop === "registerTool") {
          return (tool: any) => {
            if (tool?.name === "codemode") codemodeDef = tool;
            else target.registerTool(tool);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    createCodemodeExtension()(proxyPi);
    return codemodeDef;
  }

  function realTool(toolName: string, cwd: string): RealTool {
    if (toolName === "codemode") {
      const def = captureCodemodeDefinition();
      if (!def) throw new Error("jobs: codemode definition unavailable");
      return {
        execute: (toolCallId, params, signal, onUpdate, ctx) =>
          def.execute(toolCallId, params as any, signal, onUpdate as any, ctx as any),
      };
    }
    let settings: { shellPath?: string; shellCommandPrefix?: string } = {};
    try {
      settings = pi.getSettings?.() ?? {};
    } catch {
      // 加载早期 getSettings 可能未绑定；用空设置
    }
    const key = `${toolName}::${cwd}::${settings.shellPath ?? ""}::${settings.shellCommandPrefix ?? ""}`;
    const hit = realCache.get(key);
    if (hit) return hit;
    let def: any;
    if (toolName === "bash") {
      def = createBashToolDefinition(cwd, {
        shellPath: settings.shellPath,
        commandPrefix: settings.shellCommandPrefix,
      });
    } else if (toolName === "powershell") {
      def = createPowerShellToolDefinition(cwd);
    } else {
      throw new Error(`jobs: unsupported tool ${toolName}`);
    }
    const tool: RealTool = {
      execute: (toolCallId, params, signal, onUpdate, ctx) =>
        def.execute(toolCallId, params as any, signal, onUpdate as any, ctx as any),
    };
    realCache.set(key, tool);
    return tool;
  }

  function buildApp(cfg: JobsConfig): JobsApp {
    return new JobsApp({
      config: cfg,
      loadConfig: () => loadConfig(),
      persist: (op: JobOp) => {
        try {
          pi.appendEntry(JOBS_OP_TYPE, op);
        } catch {
          // --no-session 或 stale runner：纯内存降级
        }
      },
      send: ({ ids, body }) => {
        // 同步 throw 由 injector 捕获；真实 pi.sendMessage 返回 void、内部吞异步错
        pi.sendMessage(
          {
            customType: JOBS_RESULT_TYPE,
            content: body,
            display: true,
            details: { jobs: ids },
          },
          { deliverAs: "steer", triggerTurn: app!.config.wakeOnIdle },
        );
      },
      notify: (msg, level) => {
        try {
          sessionCtx?.ui?.notify?.(msg, level ?? "info");
        } catch {
          // 非 TUI / 无 UI：忽略
        }
      },
      realTool,
    });
  }

  app = buildApp(config);

  function registerOverride(toolName: string): void {
    try {
      let base: any;
      if (toolName === "bash") base = createBashToolDefinition(process.cwd());
      else if (toolName === "powershell") base = createPowerShellToolDefinition(process.cwd());
      else if (toolName === "codemode") {
        base = captureCodemodeDefinition();
        if (!base) throw new Error("codemode definition not found");
      } else throw new Error(`unsupported tool ${toolName}`);
      pi.registerTool({
        ...base,
        async execute(toolCallId: string, params: any, signal: any, onUpdate: any, ctx: any) {
          return app!.wrapExecute(toolName)(toolCallId, params, signal, onUpdate, ctx);
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[jobs] 覆盖 ${toolName} 失败:`, msg);
      try {
        sessionCtx?.ui?.notify?.(`jobs: 覆盖 ${toolName} 失败，异步转后台不可用（${msg}）`, "warning");
      } catch {
        // ignore
      }
    }
  }

  registerOverride("bash");
  registerOverride("powershell");
  registerOverride("codemode");

  // ---- 工具 ----
  pi.registerTool({
    name: "tool_job_cancel",
    label: "Job Cancel",
    description: "取消一个仍在后台运行的异步工具任务（不会回溯已完成的任务）。",
    promptSnippet: "Cancel a running background job by id",
    promptGuidelines: [
      "收到后台任务票据后，只有明确不再需要该命令结果时才调用 tool_job_cancel；取消后不会再收到该 job 的结果回灌。",
    ],
    parameters: Type.Object({
      jobId: Type.String({ description: "后台任务 id，例如 job-1" }),
    }),
    async execute(_toolCallId: string, params: { jobId: string }) {
      try {
        const msg = app!.cancelJob(params.jobId, "tool");
        return { content: [{ type: "text" as const, text: msg }], details: { jobId: params.jobId } };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `取消失败：${err instanceof Error ? err.message : String(err)}` }],
          details: { jobId: params.jobId },
          isError: true,
        };
      }
    },
  });

  pi.registerTool({
    name: "tool_job_list",
    label: "Job List",
    description: "列出本会话所有后台任务（id、工具、状态、耗时、命令首行），用于决定是否取消或继续等待。",
    promptSnippet: "List background jobs in this session",
    promptGuidelines: [
      "当你不确定后台任务是否还在运行或想查看已完成任务时，调用 tool_job_list；结果会自动回灌，无需轮询。",
    ],
    parameters: Type.Object({}),
    async execute() {
      try {
        const text = app!.listJobsText();
        return { content: [{ type: "text" as const, text }], details: { jobs: app!.store.listNewestFirst().map((r) => r.id) } };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `列出后台任务失败：${err instanceof Error ? err.message : String(err)}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // ---- /jobs 命令 ----
  pi.registerCommand("jobs", {
    description: "查看后台异步任务面板（查看/取消/重发回灌）",
    handler: async (_args: string, ctx: any) => {
      sessionCtx = ctx;
      if (ctx.mode !== "tui") {
        try {
          ctx.ui.notify(`后台任务：\n${app!.listJobsText()}`, "info");
        } catch {
          // ignore
        }
        return;
      }
      await openPanel(ctx);
    },
  });

  async function openPanel(ctx: any): Promise<void> {
    while (true) {
      const jobs = app!.store.listNewestFirst();
      const lines = jobs.length === 0 ? ["(无后台任务)"] : jobs.map((r) => formatJobLine(r, Date.now()));
      const picked = await ctx.ui.select("jobs", lines);
      if (!picked) return;
      const idx = lines.indexOf(picked);
      const rec = jobs[idx];
      if (!rec) continue;
      const actions: string[] = [];
      actions.push("查看内容");
      if (rec.status === "running") actions.push("取消");
      if (rec.status !== "running" && rec.delivered !== true) actions.push("重发回灌");
      const act = await ctx.ui.select(`${rec.id}（${rec.status}）`, actions);
      if (!act) continue;
      if (act === "查看内容") {
        const shown = app!.viewJob(rec.id);
        const edited = await ctx.ui.editor(`${rec.id} 内容（Enter 保存）`, shown);
        if (edited !== undefined && edited !== shown) {
          ctx.ui.notify(app!.editJobFromPanel(rec.id, edited), "info");
        }
      } else if (act === "取消") {
        const ok = await ctx.ui.confirm(`取消 ${rec.id}？`, "将终止后台进程，且不再回灌结果。");
        if (ok) ctx.ui.notify(app!.cancelJob(rec.id, "user"), "info");
      } else if (act === "重发回灌") {
        ctx.ui.notify(app!.resendJob(rec.id), "info");
      }
    }
  }

  // ---- 消息渲染 ----
  pi.registerMessageRenderer(JOBS_RESULT_TYPE, (message: any, { expanded, outputPad }: any, theme: any) => {
    const raw = typeof message.content === "string" ? message.content : "";
    const firstLine = raw.split("\n")[0] ?? "[jobs]";
    let text = theme.fg("accent", firstLine);
    if (expanded) {
      text = theme.fg("accent", raw);
    }
    return new Text(text, outputPad, 0);
  });

  // ---- 生命周期 ----
  pi.on("session_start", async (_event: any, ctx: any) => {
    sessionCtx = ctx;
    const ops: JobOp[] = [];
    try {
      const branch = ctx.sessionManager.getBranch();
      for (const entry of branch) {
        if (entry.type === "custom" && entry.customType === JOBS_OP_TYPE && entry.data) {
          ops.push(entry.data as JobOp);
        }
      }
    } catch {
      // 无 sessionManager：从空开始
    }
    let tools: any[] | undefined;
    try {
      tools = pi.getAllTools?.();
    } catch {
      tools = undefined;
    }
    app!.sessionStart(ops, tools);
  });

  pi.on("session_shutdown", async () => {
    try {
      app!.sessionShutdown();
    } catch {
      // ignore
    }
    sessionCtx = null;
  });

  pi.on("turn_end", async () => {
    try {
      app!.onTurnBoundary();
    } catch {
      // ignore
    }
  });

  pi.on("agent_settled", async () => {
    try {
      app!.onTurnBoundary();
    } catch {
      // ignore
    }
  });
}
