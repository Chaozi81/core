import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Priority = "normal" | "high";
export type Status = "pending" | "delivered" | "archived";
export type Trust = "internal" | "external";

export interface Item {
  id: string;
  source: string;
  priority: Priority;
  task: string;
  body: string | null;
  file_path: string | null;
  hash: string;
  status: Status;
  created_at: number;
  delivered_at: number | null;
  retry_count: number;
  next_due: number | null;
  tags: string | null;
  summary: string | null;
  archived_at: number | null;
  trust: Trust;
  reply_cmd: string | null;
}

export interface NewItem {
  source: string;
  priority: Priority;
  task: string;
  body: string | null;
  file_path: string | null;
  /** 省略时取 DB 默认值 external(默认拒绝) */
  trust?: Trust;
  reply_cmd?: string | null;
}

/**
 * sha256(source \0 task \0 body \0 trust), 不含附件内容。
 * trust 参与 hash:内部任务与外部问题即使内容相同也是两条独立条目,
 * 否则外部投递会命中内部条目(trust=internal、无 reply_cmd),答案无处发送。
 * null 正文与空串区分(无正文 ≠ 空正文)。
 */
export function computeHash(source: string, task: string, body: string | null, trust: Trust): string {
  return createHash("sha256").update(`${source}\0${task}\0${body ?? "\u0000"}\0${trust}`).digest("hex");
}

/**
 * 查重范围 = 未归档条目。归档后同内容再投递应当成为新条目,
 * 否则生产者拿到一个已归档 id、agent 永远收不到(静默丢消息)。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id           TEXT PRIMARY KEY,
  source       TEXT NOT NULL,
  priority     TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','high')),
  task         TEXT NOT NULL,
  body         TEXT,
  file_path    TEXT,
  hash         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','archived')),
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER,
  retry_count  INTEGER NOT NULL DEFAULT 0,
  next_due     INTEGER,
  tags         TEXT,
  summary      TEXT,
  archived_at  INTEGER,
  trust        TEXT NOT NULL DEFAULT 'external' CHECK (trust IN ('internal','external')),
  reply_cmd    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS items_hash_active ON items(hash) WHERE status != 'archived';
CREATE INDEX IF NOT EXISTS items_status_due ON items(status, next_due);`;

const SCHEMA_VERSION = 3;

/** 本版本不提供迁移:旧 schema(含 kind 列)直接报错,由用户删除重建 */
function assertNoLegacySchema(db: DatabaseSync, dbPath: string): void {
  const cols = db.prepare("SELECT name FROM pragma_table_info('items')").all() as Array<{ name: string }>;
  if (cols.length === 0) return; // 新库,尚未建表
  if (!cols.some((c) => c.name === "kind")) return; // 已是新 schema
  db.close(); // 先释放句柄,否则 Windows 上文件被锁、用户无法删除
  throw new Error(
    `pi-feed: 检测到 v2 数据库 schema(含 kind 列)。\n` +
      `本版本不提供迁移,请删除数据库后重启:\n  ${dbPath}`,
  );
}

export function openDb(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true }); // 首次使用/临时 HOME 时父目录可能不存在
  const db = new DatabaseSync(dbPath);
  assertNoLegacySchema(db, dbPath);
  // CLI(独立进程写) 与扩展(轮询读) 并发访问同一库: WAL + 忙等,避免 SQLITE_BUSY 抖动
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(SCHEMA);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}

