#!/usr/bin/env node
// pi-feed CLI —— 唯一摄入端口。node 直跑(node ≥22.18 类型剥离), 零编译。
import { copyFileSync, mkdirSync, readFileSync, existsSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { loadConfig } from "../lib/config.ts";
import { addItem, openDb } from "../lib/db.ts";

const USAGE = `用法: pi-feed add --source <source> --task "<任务描述>" \\
            [--priority normal|high] [--trust internal|external] \\
            [--reply-cmd "<完整 shell 命令>"] \\
            [--body "<正文>" | --body-file <路径> | 从 stdin 读] \\
            [--file <附件路径>] [--copy]

  --source <s>     生产者标识, 必填。外部场景写提问人(张三), 内部写来源(crew-3)
  --task <t>       一句话任务/问题摘要, 必填, 最长 500 字符
  --priority <p>   normal|high, 默认 normal。仅控制投递时机, 不出现在注入文本
                   注: --trust external 时强制降为 normal(外部输入不得打断执行流)
  --trust <v>      internal|external, 默认 external(默认拒绝)
  --reply-cmd <c>  完整 shell 命令, agent 执行其原文回复提问人。最长 2000 字符
  --body <b>       正文详情; 与 --body-file 互斥; 都不给则从 stdin 读
  --body-file <f>  从文件读正文
  --file <f>       附件路径, 默认存原路径
  --copy           拷贝附件到 attachments 目录并记录新路径
  -h, --help       显示本帮助

环境变量: PI_FEED_DB 覆盖数据库路径
成功输出条目 id; 查重命中输出已有条目 id (退出码 0, 幂等)。`;

const TASK_MAX = 500;
const REPLY_CMD_MAX = 2000;

function fail(msg: string): never {
  process.stderr.write(`pi-feed: ${msg}\n\n${USAGE}\n`);
  process.exit(2);
}

function readStdin(): string {
  if (process.stdin.isTTY) return ""; // 终端下无管道 → 视为无正文
  try {
    return requireStdinSync();
  } catch {
    return "";
  }
}

// stdin 同步读取(node 无同步 API, 直读 fd)
function requireStdinSync(): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  while (true) {
    const n = readSync(process.stdin.fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    process.stderr.write(USAGE + "\n"); // 缺子命令 = 参数缺失 → stderr + 2 (规格 §8)
    process.exit(2);
  }
  if (args[0] === "-h" || args[0] === "--help") {
    process.stdout.write(USAGE + "\n");
    process.exit(0);
  }
  if (args[0] !== "add") fail(`未知子命令: ${args[0]}`);

  const opts: Record<string, string> = {};
  let copy = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--copy") { copy = true; continue; }
    if (a === "-h" || a === "--help") { process.stdout.write(USAGE + "\n"); process.exit(0); }
    if (!a.startsWith("--")) fail(`无法识别的参数: ${a}`);
    if (i + 1 >= args.length) fail(`参数 ${a} 缺少值`);
    opts[a.slice(2)] = args[++i];
  }

  const source = opts.source;
  const task = opts.task;
  if (!source) fail("缺少必填参数: --source");
  if (!task) fail("缺少必填参数: --task");
  if (task.length > TASK_MAX) fail(`--task 过长(限 ${TASK_MAX} 字符, 当前 ${task.length})。请把正文放入 --body`);

  // --kind 已废弃(v3 删除该字段)
  if (opts.kind !== undefined) fail("--kind 已废弃(pi-feed v3), 请移除该参数");

  const trust = opts.trust ?? "external";
  if (trust !== "internal" && trust !== "external") fail(`非法 --trust: ${trust} (internal|external)`);

  let priority = opts.priority ?? "normal";
  if (priority !== "normal" && priority !== "high") fail(`非法 --priority: ${priority} (normal|high)`);

  if (opts.body !== undefined && opts["body-file"] !== undefined) fail("--body 与 --body-file 互斥");

  const replyCmd = opts["reply-cmd"] ?? null;
  if (replyCmd !== null) {
    if (replyCmd.length > REPLY_CMD_MAX) fail(`--reply-cmd 过长(限 ${REPLY_CMD_MAX} 字符, 当前 ${replyCmd.length})`);
    if (replyCmd.includes("\0")) fail("--reply-cmd 不得包含 NUL 字符");
  }

  // 外部输入不得控制执行时机: 强制降为 normal
  if (trust === "external" && priority === "high") {
    priority = "normal";
    process.stderr.write("pi-feed: 警告: --trust external 时 --priority high 被忽略, 已降为 normal\n");
  }
  if (trust === "external" && replyCmd === null) {
    process.stderr.write(
      "pi-feed: 警告: trust=external 但缺少 --reply-cmd。agent 处理后会归档但无法回复提问人。\n",
    );
  }

  let body: string | null = null;
  if (opts.body !== undefined) body = opts.body;
  else if (opts["body-file"] !== undefined) {
    try { body = readFileSync(opts["body-file"], "utf8"); }
    catch { fail(`无法读取 --body-file: ${opts["body-file"]}`); }
  } else body = readStdin();
  if (body !== null && body.length === 0) body = null;

  let filePath: string | null = null;
  if (opts.file !== undefined) {
    if (!existsSync(opts.file)) fail(`附件不存在: ${opts.file}`);
    if (copy) {
      const cfg = loadConfig();
      mkdirSync(cfg.attachmentsDir, { recursive: true });
      filePath = join(cfg.attachmentsDir, basename(opts.file));
      copyFileSync(opts.file, filePath);
    } else {
      filePath = opts.file;
    }
  }

  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const { id, duplicate } = addItem(db, { source, priority, task, body, file_path: filePath, trust, reply_cmd: replyCmd });
  db.close();
  // stdout 只给纯 id 便于 bot 解析; 更新事实写 stderr
  if (duplicate && replyCmd !== null) process.stderr.write(`pi-feed: 查重命中, 已刷新 reply_cmd: ${id}\n`);
  process.stdout.write(id + "\n");
}

main();
