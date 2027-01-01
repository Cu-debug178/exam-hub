import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { STATIC_BANK_HASHES } from '../../shared/bank-hashes.generated';
import type {
  IncrementalSyncRequest,
  QuestionStateRecord,
  SyncStorageMode,
  UserSettingsRecord,
} from '../../shared/types';
import {
  adminBanks,
  legacyProgress,
  questionStates,
  quizCheckpoints,
  userExamStates,
  userSettings,
  userSync,
} from '../db/schema';
import type { WorkerBindings } from '../types';
import { getSyncStorageMode } from '../lib/d1-budget';
import {
  decodeBucketEntry,
  mergeBucketChanges,
  parseBucketStates,
  serializeBucketStates,
  type QuestionBucketMap,
} from './bucket';
import { migrateLegacyProgressIfNeeded } from './legacy';
import { encodePage, questionPage, questionWrites } from './questions';
import { settingsWrite } from './settings';

export const MAX_QUESTION_STATES_PER_USER = 6000;
const PAGE_SIZE = 1000;
const LEGACY_PAGE_LIMIT = 5000;
const MAX_FAST_FORWARD_GAP = 1_000_000;
const MAX_BUCKET_CAS_RETRIES = 3;
const STATIC_EXAM_IDS = new Set(Object.keys(STATIC_BANK_HASHES));

export interface SyncSnapshotResult {
  meta: {
    userId: number;
    version: number;
    resetGeneration: number;
    resetAt: number;
  } | undefined;
  settingsRow: typeof userSettings.$inferSelect | undefined;
  page: {
    changes: (QuestionStateRecord & { version?: number })[];
    version?: number;
    hasMore?: boolean;
  };
}

export interface GlobalStateTotals {
  total: number;
  mistakes: number;
  mastered: number;
}

export interface AdminUserSummaryDbRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  created_at: string;
  permissions_json?: string | null;
  fallback_enabled?: number | null;
  fallback_granted_at?: number | null;
  fallback_code_id?: string | null;
  synced_exams: number | null;
  question_states: number | null;
  mistake_count: number | null;
  mastered_count: number | null;
  last_sync_at: number | null;
}

export interface UserExamBreakdownDbRow {
  exam_id: string;
  total: number;
  correct: number;
  mistakes: number;
  mastered: number;
  last_updated: number;
}

export interface TopMistakeDbRow {
  exam_id: string;
  qid: string;
  mistake_users: number;
  total_attempts: number;
  last_updated: number;
}

export interface ActivityDbRow {
  day_idx: number;
  records: number;
  active_users: number;
}

export interface QuestionStateRepository {
  readonly mode: SyncStorageMode;
  applySyncWrites(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest): Promise<boolean>;
  readSyncSnapshot(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest): Promise<SyncSnapshotResult>;
  resetUserProgress(d1: D1Database, db: DrizzleD1Database, userId: number, resetAt: number): Promise<{
    clearedStates: number;
    resetGeneration: number;
  }>;
  getGlobalTotals(db: DrizzleD1Database): Promise<GlobalStateTotals>;
  getAllUserSummaries(
    d1: D1Database,
    whereClause?: string,
    limit?: number,
    params?: unknown[],
    offset?: number
  ): Promise<AdminUserSummaryDbRow[]>;
  getUserExamBreakdown(d1: D1Database, userId: number): Promise<UserExamBreakdownDbRow[]>;
  getActivityAndTopMistakes(
    d1: D1Database,
    tzOffsetMs: number,
    dayMs: number,
    activitySince: number
  ): Promise<{ topMistakes: TopMistakeDbRow[]; activityRows: ActivityDbRow[] }>;
}

/**
 * Resolves the subset of `examId`s allowed for sync writes (static banks + published admin/shared banks).
 * Drops unknown/fabricated IDs silently so clients can clear their queues without spamming D1.
 */
