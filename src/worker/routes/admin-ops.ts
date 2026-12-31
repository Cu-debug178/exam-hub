import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireAdminAuth, requireAdminPermission } from '../lib/admin-auth';
import {
  clearForceRefreshCommand,
  getForceRefreshStatus,
  issueForceRefreshCommand,
} from '../lib/ops-refresh';
import type { WorkerAppEnv } from '../types';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Admin Ops Force-Refresh routes (Module 3A), mounted under `/api/admin`.
 * Note: attach auth/permission middleware per-route (never `.use('*')`) so mounting
 * at `/` inside `admin.ts` cannot interfere with sibling admin routes.
 */
export const adminOpsRoutes = new Hono<WorkerAppEnv>()
  .get('/ops/force-refresh', requireAdminAuth, requireAdminPermission('ops:refresh'), async (c) => {
    const status = await getForceRefreshStatus(c.env);
    return c.json(status, 200);
  })
  .post(
    '/ops/force-refresh',
    requireAdminAuth,
    requireAdminPermission('ops:refresh'),
    bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }),
    async (c) => {
      const rawText = await c.req.text();
      let reason: unknown;
      if (rawText.trim()) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return c.json({ error: '请求体不是有效 JSON' }, 400);
        }
        if (!isPlainObject(parsed)) {
          return c.json({ error: '请求格式错误' }, 400);
        }
        reason = parsed.reason;
      }

      const principal = c.get('adminPrincipal');
      const result = await issueForceRefreshCommand(c.env, principal.label, reason);
      if (!result.ok) {
        if (result.status === 429 && result.retryAfter) {
          c.header('Retry-After', String(result.retryAfter));
        }
        return c.json({ error: result.error }, result.status);
      }
      return c.json({ ok: true, command: result.command }, 200);
    }
  )
  .delete('/ops/force-refresh', requireAdminAuth, requireAdminPermission('ops:refresh'), async (c) => {
    await clearForceRefreshCommand(c.env);
    return c.json({ ok: true }, 200);
  });
