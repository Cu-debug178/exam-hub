import { and, eq, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { UserSettingsRecord } from '../../shared/types';
import { defaultFilter, deserializeFilter } from '../../shared/sync-filter';
import { ANSWER_FORMATS, THEMES, MODES } from '../../shared/sync-validation';
import { isMember } from './validation';
import { userSettings, userSync } from '../db/schema';

export function toSettings(row: typeof userSettings.$inferSelect): UserSettingsRecord {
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

export function settingsWrite(
  db: DrizzleD1Database, userId: number, generation: number, settings: Partial<UserSettingsRecord>, base?: number
) {
  const { filter, ...fields } = settings;
  const updatedAt = fields.updatedAt ?? Date.now();
  const filterJson = filter === undefined ? undefined : JSON.stringify(filter);
  // Skip pure identical replays at the exact same timestamp to avoid wasting a D1 write row,
  // while still honoring `>=` tie-break when any field actually differs and `base` CAS.
  const anyFieldDiff = sql`(
    excluded.answer_format IS NOT ${userSettings.answerFormat}
    OR excluded.theme IS NOT ${userSettings.theme}
    OR excluded.last_exam_id IS NOT ${userSettings.lastExamId}
    OR excluded.last_mode IS NOT ${userSettings.lastMode}
    OR excluded.last_qid IS NOT ${userSettings.lastQid}
    OR excluded.filter_json IS NOT ${userSettings.filterJson}
  )`;
  const changedOrNewer = sql`(excluded.updated_at > ${userSettings.updatedAt}
    OR (excluded.updated_at = ${userSettings.updatedAt} AND ${anyFieldDiff}))`;

  // INSERT 和 UPDATE 共用同一代次校验，旧设备也不能在清空后重建续做锚点。
  return db.insert(userSettings).select(db.select({
    userId: userSync.userId,
    answerFormat: sql<string>`${fields.answerFormat ?? 'points'}`.as('answer_format'),
    theme: sql<string>`${fields.theme ?? 'light'}`.as('theme'),
    lastExamId: sql<string | null>`${fields.lastExamId ?? null}`.as('last_exam_id'),
    lastMode: sql<string | null>`${fields.lastMode ?? null}`.as('last_mode'),
    lastQid: sql<string | null>`${fields.lastQid ?? null}`.as('last_qid'),
    filterJson: sql<string>`${filterJson ?? JSON.stringify(defaultFilter())}`.as('filter_json'),
    updatedAt: sql<number>`${updatedAt}`.as('updated_at'),
  }).from(userSync).where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation))))
    .onConflictDoUpdate({
      target: userSettings.userId,
      // Drizzle 忽略 undefined，显式 null 清锚点。filter_json 只绑定一次。
      set: { ...fields, updatedAt, filterJson: filterJson === undefined ? undefined : sql`excluded.filter_json` },
      setWhere: and(
        changedOrNewer,
        base === undefined ? undefined : eq(userSettings.updatedAt, base),
      ),
    }).returning({ userId: userSettings.userId });
}

/**
 * Safe LWW anchor-only recovery write used when draining stashed KV sync entries whose
 * `settingsBase` conflicted with a newer anchor write: updates only `last_*` and `updated_at`
 * when strictly newer, without clobbering user preferences (`theme`, `answerFormat`, `filter`).
 */
export function settingsAnchorFallbackWrite(
  db: DrizzleD1Database,
  userId: number,
  generation: number,
  settings: Partial<UserSettingsRecord>
) {
  const updatedAt = settings.updatedAt ?? Date.now();
  return db.insert(userSettings).select(db.select({
    userId: userSync.userId,
    answerFormat: sql<string>`'points'`.as('answer_format'),
    theme: sql<string>`'light'`.as('theme'),
    lastExamId: sql<string | null>`${settings.lastExamId ?? null}`.as('last_exam_id'),
    lastMode: sql<string | null>`${settings.lastMode ?? null}`.as('last_mode'),
    lastQid: sql<string | null>`${settings.lastQid ?? null}`.as('last_qid'),
    filterJson: sql<string>`${JSON.stringify(defaultFilter())}`.as('filter_json'),
    updatedAt: sql<number>`${updatedAt}`.as('updated_at'),
  }).from(userSync).where(and(eq(userSync.userId, userId), eq(userSync.resetGeneration, generation))))
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: {
        lastExamId: settings.lastExamId ?? null,
        lastMode: settings.lastMode ?? null,
        lastQid: settings.lastQid ?? null,
        updatedAt,
      },
      setWhere: sql`excluded.updated_at > ${userSettings.updatedAt}`,
    }).returning({ userId: userSettings.userId });
}
