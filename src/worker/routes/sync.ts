import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { validator } from 'hono/validator';
import type {
  AnswerFormat,
  FilterConfig,
  IncrementalSyncRequest,
  IncrementalSyncResponse,
  MasteryThreshold,
  PracticeOrder,
  QuestionResult,
  QuestionStateRecord,
  QuestionType,
  ShortcutAction,
  ShortcutMap,
  StudyMode,
  UserSettingsRecord,
} from '../../shared/types';
import { questionStates, userSettings } from '../db/schema';
import { requireAuth } from '../lib/auth';
import type { WorkerAppEnv } from '../types';

const VALID_QUESTION_TYPES = new Set<QuestionType>([
  'single',
  'multi',
  'judge',
  'blank',
  'short',
  'application',
]);
const VALID_ANSWER_FORMATS = new Set<AnswerFormat>(['points', 'brief', 'detail']);
const VALID_THEMES = new Set<UserSettingsRecord['theme']>(['light', 'dark', 'eink']);
const VALID_STUDY_MODES = new Set<StudyMode>(['practice', 'recite', 'wrong', 'mock']);
const VALID_PRACTICE_ORDERS = new Set<PracticeOrder>(['by-type', 'random']);
const VALID_RESULTS = new Set<QuestionResult>(['correct', 'other']);
const VALID_MASTERY_THRESHOLDS = new Set<MasteryThreshold>([0, 1, 2, 3]);
const DEFAULT_PRACTICE_ORDER: PracticeOrder = 'by-type';
const VALID_SHORTCUT_ACTIONS = new Set<ShortcutAction>([
  'opt1',
  'opt2',
  'opt3',
  'opt4',
  'opt5',
  'opt6',
  'submitOrNext',
  'next',
  'prev',
  'toggleAnswer',
  'toggleMistake',
  'toggleMastered',
  'selfCorrect',
  'selfWrong',
  'search',
  'help',
]);
const DEFAULT_MASTERY_THRESHOLD: MasteryThreshold = 2;
const DEFAULT_BATCH_SIZE = 10;
const MAX_BATCH_SIZE = 9999;

const MAX_CHANGES_PER_SYNC = 2000;
const MAX_ID_LENGTH = 128;
const MAX_TOPICS = 200;
const MAX_SHORTCUT_KEY_LENGTH = 24;
// D1 caps each SQL statement at 100 bound parameters; question_states has 7 columns,
// so 10 rows per INSERT (70 params) leaves safe headroom while keeping batch counts low.
const INSERT_ROWS_PER_STATEMENT = 10;
const STATEMENTS_PER_D1_BATCH = 50;

const LEGACY_STATE_PREFIX = '_eh_';

interface LegacyProgressRow {
  exam_id: string;
  payload: string;
  updated_at: number | string | null;
}

interface QuestionStateInsertRow {
  userId: number;
  examId: string;
  qid: string;
  result: QuestionResult;
  isMistake: number;
  isMastered: number;
  updatedAt: number;
}

function defaultFilter(): FilterConfig {
  return {
    includeTypes: [],
    excludeTypes: [],
    examTags: [],
    topics: [],
    skipMastered: false,
    masteryThreshold: DEFAULT_MASTERY_THRESHOLD,
    batchSize: DEFAULT_BATCH_SIZE,
    practiceOrder: DEFAULT_PRACTICE_ORDER,
    crossDeviceResume: true,
    autoNextOnCorrect: true,
    cursorGlow: true,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

function validateNullableId(
  value: unknown,
  fieldName: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, error: `settings.${fieldName} 必须为字符串或 null` };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > MAX_ID_LENGTH) {
    return { ok: false, error: `settings.${fieldName} 长度超出限制` };
  }
  return { ok: true, value: trimmed };
}

function validateQuestionTypeList(
  value: unknown,
  fieldName: string
): { ok: true; value: QuestionType[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: `settings.filter.${fieldName} 必须为数组` };
  }
  const unique = new Set<QuestionType>();
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_QUESTION_TYPES.has(item as QuestionType)) {
      return { ok: false, error: `settings.filter.${fieldName} 包含无效题型` };
    }
    unique.add(item as QuestionType);
  }
  return { ok: true, value: [...unique] };
}

