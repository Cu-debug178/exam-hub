import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { IncrementalSyncRequest } from '../../shared/types';
import { migrateLegacyProgressIfNeeded } from './legacy';
import { questionWrites } from './questions';
import { settingsWrite } from './settings';

/** 实时同步与暂存搬回共用同一事务、代次和设置基版检查。首次写入也可能在迁移阶段失败。 */
export async function applySyncWrites(db: DrizzleD1Database, userId: number, body: IncrementalSyncRequest) {
  await migrateLegacyProgressIfNeeded(db, userId);
  const generation = body.resetGeneration ?? 0;
  const writes = questionWrites(db, userId, generation, body.changes);
  if (body.settings) {
    const [saved] = await db.batch([
      settingsWrite(db, userId, generation, body.settings, body.settingsBase), ...writes,
    ]);
    return saved.length === 1;
  }
  if (writes.length) await db.batch([writes[0], ...writes.slice(1)]);
  return false;
}
