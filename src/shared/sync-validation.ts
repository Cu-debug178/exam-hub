import type {
  AnswerFormat, IncrementalSyncRequest, IncrementalSyncResponse, QuestionResult, QuestionStateRecord,
  StudyMode, UserSettingsRecord,
} from './types';
import { validateFilterConfig } from './sync-filter';
import { isMember, isPlainObject, MAX_ID_LENGTH, parseNonNegativeInt, type ValidationResult } from './validation';

export const ANSWER_FORMATS = new Set<AnswerFormat>(['points', 'brief', 'detail']);
export const THEMES = new Set<UserSettingsRecord['theme']>(['light', 'dark', 'eink']);
export const MODES = new Set<StudyMode>(['practice', 'recite', 'wrong', 'undone', 'mock']);

function nullableId(value: unknown, field: string): ValidationResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, error: `settings.${field} 必须为字符串或 null` };
  }
  const id = value.trim();
  if (id.length > MAX_ID_LENGTH) return { ok: false, error: `settings.${field} 长度超出限制` };
  return { ok: true, value: id || null };
}

export function validateSettings(raw: unknown): ValidationResult<Partial<UserSettingsRecord>> {
  if (!isPlainObject(raw)) return { ok: false, error: 'settings 必须为对象' };
  const settings: Partial<UserSettingsRecord> = {};
  if (raw.answerFormat !== undefined) {
    if (!isMember(ANSWER_FORMATS, raw.answerFormat)) {
      return { ok: false, error: 'settings.answerFormat 无效' };
    }
    settings.answerFormat = raw.answerFormat;
  }
  if (raw.theme !== undefined) {
    if (!isMember(THEMES, raw.theme)) return { ok: false, error: 'settings.theme 无效' };
    settings.theme = raw.theme;
  }
  if (raw.lastExamId !== undefined) {
    const id = nullableId(raw.lastExamId, 'lastExamId');
    if (!id.ok) return id;
    settings.lastExamId = id.value;
  }
  if (raw.lastMode !== undefined) {
    if (raw.lastMode !== null && !isMember(MODES, raw.lastMode)) {
      return { ok: false, error: 'settings.lastMode 无效' };
    }
    settings.lastMode = raw.lastMode;
  }
  if (raw.lastQid !== undefined) {
    const id = nullableId(raw.lastQid, 'lastQid');
    if (!id.ok) return id;
    settings.lastQid = id.value;
  }
  if (raw.filter !== undefined) {
    const filter = validateFilterConfig(raw.filter);
    if (!filter.ok) return filter;
    settings.filter = filter.value;
  }
  if (raw.updatedAt !== undefined) {
    const timestamp = parseNonNegativeInt(raw.updatedAt);
    if (timestamp === null) return { ok: false, error: 'settings.updatedAt 必须为非负时间戳' };
    settings.updatedAt = timestamp;
  }
  return { ok: true, value: settings };
}

const VALID_RESULTS = new Set<QuestionResult>(['correct', 'other']);

export function validateChangeRecord(
  raw: unknown,
  index: number
): ValidationResult<QuestionStateRecord> {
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

  if (!isMember(VALID_RESULTS, raw.result)) {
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
      result: raw.result,
      isMistake: raw.isMistake,
      isMastered: raw.isMastered,
      updatedAt,
    },
  };
}

const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 请求允许局部设置；确认必须带完整设置、账号、代次及连续翻页所需的边界。 */
export function validSyncPage(raw: unknown, sent: IncrementalSyncRequest): raw is IncrementalSyncResponse & { version: number; hasMore: boolean } {
  if (!isPlainObject(raw) || raw.userId !== sent.userId || !counter(raw.serverTime) ||
      !counter(raw.resetGeneration) || raw.resetGeneration < (sent.resetGeneration ?? 0) ||
      !counter(raw.resetAt) || (raw.resetGeneration > 0) !== (raw.resetAt > 0) ||
      !counter(raw.version) || typeof raw.hasMore !== 'boolean' ||
      !Array.isArray(raw.changes) || (raw.hasMore && !raw.changes.length)) return false;
  const reset = raw.resetGeneration !== (sent.resetGeneration ?? 0);
  if (raw.processedChanges !== (reset ? 0 : sent.changes.length)) return false;
  if (sent.settingsBase !== undefined
    ? typeof raw.settingsApplied !== 'boolean' || (reset && raw.settingsApplied)
    : raw.settingsApplied !== undefined) return false;
  if (raw.settings !== null) {
    const value = raw.settings;
    if (!isPlainObject(value) || !counter(value.updatedAt) ||
        !['answerFormat', 'theme', 'lastExamId', 'lastMode', 'lastQid', 'filter'].every(k => value[k] !== undefined) ||
        !validateSettings(value).ok || (raw.settingsApplied && value.updatedAt < (sent.settings?.updatedAt ?? 0))) return false;
  } else if (!reset && sent.settings) return false;

  let previous = reset ? 0 : sent.sinceVersion ?? 0;
  const keys = new Set<string>();
  for (const [i, row] of raw.changes.entries()) {
    if (!isPlainObject(row) || !counter(row.updatedAt) || !counter(row.version) || row.version <= previous) return false;
    const checked = validateChangeRecord(row, i);
    if (!checked.ok || checked.value.examId !== row.examId || checked.value.qid !== row.qid) return false;
    const key = JSON.stringify([row.examId, row.qid]);
    if (keys.has(key)) return false;
    keys.add(key);
    previous = row.version;
  }
  return previous === raw.version;
}