function validateFilterConfig(
  value: unknown
): { ok: true; value: FilterConfig } | { ok: false; error: string } {
  if (!isPlainObject(value)) {
    return { ok: false, error: 'settings.filter 格式错误' };
  }

  const includeCheck = validateQuestionTypeList(value.includeTypes, 'includeTypes');
  if (!includeCheck.ok) return includeCheck;

  const excludeCheck = validateQuestionTypeList(value.excludeTypes, 'excludeTypes');
  if (!excludeCheck.ok) return excludeCheck;

  const examTags = new Set<string>();
  if (value.examTags !== undefined) {
    if (!Array.isArray(value.examTags) || value.examTags.length > MAX_TOPICS) {
      return { ok: false, error: 'settings.filter.examTags 格式错误或超出数量限制' };
    }
    for (const tag of value.examTags) {
      if (typeof tag !== 'string') {
        return { ok: false, error: 'settings.filter.examTags 必须为字符串数组' };
      }
      const trimmed = tag.trim();
      if (trimmed) examTags.add(trimmed.slice(0, MAX_ID_LENGTH));
    }
  }

  if (!Array.isArray(value.topics) || value.topics.length > MAX_TOPICS) {
    return { ok: false, error: 'settings.filter.topics 格式错误或超出数量限制' };
  }
  const topics = new Set<string>();
  for (const topic of value.topics) {
    if (typeof topic !== 'string') {
      return { ok: false, error: 'settings.filter.topics 必须为字符串数组' };
    }
    const trimmed = topic.trim();
    if (trimmed) topics.add(trimmed.slice(0, MAX_ID_LENGTH));
  }

  if (typeof value.skipMastered !== 'boolean') {
    return { ok: false, error: 'settings.filter.skipMastered 必须为布尔值' };
  }

  // Optional preferences stored inside user_settings.filter_json (no D1 schema migration required).
  let masteryThreshold: MasteryThreshold = DEFAULT_MASTERY_THRESHOLD;
  if (value.masteryThreshold !== undefined) {
    if (
      typeof value.masteryThreshold !== 'number' ||
      !VALID_MASTERY_THRESHOLDS.has(value.masteryThreshold as MasteryThreshold)
    ) {
      return { ok: false, error: 'settings.filter.masteryThreshold 必须为 0、1、2 或 3' };
    }
    masteryThreshold = value.masteryThreshold as MasteryThreshold;
  }

  // 0 represents "全部" (all eligible questions); positive integers up to MAX_BATCH_SIZE represent fixed batch counts.
  let batchSize = DEFAULT_BATCH_SIZE;
  if (value.batchSize !== undefined) {
    if (
      typeof value.batchSize !== 'number' ||
      !Number.isFinite(value.batchSize) ||
      value.batchSize < 0 ||
      value.batchSize > MAX_BATCH_SIZE
    ) {
      return { ok: false, error: `settings.filter.batchSize 必须为 0–${MAX_BATCH_SIZE} 之间的数字` };
    }
    batchSize = Math.floor(value.batchSize);
  }

  let practiceOrder: PracticeOrder = DEFAULT_PRACTICE_ORDER;
  if (value.practiceOrder !== undefined) {
    if (
      typeof value.practiceOrder !== 'string' ||
      !VALID_PRACTICE_ORDERS.has(value.practiceOrder as PracticeOrder)
    ) {
      return { ok: false, error: "settings.filter.practiceOrder 必须为 'by-type' 或 'random'" };
    }
    practiceOrder = value.practiceOrder as PracticeOrder;
  }

  let crossDeviceResume = true;
  if (value.crossDeviceResume !== undefined) {
    if (typeof value.crossDeviceResume !== 'boolean') {
      return { ok: false, error: 'settings.filter.crossDeviceResume 必须为布尔值' };
    }
    crossDeviceResume = value.crossDeviceResume;
  }

  let autoNextOnCorrect = true;
  if (value.autoNextOnCorrect !== undefined) {
    if (typeof value.autoNextOnCorrect !== 'boolean') {
      return { ok: false, error: 'settings.filter.autoNextOnCorrect 必须为布尔值' };
    }
    autoNextOnCorrect = value.autoNextOnCorrect;
  }

  let cursorGlow = true;
  if (value.cursorGlow !== undefined) {
    if (typeof value.cursorGlow !== 'boolean') {
      return { ok: false, error: 'settings.filter.cursorGlow 必须为布尔值' };
    }
    cursorGlow = value.cursorGlow;
  }

  let shortcuts: Partial<ShortcutMap> | undefined;
  if (value.shortcuts !== undefined) {
    if (!isPlainObject(value.shortcuts)) {
      return { ok: false, error: 'settings.filter.shortcuts 必须为对象' };
    }
    const cleaned: Partial<ShortcutMap> = {};
    for (const [k, v] of Object.entries(value.shortcuts)) {
      if (!VALID_SHORTCUT_ACTIONS.has(k as ShortcutAction)) continue;
      if (typeof v !== 'string') {
        return { ok: false, error: 'settings.filter.shortcuts 按键值必须为字符串' };
      }
      const trimmed = v.trim();
      if (trimmed && trimmed.length <= MAX_SHORTCUT_KEY_LENGTH) {
        cleaned[k as ShortcutAction] = trimmed;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      shortcuts = cleaned;
    }
  }

  return {
    ok: true,
    value: {
      includeTypes: includeCheck.value,
      excludeTypes: excludeCheck.value,
      examTags: [...examTags],
      topics: [...topics],
      skipMastered: value.skipMastered,
      masteryThreshold,
      batchSize,
      practiceOrder,
      crossDeviceResume,
      autoNextOnCorrect,
      cursorGlow,
      ...(shortcuts ? { shortcuts } : {}),
    },
  };
}

function validatePartialSettings(
  raw: unknown
): { ok: true; value: Partial<UserSettingsRecord> } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'settings 必须为对象' };
  }

  const out: Partial<UserSettingsRecord> = {};

  if (raw.answerFormat !== undefined) {
    if (
      typeof raw.answerFormat !== 'string' ||
      !VALID_ANSWER_FORMATS.has(raw.answerFormat as AnswerFormat)
    ) {
      return { ok: false, error: 'settings.answerFormat 无效' };
    }
    out.answerFormat = raw.answerFormat as AnswerFormat;
  }

  if (raw.theme !== undefined) {
    if (
      typeof raw.theme !== 'string' ||
      !VALID_THEMES.has(raw.theme as UserSettingsRecord['theme'])
    ) {
      return { ok: false, error: 'settings.theme 无效' };
    }
    out.theme = raw.theme as UserSettingsRecord['theme'];
  }

  if (raw.lastExamId !== undefined) {
    const examCheck = validateNullableId(raw.lastExamId, 'lastExamId');
    if (!examCheck.ok) return examCheck;
    out.lastExamId = examCheck.value;
  }

  if (raw.lastMode !== undefined) {
    if (raw.lastMode === null) {
      out.lastMode = null;
    } else if (
      typeof raw.lastMode === 'string' &&
      VALID_STUDY_MODES.has(raw.lastMode as StudyMode)
    ) {
      out.lastMode = raw.lastMode as StudyMode;
    } else {
      return { ok: false, error: 'settings.lastMode 无效' };
    }
  }

  if (raw.lastQid !== undefined) {
    const qidCheck = validateNullableId(raw.lastQid, 'lastQid');
    if (!qidCheck.ok) return qidCheck;
    out.lastQid = qidCheck.value;
  }

  if (raw.filter !== undefined) {
    const filterCheck = validateFilterConfig(raw.filter);
    if (!filterCheck.ok) return filterCheck;
    out.filter = filterCheck.value;
  }

  if (raw.updatedAt !== undefined) {
    const ts = parseNonNegativeInt(raw.updatedAt);
    if (ts === null) {
      return { ok: false, error: 'settings.updatedAt 必须为非负时间戳' };
    }
    out.updatedAt = ts;
  }

  return { ok: true, value: out };
}