export async function filterAllowedChanges(
  db: DrizzleD1Database,
  changes: QuestionStateRecord[]
): Promise<QuestionStateRecord[]> {
  if (!changes.length) return [];
  const unknown = [...new Set(changes.map((c) => c.examId).filter((id) => !STATIC_EXAM_IDS.has(id)))];
  let allowed = STATIC_EXAM_IDS;
  if (unknown.length) {
    allowed = new Set(STATIC_EXAM_IDS);
    try {
      const rows = await db
        .select({ bankId: adminBanks.bankId })
        .from(adminBanks)
        .where(inArray(adminBanks.bankId, unknown));
      for (const row of rows) allowed.add(row.bankId);
    } catch {
      // admin_banks unavailable: allow static banks only.
    }
    try {
      const rows = await db.all<{ id: string }>(
        sql`SELECT id FROM shared_banks WHERE status = 'published' AND id IN (${sql.join(
          unknown.map((id) => sql`${id}`),
          sql`, `
        )})`
      );
      for (const row of rows) allowed.add(row.id);
    } catch {
      // shared_banks may not exist on older test schemas.
    }
  }
  return changes.filter((c) => allowed.has(c.examId));
}

function buildUserSummarySelect(
  stateJoinTable: 'user_exam_states' | 'question_states',
  whereClause = '',
  limit?: number,
  offset?: number
): string {
  const limitSql = typeof limit === 'number' && limit > 0 ? ` LIMIT ${Math.floor(limit)}` : '';
  const offsetSql =
    limitSql && typeof offset === 'number' && offset > 0 ? ` OFFSET ${Math.floor(offset)}` : '';
  if (stateJoinTable === 'user_exam_states') {
    return `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
       g.permissions_json,
       g.fallback_enabled,
       g.fallback_granted_at,
       g.fallback_code_id,
       COUNT(ues.exam_id) AS synced_exams,
       COALESCE(SUM(ues.done_count), 0) AS question_states,
       COALESCE(SUM(ues.mistake_count), 0) AS mistake_count,
       COALESCE(SUM(ues.mastered_count), 0) AS mastered_count,
       MAX(COALESCE(MAX(ues.updated_at), 0), COALESCE(MAX(us.updated_at), 0)) AS last_sync_at
FROM users u
LEFT JOIN user_access_grants g ON g.user_id = u.id
LEFT JOIN user_settings us ON us.user_id = u.id
LEFT JOIN user_exam_states ues ON ues.user_id = u.id
${whereClause}
GROUP BY u.id
ORDER BY u.id ASC${limitSql}${offsetSql}`;
  }

  return `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
       g.permissions_json,
       g.fallback_enabled,
       g.fallback_granted_at,
       g.fallback_code_id,
       COUNT(DISTINCT qs.exam_id) AS synced_exams,
       COUNT(qs.qid) AS question_states,
       SUM(CASE WHEN qs.is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_count,
       SUM(CASE WHEN qs.is_mastered = 1 THEN 1 ELSE 0 END) AS mastered_count,
       MAX(COALESCE(MAX(qs.updated_at), 0), COALESCE(MAX(us.updated_at), 0)) AS last_sync_at
FROM users u
LEFT JOIN user_access_grants g ON g.user_id = u.id
LEFT JOIN user_settings us ON us.user_id = u.id
LEFT JOIN question_states qs ON qs.user_id = u.id
${whereClause}
GROUP BY u.id
ORDER BY u.id ASC${limitSql}${offsetSql}`;
}

