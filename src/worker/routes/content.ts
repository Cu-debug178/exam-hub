import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { defaultFeatureFlags } from '../../shared/types';
import { isAdminRequestDuringBudgetCutoff } from '../lib/admin-auth';
import { getAuthUser } from '../lib/auth';
import { listActivePublicAnnouncements } from '../lib/announcements';
import {
  getPublicForceReloadCommand,
  recordForceReloadReport,
  sanitizeBoundedText,
  sanitizeOptionalText,
} from '../lib/force-reload';
import {
  buildDegradedPublicBank,
  buildDegradedPublicCatalog,
  resolveBanksManifest,
  resolvePublicBank,
  resolvePublicCatalog,
} from '../lib/bank-store';
import { getD1BudgetState, isD1BudgetExhausted } from '../lib/d1-budget';
import { getFeatureFlags } from '../lib/feature-flags';
import { activateSubjectByKey, ACTIVATIONS_HEADER } from '../lib/subject-keys';
import type { WorkerAppEnv } from '../types';

function hasPersonalContentAuth(request: Request): boolean {
  if (request.headers.has(ACTIVATIONS_HEADER)) return true;
  const cookie = request.headers.get('cookie') ?? '';
  return /(?:^|;\s*)(?:eh_admin_sid|exam_sid)=/.test(cookie);
}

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
  .get('/catalog', async (c) => {
    const budget = await getD1BudgetState(c.env);
    const exhausted = isD1BudgetExhausted(budget);
    const isAdmin =
      budget.level >= 2 || exhausted
        ? await isAdminRequestDuringBudgetCutoff(c.req.raw, c.env)
        : false;
    const catalog =
      exhausted && !isAdmin
        ? await buildDegradedPublicCatalog(c.req.raw, c.env, undefined, 3)
        : await resolvePublicCatalog(c.req.raw, c.env, undefined, {
            bypassBudgetDegrade: isAdmin,
          });
    c.header('Cache-Control', hasPersonalContentAuth(c.req.raw) ? 'private, no-store' : 'no-cache');
    c.header('Vary', `${ACTIVATIONS_HEADER}, Cookie`);
    return c.json(catalog, 200);
  })
  .get('/banks-manifest', async (c) => {
    c.header('Vary', 'X-Subject-Activations, Cookie');
    const budget = await getD1BudgetState(c.env);
    const exhausted = isD1BudgetExhausted(budget);
    const isAdmin =
      budget.level >= 2 || exhausted
        ? await isAdminRequestDuringBudgetCutoff(c.req.raw, c.env)
        : false;
    if (exhausted && !isAdmin) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          error: '云端读写额度已达 90% 保护线，请稍后重试',
          code: 'd1_budget_exhausted',
          degraded: true,
        },
        503,
        { 'Retry-After': '300' }
      );
    }
    try {
      const { manifest, etag } = await resolveBanksManifest(c.req.raw, c.env, {
        bypassBudgetDegrade: isAdmin,
      });
      c.header('Cache-Control', hasPersonalContentAuth(c.req.raw) ? 'private, no-store' : 'no-cache');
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
    const budget = await getD1BudgetState(c.env);
    if (isD1BudgetExhausted(budget) && !(await isAdminRequestDuringBudgetCutoff(c.req.raw, c.env))) {
      c.header('Cache-Control', 'no-cache');
      return c.json({ flags: defaultFeatureFlags(), degraded: true }, 200);
    }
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
    const budget = await getD1BudgetState(c.env);
    if (isD1BudgetExhausted(budget) && !(await isAdminRequestDuringBudgetCutoff(c.req.raw, c.env))) {
      c.header('Cache-Control', 'no-cache');
      return c.json({ serverTime: now, announcements: [], degraded: true }, 200);
    }
    const announcements = await listActivePublicAnnouncements(c.env, now);
    c.header('Cache-Control', 'no-cache');
    return c.json({ serverTime: now, announcements }, 200);
  })
  .get('/force-reload', async (c) => {
    const command = await getPublicForceReloadCommand(c.env);
    c.header('Cache-Control', 'no-store');
    return c.json({ command, serverTime: Date.now() }, 200);
  })
  .post(
    '/force-reload/report',
    bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }),
    async (c) => {
      const body: unknown = await c.req.json().catch(() => null);
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return c.json({ error: '请求格式错误' }, 400);
      }
      const obj = body as Record<string, unknown>;
      if (
        typeof obj.commandId !== 'string' ||
        !obj.commandId.trim() ||
        obj.commandId.trim().length > 80
      ) {
        return c.json({ error: '无效的刷新指令 ID' }, 400);
      }
      if (typeof obj.savedOk !== 'boolean') {
        return c.json({ error: '缺少有效的保存状态字段' }, 400);
      }

      // 仅在 D1 未触达 90% 保护线时从会话 cookie 解析真实账号，绝不采信客户端传来的 userId。
      const budget = await getD1BudgetState(c.env);
      const exhausted = isD1BudgetExhausted(budget);
      let userId: number | null = null;
      let username: string | null = null;
      if (!exhausted) {
        const authUser = await getAuthUser(c.req.raw, c.env, { readOnly: true }).catch(() => null);
        if (authUser) {
          userId = authUser.id;
          username = authUser.username;
        }
      }

      const result = await recordForceReloadReport(c.env, {
        commandId: obj.commandId.trim(),
        savedOk: obj.savedOk,
        errorMessage: obj.savedOk ? null : sanitizeOptionalText(obj.errorMessage, 240),
        page: sanitizeBoundedText(obj.page, 64) || 'unknown',
        examId: sanitizeOptionalText(obj.examId, 80),
        mode: sanitizeOptionalText(obj.mode, 32),
        qid: sanitizeOptionalText(obj.qid, 128),
        userId,
        username,
        clientId: sanitizeBoundedText(obj.clientId, 80),
      });

      if (!result.ok) {
        return c.json({ error: result.error }, 400);
      }
      return c.json({ ok: true }, 200);
    }
  )
  .get('/banks/:id', async (c) => {
    const bankId = c.req.param('id').trim();
    const budget = await getD1BudgetState(c.env);
    const exhausted = isD1BudgetExhausted(budget);
    const isAdmin = exhausted ? await isAdminRequestDuringBudgetCutoff(c.req.raw, c.env) : false;
    const bank =
      exhausted && !isAdmin
        ? await buildDegradedPublicBank(c.req.raw, c.env, bankId)
        : await resolvePublicBank(c.req.raw, c.env, bankId, undefined, {
            bypassBudgetDegrade: isAdmin,
          });
    if (!bank) {
      return c.json({ error: '题库不存在或已隐藏' }, 404);
    }
    c.header('Cache-Control', hasPersonalContentAuth(c.req.raw) ? 'private, no-store' : 'no-cache');
    c.header('Vary', `${ACTIVATIONS_HEADER}, Cookie`);
    return c.json(bank, 200);
  });
