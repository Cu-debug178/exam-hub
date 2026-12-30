import { createMiddleware } from 'hono/factory';
import type { AdminPrincipal, WorkerAppEnv, WorkerBindings } from '../types';
import { getAuthUser, readBearerToken, toPublicUser } from './auth';
import { randomHex } from './crypto';
import { getD1BudgetState, isD1BudgetExhausted } from './d1-budget';

const ADMIN_COOKIE = 'eh_admin_sid';
const SESSION_COOKIE = 'exam_sid';
const ADMIN_COOKIE_MAX_AGE_SECONDS = 7 * 86400;
export const ADMIN_USERNAME = 'zhoushoutong';

const ADMIN_SESSION_CACHE_TTL_MS = 5 * 60_000;
const ADMIN_SESSION_CACHE_MAX_ENTRIES = 256;
const SESSION_TOKEN_HEX_RE = /^[a-f0-9]{64}$/;

interface AdminSessionCacheEntry {
  isAdmin: boolean;
  expiresAt: number;
}

/**
 * Isolate-level bounded cache mapping `SHA-256(sessionToken)` -> `{ isAdmin, expiresAt }`.
 * Used during 90% D1 budget cutoff so verified admins keep full D1 access with zero D1 auth
 * overhead while non-admin / anonymous / forged cookies are cut off with zero D1 reads.
 */
const adminSessionCache = new Map<string, AdminSessionCacheEntry>();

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

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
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
 * Extracts the active user session token (`Bearer` has precedence over `exam_sid`,
 * matching `resolveAuthUser` so an invalid Bearer header never falls back to a cookie).
 */
export function extractRequestSessionToken(request: Request): string {
  const bearer = readBearerToken(request);
  if (bearer !== null) return bearer.trim();
  return parseCookie(request, SESSION_COOKIE).trim();
}

/**
 * Records whether a verified session/device token belongs to an admin inside this isolate's
 * bounded cache (keyed by SHA-256 of the raw token, TTL 5 min, max 256 entries).
 */
export async function markAdminSessionToken(token: string, isAdmin: boolean): Promise<void> {
  const clean = token.trim();
  if (!clean) return;
  const now = Date.now();
  const key = await sha256Hex(clean);

  if (adminSessionCache.has(key)) {
    adminSessionCache.delete(key);
  } else if (adminSessionCache.size >= ADMIN_SESSION_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of adminSessionCache) {
      if (entry.expiresAt <= now) adminSessionCache.delete(k);
    }
    while (adminSessionCache.size >= ADMIN_SESSION_CACHE_MAX_ENTRIES) {
      const oldest = adminSessionCache.keys().next().value;
      if (oldest === undefined) break;
      adminSessionCache.delete(oldest);
    }
  }

  adminSessionCache.set(key, {
    isAdmin,
    expiresAt: now + ADMIN_SESSION_CACHE_TTL_MS,
  });
}

/** Evicts a single session/device token from this isolate's admin session cache (e.g. on logout). */
export async function clearAdminSessionToken(token: string): Promise<void> {
  const clean = token.trim();
  if (!clean) return;
  adminSessionCache.delete(await sha256Hex(clean));
}

/** Clears the entire isolate admin session cache (used on admin session revoke / password reset / tests). */
export function clearAllAdminSessionCache(): void {
  adminSessionCache.clear();
}

async function getCachedAdminSession(token: string): Promise<boolean | null> {
  const clean = token.trim();
  if (!clean) return null;
  const key = await sha256Hex(clean);
  const hit = adminSessionCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    adminSessionCache.delete(key);
    return null;
  }
  return hit.isAdmin;
}

/**
 * Zero-D1-read admin classifier used during the 90% budget cutoff:
 * 1) Fast WebCrypto HMAC `eh_admin_sid` cookie check (0 D1 reads);
 * 2) Isolate-level SHA-256 session cache check for `exam_sid` / `Bearer` (0 D1 reads).
 */
export async function isAdminRequestDuringBudgetCutoff(
  request: Request,
  env: WorkerBindings
): Promise<boolean> {
  if (await verifyAdminCookieToken(request, env)) {
    return true;
  }
  const token = extractRequestSessionToken(request);
  if (!token) return false;
  return (await getCachedAdminSession(token)) === true;
}

/**
 * Zero-D1-read tri-state classifier for `GET /api/auth/me` during budget cutoff:
 * - `'admin'`: verified via HMAC `eh_admin_sid` or isolate cache (`isAdmin === true`)
 * - `'non-admin'`: anonymous, cached non-admin, or malformed token (cutoff with 0 D1 reads)
 * - `'uncached-candidate'`: valid 64-hex session token not yet in isolate cache (cold isolate recovery)
 */
export async function inspectAdminSessionDuringBudgetCutoff(
  request: Request,
  env: WorkerBindings
): Promise<'admin' | 'non-admin' | 'uncached-candidate'> {
  if (await verifyAdminCookieToken(request, env)) {
    return 'admin';
  }
  const token = extractRequestSessionToken(request);
  if (!token) return 'non-admin';
  const cached = await getCachedAdminSession(token);
  if (cached === true) return 'admin';
  if (cached === false) return 'non-admin';
  return SESSION_TOKEN_HEX_RE.test(token) ? 'uncached-candidate' : 'non-admin';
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

  const rawCookieToken = parseCookie(request, SESSION_COOKIE).trim();
  if (!rawCookieToken) return null;

  const budget = await getD1BudgetState(env);
  const readOnly = isD1BudgetExhausted(budget);
  const user = await getAuthUser(request, env, { readOnly });
  const isAdmin = Boolean(
    user && user.role === 'admin' && user.username.toLowerCase() === ADMIN_USERNAME
  );
  await markAdminSessionToken(rawCookieToken, isAdmin);

  if (isAdmin && user) {
    return { mode: 'user', label: user.username, user: toPublicUser(user) };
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
