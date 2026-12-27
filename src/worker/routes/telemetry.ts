import { routePath } from 'hono/route';
import { logWorkerError } from '../lib/error-log';
import { Hono } from 'hono';
import { getAuthUser } from '../lib/auth';
import { recordTelemetryBeacon, validateTelemetryBeacon } from '../lib/telemetry';
import type { WorkerAppEnv } from '../types';

/**
 * Public telemetry beacon endpoint (`POST /api/telemetry/beacon`).
 * Accepts both anonymous and authenticated sessions; strictly whitelists payload fields
 * and derives `user_id` exclusively from the verified `exam_sid` session cookie.
 */
export const telemetryRoutes = new Hono<WorkerAppEnv>().post('/beacon', async (c) => {
  let raw: unknown;
  try {
    const text = await c.req.text();
    if (!text || text.length > 4096) {
      return c.json({ ok: false }, 400);
    }
    raw = JSON.parse(text);
  } catch {
    return c.json({ ok: false }, 400);
  }

  const payload = validateTelemetryBeacon(raw);
  if (!payload) {
    return c.json({ ok: false }, 400);
  }

  try {
    // 题库加载按来源统计，无需读取登录会话或触碰访客记录。旧客户端的上报也走此路径。
    const authUser = payload.type === 'bank_load' ? null : await getAuthUser(c.req.raw, c.env);
    await recordTelemetryBeacon(c.req.raw, c.env, payload, authUser?.id ?? null);
  } catch (err) {
    logWorkerError('telemetry-write', err, routePath(c), 200);
  }

  return c.json({ ok: true }, 200);
});
