import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { IncrementalSyncResponse, UserSettingsRecord } from '../../shared/types';
import { defaultFilter } from '../../shared/sync-filter';
import { userSettings, userSync } from '../db/schema';
import { bodyLimit } from 'hono/body-limit';
import { canUseFallback, requireAuth } from '../lib/auth';
import { armAutoDrain } from '../lib/auto-drain';
import { ipRateLimit, rateLimitAll } from '../lib/rate-limit';
import { stashFailedSync } from '../lib/backup-stash';
import {
  adminFallbackClear, adminFallbackMerge, adminFallbackPull, type AdminFallbackState,
} from '../backup-coordinator';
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

type Page = ReturnType<typeof encodePage>;

/**
 * 管理员备用库内容并入回包（Cu 2026-12-30：备用只让管理员使用）。
 * 客户端校验要求 changes 的 version 严格递增且末条等于回包 version，
 * 备用题态没有 D1 version，按游标之后顺序合成；额度恢复后同步路由会先
 * 把备用内容搬回 D1（applySyncWrites 的游标快进保证合成版本不毒化后续增量）。
 * D1 分页未读完（hasMore）时不并入，等最后一页再带，避免分页游标被合成版本带偏。
 */
function mergeFallbackPage(page: Page, fallback: AdminFallbackState, cursor?: number): Page {
  if (!fallback.changes.length || page.hasMore) return page;
  const byKey = new Map(page.changes.map(row => [JSON.stringify([row.examId, row.qid]), row]));
  const extra = fallback.changes.filter(change => {
    const existing = byKey.get(JSON.stringify([change.examId, change.qid]));
    return !existing || change.updatedAt > existing.updatedAt;
  });
  if (!extra.length) return page;
  const extraKeys = new Set(extra.map(c => JSON.stringify([c.examId, c.qid])));
  const kept = page.changes.filter(row => !extraKeys.has(JSON.stringify([row.examId, row.qid])));
  if (cursor === undefined) return { changes: [...kept, ...extra] };
  let version = Math.max(cursor, kept.at(-1)?.version ?? 0);
  const changes = [...kept, ...extra.map(change => ({ ...change, version: ++version }))];
  return { changes, version, hasMore: false };
}

function mergeFallbackSettings(
  current: UserSettingsRecord | null, fallback: AdminFallbackState,
): UserSettingsRecord | null {
  if (!fallback.settings || (fallback.settings.updatedAt ?? 0) < (current?.updatedAt ?? 0)) return current;
  return {
    answerFormat: 'points', theme: 'light', lastExamId: null, lastMode: null, lastQid: null,
    filter: defaultFilter(), updatedAt: 0, ...current, ...fallback.settings,
  };
}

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
    const authUser = c.get('authUser');
    const userId = authUser.id;
    // 严格按备用特权判定：仅 super_admin 与显式绑定特权用户可走 DO 备用，子管理员默认不享有。
    const hasFallback = canUseFallback(authUser);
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
    let fallback: AdminFallbackState | null = null;
    try {
      settingsApplied = await applySyncWrites(db, userId, body);
    } catch (err) {
      logWorkerError('sync-write', err, '/api/sync', 503);
      // 超级管理员与备用通道特权用户：D1 写不进去时先落 DO 备用库并正常回执，同时武装自动排空；
      // 普通用户（含未获特权的子管理员）保持 KV+Altare 暂存 + 503 退避（暂存成功后同样武装自动排空）。
      if (hasFallback) {
        const stampedSettings = body.settings
          ? { ...body.settings, updatedAt: body.settings.updatedAt ?? Date.now() }
          : undefined;
        fallback = await adminFallbackMerge(c.env, userId, {
          changes: body.changes,
          settings: stampedSettings,
          resetGeneration: generation,
        });
        if (fallback) {
          await armAutoDrain(c.env).catch(() => {});
        }
      }
      if (!fallback) {
        await stashFailedSync(c.env, userId, body).catch(error => logWorkerError('backup-stash', error));
        // 只有 D1 提交或备用库确认才能清本地队列，云端暂存不发回执。
        return c.json({ error: '云端写入失败，请稍后重试' }, 503, { 'Retry-After': '30' });
      }
      settingsApplied = !!body.settings;
    }

    if (hasFallback && !fallback) {
      // D1 已恢复：先把备用库内容搬回 D1 并按 rev 条件清空，再按正常路径回读下发。
      // 本次请求无写入时 applySyncWrites 也会成功，搬回尝试失败（额度未恢复）
      // 就保留备用内容并入回包，另一台设备照样能拉到。
      const stored = await adminFallbackPull(c.env, userId);
      if ((stored.changes.length || stored.settings) && stored.resetGeneration === generation) {
        try {
          await applySyncWrites(db, userId, {
            since: 0, resetGeneration: generation,
            changes: stored.changes.map(change => ({ ...change })),
            ...(stored.settings ? { settings: stored.settings } : {}),
          });
          await adminFallbackClear(c.env, userId, stored.rev);
        } catch (err) {
          logWorkerError('sync-write', err, '/api/sync', 503);
          fallback = stored;
        }
      } else if ((stored.changes.length || stored.settings) && stored.resetGeneration < generation) {
        await adminFallbackClear(c.env, userId, stored.rev);
      } else if (stored.changes.length || stored.settings) {
        fallback = stored;
      }
    }

    // 三次读取共享快照。若清空发生在写批与读批之间，返回新代次的第一页及新锚点。
    let meta: typeof userSync.$inferSelect | undefined;
    let settingsRow: typeof userSettings.$inferSelect | undefined;
    let rows: (typeof import('../db/schema').questionStates.$inferSelect)[] = [];
    try {
      const [[metaRow], [settings], pageRows] = await db.batch([
        db.select().from(userSync).where(eq(userSync.userId, userId)),
        db.select().from(userSettings).where(eq(userSettings.userId, userId)),
        questionPage(db, userId, body),
      ]);
      meta = metaRow; settingsRow = settings; rows = pageRows;
    } catch (err) {
      // 管理员备用已确认写入时，D1 连读也失败就只回备用内容，不让同步报错。
      if (!fallback) throw err;
      logWorkerError('sync-write', err, '/api/sync', 503);
    }
    if (!meta && !fallback) return c.json({ error: '登录状态已失效，请重新登录' }, 401);
    const resetGeneration = meta?.resetGeneration ?? generation;
    const resetAt = meta?.resetAt ?? 0;
    const cursor = body.sinceVersion !== undefined && generation !== resetGeneration ? 0 : body.sinceVersion;
    const page = encodePage(rows, cursor);
    const response: IncrementalSyncResponse = {
      serverTime: Date.now(), userId, resetGeneration, resetAt,
      ...(body.sinceVersion !== undefined ? { processedChanges: generation === resetGeneration ? sentChanges : 0 } : {}),
      ...(body.settingsBase !== undefined ? { settingsApplied: settingsApplied && generation === resetGeneration } : {}),
      settings: fallback
        ? mergeFallbackSettings(settingsRow ? toSettings(settingsRow) : null, fallback)
        : settingsRow ? toSettings(settingsRow) : null,
      ...(fallback && generation === resetGeneration ? mergeFallbackPage(page, fallback, cursor) : page),
    };
    return c.json(response, 200);
  }
);
