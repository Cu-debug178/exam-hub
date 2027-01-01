import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { IncrementalSyncResponse, UserSettingsRecord } from '../../shared/types';
import { defaultFilter } from '../../shared/sync-filter';
import { canUseFallback, requireAuth } from '../lib/auth';
import { armAutoDrain } from '../lib/auto-drain';
import { isD1QuotaExceededError, recordD1MetaSample } from '../lib/d1-analytics';
import { getD1BudgetState, tripQuotaLocalOnly } from '../lib/d1-budget';
import { ipRateLimit, rateLimitAll } from '../lib/rate-limit';
import { stashFailedSync } from '../lib/backup-stash';
import {
  adminFallbackClear, adminFallbackMerge, adminFallbackPull, type AdminFallbackState,
} from '../backup-coordinator';
import { logWorkerError } from '../lib/error-log';
import { getQuestionStateRepository, type SyncSnapshotResult } from '../sync/repository';
import { validateSyncRequest } from '../sync/request';
import { toSettings } from '../sync/settings';
import type { WorkerAppEnv } from '../types';

// 2000 条变更 × 约 300B 足够；超大 body 在 JSON 解析前拒绝。
const limitSyncBody = bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: '同步请求过大' }, 413),
});

type Page = SyncSnapshotResult['page'];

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
  async (c, next) => {
    const userId = c.get('authUser').id;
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
    const hasFallback = canUseFallback(authUser);
    const body = c.req.valid('json');
    const sentChanges = body.changes.length;
    if (body.userId !== undefined && body.userId !== userId) {
      return c.json({ error: '登录账号已切换，请刷新后重试' }, 409);
    }
    const maxUpdatedAt = Date.now() + 5 * 60_000;
    for (const change of body.changes) change.updatedAt = Math.min(change.updatedAt, maxUpdatedAt);
    if (body.settings?.updatedAt !== undefined) body.settings.updatedAt = Math.min(body.settings.updatedAt, maxUpdatedAt);

    const budget = await getD1BudgetState(c.env);
    c.header('X-ExamHub-Degrade', budget.degrade.effectiveMode);
    c.header('X-ExamHub-Sync-Debounce', String(budget.degrade.syncDebounceMs));

    const generation = body.resetGeneration ?? 0;

    // 90% 本地保命档（或管理员手动开启 / 当日捕获 D1 写超额熔断）：
    // 普通用户停写 D1、不写 KV 暂存，进度安全留在本地 IndexedDB 等次日恢复后自动补传；
    // 超级管理员与特权用户继续走 DO 备用库。
    if (budget.degrade.effectiveMode === 'local_only') {
      if (!hasFallback) {
        return c.json(
          {
            error: '当前云端写入额度紧张，已切换本机保存模式，进度已安全存在本机，恢复后将自动同步',
            code: 'd1_local_only',
            degradeMode: 'local_only',
            retryAfter: 300,
          },
          503,
          { 'Retry-After': '300', 'X-ExamHub-Degrade': 'local_only' }
        );
      }
      const stampedSettings = body.settings
        ? { ...body.settings, updatedAt: body.settings.updatedAt ?? Date.now() }
        : undefined;
      const fallback = await adminFallbackMerge(c.env, userId, {
        changes: body.changes,
        settings: stampedSettings,
        resetGeneration: generation,
      });
      if (!fallback) {
        return c.json(
          {
            error: '当前云端写入额度紧张，已切换本机保存模式，进度已安全存在本机，恢复后将自动同步',
            code: 'd1_local_only',
            degradeMode: 'local_only',
            retryAfter: 300,
          },
          503,
          { 'Retry-After': '300', 'X-ExamHub-Degrade': 'local_only' }
        );
      }
      await armAutoDrain(c.env).catch(() => {});
      const cursor = body.sinceVersion;
      const emptyPage: Page = cursor !== undefined ? { changes: [], version: cursor, hasMore: false } : { changes: [] };
      const response: IncrementalSyncResponse = {
        serverTime: Date.now(),
        userId,
        resetGeneration: generation,
        resetAt: 0,
        ...(cursor !== undefined ? { processedChanges: sentChanges } : {}),
        ...(body.settingsBase !== undefined ? { settingsApplied: Boolean(body.settings) } : {}),
        settings: mergeFallbackSettings(null, fallback),
        ...mergeFallbackPage(emptyPage, fallback, cursor),
      };
      return c.json(response, 200);
    }

    const db = drizzle(c.env.DB);
    const repo = await getQuestionStateRepository(c.env);
    let settingsApplied: boolean;
    let fallback: AdminFallbackState | null = null;
    try {
      settingsApplied = await repo.applySyncWrites(db, userId, body);
    } catch (err) {
      logWorkerError('sync-write', err, '/api/sync', 503);
      const quotaHit = isD1QuotaExceededError(err);
      if (quotaHit) {
        await tripQuotaLocalOnly(c.env, err);
        c.header('X-ExamHub-Degrade', 'local_only');
      }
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
        if (quotaHit) {
          // Real D1 daily quota exhausted: do NOT flood OPS_KV with backup_stash (1,000 writes/day cap).
          return c.json(
            {
              error: '当前云端写入额度紧张，已切换本机保存模式，进度已安全存在本机，恢复后将自动同步',
              code: 'd1_local_only',
              degradeMode: 'local_only',
              retryAfter: 300,
            },
            503,
            { 'Retry-After': '300', 'X-ExamHub-Degrade': 'local_only' }
          );
        }
        await stashFailedSync(c.env, userId, body).catch(error => logWorkerError('backup-stash', error));
        return c.json({ error: '云端写入失败，请稍后重试' }, 503, { 'Retry-After': '30' });
      }
      settingsApplied = !!body.settings;
    }

    if (hasFallback && !fallback) {
      const stored = await adminFallbackPull(c.env, userId);
      if ((stored.changes.length || stored.settings) && stored.resetGeneration === generation) {
        try {
          await repo.applySyncWrites(db, userId, {
            since: 0,
            resetGeneration: generation,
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

    let snapshot: SyncSnapshotResult | null = null;
    try {
      snapshot = await repo.readSyncSnapshot(db, userId, body);
    } catch (err) {
      if (!fallback) throw err;
      logWorkerError('sync-write', err, '/api/sync', 503);
    }

    const meta = snapshot?.meta;
    const settingsRow = snapshot?.settingsRow;
    if (!meta && !fallback) return c.json({ error: '登录状态已失效，请重新登录' }, 401);
    const resetGeneration = meta?.resetGeneration ?? generation;
    const resetAt = meta?.resetAt ?? 0;
    const cursor = body.sinceVersion !== undefined && generation !== resetGeneration ? 0 : body.sinceVersion;
    const page: Page = snapshot?.page ?? (cursor !== undefined ? { changes: [], version: cursor, hasMore: false } : { changes: [] });
    const response: IncrementalSyncResponse = {
      serverTime: Date.now(),
      userId,
      resetGeneration,
      resetAt,
      ...(body.sinceVersion !== undefined ? { processedChanges: generation === resetGeneration ? sentChanges : 0 } : {}),
      ...(body.settingsBase !== undefined ? { settingsApplied: settingsApplied && generation === resetGeneration } : {}),
      settings: fallback
        ? mergeFallbackSettings(settingsRow ? toSettings(settingsRow) : null, fallback)
        : settingsRow ? toSettings(settingsRow) : null,
      ...(fallback && generation === resetGeneration ? mergeFallbackPage(page, fallback, cursor) : page),
    };
    const estWrite =
      repo.mode === 'bucket'
        ? Math.min(sentChanges > 0 ? new Set(body.changes.map((ch) => ch.examId)).size : 0, 20) +
          (settingsApplied ? 1 : 0)
        : sentChanges * 4 + (settingsApplied ? 1 : 0);
    const estRead =
      repo.mode === 'bucket'
        ? Math.max(4, (snapshot?.page.changes.length ?? 0) > 0 ? 8 : 4)
        : Math.max(4, sentChanges + (snapshot?.page.changes.length ?? 0));
    recordD1MetaSample(c.env, estRead, estWrite, (p) => {
      try { c.executionCtx.waitUntil(p); } catch { void p; }
    });
    return c.json(response, 200);
  }
);
