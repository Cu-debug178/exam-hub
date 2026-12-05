import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { QuestionStateRecord } from '../../shared/types';
import { questionStates } from '../db/schema';

// Seven bindings per row. Keep individual INSERTs within D1's bound-parameter limit.
const ROWS_PER_INSERT = 10;
const INSERTS_PER_BATCH = 50;
const questionKey = [questionStates.userId, questionStates.examId, questionStates.qid];

function chunks<T>(items: T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    groups.push(items.slice(start, start + size));
  }
  return groups;
}

function questionInserts(db: DrizzleD1Database, userId: number, changes: QuestionStateRecord[]) {
  return chunks(changes, ROWS_PER_INSERT).map((group) => {
    const rows = group.map((item) => ({
      ...item,
      userId,
      isMistake: Number(item.isMistake),
      isMastered: Number(item.isMastered),
    }));
    return db.insert(questionStates).values(rows);
  });
}

export async function insertLegacyQuestions(
  db: DrizzleD1Database,
  userId: number,
  changes: QuestionStateRecord[]
): Promise<void> {
  const statements = questionInserts(db, userId, changes)
    .map((insert) => insert.onConflictDoNothing({ target: questionKey }));
  const [first, ...rest] = statements;
  // The migration uses the presence of a question as its completion signal.
  // A single D1 transaction prevents a partial import from suppressing the next retry.
  if (first) await db.batch([first, ...rest]);
}

export async function applyQuestionChanges(
  db: DrizzleD1Database,
  userId: number,
  changes: QuestionStateRecord[]
): Promise<void> {
  const latest = new Map<string, QuestionStateRecord>();
  for (const change of changes) {
    const key = JSON.stringify([change.examId, change.qid]);
    const previous = latest.get(key);
    // For ties within this request the last entry wins. Persisted rows win ties on replay.
    if (!previous || change.updatedAt >= previous.updatedAt) latest.set(key, change);
  }

  const statements = questionInserts(db, userId, [...latest.values()]).map((insert) =>
    insert.onConflictDoUpdate({
      target: questionKey,
      set: {
        result: sql`excluded.result`,
        isMistake: sql`excluded.is_mistake`,
        isMastered: sql`excluded.is_mastered`,
        updatedAt: sql`excluded.updated_at`,
      },
      setWhere: sql`excluded.updated_at > ${questionStates.updatedAt}`,
    })
  );
  for (const [first, ...rest] of chunks(statements, INSERTS_PER_BATCH)) {
    await db.batch([first, ...rest]);
  }
}

export async function questionChangesSince(
  db: DrizzleD1Database,
  userId: number,
  since: number
): Promise<QuestionStateRecord[]> {
  const rows = await db.select().from(questionStates)
    .where(and(eq(questionStates.userId, userId), gt(questionStates.updatedAt, since)))
    .orderBy(asc(questionStates.updatedAt), asc(questionStates.examId), asc(questionStates.qid));

  return rows.map((row) => ({
    examId: row.examId,
    qid: row.qid,
    result: row.result === 'correct' ? 'correct' : 'other',
    isMistake: Boolean(row.isMistake),
    isMastered: Boolean(row.isMastered),
    updatedAt: row.updatedAt,
  }));
}