async function runUserResetBatch(
  db: DrizzleD1Database,
  userId: number,
  resetAt: number,
  mode: SyncStorageMode
): Promise<{ clearedStates: number; resetGeneration: number }> {
  const legacy = await db.get(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_progress'`
  );
  const checkpointTable = await db.get(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quiz_checkpoints'`
  );
  let clearedStates = 0;
  if (mode === 'bucket') {
    const pre = await db
      .select({
        total: sql<number>`coalesce(sum(${userExamStates.doneCount}), 0)`,
        maxVersion: sql<number>`coalesce(max(${userExamStates.version}), 0)`,
      })
      .from(userExamStates)
      .where(eq(userExamStates.userId, userId))
      .get();
    clearedStates = Number(pre?.total || 0);
    const preservedVersion = Number(pre?.maxVersion || 0);
    const [, [reset]] = await db.batch([
      db.delete(userExamStates).where(eq(userExamStates.userId, userId)),
      db
        .insert(userSync)
        .values({ userId, version: preservedVersion, resetGeneration: 1, resetAt })
        .onConflictDoUpdate({
          target: userSync.userId,
          set: {
            version: sql`MAX(${userSync.version}, ${preservedVersion})`,
            resetGeneration: sql`${userSync.resetGeneration} + 1`,
            resetAt,
          },
        })
        .returning({ resetGeneration: userSync.resetGeneration }),
      db
        .update(userSettings)
        .set({
          lastExamId: null,
          lastMode: null,
          lastQid: null,
          updatedAt: sql`MAX(${userSettings.updatedAt} + 1, ${resetAt})`,
        })
        .where(eq(userSettings.userId, userId)),
      ...(legacy ? [db.delete(legacyProgress).where(eq(legacyProgress.userId, userId))] : []),
      ...(checkpointTable ? [db.delete(quizCheckpoints).where(eq(quizCheckpoints.userId, userId))] : []),
    ]);
    return { clearedStates, resetGeneration: reset.resetGeneration };
  }

  const [deleted, [reset]] = await db.batch([
    db.delete(questionStates).where(eq(questionStates.userId, userId)),
    db
      .insert(userSync)
      .values({ userId, resetGeneration: 1, resetAt })
      .onConflictDoUpdate({
        target: userSync.userId,
        set: { resetGeneration: sql`${userSync.resetGeneration} + 1`, resetAt },
      })
      .returning({ resetGeneration: userSync.resetGeneration }),
    db
      .update(userSettings)
      .set({
        lastExamId: null,
        lastMode: null,
        lastQid: null,
        updatedAt: sql`MAX(${userSettings.updatedAt} + 1, ${resetAt})`,
      })
      .where(eq(userSettings.userId, userId)),
    ...(legacy ? [db.delete(legacyProgress).where(eq(legacyProgress.userId, userId))] : []),
    ...(checkpointTable ? [db.delete(quizCheckpoints).where(eq(quizCheckpoints.userId, userId))] : []),
  ]);
  return { clearedStates: Number(deleted.meta?.changes || 0), resetGeneration: reset.resetGeneration };
}

// ---------------------------------------------------------------------------
// 1. Primary Bucket Repository (`user_exam_states`, zero secondary indexes)
// ---------------------------------------------------------------------------

export class BucketQuestionStateRepository implements QuestionStateRepository {
  readonly mode: SyncStorageMode = 'bucket';

