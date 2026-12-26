import { eq } from 'drizzle-orm';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { createMiddleware } from 'hono/factory';
import { sessions, users } from '../db/schema';
import type { AuthUser, PublicUser, WorkerAppEnv } from '../types';
import { randomHex } from './crypto';
import { sanitizeNickname } from '../../shared/nickname';

const SESSION_COOKIE = 'exam_sid';
const SESSION_MAX_AGE_SECONDS = 30 * 86400;
const SESSION_TOKEN_BYTES = 32;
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

/** 重置密码时会话必须与改密同批写入，提交成功后才下发 cookie。 */
export function prepareSession(userId: number, request: Request) {
  const token = randomHex(SESSION_TOKEN_BYTES);
  const now = Date.now();
  const expiresAt = now + SESSION_MAX_AGE_SECONDS * 1000;
  return {
    values: { token, userId, expiresAt, createdAt: new Date(now).toISOString() },
    cookie: buildSessionCookieHeader(token, SESSION_MAX_AGE_SECONDS, request),
  };
}

export async function createSessionCookie(
  db: DrizzleD1Database,
  userId: number,
  request: Request
): Promise<string> {
  const session = prepareSession(userId, request);
  await db.insert(sessions).values(session.values);
  return session.cookie;
}

export async function deleteSession(d1: D1Database, token: string): Promise<void> {
  const db = drizzle(d1);
  await db.delete(sessions).where(eq(sessions.token, token));
}

export function toPublicUser(user: PublicUser): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: sanitizeNickname(user.displayName),
    role: user.role || 'user',
  };
}

export async function getAuthUser(request: Request, env: Env): Promise<AuthUser | null> {
  if (!env?.DB) return null;
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;

  const db = drizzle(env.DB);
  const row = await db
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
    .get();

  if (!row) return null;

  if (Number(row.expiresAt) <= Date.now()) {
    await db.delete(sessions).where(eq(sessions.token, token));
    return null;
  }

  return { ...toPublicUser(row), token };
}

/**
 * Strictly requires both `role === 'admin'` AND the designated admin username
 * (`zhoushoutong`), preventing privilege escalation if any other row were marked admin.
 */
function isAdminUser(user: PublicUser | null | undefined): boolean {
  return Boolean(
    user &&
      user.role === 'admin' &&
      user.username.toLowerCase() === ADMIN_USERNAME
  );
}

export const requireAuth = createMiddleware<WorkerAppEnv>(async (c, next) => {
  const user = await getAuthUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: '请先登录' }, 401);
  }
  c.set('authUser', user);
  await next();
});

export const requireAdminRole = createMiddleware<WorkerAppEnv>(async (c, next) => {
  if (!isAdminUser(c.get('authUser'))) {
    return c.json({ error: '需要管理员权限' }, 403);
  }
  await next();
});
