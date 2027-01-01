import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { checkAccessGate } from '../lib/access-gate';
import { listActivePublicAnnouncements } from '../lib/announcements';
import {
  resolveBanksManifest,
  resolvePublicBank,
  resolvePublicCatalog,
  type PublicResolveMeta,
} from '../lib/bank-store';
import { getD1BudgetState } from '../lib/d1-budget';
import { getFeatureFlags } from '../lib/feature-flags';
import { getForceRefreshCommand } from '../lib/ops-refresh';
import { activateSubjectByKey } from '../lib/subject-keys';
import type { OpsStatusResponse } from '../../shared/types';
import type { WorkerAppEnv } from '../types';

/**
 * Public content routes with D1 override priority and automatic static asset fallback:
 * - `GET /api/health` (route path `/health`, actual URL depends on where `contentRoutes` is mounted, e.g. `/api/health`):
 *   returns D1 budget tier from KV cache without querying D1
 * - `GET /api/catalog`: returns merged catalog after applying `admin_config` visibility switches
 * - `GET /api/banks/:id`: returns D1 override (filtered by hidden topics) or static `/banks/:id.json`
 * - `GET /api/announcements`: returns active published site announcements & notices
 */
export const contentRoutes = new Hono<WorkerAppEnv>()
  .get('/health', async (c) => {
    // 相对路径为 `/health`；实际暴露路径取决于 contentRoutes 的挂载前缀（如挂载在 `/api` 下则为 `GET /api/health`）。
    // 仅读 KV（模块级 60s 缓存）的 D1 额度等级，不触发任何 D1 查询。
    const d1Budget = await getD1BudgetState(c.env);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, d1Budget }, 200);
  })
  .get('/ops/status', async (c) => {
    // 公开轮询端点：只读 KV 内存缓存（D1 额度 + 全站强制刷新指令），零 D1 查询。
    const [d1Budget, forceRefresh] = await Promise.all([
      getD1BudgetState(c.env),
      getForceRefreshCommand(c.env),
    ]);
    c.header('Cache-Control', 'no-store');
    const payload: OpsStatusResponse = {
      serverTime: Date.now(),
      d1BudgetLevel: d1Budget.level,
      degradeMode: d1Budget.degrade.effectiveMode,
      syncDebounceMs: d1Budget.degrade.syncDebounceMs,
      forceRefresh,
    };
    return c.json(payload, 200);
  })
  .get('/catalog', async (c) => {
    const gate = await checkAccessGate(c.req.raw, c.env);
    if (!gate.allowed) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401);
    }
    const meta: PublicResolveMeta = {};
    const catalog = await resolvePublicCatalog(c.req.raw, c.env, { meta });
    c.header('Cache-Control', meta.isPrivate ? 'private, no-store' : 'no-cache');
    c.header('Vary', 'Cookie, X-Subject-Activations');
    return c.json(catalog, 200);
  })
  .get('/banks-manifest', async (c) => {
    const gate = await checkAccessGate(c.req.raw, c.env);
    if (!gate.allowed) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401);
    }
    c.header('Vary', 'Cookie, X-Subject-Activations');
    try {
      const { manifest, etag, isPrivate } = await resolveBanksManifest(c.req.raw, c.env);
      c.header('Cache-Control', isPrivate ? 'private, no-store' : 'no-cache');
      c.header('ETag', etag);
      const validators = c.req.header('If-None-Match')?.split(',').map((v) => v.trim().replace(/^W\//, ''));
      if (validators?.some((v) => v === '*' || v === etag)) return c.body(null, 304);
      return c.json(manifest, 200);
    } catch {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: '题库清单暂不可用' }, 503);
    }
  })
  .get('/features', async (c) => {
    // 管理员功能开关下发：客户端据此隐藏入口，服务端接口另行校验
    const { flags } = await getFeatureFlags(c.env);
    c.header('Cache-Control', 'no-cache');
    return c.json({ flags }, 200);
  })
  .post('/subjects/activate', bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }), async (c) => {
    const body = await c.req.json<{ key?: unknown }>().catch(() => null);
    if (typeof body?.key !== 'string' || !body.key.trim() || body.key.length > 200) {
      return c.json({ error: '请输入密钥' }, 400);
    }
    const result = await activateSubjectByKey(c.env, c.req.raw, body.key.trim());
    if ('error' in result) {
      const { status, ...payload } = result;
      return c.json(payload, status);
    }
    return c.json({ ok: true, ...result });
  })
  .get('/announcements', async (c) => {
    const now = Date.now();
    const announcements = await listActivePublicAnnouncements(c.env, now);
    c.header('Cache-Control', 'no-cache');
    return c.json({ serverTime: now, announcements }, 200);
  })
  .get('/banks/:id', async (c) => {
    const gate = await checkAccessGate(c.req.raw, c.env);
    if (!gate.allowed) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401);
    }
    const bankId = c.req.param('id').trim();
    const meta: PublicResolveMeta = {};
    const bank = await resolvePublicBank(c.req.raw, c.env, bankId, { meta });
    c.header('Vary', 'Cookie, X-Subject-Activations');
    if (!bank) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: '题库不存在或已隐藏' }, 404);
    }
    c.header('Cache-Control', meta.isPrivate ? 'private, no-store' : 'no-cache');
    return c.json(bank, 200);
  });
