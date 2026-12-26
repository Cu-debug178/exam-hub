import { and, eq, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { CHECKPOINT_BYTES, checkpointSummary, isQuizCheckpoint } from '../../shared/checkpoints';
import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint } from '../../shared/types';
import { quizCheckpoints as slots } from '../db/schema';
import { requireAuth } from '../lib/auth';
import type { WorkerAppEnv } from '../types';

const limit = bodyLimit({
  maxSize: CHECKPOINT_BYTES,
  onError: (c) => c.json({ error: '单个节点不能超过 512 KiB' }, 413),
});
const stale = { error: '该节点已在其他设备更改，请刷新后重新选择。' };
const invalid = { error: '节点编号或版本无效' };
const key = (userId: number, slot: number) => and(eq(slots.userId, userId), eq(slots.slot, slot));

const ready = new WeakSet<D1Database>();

// 生产库的 0017 迁移未必先于代码执行（与 feedback 表同口径）：首次请求自建表，
// 失败不记 ready，下一次请求可重试；迁移文件保留给空库全量建库。
async function ensureCheckpointsTable(db: D1Database): Promise<void> {
  if (ready.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS quiz_checkpoints (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK (slot IN (1, 2, 3)),
    saved_at INTEGER NOT NULL,
    summary_json TEXT NOT NULL,
    snapshot_json TEXT NOT NULL CHECK (length(CAST(snapshot_json AS BLOB)) <= 524288),
    PRIMARY KEY (user_id, slot)
  )`).run();
  ready.add(db);
}

function target(slot: string, expected: string | undefined) {
  // 版本 0 只允许新建。覆盖、删除必须匹配用户看到的版本，避免确认期间发生并发写入。
  if (!/^[123]$/.test(slot) || !expected || !/^[0-9]+$/.test(expected) || !Number.isSafeInteger(+expected)) return null;
  return { slot: Number(slot) as CheckpointSlot, expected: +expected };
}

export const checkpointRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth, async (c, next) => {
    // 同浏览器另一标签页可能已经换号。身份只取 session，客户端编号仅用于拒绝过期操作。
    const owner = c.req.header('X-Checkpoint-User');
    if (owner && owner !== String(c.get('authUser').id)) return c.json({ error: '登录账号已变更，请刷新页面。' }, 403);
    await ensureCheckpointsTable(c.env.DB);
    await next();
  })
  .get('/', async (c) => {
    const rows = await drizzle(c.env.DB).select({ summary: slots.summaryJson }).from(slots)
      .where(eq(slots.userId, c.get('authUser').id)).orderBy(slots.slot);
    return c.json({ slots: rows.map((row) => JSON.parse(row.summary) as CheckpointSummary) });
  })
  .get('/:slot', async (c) => {
    const slot = c.req.param('slot');
    if (!/^[123]$/.test(slot)) return c.json(invalid, 400);
    const row = await drizzle(c.env.DB).select({ snapshot: slots.snapshotJson }).from(slots)
      .where(key(c.get('authUser').id, +slot)).get();
    if (!row) return c.json(stale, 404);
    return c.json({ snapshot: JSON.parse(row.snapshot) as QuizCheckpoint });
  })
  .put('/:slot', limit, async (c) => {
    const t = target(c.req.param('slot'), c.req.query('expected'));
    if (!t) return c.json(invalid, 400);
    const snapshot: unknown = await c.req.json().catch(() => null);
    if (!isQuizCheckpoint(snapshot) || snapshot.savedAt > Date.now() + 300_000) {
      return c.json({ error: '节点格式或时间无效，请检查设备时间。' }, 400);
    }
    const snapshotJson = JSON.stringify(snapshot);
    if (new TextEncoder().encode(snapshotJson).length > CHECKPOINT_BYTES) return c.json({ error: '节点过大' }, 413);
    const summary = checkpointSummary(t.slot, snapshot);
    const values = { savedAt: snapshot.savedAt, summaryJson: JSON.stringify(summary), snapshotJson };
    const userId = c.get('authUser').id;
    const db = drizzle(c.env.DB);
    const updated = t.expected === 0
      ? await db.insert(slots).values({ userId, slot: t.slot, ...values }).onConflictDoNothing().returning({ slot: slots.slot }).get()
      : await db.update(slots).set(values).where(and(key(userId, t.slot), eq(slots.savedAt, t.expected),
          lt(slots.savedAt, snapshot.savedAt))).returning({ slot: slots.slot }).get();
    return updated ? c.json({ summary }) : c.json(stale, 409);
  })
  .delete('/:slot', async (c) => {
    const t = target(c.req.param('slot'), c.req.query('expected'));
    if (!t || !t.expected) return c.json(invalid, 400);
    const deleted = await drizzle(c.env.DB).delete(slots)
      .where(and(key(c.get('authUser').id, t.slot), eq(slots.savedAt, t.expected)))
      .returning({ slot: slots.slot }).get();
    return deleted ? c.json({ ok: true }) : c.json(stale, 409);
  });
