import { validator } from 'hono/validator';
import type { IncrementalSyncRequest, QuestionStateRecord, UserSettingsRecord } from '../../shared/types';
import { validateChangeRecord, validateSettings } from '../../shared/sync-validation';
import { isPlainObject, parseNonNegativeInt } from './validation';

const MAX_CHANGES_PER_SYNC = 2000;

export const validateSyncRequest = validator('json', (value: IncrementalSyncRequest, c) => {
  if (!isPlainObject(value)) {
    return c.json({ error: '请求格式错误' }, 400);
  }

  const since = value.since === undefined ? 0 : parseNonNegativeInt(value.since);
  if (since === null) {
    return c.json({ error: 'since 必须为非负时间戳' }, 400);
  }

  for (const key of ['sinceVersion', 'resetGeneration', 'userId', 'settingsBase'] as const) {
    const item = value[key];
    if (item !== undefined && (!Number.isSafeInteger(item) || item < 0)) {
      return c.json({ error: key + ' 必须为非负整数' }, 400);
    }
  }

  let settings: Partial<UserSettingsRecord> | undefined;
  if (value.settings !== undefined) {
    const settingsCheck = validateSettings(value.settings);
    if (!settingsCheck.ok) {
      return c.json({ error: settingsCheck.error }, 400);
    }
    settings = settingsCheck.value;
  }
  if (value.settingsBase !== undefined && (settings?.updatedAt === undefined || settings.updatedAt <= value.settingsBase)) {
    return c.json({ error: '设置时间必须晚于基版' }, 400);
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
    sinceVersion: value.sinceVersion,
    resetGeneration: value.resetGeneration,
    userId: value.userId,
    settingsBase: value.settingsBase,
    changes,
    ...(settings !== undefined ? { settings } : {}),
  };
  return validated;
});
