import { Hono } from 'hono';
import { listActivePublicAnnouncements } from '../lib/announcements';
import { resolvePublicBank, resolvePublicCatalog } from '../lib/bank-store';
import { getFeatureFlags } from '../lib/feature-flags';
import {
  activateSubjectByKey,
  activationRateLimited,
  normalizeSubjectKey,
  recordActivationFailure,
} from '../lib/subject-keys';
import type { WorkerAppEnv } from '../types';

/**
 * Public content routes with D1 override priority and automatic static asset fallback:
 * - `GET /api/catalog`: returns merged catalog after applying `admin_config` visibility switches
 * - `GET /api/banks/:id`: returns D1 override (filtered by hidden topics) or static `/banks/:id.json`
 * - `GET /api/announcements`: returns active published site announcements & notices
 */
export const contentRoutes = new Hono<WorkerAppEnv>()
  .get('/catalog', async (c) => {
    const catalog = await resolvePublicCatalog(c.req.raw, c.env);
    c.header('Cache-Control', 'no-cache');
    return c.json(catalog, 200);
  })
  .get('/features', async (c) => {
    // 管理员功能开关下发：客户端据此隐藏入口，服务端接口另行校验
    const { flags } = await getFeatureFlags(c.env);
    c.header('Cache-Control', 'no-cache');
    return c.json({ flags }, 200);
  })
  .post('/subjects/activate', async (c) => {
    // 密钥激活科目：服务端校验密钥哈希，成功发激活凭证（客户端本地保存）。
    if (activationRateLimited(c.req.raw)) {
      return c.json({ error: '尝试次数过多，请稍后再试' }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体不是有效 JSON' }, 400);
    }
    const key = normalizeSubjectKey(
      body && typeof body === 'object' ? (body as { key?: unknown }).key : undefined
    );
    const hit = key ? await activateSubjectByKey(c.env, key) : null;
    if (!hit) {
      recordActivationFailure(c.req.raw);
      return c.json({ error: '密钥不正确' }, 401);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, subjectId: hit.subjectId, token: hit.token }, 200);
  })
  .get('/announcements', async (c) => {
    const now = Date.now();
    const announcements = await listActivePublicAnnouncements(c.env, now);
    c.header('Cache-Control', 'no-cache');
    return c.json({ serverTime: now, announcements }, 200);
  })
  .get('/banks/:id', async (c) => {
    const bankId = c.req.param('id').trim();
    const bank = await resolvePublicBank(c.req.raw, c.env, bankId);
    if (!bank) {
      return c.json({ error: '题库不存在或已隐藏' }, 404);
    }
    c.header('Cache-Control', 'no-cache');
    return c.json(bank, 200);
  });
