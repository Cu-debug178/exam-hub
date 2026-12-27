import { validator } from 'hono/validator';
import type { IncrementalSyncRequest, QuestionStateRecord, UserSettingsRecord } from '../../shared/types';
import { validateChangeRecord, validateSettings } from '../../shared/sync-validation';
import { isPlainObject, parseNonNegativeInt, type ValidationResult } from './validation';

const MAX_CHANGES_PER_SYNC = 2000;

// KV 中的旧副本也必须经过与实时请求相同的校验、字段筛选和大小限制。
export function parseSyncRequest(value: unknown): ValidationResult<IncrementalSyncRequest> & { status?: 413 } {
  if (!isPlainObject(value)) {
    return { ok: false, error: '请求格式错误' };
  }

  const since = value.since === undefined ? 0 : parseNonNegativeInt(value.since);
  if (since === null) {
    return { ok: false, error: 'since 必须为非负时间戳' };
  }

  const counters: Pick<IncrementalSyncRequest, 'sinceVersion' | 'resetGeneration' | 'userId' | 'settingsBase'> = {};
  for (const key of ['sinceVersion', 'resetGeneration', 'userId', 'settingsBase'] as const) {
    const item = value[key];
    if (item === undefined) continue;
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      return { ok: false, error: key + ' 必须为非负整数' };
    }
    counters[key] = item;
  }

  let settings: Partial<UserSettingsRecord> | undefined;
  if (value.settings !== undefined) {
    const settingsCheck = validateSettings(value.settings);
    if (!settingsCheck.ok) {
      return settingsCheck;
    }
    settings = settingsCheck.value;
  }
  if (counters.settingsBase !== undefined && (settings?.updatedAt === undefined || settings.updatedAt <= counters.settingsBase)) {
    return { ok: false, error: '设置时间必须晚于基版' };
  }

  const rawChanges = value.changes === undefined ? [] : value.changes;
  if (!Array.isArray(rawChanges)) {
    return { ok: false, error: 'changes 必须为数组' };
  }
  if (rawChanges.length > MAX_CHANGES_PER_SYNC) {
    return { ok: false, error: `单次同步最多支持 ${MAX_CHANGES_PER_SYNC} 条题目变更`, status: 413 };
  }

  const changes: QuestionStateRecord[] = [];
  for (let i = 0; i < rawChanges.length; i++) {
    const checked = validateChangeRecord(rawChanges[i], i);
    if (!checked.ok) {
      return checked;
    }
    changes.push(checked.value);
  }

  return { ok: true, value: { since, ...counters, changes, settings } };
}

export const validateSyncRequest = validator('json', (value: IncrementalSyncRequest, c) => {
  const parsed = parseSyncRequest(value);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status ?? 400);
  return parsed.value;
});
