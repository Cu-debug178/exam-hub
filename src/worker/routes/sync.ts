import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { IncrementalSyncResponse } from '../../shared/types';
import { userSettings, userSync } from '../db/schema';
import { requireAuth } from '../lib/auth';
import { migrateLegacyProgressIfNeeded } from '../sync/legacy';
import { encodePage, questionPage, questionWrites } from '../sync/questions';
import { validateSyncRequest } from '../sync/request';
import { settingsWrite, toSettings } from '../sync/settings';
import type { WorkerAppEnv } from '../types';

export const syncRoutes = new Hono<WorkerAppEnv>().post(
  '/',
  requireAuth,
  validateSyncRequest,
  async (c) => {
    const userId = c.get('authUser').id;
    const body = c.req.valid('json');
    if (body.userId !== undefined && body.userId !== userId) {
      return c.json({ error: '登录账号已切换，请刷新后重试' }, 409);
    }
    const db = drizzle(c.env.DB);
    await migrateLegacyProgressIfNeeded(db, userId);
    const generation = body.resetGeneration ?? 0;
    const writes = questionWrites(db, userId, generation, body.changes);
    let settingsApplied = false;
    if (body.settings) {
      const [saved] = await db.batch([
        settingsWrite(db, userId, generation, body.settings, body.settingsBase), ...writes,
      ]);
      settingsApplied = saved.length === 1;
    } else if (writes.length) await db.batch([writes[0], ...writes.slice(1)]);

    // 三次读取共享快照。若清空发生在写批与读批之间，返回新代次的第一页及新锚点。
    const [[meta], [settings], rows] = await db.batch([
      db.select().from(userSync).where(eq(userSync.userId, userId)),
      db.select().from(userSettings).where(eq(userSettings.userId, userId)),
      questionPage(db, userId, body),
    ]);
    const { resetGeneration, resetAt } = meta;
    const cursor = body.sinceVersion !== undefined && generation !== resetGeneration ? 0 : body.sinceVersion;
    const response: IncrementalSyncResponse = {
      serverTime: Date.now(), userId, resetGeneration, resetAt,
      ...(body.sinceVersion !== undefined ? { processedChanges: generation === resetGeneration ? body.changes.length : 0 } : {}),
      ...(body.settingsBase !== undefined ? { settingsApplied: settingsApplied && generation === resetGeneration } : {}),
      settings: settings ? toSettings(settings) : null,
      ...encodePage(rows, cursor),
    };
    return c.json(response, 200);
  }
);
