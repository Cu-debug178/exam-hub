import { routePath } from 'hono/route';
import { logWorkerError } from '../lib/error-log';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { resolveAuthUser } from '../lib/auth';
import { ipRateLimit } from '../lib/rate-limit';
import { recordTelemetryBeacon, validateTelemetryBeacon } from '../lib/telemetry';
import type { WorkerAppEnv } from '../types';

/**
 * Public telemetry beacon endpoint (`POST /api/telemetry/beacon`).
 * Accepts both anonymous and authenticated sessions; strictly whitelists payload fields
 * and derives `user_id` exclusively from a verified session or device token.
 */
export const telemetryRoutes = new Hono<WorkerAppEnv>().post(
  '/beacon',
  // 先限 body 再读文本：原先 c.req.text() 全量读完才查长度，大 body 已进内存。
  bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ ok: false }, 413) }),
  async (c) => {
  // 每发信标都写一次 D1 且可匿名调用：不限流时脚本能直接烧 D1 日写额度。
  // 正常客户端 visit 每会话一次、bank_load 每开一库一次；300/分钟/IP
  // 给整班同 NAT 同时打开留余量，超限静默丢弃不报错（信标本就可丢）。
  if (ipRateLimit(c.req.raw, [['telemetry-ip', 300, 60_000]])) {
    return c.json({ ok: true }, 200);
  }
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
    // 设备凭证失效时仍计匿名访问，不能借同请求的 Cookie 关联到其他账号。
    const authUser = payload.type === 'bank_load' ? null : await resolveAuthUser(c.req.raw, c.env).catch(() => null);
    await recordTelemetryBeacon(c.req.raw, c.env, payload, authUser?.id ?? null);
  } catch (err) {
    logWorkerError('telemetry-write', err, routePath(c), 200);
  }

  return c.json({ ok: true }, 200);
});