function validateChangeRecord(
  raw: unknown,
  index: number
): { ok: true; value: QuestionStateRecord } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: `changes[${index}] 格式错误` };
  }

  const examId = typeof raw.examId === 'string' ? raw.examId.trim() : '';
  const qid = typeof raw.qid === 'string' ? raw.qid.trim() : '';
  if (!examId || examId.length > MAX_ID_LENGTH) {
    return { ok: false, error: `changes[${index}].examId 无效` };
  }
  if (!qid || qid.length > MAX_ID_LENGTH) {
    return { ok: false, error: `changes[${index}].qid 无效` };
  }

  if (typeof raw.result !== 'string' || !VALID_RESULTS.has(raw.result as QuestionResult)) {
    return { ok: false, error: `changes[${index}].result 必须为 'correct' 或 'other'` };
  }
  if (typeof raw.isMistake !== 'boolean' || typeof raw.isMastered !== 'boolean') {
    return { ok: false, error: `changes[${index}] 的 isMistake / isMastered 必须为布尔值` };
  }

  const updatedAt = parseNonNegativeInt(raw.updatedAt);
  if (updatedAt === null) {
    return { ok: false, error: `changes[${index}].updatedAt 必须为非负时间戳` };
  }

  return {
    ok: true,
    value: {
      examId,
      qid,
      result: raw.result as QuestionResult,
      isMistake: raw.isMistake,
      isMastered: raw.isMastered,
      updatedAt,
    },
  };
}

