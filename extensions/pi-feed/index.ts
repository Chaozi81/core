import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { loadConfig } from "./lib/config.ts";
import { openDb, markDelivered, selectDue, getItem, archiveItem, statusCounts, validateArchiveInput, type Item } from "./lib/db.ts";
import { nextDueAt } from "./lib/backoff.ts";
import { pointerText } from "./lib/poller.ts";
import { createInjector } from "./lib/injector.ts";

export default function (pi: ExtensionAPI) {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);

  let timer: ReturnType<typeof setInterval> | null = null;
  let sessionCtx: ExtensionContext | null = null;

  const injector = createInjector({
    // 唯一发送调用(设计 §3):合并一条,空闲开新 turn / 流式 steer 插下一轮
    // 注意: 真实 runtime 的 pi.sendMessage 返回 void 并内部 .catch() 吞掉错误
    // (agent-session.js bindCore),拿不到 rejection;此处仍 await,兼容将来返回 Promise 的实现
    async send(items) {
      await pi.sendMessage(
        {
          customType: "pi-feed",
          content: items.map(pointerText).join("\n\n"),
          display: true,
          details: items, // renderer 展示用
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    },
    // send resolve 后逐个标记(退避表沿用);失败 → 条目留 pending,下轮 poll 重复注入一次
    markDelivered(items) {
      const now = Date.now();
      for (const it of items) markDelivered(db, it.id, now, nextDueAt(now, it.retry_count));
    },
    // 冲刷前复核 DB 当前状态:队列滞留期间被归档的条目不发送(关闭「归档后又被注入」竞态)
    isDeliverable(id) {
      return getItem(db, id)?.status !== "archived";
    },
  });

  async function poll(): Promise<void> {
    try {
      // 空闲状态随时可能变化,每轮 poll 刷新;去重在 injector 内按 id 完成
      injector.setIdle(sessionCtx?.isIdle() ?? false);
      await injector.poll(selectDue(db, Date.now()));
    } catch (err) {
      // DB 读失败/发送抛错:本轮跳过,下轮重试,不吞异常(发送失败时队列已按设计丢弃)
      console.error("[pi-feed] poll failed:", err);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    sessionCtx = ctx;
    if (timer) clearInterval(timer);
    timer = setInterval(() => void poll(), cfg.pollIntervalMs);
    await poll(); // 启动即先轮一次,不等 30s
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = null;
    sessionCtx = null;
  });

  // 多轮 run 中途:high 立即插下一轮(steer);normal 留到 settled
  pi.on("turn_end", async (_event, ctx) => {
    try {
      injector.setIdle(ctx.isIdle());
      await injector.onTurnEnd();
    } catch (err) {
      console.error("[pi-feed] turn_end flush failed:", err);
    }
  });

  // 整个 run 彻底结束:残留 high + normal 合并发送,开新 turn
  pi.on("agent_settled", async (_event, _ctx) => {
    try {
      await injector.onSettled();
    } catch (err) {
      console.error("[pi-feed] settled flush failed:", err);
    }
  });

  // 对齐 intercom inline renderer 模式;未注册也有默认渲染,此仅为样式增强
  pi.registerMessageRenderer("pi-feed", (message, { expanded, outputPad }, theme) => {
    // content 可为 string 或内容数组(本扩展恒发 string);数组时退化用类型名作首行
    const head = typeof message.content === "string" ? message.content.split("\n")[0] : "[pi-feed]";
    let text = theme.fg("accent", `[pi-feed] ${head}`);
    if (expanded && message.details) {
      const ids = (message.details as Item[]).map((i) => i.id).join(", ");
      text += "\n" + theme.fg("dim", ids);
    }
    return new Text(text, outputPad, 0);
  });

  // ---- 工具 ----
  pi.registerTool({
    name: "feed_read",
    label: "Feed Read",
    description: "读取 pi-feed 收件箱条目详情(task/kind/source/body/附件路径)。收到【pi-feed 待消费】注入消息后,先用它读正文再处理。",
    promptSnippet: "Read pi-feed inbox item details by id",
    promptGuidelines: [
      "收到【pi-feed 待消费】消息时,先调 feed_read 读条目正文与附件路径,处理完成后必须调 feed_archive 归档。",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "条目 id(注入消息中 id= 后面的值)" }),
    }),
    async execute(_toolCallId, params) {
      const item = getItem(db, params.id);
      if (!item) throw new Error(`pi-feed: 条目不存在: ${params.id}`);
      // 只返回正文与附件: id/source/task/trust/reply_cmd 已在注入消息里,重复返回浪费上下文
      const empty = !item.body && !item.file_path;
      return {
        content: [
          {
            type: "text",
            text: empty
              ? JSON.stringify({ body: null, file_path: null }) + "\n(该条目无正文,直接处理任务描述)"
              : JSON.stringify({ body: item.body, file_path: item.file_path }),
          },
        ],
        details: { body: item.body, file_path: item.file_path },
      };
    },
  });

  pi.registerTool({
    name: "feed_archive",
    label: "Feed Archive",
    description: "归档 pi-feed 条目:标记 archived 并落库 tags(逗号分隔关键词)+ summary(处理总结)。处理完注入消息后必须调用。",
    promptSnippet: "Archive a pi-feed inbox item with tags and summary",
    promptGuidelines: [
      "处理完 pi-feed 条目后必须调 feed_archive 归档,tags 与 summary 均必填;summary 总结处理后,在 summary 前面生成几个简短的 tags 关键词。",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "条目 id" }),
      tags: Type.String({ description: "关键词,逗号分隔,必填非空" }),
      summary: Type.String({ description: "处理总结,必填非空" }),
    }),
    async execute(_toolCallId, params) {
      const err = validateArchiveInput(params.tags, params.summary);
      if (err) throw new Error(`pi-feed: ${err}`);
      const item = archiveItem(db, params.id, params.tags.trim(), params.summary.trim());
      if (!item) throw new Error(`pi-feed: 条目不存在: ${params.id}`);
      return {
        content: [{ type: "text", text: `已归档 ${params.id}: tags=[${item.tags}] summary=${item.summary}` }],
        details: { item },
      };
    },
  });

  // ---- 命令 ----
  pi.registerCommand("feed", {
    description: "pi-feed 收件箱状态:按 status/kind 计数 + 待处理列表",
    handler: async (_args, ctx) => {
      const { byStatus, byTrust, pending } = statusCounts(db);
      const lines = [
        `pi-feed 状态  pending=${byStatus.pending} delivered=${byStatus.delivered} archived=${byStatus.archived}`,
        `按 trust: internal=${byTrust.internal} external=${byTrust.external}`,
      ];
      if (pending.length === 0) {
        lines.push("(无待处理条目)");
      } else {
        for (const it of pending) {
          const mark = it.trust === "external" ? "外部" : "内部";
          lines.push(`  [${it.priority}] ${mark} ${it.id.slice(0, 8)} ${it.source}: ${it.task}${it.delivered_at ? " (已投递, 等待处理)" : ""}`);
        }
      }
      await ctx.ui.select("pi-feed 收件箱", lines.length > 1 ? lines : ["(空)"]);
    },
  });
}
