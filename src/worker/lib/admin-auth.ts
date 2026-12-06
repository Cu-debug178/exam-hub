import { createMiddleware } from 'hono/factory';
import type { AdminPrincipal, WorkerAppEnv, WorkerBindings } from '../types';
import { getAuthUser, toPublicUser } from './auth';
import { randomHex } from './crypto';

const ADMIN_COOKIE = 'eh_admin_sid';
const ADMIN_COOKIE_MAX_AGE_SECONDS = 7 * 86400;
const ADMIN_USERNAME = 'zhoushoutong';

function parseCookie(request: Request, name: string): string {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    const rawValue = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return '';
}

function shouldSetSecureCookie(request: Request): boolean {
  const forwardedProto = request.headers.get('x-forwarded-proto');
  if (forwardedProto && forwardedProto.toLowerCase() === 'https') {
    return true;
  }
  try {
    const url = new URL(request.url);
    if (url.protocol === 'https:') return true;
    const host = url.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]';
  } catch {
    return true;
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

async function signAdminPayload(payload: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return toHex(new Uint8Array(sig));
}

export function isAdminSecretConfigured(env: WorkerBindings): boolean {
  return typeof env.ADMIN_SECRET === 'string' && env.ADMIN_SECRET.trim().length > 0;
}

export async function verifyAdminSecretInput(input: string, env: WorkerBindings): Promise<boolean> {
  if (!isAdminSecretConfigured(env)) return false;
  const expected = env.ADMIN_SECRET!.trim();
  const candidate = input.trim();
  if (!candidate) return false;
  return timingSafeStringEqual(candidate, expected);
}

/**
 * Builds the `eh_admin_sid` Set-Cookie header with strict `HttpOnly` and `SameSite=Strict`
 * flags so admin cookies are never sent on cross-site navigations or accessible from JS.
 */
export function buildAdminCookieHeader(
  token: string,
  maxAgeSeconds: number,
  request: Request
): string {
  const attrs = [
    `${ADMIN_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
  ];
  if (shouldSetSecureCookie(request)) {
    attrs.push('Secure');
  }
  attrs.push('SameSite=Strict');
  attrs.push(`Max-Age=${maxAgeSeconds <= 0 ? 0 : Math.floor(maxAgeSeconds)}`);
  return attrs.join('; ');
}

export async function createAdminCookieHeader(
  secret: string,
  request: Request
): Promise<string> {
  const expMs = Date.now() + ADMIN_COOKIE_MAX_AGE_SECONDS * 1000;
  const nonce = randomHex(16);
  const payload = `${expMs}.${nonce}`;
  const sig = await signAdminPayload(payload, secret.trim());
  return buildAdminCookieHeader(`${payload}.${sig}`, ADMIN_COOKIE_MAX_AGE_SECONDS, request);
}

async function verifyAdminCookieToken(request: Request, env: WorkerBindings): Promise<boolean> {
  if (!isAdminSecretConfigured(env)) return false;
  const rawToken = parseCookie(request, ADMIN_COOKIE);
  if (!rawToken) return false;
  const parts = rawToken.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const expMs = Number(expStr);
  if (!Number.isFinite(expMs) || expMs <= Date.now() || !nonce || !sig) {
    return false;
  }
  const expectedSig = await signAdminPayload(`${expStr}.${nonce}`, env.ADMIN_SECRET!.trim());
  return timingSafeStringEqual(sig, expectedSig);
}

/**
 * Resolves admin authority from either:
 * 1) A valid HMAC-signed `eh_admin_sid` cookie issued via `POST /api/admin/login` (`ADMIN_SECRET`), OR
 * 2) An existing logged-in `exam_sid` session belonging to `zhoushoutong` with `role === 'admin'`.
 */
export async function resolveAdminPrincipal(
  request: Request,
  env: WorkerBindings
): Promise<AdminPrincipal | null> {
  if (await verifyAdminCookieToken(request, env)) {
    return { mode: 'secret', label: '管理员密钥会话', user: null };
  }

  const user = await getAuthUser(request, env);
  if (user && user.role === 'admin' && user.username.toLowerCase() === ADMIN_USERNAME) {
    return { mode: 'user', label: user.displayName || user.username, user: toPublicUser(user) };
  }

  return null;
}

export const requireAdminAuth = createMiddleware<WorkerAppEnv>(async (c, next) => {
  const principal = await resolveAdminPrincipal(c.req.raw, c.env);
  if (!principal) {
    return c.json({ error: '需要管理员身份验证，请先登录后台' }, 401);
  }
  c.set('adminPrincipal', principal);
  await next();
});
