import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { createMiddleware } from 'hono/factory';
import { sessions, users } from '../db/schema';
import type { AuthUser, PublicUser, WorkerAppEnv } from '../types';

export const SESSION_COOKIE = 'exam_sid';
export const SESSION_DAYS = 30;
export const SESSION_MAX_AGE_SECONDS = SESSION_DAYS * 86400;
export const PBKDF2_ITERATIONS = 100_000;
export const ADMIN_USERNAME = 'zhoushoutong';

const SALT_BYTES = 16;
const DERIVED_BITS = 256;
const SESSION_TOKEN_BYTES = 32;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const byteLen = hex.length / 2;
  const out = new Uint8Array(new ArrayBuffer(byteLen));
  for (let i = 0; i < byteLen; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHex(byteLen = SESSION_TOKEN_BYTES): string {
  const buf = new Uint8Array(new ArrayBuffer(byteLen));
  crypto.getRandomValues(buf);
  return toHex(buf);
}

/**
 * Matches legacy `_legacy/functions/_auth.js` PBKDF2-SHA256 parameters exactly
 * (16-byte salt, 100,000 iterations, 256-bit output, lowercase hex encoding)
 * so existing production accounts log in seamlessly without password resets.
 */
export async function hashPassword(
  password: string,
  saltHex?: string
): Promise<{ saltHex: string; hashHex: string }> {
  let salt: Uint8Array<ArrayBuffer>;
  if (saltHex !== undefined) {
    if (!saltHex || saltHex.length % 2 !== 0 || !HEX_PATTERN.test(saltHex)) {
      throw new Error('Invalid password salt format');
    }
    salt = fromHex(saltHex);
  } else {
    salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
    crypto.getRandomValues(salt);
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    DERIVED_BITS
  );

  return {
    saltHex: toHex(salt),
    hashHex: toHex(new Uint8Array(bits)),
  };
}

/**
 * Constant-time hash comparison via fixed-size SHA-256 digest + Web Crypto
 * `timingSafeEqual` so neither byte values nor string length leak via timing.
 */
export async function verifyPasswordHash(
  computedHashHex: string,
  storedHashHex: string
): Promise<boolean> {
  if (!computedHashHex || !storedHashHex) return false;
  const encoder = new TextEncoder();
  const [computedDigest, storedDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(computedHashHex)),
    crypto.subtle.digest('SHA-256', encoder.encode(storedHashHex)),
  ]);
  return crypto.subtle.timingSafeEqual(computedDigest, storedDigest);
}

export function parseCookie(request: Request, name: string): string {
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
    // Omit `Secure` only on plain loopback HTTP so local `wrangler dev` + `curl` cookie jars work;
    // any deployed or non-loopback origin always receives `Secure`.
    const host = url.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]';
  } catch {
    return true;
  }
}

export function buildSessionCookieHeader(
  token: string,
  maxAgeSeconds: number,
  request: Request
): string {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
  ];
  if (shouldSetSecureCookie(request)) {
    attrs.push('Secure');
  }
  attrs.push('SameSite=Lax');
  attrs.push(`Max-Age=${maxAgeSeconds <= 0 ? 0 : Math.floor(maxAgeSeconds)}`);
  return attrs.join('; ');
}

export async function createSession(
  d1: D1Database,
  userId: number
): Promise<{ token: string; maxAge: number }> {
  const db = drizzle(d1);
  const token = randomHex(SESSION_TOKEN_BYTES);
  const now = Date.now();
  const expiresAt = now + SESSION_MAX_AGE_SECONDS * 1000;

  await db.insert(sessions).values({
    token,
    userId,
    expiresAt,
    createdAt: new Date(now).toISOString(),
  });

  return { token, maxAge: SESSION_MAX_AGE_SECONDS };
}

export async function deleteSession(d1: D1Database, token: string): Promise<void> {
  const db = drizzle(d1);
  await db.delete(sessions).where(eq(sessions.token, token));
}

export function toPublicUser(user: PublicUser): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role || 'user',
  };
}

export async function getAuthUser(request: Request, env: Env): Promise<AuthUser | null> {
  if (!env?.DB) return null;
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;

  const db = drizzle(env.DB);
  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.token, token))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  if (Number(row.expiresAt) <= Date.now()) {
    await db.delete(sessions).where(eq(sessions.token, token));
    return null;
  }

  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: row.role || 'user',
    token,
  };
}

/**
 * Strictly requires both `role === 'admin'` AND the designated admin username
 * (`zhoushoutong`), preventing privilege escalation if any other row were marked admin.
 */
export function isAdminUser(user: PublicUser | null | undefined): user is PublicUser {
  return Boolean(
    user &&
      user.role === 'admin' &&
      user.username.toLowerCase() === ADMIN_USERNAME
  );
}

export function validateUsername(
  raw: unknown
): { ok: true; username: string } | { ok: false; error: string } {
  const username = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(username)) {
    return {
      ok: false,
      error: '用户名需为 2–24 位中文、字母、数字、下划线或短横线',
    };
  }
  return { ok: true, username };
}

export function validatePassword(
  raw: unknown
): { ok: true; password: string } | { ok: false; error: string } {
  const password = typeof raw === 'string' ? raw : '';
  if (password.length < 4 || password.length > 64) {
    return { ok: false, error: '密码长度需在 4–64 位之间' };
  }
  return { ok: true, password };
}

export const requireAuth = createMiddleware<WorkerAppEnv>(async (c, next) => {
  const user = await getAuthUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: '请先登录' }, 401);
  }
  c.set('authUser', user);
  await next();
});

export const requireAdmin = createMiddleware<WorkerAppEnv>(async (c, next) => {
  const user = await getAuthUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: '请先登录' }, 401);
  }
  if (!isAdminUser(user)) {
    return c.json({ error: '需要管理员权限' }, 403);
  }
  c.set('authUser', user);
  await next();
});
