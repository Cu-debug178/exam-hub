import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { IncrementalSyncResponse } from '../../shared/types';
import { requireAuth } from '../lib/auth';
import { migrateLegacyProgressIfNeeded } from '../sync/legacy';
import { applyQuestionChanges, questionChangesSince } from '../sync/questions';
import { validateSyncRequest } from '../sync/request';
import { syncSettings } from '../sync/settings';
import type { WorkerAppEnv } from '../types';

export const syncRoutes = new Hono<WorkerAppEnv>().post(
  '/',
  requireAuth,
  validateSyncRequest,
  async (c) => {
    const userId = c.get('authUser').id;
    const body = c.req.valid('json');
    const db = drizzle(c.env.DB);
    const now = Date.now();

    await migrateLegacyProgressIfNeeded(db, userId);
    await applyQuestionChanges(db, userId, body.changes);
    const settings = await syncSettings(db, userId, body.settings, now);
    const changes = await questionChangesSince(db, userId, body.since);

    const response: IncrementalSyncResponse = { serverTime: Date.now(), settings, changes };
    return c.json(response, 200);
  }
);