export function addItem(db: DatabaseSync, item: NewItem): { id: string; duplicate: boolean } {
  const id = randomUUID();
  const trust: Trust = item.trust ?? "external";
  const replyCmd = item.reply_cmd ?? null;
  const hash = computeHash(item.source, item.task, item.body, trust);
  try {
    db.prepare(
      `INSERT INTO items (id, source, priority, task, body, file_path, hash, created_at, trust, reply_cmd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, item.source, item.priority, item.task, item.body, item.file_path, hash, Date.now(), trust, replyCmd);
    return { id, duplicate: false };
  } catch (err) {
    // 只有 hash 唯一约束冲突才算查重命中; 其他 DB 错误(CHECK/NOT NULL/...)rethrow 原错误
    const isUnique = err instanceof Error && /UNIQUE constraint failed: items\.hash/i.test(err.message);
    if (!isUnique) throw err;
    // 已归档的同 hash 条目不在索引内, 不会冲突; 这里查到的一定是未归档的活跃条目
    const row = db.prepare("SELECT id FROM items WHERE hash = ? AND status != 'archived'").get(hash) as
      | { id: string }
      | undefined;
    if (!row) throw err;
    // 命中时刷新 reply_cmd: 同一问题重复投递往往换了回复通道,agent 必须尽快拿到新的
    if (replyCmd !== null) touchReplyCmd(db, row.id, replyCmd, Date.now());
    return { id: row.id, duplicate: true };
  }
}

const ITEM_COLS = `id, source, priority, task, body, file_path, hash, status,
  created_at, delivered_at, retry_count, next_due, tags, summary, archived_at, trust, reply_cmd`;

function rowToItem(row: Record<string, unknown>): Item {
  // SAFETY: node:sqlite 返回的列与 ITEM_COLS 列名一一对应且类型与 Item 一致, 直接映射
  return row as unknown as Item;
}

export function getItem(db: DatabaseSync, id: string): Item | undefined {
  const row = db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToItem(row) : undefined;
}

export function getItemByHash(db: DatabaseSync, hash: string): Item | undefined {
  const row = db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE hash = ?`).get(hash) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToItem(row) : undefined;
}

export function markDelivered(db: DatabaseSync, id: string, now: number, nextDue: number): void {
  // status != 'archived' 守卫:单条原子 UPDATE,防注入器迟到标记把已归档条目复活
  db.prepare(
    `UPDATE items SET status = 'delivered', delivered_at = ?, retry_count = retry_count + 1, next_due = ?
     WHERE id = ? AND status != 'archived'`,
  ).run(now, nextDue, id);
}

/**
 * 刷新回复通道并强制下轮 poll 立即重投,让 agent 尽快拿到新 reply_cmd。
 * 不动 retry_count:重复投递不是投递失败,不应推进退避。
 */
export function touchReplyCmd(db: DatabaseSync, id: string, replyCmd: string, now: number): void {
  db.prepare("UPDATE items SET reply_cmd = ?, next_due = ? WHERE id = ?").run(replyCmd, now, id);
}

/** tags/summary 归档前校验: 返回错误消息, 合法返回 null */
export function validateArchiveInput(tags: string, summary: string): string | null {
  if (!tags.trim()) return "tags 必填且非空(逗号分隔关键词)";
  if (!summary.trim()) return "summary 必填且非空";
  return null;
}

/** 行内标记归档; 附件文件已丢 → file_path 置 null。返回归档后的条目, 不存在返回 undefined。 */
export function archiveItem(db: DatabaseSync, id: string, tags: string, summary: string): Item | undefined {
  const item = getItem(db, id);
  if (!item) return undefined;
  const filePath = item.file_path && !existsSync(item.file_path) ? null : item.file_path;
  db.prepare(
    `UPDATE items SET status = 'archived', tags = ?, summary = ?, file_path = ?, archived_at = ? WHERE id = ?`,
  ).run(tags, summary, filePath, Date.now(), id);
  return getItem(db, id);
}

/** 到期条目: pending 恒入选; delivered 且 next_due <= now; high 优先, 同级按 created_at。 */
export function selectDue(db: DatabaseSync, now: number): Item[] {
  const rows = db
    .prepare(
      `SELECT ${ITEM_COLS} FROM items
       WHERE status = 'pending' OR (status = 'delivered' AND next_due <= ?)
       ORDER BY CASE priority WHEN 'high' THEN 0 ELSE 1 END, created_at ASC`,
    )
    .all(now) as Record<string, unknown>[];
  return rows.map(rowToItem);
}

export function statusCounts(db: DatabaseSync): {
  byStatus: Record<Status, number>;
  byTrust: Record<Trust, number>;
  pending: Item[];
} {
  const byStatus: Record<Status, number> = { pending: 0, delivered: 0, archived: 0 };
  for (const row of db.prepare("SELECT status, COUNT(*) AS n FROM items GROUP BY status").all() as Array<
    Record<string, unknown>
  >) {
    byStatus[row.status as Status] = Number(row.n);
  }
  // byTrust 只统计非归档: /feed 的目的是看「现在还有什么活」
  const byTrust: Record<Trust, number> = { internal: 0, external: 0 };
  for (const row of db
    .prepare("SELECT trust, COUNT(*) AS n FROM items WHERE status != 'archived' GROUP BY trust")
    .all() as Array<Record<string, unknown>>) {
    byTrust[row.trust as Trust] = Number(row.n);
  }
  const rows = db
    .prepare(`SELECT ${ITEM_COLS} FROM items WHERE status != 'archived' ORDER BY created_at DESC`)
    .all() as Record<string, unknown>[];
  return { byStatus, byTrust, pending: rows.map(rowToItem) };
}
