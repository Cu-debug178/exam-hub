import { validator } from 'hono/validator';
import type {
  IncrementalSyncRequest,
  QuestionResult,
  QuestionStateRecord,
  UserSettingsRecord,
} from '../../shared/types';
import { validateSettings } from './settings';
import {
  isMember,
  isPlainObject,
  MAX_ID_LENGTH,
  parseNonNegativeInt,
  type ValidationResult,
} from './validation';

const MAX_CHANGES_PER_SYNC = 2000;
const VALID_RESULTS = new Set<QuestionResult>(['correct', 'other']);

function validateChangeRecord(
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

export const validateSyncRequest = validator('json', (value: IncrementalSyncRequest, c) => {
  if (!isPlainObject(value)) {
    return c.json({ error: '请求格式错误' }, 400);
  }

  const since = value.since === undefined ? 0 : parseNonNegativeInt(value.since);
  if (since === null) {
    return c.json({ error: 'since 必须为非负时间戳' }, 400);
  }

  let settings: Partial<UserSettingsRecord> | undefined;
  if (value.settings !== undefined) {
    const settingsCheck = validateSettings(value.settings);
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
});