function deserializeFilter(rawJson: string | null): FilterConfig {
  if (!rawJson) return defaultFilter();
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const checked = validateFilterConfig(parsed);
    if (checked.ok) return checked.value;
  } catch {
    // Fall back to default filter if stored JSON is corrupted.
  }
  return defaultFilter();
}

function toUserSettingsRecord(row: typeof userSettings.$inferSelect): UserSettingsRecord {
  const answerFormat: AnswerFormat = VALID_ANSWER_FORMATS.has(row.answerFormat as AnswerFormat)
    ? (row.answerFormat as AnswerFormat)
    : 'points';
  const theme: UserSettingsRecord['theme'] = VALID_THEMES.has(
    row.theme as UserSettingsRecord['theme']
  )
    ? (row.theme as UserSettingsRecord['theme'])
    : 'light';
  const lastMode: StudyMode | null =
    row.lastMode && VALID_STUDY_MODES.has(row.lastMode as StudyMode)
      ? (row.lastMode as StudyMode)
      : null;

  return {
    answerFormat,
    theme,
    lastExamId: row.lastExamId ?? null,
    lastMode,
    lastQid: row.lastQid ?? null,
    filter: deserializeFilter(row.filterJson),
    updatedAt: row.updatedAt,
  };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function runStatementBatches(
  db: ReturnType<typeof drizzle>,
  statements: BatchItem<'sqlite'>[]
): Promise<void> {
  if (statements.length === 0) return;
  for (const batchChunk of chunkArray(statements, STATEMENTS_PER_D1_BATCH)) {
    const [first, ...rest] = batchChunk;
    if (first) {
      await db.batch([first, ...rest]);
    }
  }
}

/**
 * One-time migration fallback from legacy `user_progress` into `question_states`.
 * Runs before applying incoming client changes so newer client edits win LWW cleanly,
 * and swallows missing-table or malformed-payload errors so v2 sync never breaks.
 */
async function migrateLegacyProgressIfNeeded(
  db: ReturnType<typeof drizzle>,
  d1: D1Database,
  userId: number
): Promise<void> {
  const existing = await db
    .select({ qid: questionStates.qid })
    .from(questionStates)
    .where(eq(questionStates.userId, userId))
    .limit(1);

  if (existing.length > 0) return;

  let legacyRows: LegacyProgressRow[] = [];
  try {
    const result = await d1
      .prepare('SELECT exam_id, payload, updated_at FROM user_progress WHERE user_id = ?')
      .bind(userId)
      .all<LegacyProgressRow>();
    legacyRows = result.results || [];
  } catch (err) {
    // Legacy table may not exist in fresh test environments; treat as no legacy data.
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        message: 'legacy user_progress query skipped',
        userId,
        error: message,
      })
    );
    return;
  }

  if (legacyRows.length === 0) return;

  const toInsert: QuestionStateInsertRow[] = [];

  for (const row of legacyRows) {
    const examId = typeof row.exam_id === 'string' ? row.exam_id.trim() : '';
    // Legacy `_eh_*` rows store UI/library/reading state blobs, not per-exam question progress.
    if (!examId || examId.startsWith(LEGACY_STATE_PREFIX) || examId.length > MAX_ID_LENGTH) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;

    const mistakes = isPlainObject(parsed.mistakes) ? parsed.mistakes : {};
    const mastered = isPlainObject(parsed.mastered) ? parsed.mastered : {};

    const perQuestion = new Map<string, { isMistake: boolean; isMastered: boolean }>();

    for (const [rawQid, flag] of Object.entries(mistakes)) {
      if (!flag) continue;
      const qid = rawQid.trim();
      if (!qid || qid.length > MAX_ID_LENGTH) continue;
      const entry = perQuestion.get(qid) ?? { isMistake: false, isMastered: false };
      entry.isMistake = true;
      perQuestion.set(qid, entry);
    }

    for (const [rawQid, flag] of Object.entries(mastered)) {
      if (!flag) continue;
      const qid = rawQid.trim();
      if (!qid || qid.length > MAX_ID_LENGTH) continue;
      const entry = perQuestion.get(qid) ?? { isMistake: false, isMastered: false };
      entry.isMastered = true;
      perQuestion.set(qid, entry);
    }

    if (perQuestion.size === 0) continue;

    const rowTs = Number(row.updated_at);
    const payloadTs = Number(parsed.updatedAt);
    const validRowTs = Number.isFinite(rowTs) && rowTs > 0 ? rowTs : 0;
    const validPayloadTs = Number.isFinite(payloadTs) && payloadTs > 0 ? payloadTs : 0;
    // Ensure >= 1 so first-time v2 clients syncing with `since: 0` immediately receive migrated rows,
    // while keeping original legacy timestamps so newer client changes win LWW.
    const migratedUpdatedAt = Math.max(1, Math.floor(Math.max(validRowTs, validPayloadTs)));

    for (const [qid, flags] of perQuestion.entries()) {
      toInsert.push({
        userId,
        examId,
        qid,
        result: flags.isMastered && !flags.isMistake ? 'correct' : 'other',
        isMistake: flags.isMistake ? 1 : 0,
        isMastered: flags.isMastered ? 1 : 0,
        updatedAt: migratedUpdatedAt,
      });
    }
  }

  if (toInsert.length === 0) return;

  try {
    const statements = chunkArray(toInsert, INSERT_ROWS_PER_STATEMENT).map((chunk) =>
      db
        .insert(questionStates)
        .values(chunk)
        .onConflictDoNothing({
          target: [questionStates.userId, questionStates.examId, questionStates.qid],
        })
    );
    await runStatementBatches(db, statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        message: 'legacy user_progress migration insert failed',
        userId,
        count: toInsert.length,
        error: message,
      })
    );
  }
}

