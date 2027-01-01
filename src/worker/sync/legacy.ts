import { eq, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { QuestionStateRecord } from '../../shared/types';
import { userExamStates, userSync } from '../db/schema';
import { mergeBucketChanges, serializeBucketStates } from './bucket';
import { questionWrites } from './questions';
import { isPlainObject, MAX_ID_LENGTH } from './validation';

interface LegacyProgressRow {
  exam_id: string;
  payload: string;
  updated_at: number | string | null;
}

function flaggedQuestionIds(flags: unknown): Set<string> {
  const ids = new Set<string>();
  if (isPlainObject(flags)) {
    for (const [rawId, flag] of Object.entries(flags)) {
      const id = rawId.trim();
      if (flag && id && id.length <= MAX_ID_LENGTH) ids.add(id);
    }
  }
  return ids;
}

function timestamp(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(Math.floor(number)) && number > 0 ? Math.floor(number) : 0;
}

function legacyQuestions(row: LegacyProgressRow): QuestionStateRecord[] {
  const examId = typeof row.exam_id === 'string' ? row.exam_id.trim() : '';
  // _eh_* entries store UI preferences alongside legacy exam progress.
  if (!examId || examId.startsWith('_eh_') || examId.length > MAX_ID_LENGTH) return [];

  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    return [];
  }
  if (!isPlainObject(payload)) return [];
  const mistakes = flaggedQuestionIds(payload.mistakes);
  const mastered = flaggedQuestionIds(payload.mastered);
  // First-time clients pull strictly after zero, even for records without a timestamp.
  const updatedAt = Math.max(1, timestamp(row.updated_at), timestamp(payload.updatedAt));
  return [...new Set([...mistakes, ...mastered])].map((qid) => {
    const isMistake = mistakes.has(qid);
    const isMastered = mastered.has(qid);
    const result = isMastered && !isMistake ? 'correct' : 'other';
    return { examId, qid, result, isMistake, isMastered, updatedAt };
  });
}

async function readLegacyRows(db: DrizzleD1Database, userId: number): Promise<LegacyProgressRow[]> {
  try {
    return await db.all<LegacyProgressRow>(
      sql`SELECT exam_id, payload, updated_at FROM user_progress WHERE user_id = ${userId}`
    );
  } catch (err) {
    // Some installations never had the v1 table. Other read failures should be retried
    // before v2 rows are written, or the first-row check would skip the import forever.
    const legacyTable = await db.get(
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_progress'`
    );
    if (legacyTable) throw err;
    return [];
  }
}

export async function migrateLegacyProgressIfNeeded(
  db: DrizzleD1Database,
  userId: number,
  mode: 'bucket' | 'legacy' = 'legacy'
): Promise<void> {
  const existing = await db.select({ id: userSync.userId }).from(userSync)
    .where(eq(userSync.userId, userId)).get();
  if (existing) return;

  const legacyRows = await readLegacyRows(db, userId);
  const imported = legacyRows.flatMap(legacyQuestions);

  if (mode === 'bucket') {
    const byExam = new Map<string, QuestionStateRecord[]>();
    for (const item of imported) {
      let arr = byExam.get(item.examId);
      if (!arr) {
        arr = [];
        byExam.set(item.examId, arr);
      }
      arr.push(item);
    }
    let nextVersion = 0;
    const bucketInserts = [];
    for (const [examId, items] of byExam) {
      const merged = mergeBucketChanges(new Map(), items, nextVersion, { legacy: true });
      nextVersion = merged.nextVersion;
      if (merged.doneCount === 0) continue;
      bucketInserts.push(
        db.insert(userExamStates).select(sql`
          SELECT ${userId}, ${examId}, ${serializeBucketStates(merged.map)},
                 ${merged.doneCount}, ${merged.correctCount}, ${merged.mistakeCount},
                 ${merged.masteredCount}, ${merged.updatedAt}, ${merged.version}
          FROM ${userSync} WHERE user_id = ${userId} AND reset_generation = 0
        `).onConflictDoNothing()
      );
    }
    await db.batch([
      db.insert(userSync).values({ userId, version: nextVersion }).onConflictDoNothing(),
      ...bucketInserts,
    ]);
    return;
  }

  // 空旧库也记完成。若读完旧表之后已清空，插入标记不会覆盖代次，代次 0 的所有写入均失效。
  await db.batch([
    db.insert(userSync).values({ userId }).onConflictDoNothing(),
    ...questionWrites(db, userId, 0, imported, true),
  ]);
}
