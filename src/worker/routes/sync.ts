import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { IncrementalSyncResponse } from '../../shared/types';
import { userSettings, userSync } from '../db/schema';
import { requireAuth } from '../lib/auth';
import { stashFailedSync } from '../lib/backup-stash';
import { logWorkerError } from '../lib/error-log';
import { encodePage, questionPage } from '../sync/questions';
import { validateSyncRequest } from '../sync/request';
import { toSettings } from '../sync/settings';
import { applySyncWrites } from '../sync/write';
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
    const generation = body.resetGeneration ?? 0;
    let settingsApplied: boolean;
    try {
      settingsApplied = await applySyncWrites(db, userId, body);
    } catch (err) {
      logWorkerError('sync-write', err, '/api/sync', 503);
      await stashFailedSync(c.env, userId, body).catch(error => logWorkerError('backup-stash', error));
      // 只有 D1 提交和回读才能确认本地队列。云端副本无论成败都不发回执。
      return c.json({ error: '云端写入失败，请稍后重试' }, 503, { 'Retry-After': '30' });
    }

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
