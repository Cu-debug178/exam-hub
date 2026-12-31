import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { STATIC_BANK_HASHES } from '../../shared/bank-hashes.generated';
import type { IncrementalSyncRequest } from '../../shared/types';
import { adminBanks, questionStates, userSync } from '../db/schema';
import { migrateLegacyProgressIfNeeded } from './legacy';
import { questionWrites } from './questions';
import { settingsWrite } from './settings';

// 每用户题态行数上限：全部静态题库合计约 2700 题，6000 留足管理员题库增长。
// 超限时只丢弃新增行、已有行更新照常——拒绝整批会让客户端队列永久重试。
export const MAX_QUESTION_STATES_PER_USER = 6000;
const STATIC_EXAM_IDS = new Set(Object.keys(STATIC_BANK_HASHES));

// 行数上限是防灌行的软顶，不必每次同步都全量 count 该用户全部题态行
// （答题 8s 防抖连续同步时，count 的 rows_read 随题态量线性放大，烧 D1 读额度）。
// 按本批全部新增预留行数和版本。其他实例也会写入，缓存命中时用
// (user_id, version) 唯一索引查最大版本，额外增长的每个版本至多新增一行。
// 版本低于预估（如重放、回滚）或接近上限时重新计数，不能只信任 60 秒内的旧行数。
const COUNT_CACHE_TTL_MS = 60_000;
const COUNT_CACHE_MAX_USERS = 4096;
const countUpperBounds = new Map<number, { upper: number; version: number; expiresAt: number }>();

function rememberUpperBound(userId: number, upper: number, version: number) {
  if (countUpperBounds.size >= COUNT_CACHE_MAX_USERS && !countUpperBounds.has(userId)) {
    const now = Date.now();
    for (const [id, entry] of countUpperBounds) {
      if (entry.expiresAt <= now) countUpperBounds.delete(id);
    }
    if (countUpperBounds.size >= COUNT_CACHE_MAX_USERS) countUpperBounds.clear();
  }
  countUpperBounds.set(userId, { upper, version, expiresAt: Date.now() + COUNT_CACHE_TTL_MS });
}

/**
 * examId 白名单 + 行数上限，实时同步与暂存搬回共用。
 * 非白名单 examId（虚构题库灌行打爆 D1 写额度）静默丢弃：回执仍按发送
 * 条数确认，客户端清队列，不会为已下线题库的旧状态无限重试。
 * 管理员题库（admin_banks）动态放行；查不到/表不存在时按非白名单处理。
 */
async function filterChanges(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest) {
  if (!body.changes.length) return;
  const unknown = [...new Set(body.changes.map(c => c.examId).filter(id => !STATIC_EXAM_IDS.has(id)))];
  let allowed = STATIC_EXAM_IDS;
  if (unknown.length) {
    allowed = new Set(STATIC_EXAM_IDS);
    try {
      const rows = await db.select({ bankId: adminBanks.bankId }).from(adminBanks)
        .where(inArray(adminBanks.bankId, unknown));
      for (const row of rows) allowed.add(row.bankId);
    } catch {
      // admin_banks 不可用时只认静态题库，宁可丢弃也不放行灌行。
    }
    try {
      const rows = await db.all<{ id: string }>(
        sql`SELECT id FROM shared_banks WHERE status = 'published' AND id IN (${sql.join(unknown.map((id) => sql`${id}`), sql`, `)})`
      );
      for (const row of rows) allowed.add(row.id);
    } catch {
      // shared_banks 尚未迁移时静默跳过。
    }
  }
  let changes = body.changes.filter(c => allowed.has(c.examId));
  if (!changes.length) {
    body.changes = changes;
    return;
  }

  const owner = eq(questionStates.userId, userId);
  const maxVersion = sql<number>`coalesce(max(${questionStates.version}), 0)`;
  const cached = countUpperBounds.get(userId);
  if (cached && cached.expiresAt > Date.now() &&
      cached.upper + changes.length <= MAX_QUESTION_STATES_PER_USER) {
    const [{ version }] = await db.select({ version: maxVersion }).from(questionStates).where(owner);
    const growth = version - cached.version;
    if (growth >= 0 && cached.upper + growth + changes.length <= MAX_QUESTION_STATES_PER_USER) {
      cached.upper += growth + changes.length;
      cached.version = version + changes.length;
      body.changes = changes;
      return;
    }
  }

  // 行数上限：总量离上限还远时只数总数（走 PK 前缀），接近上限才查已有键。
  const [{ n, version }] = await db.select({ n: sql<number>`count(*)`, version: maxVersion })
    .from(questionStates).where(owner);
  const total = Number(n) || 0;
  if (total + changes.length <= MAX_QUESTION_STATES_PER_USER) {
    rememberUpperBound(userId, total + changes.length, version + changes.length);
  } else {
    countUpperBounds.delete(userId);
    const examIds = [...new Set(changes.map(c => c.examId))];
    const existing = await db.select({ examId: questionStates.examId, qid: questionStates.qid })
      .from(questionStates)
      .where(and(eq(questionStates.userId, userId), inArray(questionStates.examId, examIds)));
    const existingKeys = new Set(existing.map(r => JSON.stringify([r.examId, r.qid])));
    let budget = Math.max(0, MAX_QUESTION_STATES_PER_USER - total);
    const seenNew = new Set<string>();
    changes = changes.filter(c => {
      const key = JSON.stringify([c.examId, c.qid]);
      if (existingKeys.has(key) || seenNew.has(key)) return true;
      if (budget <= 0) return false;
      budget -= 1;
      seenNew.add(key);
      return true;
    });
  }
  body.changes = changes;
}

/** 实时同步与暂存搬回共用同一事务、代次和设置基版检查。首次写入也可能在迁移阶段失败。 */
export async function applySyncWrites(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest) {
  await migrateLegacyProgressIfNeeded(db, userId);
  await filterChanges(db, userId, body);
  const generation = body.resetGeneration ?? 0;
  if (body.sinceVersion) {
    // 服务端 version 回滚（D1 恢复/备份搬回）后，客户端游标高于服务端：
    // questionPage 的 MIN 钳制会让它永远收不到 version 追平前的增量，
    // 且 encodePage 回的仍是旧游标、无自愈。把服务端 version 快进到
    // 客户端游标，之后的写入都落在游标之后可正常下发；回滚窗口内
    // 已错过的行靠各设备本地副本在下次编辑时以新 updatedAt 重传收敛。
    // 只增不减且校验代次，与并发写批在 D1 侧串行，不会覆盖新分配的序号。
    // 增量设上限：恶意/损坏客户端报天文游标不能把 version 毒化到溢出，
    // 超限时不快进（该客户端需清本地同步状态，属自伤不扩散到其他设备）。
    const [meta] = await db.select({ version: userSync.version }).from(userSync)
      .where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation)));
    if (meta && body.sinceVersion > meta.version && body.sinceVersion - meta.version <= 1_000_000) {
      await db.update(userSync)
        .set({ version: sql`MAX(${userSync.version}, ${body.sinceVersion})` })
        .where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation)));
    }
  }
  const writes = questionWrites(db, userId, generation, body.changes);
  if (body.settings) {
    const [saved] = await db.batch([
      settingsWrite(db, userId, generation, body.settings, body.settingsBase), ...writes,
    ]);
    return saved.length === 1;
  }
  if (writes.length) await db.batch([writes[0], ...writes.slice(1)]);
  return false;
}