  async applySyncWrites(
    db: DrizzleD1Database,
    userId: number,
    body: IncrementalSyncRequest
  ): Promise<boolean> {
    await migrateLegacyProgressIfNeeded(db, userId, 'bucket');
    const filteredChanges = await filterAllowedChanges(db, body.changes);
    body.changes = filteredChanges;

    const generation = body.resetGeneration ?? 0;

    // Fast path: no question changes (pull-only or settings-only).
    if (filteredChanges.length === 0) {
      if (body.sinceVersion) {
        const [meta, maxRow] = await db.batch([
          db.select().from(userSync).where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation))),
          db
            .select({ maxV: sql<number>`coalesce(max(${userExamStates.version}), 0)` })
            .from(userExamStates)
            .where(eq(userExamStates.userId, userId)),
        ]);
        const currentMeta = meta[0];
        const currentMax = Math.max(currentMeta?.version ?? 0, Number(maxRow[0]?.maxV ?? 0));
        if (currentMeta && body.sinceVersion > currentMax && body.sinceVersion - currentMax <= MAX_FAST_FORWARD_GAP) {
          await db
            .update(userSync)
            .set({ version: sql`MAX(${userSync.version}, ${body.sinceVersion})` })
            .where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation)));
        }
      }
      if (body.settings) {
        const saved = await settingsWrite(db, userId, generation, body.settings, body.settingsBase);
        return saved.length === 1;
      }
      return false;
    }

    // Group incoming changes by examId for one-row-per-bucket LWW merging.
    const incomingByExam = new Map<string, QuestionStateRecord[]>();
    for (const ch of filteredChanges) {
      let arr = incomingByExam.get(ch.examId);
      if (!arr) {
        arr = [];
        incomingByExam.set(ch.examId, arr);
      }
      arr.push(ch);
    }
    const targetExams = [...incomingByExam.keys()];

    let settingsApplied = false;
    let settingsPending: Partial<UserSettingsRecord> | undefined = body.settings;

    for (let attempt = 0; attempt < MAX_BUCKET_CAS_RETRIES; attempt++) {
      // Single atomic snapshot read: user_sync + bucket metadata (all exams of user, typically 2-6 rows)
      // + full states_json only for target exams.
      const [[metaRow], allBucketMeta, targetBucketRows] = await db.batch([
        db.select().from(userSync).where(eq(userSync.userId, userId)),
        db
          .select({
            examId: userExamStates.examId,
            doneCount: userExamStates.doneCount,
            version: userExamStates.version,
          })
          .from(userExamStates)
          .where(eq(userExamStates.userId, userId)),
        db
          .select({
            examId: userExamStates.examId,
            statesJson: userExamStates.statesJson,
            version: userExamStates.version,
          })
          .from(userExamStates)
          .where(and(eq(userExamStates.userId, userId), inArray(userExamStates.examId, targetExams))),
      ]);

      // Generation changed (admin reset progress): never write stale question rows.
      if (!metaRow || metaRow.resetGeneration !== generation) {
        if (settingsPending) {
          const saved = await settingsWrite(db, userId, generation, settingsPending, body.settingsBase);
          return saved.length === 1;
        }
        return false;
      }

      let maxBucketVersion = 0;
      let totalQuestions = 0;
      for (const row of allBucketMeta) {
        totalQuestions += Number(row.doneCount || 0);
        const v = Number(row.version || 0);
        if (v > maxBucketVersion) maxBucketVersion = v;
      }

      const existingBuckets = new Map<string, { map: QuestionBucketMap; version: number; exists: boolean }>();
      for (const row of targetBucketRows) {
        existingBuckets.set(row.examId, {
          map: parseBucketStates(row.statesJson),
          version: Number(row.version || 0),
          exists: true,
        });
      }

      // Enforce soft cap MAX_QUESTION_STATES_PER_USER across all buckets (existing qid updates always allowed).
      let newBudget = Math.max(0, MAX_QUESTION_STATES_PER_USER - totalQuestions);
      const seenNew = new Set<string>();

      let baseVersion = Math.max(metaRow.version, maxBucketVersion);
      if (
        body.sinceVersion &&
        body.sinceVersion > baseVersion &&
        body.sinceVersion - baseVersion <= MAX_FAST_FORWARD_GAP
      ) {
        baseVersion = body.sinceVersion;
      }

      let cursorVersion = baseVersion;
      const writesToApply: Array<{
        examId: string;
        exists: boolean;
        prevVersion: number;
        expectedMaxBefore: number;
        json: string;
        doneCount: number;
        correctCount: number;
        mistakeCount: number;
        masteredCount: number;
        updatedAt: number;
        newVersion: number;
      }> = [];

      for (const examId of targetExams) {
        const current = existingBuckets.get(examId) ?? {
          map: new Map(),
          version: 0,
          exists: false,
        };
        let examIncoming = incomingByExam.get(examId)!;
        if (totalQuestions + filteredChanges.length > MAX_QUESTION_STATES_PER_USER) {
          examIncoming = examIncoming.filter((c) => {
            if (current.map.has(c.qid)) return true;
            const k = JSON.stringify([examId, c.qid]);
            if (seenNew.has(k)) return true;
            if (newBudget <= 0) return false;
            newBudget -= 1;
            seenNew.add(k);
            return true;
          });
        }
        if (!examIncoming.length) continue;

        const merged = mergeBucketChanges(current.map, examIncoming, cursorVersion);
        if (merged.changedCount === 0) continue;

        const expectedMaxBefore = writesToApply.length === 0 ? maxBucketVersion : writesToApply[writesToApply.length - 1].newVersion;
        cursorVersion = merged.nextVersion;
        writesToApply.push({
          examId,
          exists: current.exists,
          prevVersion: current.version,
          expectedMaxBefore,
          json: serializeBucketStates(merged.map),
          doneCount: merged.doneCount,
          correctCount: merged.correctCount,
          mistakeCount: merged.mistakeCount,
          masteredCount: merged.masteredCount,
          updatedAt: merged.updatedAt,
          newVersion: merged.nextVersion,
        });
      }

      // Zero actual question changes (pure LWW replay): zero writes to user_exam_states and user_sync!
      if (writesToApply.length === 0) {
        if (settingsPending) {
          const saved = await settingsWrite(db, userId, generation, settingsPending, body.settingsBase);
          return saved.length === 1;
        }
        return settingsApplied;
      }

      const statements = [];
      const hasSettings = Boolean(settingsPending);
      if (hasSettings) {
        statements.push(settingsWrite(db, userId, generation, settingsPending!, body.settingsBase));
      }

      for (const w of writesToApply) {
        const genOk = sql`EXISTS (SELECT 1 FROM ${userSync} WHERE user_id = ${userId} AND reset_generation = ${generation})`;
        const maxOk = sql`COALESCE((SELECT MAX(version) FROM ${userExamStates} WHERE user_id = ${userId}), 0) = ${w.expectedMaxBefore}`;
        if (w.exists) {
          statements.push(
            db
              .update(userExamStates)
              .set({
                statesJson: w.json,
                doneCount: w.doneCount,
                correctCount: w.correctCount,
                mistakeCount: w.mistakeCount,
                masteredCount: w.masteredCount,
                updatedAt: w.updatedAt,
                version: w.newVersion,
              })
              .where(
                and(
                  eq(userExamStates.userId, userId),
                  eq(userExamStates.examId, w.examId),
                  eq(userExamStates.version, w.prevVersion),
                  genOk,
                  maxOk
                )
              )
              .returning({ version: userExamStates.version })
          );
        } else {
          statements.push(
            db
              .insert(userExamStates)
              .select(
                sql`SELECT ${userId}, ${w.examId}, ${w.json}, ${w.doneCount}, ${w.correctCount},
                           ${w.mistakeCount}, ${w.masteredCount}, ${w.updatedAt}, ${w.newVersion}
                    FROM ${userSync}
                    WHERE user_id = ${userId} AND reset_generation = ${generation}
                      AND COALESCE((SELECT MAX(version) FROM ${userExamStates} WHERE user_id = ${userId}), 0) = ${w.expectedMaxBefore}`
              )
              .onConflictDoNothing({ target: [userExamStates.userId, userExamStates.examId] })
              .returning({ version: userExamStates.version })
          );
        }
      }

      const results = await db.batch(statements as [typeof statements[0], ...typeof statements]);
      let offset = 0;
      if (hasSettings) {
        const savedRows = results[0] as unknown[];
        settingsApplied = savedRows.length === 1;
        settingsPending = undefined;
        offset = 1;
      }

      let allBucketsCommitted = true;
      for (let i = 0; i < writesToApply.length; i++) {
        const rows = results[offset + i] as unknown[];
        if (!rows || rows.length !== 1) {
          allBucketsCommitted = false;
          break;
        }
      }

      if (allBucketsCommitted) {
        return settingsApplied;
      }
      // OCC conflict detected: concurrent device updated a bucket for this user — re-read and re-merge!
    }

    throw new Error('并发同步冲突次数超限，请稍后重试');
  }

  async readSyncSnapshot(
    db: DrizzleD1Database,
    userId: number,
    body: IncrementalSyncRequest
  ): Promise<SyncSnapshotResult> {
    const [[metaRow], [settingsRow], bucketRows] = await db.batch([
      db.select().from(userSync).where(eq(userSync.userId, userId)),
      db.select().from(userSettings).where(eq(userSettings.userId, userId)),
      db
        .select({
          examId: userExamStates.examId,
          statesJson: userExamStates.statesJson,
          updatedAt: userExamStates.updatedAt,
          version: userExamStates.version,
        })
        .from(userExamStates)
        .where(eq(userExamStates.userId, userId)),
    ]);

    const generation = body.resetGeneration ?? 0;
    const resetGeneration = metaRow?.resetGeneration ?? generation;
    const maxBucketVersion = bucketRows.reduce((max, b) => Math.max(max, Number(b.version || 0)), 0);
    const maxVersion = Math.max(metaRow?.version ?? 0, maxBucketVersion);

    if (body.sinceVersion === undefined) {
      // Legacy `since` timestamp protocol (100% backward compatible with old APK/Web clients)
      const items: (QuestionStateRecord & { version?: number })[] = [];
      for (const bucket of bucketRows) {
        if (Number(bucket.updatedAt || 0) <= body.since) continue;
        const map = parseBucketStates(bucket.statesJson);
        for (const [qid, tuple] of map) {
          if (tuple[3] > body.since) {
            items.push(decodeBucketEntry(bucket.examId, qid, tuple, false));
          }
        }
      }
      items.sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
        if (a.examId !== b.examId) return a.examId < b.examId ? -1 : 1;
        return a.qid < b.qid ? -1 : a.qid > b.qid ? 1 : 0;
      });
      return {
        meta: metaRow,
        settingsRow,
        page: { changes: items.slice(0, LEGACY_PAGE_LIMIT) },
      };
    }

    // Versioned incremental pagination protocol
    const cursor = generation !== resetGeneration ? 0 : Math.min(body.sinceVersion, maxVersion);
    const items: (QuestionStateRecord & { version: number })[] = [];
    for (const bucket of bucketRows) {
      if (Number(bucket.version || 0) <= cursor) continue;
      const map = parseBucketStates(bucket.statesJson);
      for (const [qid, tuple] of map) {
        if (tuple[4] > cursor) {
          items.push(decodeBucketEntry(bucket.examId, qid, tuple, true) as QuestionStateRecord & { version: number });
        }
      }
    }
    items.sort((a, b) => a.version - b.version);
    const hasMore = items.length > PAGE_SIZE;
    const sliced = hasMore ? items.slice(0, PAGE_SIZE) : items;
    const nextVersion = sliced.at(-1)?.version ?? cursor;

    return {
      meta: metaRow,
      settingsRow,
      page: {
        changes: sliced,
        version: nextVersion,
        hasMore,
      },
    };
  }

  async resetUserProgress(
    _d1: D1Database,
    db: DrizzleD1Database,
    userId: number,
    resetAt: number
  ) {
    return runUserResetBatch(db, userId, resetAt, 'bucket');
  }

  async getGlobalTotals(db: DrizzleD1Database): Promise<GlobalStateTotals> {
    const row = await db
      .select({
        total: sql<number>`coalesce(sum(${userExamStates.doneCount}), 0)`,
        mistakes: sql<number>`coalesce(sum(${userExamStates.mistakeCount}), 0)`,
        mastered: sql<number>`coalesce(sum(${userExamStates.masteredCount}), 0)`,
      })
      .from(userExamStates)
      .get();
    return {
      total: Number(row?.total || 0),
      mistakes: Number(row?.mistakes || 0),
      mastered: Number(row?.mastered || 0),
    };
  }

  async getAllUserSummaries(
    d1: D1Database,
    whereClause = '',
    limit?: number,
    params: unknown[] = [],
    offset?: number
  ): Promise<AdminUserSummaryDbRow[]> {
    const stmt = d1.prepare(buildUserSummarySelect('user_exam_states', whereClause, limit, offset));
    const res = await (params.length ? stmt.bind(...params) : stmt).all<AdminUserSummaryDbRow>();
    return res.results || [];
  }

  async getUserExamBreakdown(d1: D1Database, userId: number): Promise<UserExamBreakdownDbRow[]> {
    const res = await d1
      .prepare(
        `SELECT exam_id,
                done_count AS total,
                correct_count AS correct,
                mistake_count AS mistakes,
                mastered_count AS mastered,
                updated_at AS last_updated
         FROM user_exam_states
         WHERE user_id = ?1
         ORDER BY updated_at DESC`
      )
      .bind(userId)
      .all<UserExamBreakdownDbRow>();
    return res.results || [];
  }

  async getActivityAndTopMistakes(
    d1: D1Database,
    tzOffsetMs: number,
    dayMs: number,
    activitySince: number
  ): Promise<{ topMistakes: TopMistakeDbRow[]; activityRows: ActivityDbRow[] }> {
    const mistakeAgg = new Map<string, { exam_id: string; qid: string; mistake_users: number; total_attempts: number; last_updated: number }>();
    const dayAgg = new Map<number, { records: number; users: Set<number> }>();

    const CHUNK = 50;
    let lastRowid = 0;
    for (;;) {
      const { results } = await d1
        .prepare(
          `SELECT rowid AS __row, user_id, exam_id, states_json
           FROM user_exam_states
           WHERE rowid > ?1
           ORDER BY rowid ASC
           LIMIT ?2`
        )
        .bind(lastRowid, CHUNK)
        .all<{ __row: number; user_id: number; exam_id: string; states_json: string }>();

      if (!results || results.length === 0) break;
      lastRowid = Number(results[results.length - 1].__row);

      for (const row of results) {
        const map = parseBucketStates(row.states_json);
        for (const [qid, tuple] of map) {
          const isMistake = tuple[1] === 1;
          const updatedAt = tuple[3];
          if (updatedAt >= activitySince) {
            const dayIdx = Math.floor((updatedAt + tzOffsetMs) / dayMs);
            let bucket = dayAgg.get(dayIdx);
            if (!bucket) {
              bucket = { records: 0, users: new Set() };
              dayAgg.set(dayIdx, bucket);
            }
            bucket.records += 1;
            bucket.users.add(row.user_id);
          }
          const k = `${row.exam_id}\u001f${qid}`;
          let agg = mistakeAgg.get(k);
          if (!agg) {
            agg = { exam_id: row.exam_id, qid, mistake_users: 0, total_attempts: 0, last_updated: 0 };
            mistakeAgg.set(k, agg);
          }
          agg.total_attempts += 1;
          if (isMistake) agg.mistake_users += 1;
          if (updatedAt > agg.last_updated) agg.last_updated = updatedAt;
        }
      }

      if (results.length < CHUNK) break;
    }

    const topMistakes = [...mistakeAgg.values()]
      .filter((item) => item.mistake_users > 0)
      .sort((a, b) => b.mistake_users - a.mistake_users || b.last_updated - a.last_updated)
      .slice(0, 10);

    const activityRows: ActivityDbRow[] = [...dayAgg.entries()].map(([day_idx, val]) => ({
      day_idx,
      records: val.records,
      active_users: val.users.size,
    }));

    return { topMistakes, activityRows };
  }
}

