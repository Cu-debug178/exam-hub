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
      // 同毫秒 tie 后到胜，与题态口径一致：两设备同毫秒改设置不再静默丢弃后到者；
      // base CAS 仍在，基版已变的旧设备照样被拒；内容相同的重放只是同值重写。
      setWhere: and(
        sql`excluded.updated_at >= ${userSettings.updatedAt}`,
        base === undefined ? undefined : eq(userSettings.updatedAt, base),
      ),
    }).returning({ userId: userSettings.userId });
}