export const syncRoutes = new Hono<WorkerAppEnv>().post(
  '/',
  requireAuth,
  validator('json', (value: IncrementalSyncRequest, c) => {
    if (!isPlainObject(value)) {
      return c.json({ error: '请求格式错误' }, 400);
    }

    const since =
      value.since === undefined ? 0 : parseNonNegativeInt(value.since);
    if (since === null) {
      return c.json({ error: 'since 必须为非负时间戳' }, 400);
    }

    let settings: Partial<UserSettingsRecord> | undefined;
    if (value.settings !== undefined) {
      const settingsCheck = validatePartialSettings(value.settings);
      if (!settingsCheck.ok) {
        return c.json({ error: settingsCheck.error }, 400);
      }
      settings = settingsCheck.value;
    }

    const rawChanges = value.changes === undefined ? [] : value.changes;
    if (!Array.isArray(rawChanges)) {
      return c.json({ error: 'changes 必须为数组' }, 400);
    }
    if (rawChanges.length > MAX_CHANGES_PER_SYNC) {
      return c.json({ error: `单次同步最多支持 ${MAX_CHANGES_PER_SYNC} 条题目变更` }, 413);
    }

    const changes: QuestionStateRecord[] = [];
    for (let i = 0; i < rawChanges.length; i++) {
      const checked = validateChangeRecord(rawChanges[i], i);
      if (!checked.ok) {
        return c.json({ error: checked.error }, 400);
      }
      changes.push(checked.value);
    }

    const validated: IncrementalSyncRequest = {
      since,
      changes,
      ...(settings !== undefined ? { settings } : {}),
    };
    return validated;
  }),
  async (c) => {
    const user = c.get('authUser');
    const body = c.req.valid('json');
    const db = drizzle(c.env.DB);
    const now = Date.now();

    // 1. One-time fallback migration from legacy user_progress before applying v2 deltas.
    await migrateLegacyProgressIfNeeded(db, c.env.DB, user.id);

    // 2. Deduplicate incoming question_states changes in-memory by LWW, then upsert into D1.
    if (body.changes.length > 0) {
      const latestByKey = new Map<string, QuestionStateRecord>();
      for (const change of body.changes) {
        const key = `${change.examId}\0${change.qid}`;
        const prev = latestByKey.get(key);
        if (!prev || change.updatedAt >= prev.updatedAt) {
          latestByKey.set(key, change);
        }
      }

      const rows: QuestionStateInsertRow[] = [...latestByKey.values()].map((item) => ({
        userId: user.id,
        examId: item.examId,
        qid: item.qid,
        result: item.result,
        isMistake: item.isMistake ? 1 : 0,
        isMastered: item.isMastered ? 1 : 0,
        updatedAt: item.updatedAt,
      }));

      const upsertStatements = chunkArray(rows, INSERT_ROWS_PER_STATEMENT).map((chunk) =>
        db
          .insert(questionStates)
          .values(chunk)
          .onConflictDoUpdate({
            target: [questionStates.userId, questionStates.examId, questionStates.qid],
            set: {
              result: sql`excluded.result`,
              isMistake: sql`excluded.is_mistake`,
              isMastered: sql`excluded.is_mastered`,
              updatedAt: sql`excluded.updated_at`,
            },
            setWhere: sql`excluded.updated_at > ${questionStates.updatedAt}`,
          })
      );

      await runStatementBatches(db, upsertStatements);
    }

    // 3. LWW merge for user_settings (partial fields merged onto existing row when newer).
    const existingSettingsRows = await db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, user.id))
      .limit(1);

    let currentSettingsRow = existingSettingsRows[0] ?? null;

    if (body.settings !== undefined) {
      const incoming = body.settings;
      const incomingUpdatedAt = incoming.updatedAt !== undefined ? incoming.updatedAt : now;

      if (!currentSettingsRow || incomingUpdatedAt > currentSettingsRow.updatedAt) {
        const base: UserSettingsRecord = currentSettingsRow
          ? toUserSettingsRecord(currentSettingsRow)
          : {
              answerFormat: 'points',
              theme: 'light',
              lastExamId: null,
              lastMode: null,
              lastQid: null,
              filter: defaultFilter(),
              updatedAt: 0,
            };

        const merged: UserSettingsRecord = {
          answerFormat: incoming.answerFormat ?? base.answerFormat,
          theme: incoming.theme ?? base.theme,
          lastExamId: incoming.lastExamId !== undefined ? incoming.lastExamId : base.lastExamId,
          lastMode: incoming.lastMode !== undefined ? incoming.lastMode : base.lastMode,
          lastQid: incoming.lastQid !== undefined ? incoming.lastQid : base.lastQid,
          filter: incoming.filter ?? base.filter,
          updatedAt: incomingUpdatedAt,
        };

        await db
          .insert(userSettings)
          .values({
            userId: user.id,
            answerFormat: merged.answerFormat,
            theme: merged.theme,
            lastExamId: merged.lastExamId,
            lastMode: merged.lastMode,
            lastQid: merged.lastQid,
            filterJson: JSON.stringify(merged.filter),
            updatedAt: merged.updatedAt,
          })
          .onConflictDoUpdate({
            target: userSettings.userId,
            set: {
              answerFormat: sql`excluded.answer_format`,
              theme: sql`excluded.theme`,
              lastExamId: sql`excluded.last_exam_id`,
              lastMode: sql`excluded.last_mode`,
              lastQid: sql`excluded.last_qid`,
              filterJson: sql`excluded.filter_json`,
              updatedAt: sql`excluded.updated_at`,
            },
            setWhere: sql`excluded.updated_at > ${userSettings.updatedAt}`,
          });

        const refreshed = await db
          .select()
          .from(userSettings)
          .where(eq(userSettings.userId, user.id))
          .limit(1);
        currentSettingsRow = refreshed[0] ?? currentSettingsRow;
      }
    }

    // 4. Fetch incremental changes strictly newer than client's `since` cursor.
    const deltaRows = await db
      .select()
      .from(questionStates)
      .where(
        and(
          eq(questionStates.userId, user.id),
          gt(questionStates.updatedAt, body.since)
        )
      )
      .orderBy(
        asc(questionStates.updatedAt),
        asc(questionStates.examId),
        asc(questionStates.qid)
      );

    const deltaChanges: QuestionStateRecord[] = deltaRows.map((row) => ({
      examId: row.examId,
      qid: row.qid,
      result: row.result === 'correct' ? 'correct' : 'other',
      isMistake: Boolean(row.isMistake),
      isMastered: Boolean(row.isMastered),
      updatedAt: row.updatedAt,
    }));

    const response: IncrementalSyncResponse = {
      serverTime: Date.now(),
      settings: currentSettingsRow ? toUserSettingsRecord(currentSettingsRow) : null,
      changes: deltaChanges,
    };

    return c.json(response, 200);
  }
);