// ---------------------------------------------------------------------------
// 2. Legacy Repository (`question_states`) — manual admin rollback target ONLY
// ---------------------------------------------------------------------------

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

async function filterLegacyChanges(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest) {
  if (!body.changes.length) return;
  let changes = await filterAllowedChanges(db, body.changes);
  if (!changes.length) {
    body.changes = changes;
    return;
  }

  const owner = eq(questionStates.userId, userId);
  const maxVersion = sql<number>`coalesce(max(${questionStates.version}), 0)`;
  const cached = countUpperBounds.get(userId);
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    cached.upper + changes.length <= MAX_QUESTION_STATES_PER_USER
  ) {
    const [{ version }] = await db.select({ version: maxVersion }).from(questionStates).where(owner);
    const growth = version - cached.version;
    if (growth >= 0 && cached.upper + growth + changes.length <= MAX_QUESTION_STATES_PER_USER) {
      cached.upper += growth + changes.length;
      cached.version = version + changes.length;
      body.changes = changes;
      return;
    }
  }

  const [{ n, version }] = await db
    .select({ n: sql<number>`count(*)`, version: maxVersion })
    .from(questionStates)
    .where(owner);
  const total = Number(n) || 0;
  if (total + changes.length <= MAX_QUESTION_STATES_PER_USER) {
    rememberUpperBound(userId, total + changes.length, version + changes.length);
  } else {
    countUpperBounds.delete(userId);
    const examIds = [...new Set(changes.map((c) => c.examId))];
    const existing = await db
      .select({ examId: questionStates.examId, qid: questionStates.qid })
      .from(questionStates)
      .where(and(eq(questionStates.userId, userId), inArray(questionStates.examId, examIds)));
    const existingKeys = new Set(existing.map((r) => JSON.stringify([r.examId, r.qid])));
    let budget = Math.max(0, MAX_QUESTION_STATES_PER_USER - total);
    const seenNew = new Set<string>();
    changes = changes.filter((c) => {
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

export class LegacyQuestionStateRepository implements QuestionStateRepository {
  readonly mode: SyncStorageMode = 'legacy';

  async applySyncWrites(
    db: DrizzleD1Database,
    userId: number,
    body: IncrementalSyncRequest
  ): Promise<boolean> {
    await migrateLegacyProgressIfNeeded(db, userId, 'legacy');
    await filterLegacyChanges(db, userId, body);
    const generation = body.resetGeneration ?? 0;
    if (body.sinceVersion) {
      const [meta] = await db
        .select({ version: userSync.version })
        .from(userSync)
        .where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation)));
      if (meta && body.sinceVersion > meta.version && body.sinceVersion - meta.version <= MAX_FAST_FORWARD_GAP) {
        await db
          .update(userSync)
          .set({ version: sql`MAX(${userSync.version}, ${body.sinceVersion})` })
          .where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation)));
      }
    }
    const writes = questionWrites(db, userId, generation, body.changes);
    if (body.settings) {
      const [saved] = await db.batch([
        settingsWrite(db, userId, generation, body.settings, body.settingsBase),
        ...writes,
      ]);
      return saved.length === 1;
    }
    if (writes.length) await db.batch([writes[0], ...writes.slice(1)]);
    return false;
  }

  async readSyncSnapshot(
    db: DrizzleD1Database,
    userId: number,
    body: IncrementalSyncRequest
  ): Promise<SyncSnapshotResult> {
    const [[metaRow], [settingsRow], rows] = await db.batch([
      db.select().from(userSync).where(eq(userSync.userId, userId)),
      db.select().from(userSettings).where(eq(userSettings.userId, userId)),
      questionPage(db, userId, body),
    ]);
    const generation = body.resetGeneration ?? 0;
    const resetGeneration = metaRow?.resetGeneration ?? generation;
    const cursor = body.sinceVersion !== undefined && generation !== resetGeneration ? 0 : body.sinceVersion;
    return {
      meta: metaRow,
      settingsRow,
      page: encodePage(rows, cursor),
    };
  }

  async resetUserProgress(
    _d1: D1Database,
    db: DrizzleD1Database,
    userId: number,
    resetAt: number
  ) {
    return runUserResetBatch(db, userId, resetAt, 'legacy');
  }

  async getGlobalTotals(db: DrizzleD1Database): Promise<GlobalStateTotals> {
    const [row] = await db
      .select({
        total: sql<number>`count(*)`,
        mistakes: sql<number>`coalesce(sum(${questionStates.isMistake} = 1), 0)`,
        mastered: sql<number>`coalesce(sum(${questionStates.isMastered} = 1), 0)`,
      })
      .from(questionStates);
    return {
      total: Number(row?.total || 0),
      mistakes: Number(row?.mistakes || 0),
      mastered: Number(row?.mastered || 0),
    };
  }

  async getAllUserSummaries(
    d1: D1Database,
    whereClause = '',
    limit?: number,
    params: unknown[] = [],
    offset?: number
  ): Promise<AdminUserSummaryDbRow[]> {
    const stmt = d1.prepare(buildUserSummarySelect('question_states', whereClause, limit, offset));
    const res = await (params.length ? stmt.bind(...params) : stmt).all<AdminUserSummaryDbRow>();
    return res.results || [];
  }

  async getUserExamBreakdown(d1: D1Database, userId: number): Promise<UserExamBreakdownDbRow[]> {
    const res = await d1
      .prepare(
        `SELECT exam_id,
                COUNT(*) AS total,
                SUM(CASE WHEN result = 'correct' THEN 1 ELSE 0 END) AS correct,
                SUM(CASE WHEN is_mistake = 1 THEN 1 ELSE 0 END) AS mistakes,
                SUM(CASE WHEN is_mastered = 1 THEN 1 ELSE 0 END) AS mastered,
                MAX(updated_at) AS last_updated
         FROM question_states
         WHERE user_id = ?1
         GROUP BY exam_id
         ORDER BY last_updated DESC`
      )
      .bind(userId)
      .all<UserExamBreakdownDbRow>();
    return res.results || [];
  }

  async getActivityAndTopMistakes(
    d1: D1Database,
    tzOffsetMs: number,
    dayMs: number,
    activitySince: number
  ): Promise<{ topMistakes: TopMistakeDbRow[]; activityRows: ActivityDbRow[] }> {
    const [topRes, actRes] = await Promise.all([
      d1
        .prepare(
          `SELECT exam_id, qid,
                  SUM(CASE WHEN is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_users,
                  COUNT(*) AS total_attempts,
                  MAX(updated_at) AS last_updated
           FROM question_states
           GROUP BY exam_id, qid
           HAVING mistake_users > 0
           ORDER BY mistake_users DESC, last_updated DESC
           LIMIT 10`
        )
        .all<TopMistakeDbRow>(),
      d1
        .prepare(
          `SELECT CAST((updated_at + ?1) / ?2 AS INTEGER) AS day_idx,
                  COUNT(*) AS records,
                  COUNT(DISTINCT user_id) AS active_users
           FROM question_states
           WHERE updated_at >= ?3
           GROUP BY day_idx`
        )
        .bind(tzOffsetMs, dayMs, activitySince)
        .all<ActivityDbRow>(),
    ]);
    return {
      topMistakes: topRes.results || [],
      activityRows: actRes.results || [],
    };
  }
}

const bucketRepo = new BucketQuestionStateRepository();
const legacyRepo = new LegacyQuestionStateRepository();

export function getRepositoryForMode(mode: SyncStorageMode): QuestionStateRepository {
  return mode === 'legacy' ? legacyRepo : bucketRepo;
}

/**
 * Returns the active storage repository configured manually by the admin (`ops:sync_storage_mode_v1`).
 * Never auto-switches between `bucket` and `legacy` based on quota.
 */
export async function getQuestionStateRepository(env?: WorkerBindings): Promise<QuestionStateRepository> {
  if (!env) return bucketRepo;
  const mode = await getSyncStorageMode(env);
  return getRepositoryForMode(mode);
}
