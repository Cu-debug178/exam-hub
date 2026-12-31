import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { CHECKPOINT_BYTES, checkpointSummary, isQuizCheckpoint } from '../../shared/checkpoints';
import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint } from '../../shared/types';
import { quizCheckpoints as slots } from '../db/schema';
import {
  checkpointFallbackDelete,
  checkpointFallbackGet,
  checkpointFallbackList,
  checkpointFallbackPut,
} from '../lib/admin-fallback-session';
import { canUseFallback, requireAuth } from '../lib/auth';
import { armAutoDrain } from '../lib/auto-drain';
import { logWorkerError } from '../lib/error-log';
import { rateLimitAll } from '../lib/rate-limit';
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

function d1Unavailable(c: Context<WorkerAppEnv>) {
  return c.json(
    {
      error: '云端存档暂时不可用（数据库额度紧张），节点已保存在当前浏览器本地，请稍后再试',
      code: 'd1_unavailable',
      retryAfter: 300,
    },
    503,
    { 'Retry-After': '300' }
  );
}

export const checkpointRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth, async (c, next) => {
    // 同浏览器另一标签页可能已经换号。身份只取 session，客户端编号仅用于拒绝过期操作。
    const owner = c.req.header('X-Checkpoint-User');
    if (owner && owner !== String(c.get('authUser').id)) return c.json({ error: '登录账号已变更，请刷新页面。' }, 403);
    // 冷启动 DDL 属于写操作：D1 写额度耗尽时必须静默忽略，否则 GET /api/checkpoints 会误打 500。
    await ensureCheckpointsTable(c.env.DB).catch(() => {});
    await next();
  })
  .get('/', async (c) => {
    const user = c.get('authUser');
    const hasFallback = canUseFallback(user);
    let d1Rows: Array<{ slot: number; savedAt: number; summary: string }> = [];
    let d1Failed = false;
    try {
      d1Rows = await drizzle(c.env.DB)
        .select({ slot: slots.slot, savedAt: slots.savedAt, summary: slots.summaryJson })
        .from(slots)
        .where(eq(slots.userId, user.id))
        .orderBy(slots.slot);
    } catch (err) {
      logWorkerError('sync-write', err, '/api/checkpoints', 503);
      if (!hasFallback) return d1Unavailable(c);
      d1Failed = true;
    }

    if (!hasFallback) {
      return c.json({ slots: d1Rows.map((row) => JSON.parse(row.summary) as CheckpointSummary) });
    }

    const fbItems = await checkpointFallbackList(c.env, user.id);
    if (d1Failed && fbItems === null) return d1Unavailable(c);

    const bySlot = new Map<number, { savedAt: number; summary: CheckpointSummary }>();
    for (const row of d1Rows) {
      bySlot.set(row.slot, {
        savedAt: row.savedAt,
        summary: JSON.parse(row.summary) as CheckpointSummary,
      });
    }
    for (const meta of fbItems ?? []) {
      const existing = bySlot.get(meta.slot);
      if (meta.op === 'delete') {
        if (!existing || meta.savedAt >= existing.savedAt) {
          bySlot.delete(meta.slot);
        }
      } else if (meta.summary) {
        if (!existing || meta.savedAt >= existing.savedAt) {
          bySlot.set(meta.slot, { savedAt: meta.savedAt, summary: meta.summary });
        }
      }
    }

    const merged: CheckpointSummary[] = [];
    for (const slotNum of [1, 2, 3]) {
      const item = bySlot.get(slotNum);
      if (item) merged.push(item.summary);
    }
    return c.json({ slots: merged });
  })
  .get('/:slot', async (c) => {
    const slotStr = c.req.param('slot');
    if (!/^[123]$/.test(slotStr)) return c.json(invalid, 400);
    const slotNum = Number(slotStr) as CheckpointSlot;
    const user = c.get('authUser');
    const hasFallback = canUseFallback(user);

    let d1Row: { savedAt: number; snapshot: string } | undefined;
    let d1Failed = false;
    try {
      d1Row = await drizzle(c.env.DB)
        .select({ savedAt: slots.savedAt, snapshot: slots.snapshotJson })
        .from(slots)
        .where(key(user.id, slotNum))
        .get();
    } catch (err) {
      logWorkerError('sync-write', err, '/api/checkpoints/:slot', 503);
      if (!hasFallback) return d1Unavailable(c);
      d1Failed = true;
    }

    if (!hasFallback) {
      if (!d1Row) return c.json(stale, 404);
      return c.json({ snapshot: JSON.parse(d1Row.snapshot) as QuizCheckpoint });
    }

    const fb = await checkpointFallbackGet(c.env, user.id, slotNum);
    if (d1Failed && fb === undefined) return d1Unavailable(c);

    if (fb) {
      if (fb.meta.op === 'delete') {
        if (!d1Row || fb.meta.savedAt >= d1Row.savedAt) return c.json(stale, 404);
        return c.json({ snapshot: JSON.parse(d1Row.snapshot) as QuizCheckpoint });
      }
      if (fb.snapshotJson && (!d1Row || fb.meta.savedAt >= d1Row.savedAt)) {
        return c.json({ snapshot: JSON.parse(fb.snapshotJson) as QuizCheckpoint });
      }
    }

    if (!d1Row) return c.json(stale, 404);
    return c.json({ snapshot: JSON.parse(d1Row.snapshot) as QuizCheckpoint });
  })
  .put('/:slot', limit, async (c) => {
    const user = c.get('authUser');
    const hasFallback = canUseFallback(user);
    // 每次保存都是一次最高 512 KiB 的 D1 行写入；正常手动保存远低于此上限，
    // 脚本刷写则先撞墙，避免单账号烧掉全站 D1 日写额度。
    const retry = rateLimitAll([[`checkpoint-write:${user.id}`, 30, 60_000]]);
    if (retry) return c.json({ error: '节点保存过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    const t = target(c.req.param('slot'), c.req.query('expected'));
    if (!t) return c.json(invalid, 400);
    const snapshot: unknown = await c.req.json().catch(() => null);
    if (!isQuizCheckpoint(snapshot) || snapshot.savedAt > Date.now() + 300_000) {
      return c.json({ error: '节点格式或时间无效，请检查设备时间。' }, 400);
    }
    // CAS 已用 expected 锁定用户看到的版本；新快照时间不要求严格递增。
    // 设备时钟偏慢（或另一台设备时钟偏快、savedAt 在未来）时旧实现永远
    // 409 且文案误报「其他设备更改」。改为服务端把版本单调化：存入的
    // savedAt 至少为 expected+1，摘要/快照/行三处同值，比较口径不变。
    const stored = t.expected > 0 && snapshot.savedAt <= t.expected
      ? { ...snapshot, savedAt: t.expected + 1 }
      : snapshot;
    const snapshotJson = JSON.stringify(stored);
    if (new TextEncoder().encode(snapshotJson).length > CHECKPOINT_BYTES) return c.json({ error: '节点过大' }, 413);
    const summary = checkpointSummary(t.slot, stored);
    const values = { savedAt: stored.savedAt, summaryJson: JSON.stringify(summary), snapshotJson };
    const userId = user.id;
    const db = drizzle(c.env.DB);

    try {
      await ensureCheckpointsTable(c.env.DB);
      const updated = t.expected === 0
        ? await db.insert(slots).values({ userId, slot: t.slot, ...values }).onConflictDoNothing().returning({ slot: slots.slot }).get()
        : await db.update(slots).set(values).where(and(key(userId, t.slot), eq(slots.savedAt, t.expected)))
            .returning({ slot: slots.slot }).get();
      if (updated) {
        if (hasFallback) await checkpointFallbackDelete(c.env, userId, t.slot).catch(() => {});
        return c.json({ summary });
      }
      // D1 恢复但自动排空尚未跑完时，客户端的 expected 可能来自 DO 备用槽位；校验匹配后直接落 D1 并清 DO。
      if (hasFallback) {
        const fb = await checkpointFallbackGet(c.env, userId, t.slot);
        const matchesFallback =
          (fb?.meta.op === 'put' && fb.meta.savedAt === t.expected) ||
          (fb?.meta.op === 'delete' && t.expected === 0);
        if (matchesFallback && fb) {
          const minSaved = Math.max(stored.savedAt, fb.meta.savedAt + 1);
          const nextStored = minSaved !== stored.savedAt ? { ...stored, savedAt: minSaved } : stored;
          const nextSummary = checkpointSummary(t.slot, nextStored);
          const nextSnapshotJson = JSON.stringify(nextStored);
          await c.env.DB.prepare(
            `INSERT INTO quiz_checkpoints (user_id, slot, saved_at, summary_json, snapshot_json)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id, slot) DO UPDATE SET
               saved_at = excluded.saved_at,
               summary_json = excluded.summary_json,
               snapshot_json = excluded.snapshot_json
             WHERE quiz_checkpoints.saved_at <= ?`
          )
            .bind(userId, t.slot, nextStored.savedAt, JSON.stringify(nextSummary), nextSnapshotJson, fb.meta.savedAt)
            .run();
          await checkpointFallbackDelete(c.env, userId, t.slot).catch(() => {});
          return c.json({ summary: nextSummary });
        }
      }
      return c.json(stale, 409);
    } catch (err) {
      logWorkerError('sync-write', err, '/api/checkpoints/:slot', 503);
      if (!hasFallback) return d1Unavailable(c);
      const fbRes = await checkpointFallbackPut(c.env, userId, t.slot, t.expected, stored, summary);
      if (!fbRes.ok) {
        if (fbRes.status === 409) return c.json(stale, 409);
        if (fbRes.status === 413) return c.json({ error: '节点过大' }, 413);
        return d1Unavailable(c);
      }
      await armAutoDrain(c.env).catch(() => {});
      return c.json({ summary: fbRes.summary, fallback: true });
    }
  })
  .delete('/:slot', async (c) => {
    const user = c.get('authUser');
    const hasFallback = canUseFallback(user);
    const retry = rateLimitAll([[`checkpoint-write:${user.id}`, 30, 60_000]]);
    if (retry) return c.json({ error: '节点操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    const t = target(c.req.param('slot'), c.req.query('expected'));
    if (!t || !t.expected) return c.json(invalid, 400);

    try {
      await ensureCheckpointsTable(c.env.DB);
      const deleted = await drizzle(c.env.DB).delete(slots)
        .where(and(key(user.id, t.slot), eq(slots.savedAt, t.expected)))
        .returning({ slot: slots.slot }).get();
      if (deleted) {
        if (hasFallback) await checkpointFallbackDelete(c.env, user.id, t.slot).catch(() => {});
        return c.json({ ok: true });
      }
      if (hasFallback) {
        const fb = await checkpointFallbackGet(c.env, user.id, t.slot);
        if (fb?.meta.op === 'put' && fb.meta.savedAt === t.expected) {
          await c.env.DB.prepare(
            'DELETE FROM quiz_checkpoints WHERE user_id = ? AND slot = ? AND saved_at <= ?'
          )
            .bind(user.id, t.slot, t.expected)
            .run();
          await checkpointFallbackDelete(c.env, user.id, t.slot).catch(() => {});
          return c.json({ ok: true });
        }
      }
      return c.json(stale, 409);
    } catch (err) {
      logWorkerError('sync-write', err, '/api/checkpoints/:slot', 503);
      if (!hasFallback) return d1Unavailable(c);
      const fbRes = await checkpointFallbackDelete(c.env, user.id, t.slot, t.expected);
      if (!fbRes.ok) {
        if (fbRes.status === 409) return c.json(stale, 409);
        return d1Unavailable(c);
      }
      await armAutoDrain(c.env).catch(() => {});
      return c.json({ ok: true, fallback: true });
    }
  });
