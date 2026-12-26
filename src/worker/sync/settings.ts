import { eq, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { AnswerFormat, StudyMode, UserSettingsRecord } from '../../shared/types';
import { userSettings } from '../db/schema';
import { defaultFilter, deserializeFilter, validateFilterConfig } from './filter';
import {
  isMember,
  isPlainObject,
  MAX_ID_LENGTH,
  parseNonNegativeInt,
  type ValidationResult,
} from './validation';

const ANSWER_FORMATS = new Set<AnswerFormat>(['points', 'brief', 'detail']);
const THEMES = new Set<UserSettingsRecord['theme']>(['light', 'dark', 'eink']);
const MODES = new Set<StudyMode>(['practice', 'recite', 'wrong', 'undone', 'mock']);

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

function toSettings(row: typeof userSettings.$inferSelect): UserSettingsRecord {
  return {
    answerFormat: isMember(ANSWER_FORMATS, row.answerFormat) ? row.answerFormat : 'points',
    theme: isMember(THEMES, row.theme) ? row.theme : 'light',
    lastExamId: row.lastExamId,
    lastMode: isMember(MODES, row.lastMode) ? row.lastMode : null,
    lastQid: row.lastQid,
    filter: deserializeFilter(row.filterJson),
    updatedAt: row.updatedAt,
  };
}

export async function syncSettings(
  db: DrizzleD1Database,
  userId: number,
  settings: Partial<UserSettingsRecord> | undefined,
  now: number
): Promise<UserSettingsRecord | null> {
  if (settings) {
    const { filter, ...fields } = settings;
    const patch = {
      ...fields,
      filterJson: filter === undefined ? undefined : JSON.stringify(filter),
      updatedAt: fields.updatedAt ?? now,
    };
    // Drizzle omits undefined fields from SET. Explicit null clears a resume anchor.
    // Merging in SQLite preserves other fields if a device writes between requests.
    const saved = await db.insert(userSettings)
      .values({ userId, ...patch, filterJson: patch.filterJson ?? JSON.stringify(defaultFilter()) })
      .onConflictDoUpdate({
        target: userSettings.userId,
        set: patch,
        setWhere: sql`excluded.updated_at > ${userSettings.updatedAt}`,
      })
      .returning()
      .get();
    if (saved) return toSettings(saved);
  }
  // A stale or equal-timestamp patch returns no row from RETURNING.
  const current = await db.select().from(userSettings).where(eq(userSettings.userId, userId)).get();
  return current ? toSettings(current) : null;
}
