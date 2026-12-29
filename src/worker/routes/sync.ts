import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { IncrementalSyncResponse } from '../../shared/types';
import { userSettings, userSync } from '../db/schema';
import { bodyLimit } from 'hono/body-limit';
import { requireAuth } from '../lib/auth';
import { ipRateLimit, rateLimitAll } from '../lib/rate-limit';
import { stashFailedSync } from '../lib/backup-stash';
import { logWorkerError } from '../lib/error-log';
import { encodePage, questionPage } from '../sync/questions';
import { validateSyncRequest } from '../sync/request';
import { toSettings } from '../sync/settings';
import { applySyncWrites } from '../sync/write';
import type { WorkerAppEnv } from '../types';

// 2000 条变更 × 约 300B 足够；超大 body 在 JSON 解析前拒绝。
const limitSyncBody = bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: '同步请求过大' }, 413),
});

export const syncRoutes = new Hono<WorkerAppEnv>().post(
  '/',
  requireAuth,
  // 限流必须在 body 读取与校验之前：此前只在 handler 里计数，脚本发
  // 无效/超大 JSON 时校验先返回 400、永不撞限流，可不限次强制服务端
  // 全量解析 1 MiB body 并逐条校验 2000 条变更。
  async (c, next) => {
    const userId = c.get('authUser').id;
    // 正常客户端 8s 防抖约 8 次/分钟/设备；多设备留足余量，脚本刷量撞墙。
    const retry = rateLimitAll([[`sync-user:${userId}`, 120, 60_000]]) ||
      ipRateLimit(c.req.raw, [['sync-ip', 600, 60_000]]);
    if (retry) return c.json({ error: '同步过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    await next();
  },
  limitSyncBody,
  validateSyncRequest,
  async (c) => {
    const userId = c.get('authUser').id;
    const body = c.req.valid('json');
    // 白名单/行数上限会过滤 changes，回执按发送条数确认（客户端校验此口径）。
    const sentChanges = body.changes.length;
    if (body.userId !== undefined && body.userId !== userId) {
      return c.json({ error: '登录账号已切换，请刷新后重试' }, 409);
    }
    // 钳制未来时间戳，防时钟拨快/恶意客户端永久毒化 LWW（设置无自愈路径）。
    const maxUpdatedAt = Date.now() + 5 * 60_000;
    for (const change of body.changes) change.updatedAt = Math.min(change.updatedAt, maxUpdatedAt);
    if (body.settings?.updatedAt !== undefined) body.settings.updatedAt = Math.min(body.settings.updatedAt, maxUpdatedAt);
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
    if (!meta) return c.json({ error: '登录状态已失效，请重新登录' }, 401);
    const { resetGeneration, resetAt } = meta;
    const cursor = body.sinceVersion !== undefined && generation !== resetGeneration ? 0 : body.sinceVersion;
    const response: IncrementalSyncResponse = {
      serverTime: Date.now(), userId, resetGeneration, resetAt,
      ...(body.sinceVersion !== undefined ? { processedChanges: generation === resetGeneration ? sentChanges : 0 } : {}),
      ...(body.settingsBase !== undefined ? { settingsApplied: settingsApplied && generation === resetGeneration } : {}),
      settings: settings ? toSettings(settings) : null,
      ...encodePage(rows, cursor),
    };
    return c.json(response, 200);
  }
);
