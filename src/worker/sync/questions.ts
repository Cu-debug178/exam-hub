import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { IncrementalSyncRequest, QuestionStateRecord } from '../../shared/types';
import { questionStates, userSync } from '../db/schema';

const PAGE_SIZE = 1000;
const questionKey = [questionStates.userId, questionStates.examId, questionStates.qid];

export function questionWrites(
  db: DrizzleD1Database, userId: number, generation: number, changes: QuestionStateRecord[], legacy = false
) {
  const latest = new Map<string, QuestionStateRecord>();
  for (const change of changes) {
    const key = JSON.stringify([change.examId, change.qid]);
    const previous = latest.get(key);
    if (!previous || change.updatedAt >= previous.updatedAt) latest.set(key, change);
  }
  const rows = [...latest.values()];
  if (!rows.length) return [];

  // 同一 batch 只分配一次连续区间。被 LWW 拒绝的序号可以空缺，原记录的版本不变。
  // 两步都校验代次，避免预读后、写入前恰好发生 reset（包括 v1 的延迟导入）。
  const reserve = db.update(userSync).set({ version: sql`${userSync.version} + ${rows.length}` })
    .where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation)));
  const inserts = [];
  // JSON 数组每块只占一个绑定，key 是块内从 0 开始的数组下标。
  for (let start = 0; start < rows.length; start += 250) {
    const chunk = JSON.stringify(rows.slice(start, start + 250));
    const insert = db.insert(questionStates).select(sql`
      SELECT s.user_id, j.value ->> '$.examId', j.value ->> '$.qid', j.value ->> '$.result',
             j.value ->> '$.isMistake', j.value ->> '$.isMastered', j.value ->> '$.updatedAt',
             s.version - ${rows.length - start} + j.key + 1
        FROM ${userSync} s CROSS JOIN json_each(${chunk}) j
       WHERE s.user_id = ${userId} AND s.reset_generation = ${generation}
    `);
    inserts.push(legacy ? insert.onConflictDoNothing({ target: questionKey }) : insert.onConflictDoUpdate({
      target: questionKey,
      set: {
        result: sql`excluded.result`,
        isMistake: sql`excluded.is_mistake`,
        isMastered: sql`excluded.is_mastered`,
        updatedAt: sql`excluded.updated_at`,
        version: sql`excluded.version`,
      },
      // 同毫秒 tie 且内容不同时后到胜：先到者靠 version 增量拉到新值收敛，
      // 被确认的编辑不再静默丢失；内容相同的重放不写，避免版本空转。
      setWhere: sql`excluded.updated_at > ${questionStates.updatedAt}
        OR (excluded.updated_at = ${questionStates.updatedAt}
          AND (excluded.result <> ${questionStates.result}
            OR excluded.is_mistake <> ${questionStates.isMistake}
            OR excluded.is_mastered <> ${questionStates.isMastered}))`,
    }));
  }
  return [reserve, ...inserts];
}

export function questionPage(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest) {
  const query = db.select().from(questionStates);
  const owner = eq(questionStates.userId, userId);
  if (body.sinceVersion === undefined) {
    // 老客户端不识别分页，保留完整时间增量和原有的六字段记录。
    return query.where(and(owner, gt(questionStates.updatedAt, body.since)))
      .orderBy(asc(questionStates.updatedAt), asc(questionStates.examId), asc(questionStates.qid)).limit(5000);
  }
  // 代次不同时直接从第 0 版重拉。标量子查询与逐题行无关，范围扫描仍走 (user_id, version)。
  const cursor = sql`(SELECT CASE WHEN reset_generation = ${body.resetGeneration ?? 0}
    THEN MIN(${body.sinceVersion}, version) ELSE 0 END FROM ${userSync} WHERE user_id = ${userId})`;
  return query.where(and(owner, gt(questionStates.version, cursor)))
    .orderBy(asc(questionStates.version)).limit(PAGE_SIZE + 1);
}

export function encodePage(rows: (typeof questionStates.$inferSelect)[], sinceVersion?: number) {
  const versioned = sinceVersion !== undefined;
  const hasMore = versioned && rows.length > PAGE_SIZE;
  if (hasMore) rows.pop();
  const changes = rows.map((row): QuestionStateRecord & { version?: number } => ({
    examId: row.examId,
    qid: row.qid,
    result: row.result === 'correct' ? 'correct' : 'other',
    isMistake: Boolean(row.isMistake),
    isMastered: Boolean(row.isMastered),
    updatedAt: row.updatedAt,
    ...(versioned ? { version: row.version } : {}),
  }));
  return { changes, ...(versioned ? { version: rows.at(-1)?.version ?? sinceVersion, hasMore } : {}) };
}
