import { and, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import deviceTokenSchema from '../../../drizzle/migrations/0018_device_tokens.sql';
import { tableInitializer } from '../db/ensure-tables';
import { deviceTokens, sessions, userAccessGrants, users, userSessionEpochs } from '../db/schema';
import { ADMIN_PERMISSIONS, type AdminPermission, type UserRole } from '../../shared/types';
import { normalizeAdminPermissions } from '../../shared/visibility';
import type { AuthUser, PublicUser, WorkerAppEnv, WorkerBindings } from '../types';
import {
  getAdminFallbackDevice,
  getAdminFallbackSession,
  getFallbackUserSnapshot,
  upsertFallbackUserSnapshot,
} from './admin-fallback-session';
import { randomHex, verifyPassword } from './crypto';
import { isSaverOrWorse } from './d1-budget';
import { sha256 } from './key-store';
import {
  getSessionSecret,
  isStatelessDeviceToken,
  isStatelessSessionToken,
  signStatelessSessionToken,
  verifyStatelessDeviceToken,
  verifyStatelessSessionToken,
} from './session-token';
import { sanitizeNickname } from '../../shared/nickname';

export const ensureDeviceTokensTable = tableInitializer(deviceTokenSchema);

const SESSION_COOKIE = 'exam_sid';
const SESSION_MAX_AGE_SECONDS = 30 * 86400;
const SESSION_TOKEN_BYTES = 32;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEVICE_TTL_MS = 180 * DAY_MS;
export const SUPER_ADMIN_USERNAME = 'zhoushoutong';

export interface PublicUserInput {
  id: number;
  username: string;
  displayName: string;
  role?: string | null;
  permissions?: readonly AdminPermission[] | string | null;
  fallbackEnabled?: boolean | number | null;
}

export function isSuperAdminUser(
  user: { username: string; role?: string | null } | null | undefined
): boolean {
  return Boolean(
    user &&
      user.username.toLowerCase() === SUPER_ADMIN_USERNAME &&
      (user.role === 'super_admin' || user.role === 'admin')
  );
}

export function canUseFallback(
  user: { username: string; role?: string | null; fallbackEnabled?: boolean | number | null } | null | undefined
): boolean {
  return Boolean(user && (isSuperAdminUser(user) || user.fallbackEnabled === true || user.fallbackEnabled === 1));
}

export function normalizeUserRole(user: { username: string; role?: string | null }): UserRole {
  if (isSuperAdminUser(user)) return 'super_admin';
  if (user.role === 'admin') return 'admin';
  return 'user';
}

function isMissingExtensionTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const cause =
    err instanceof Error && 'cause' in err ? String((err as { cause?: unknown }).cause ?? '') : '';
  return /no such table:\s*(user_access_grants|user_session_epochs)/i.test(`${msg} ${cause}`);
}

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
export async function prepareSession(userId: number, request: Request) {
  const token = randomHex(SESSION_TOKEN_BYTES);
  const now = Date.now();
  const expiresAt = now + SESSION_MAX_AGE_SECONDS * 1000;
  return {
    values: { token: await sha256(token), userId, expiresAt, createdAt: new Date(now).toISOString() },
    cookie: buildSessionCookieHeader(token, SESSION_MAX_AGE_SECONDS, request),
  };
}

/**
 * Issues a Web `exam_sid` cookie.
 * - When `SESSION_SECRET` or `ADMIN_SECRET` is configured (production), mints a
 *   stateless HMAC-SHA256 `ehs2.*` cookie with **0 D1 writes** so logins always work
 *   even when D1 daily write limits are exhausted.
 * - When no signing secret is present (legacy offline tests), falls back to DB `sessions`.
 */
export async function createSessionCookie(
  db: DrizzleD1Database,
  userId: number,
  request: Request,
  env?: WorkerBindings,
  userSummary?: { username: string; displayName: string }
): Promise<string> {
  const secret = getSessionSecret(env);
  if (secret) {
    let summary = userSummary;
    if (!summary) {
      const row = await db
        .select({ username: users.username, displayName: users.displayName })
        .from(users)
        .where(eq(users.id, userId))
        .get()
        .catch(() => undefined);
      summary = row ?? { username: `user${userId}`, displayName: `用户${userId}` };
    }
    const { token } = await signStatelessSessionToken(secret, {
      id: userId,
      username: summary.username,
      displayName: summary.displayName,
    });
    return buildSessionCookieHeader(token, SESSION_MAX_AGE_SECONDS, request);
  }
  const session = await prepareSession(userId, request);
  await db.insert(sessions).values(session.values);
  return session.cookie;
}

export async function deleteSession(d1: D1Database, token: string): Promise<void> {
  // Stateless cookies expire client-side via Max-Age=0 (0 D1 writes).
  if (isStatelessSessionToken(token)) return;
  const db = drizzle(d1);
  await db.delete(sessions).where(inArray(sessions.token, [token, await sha256(token)]));
}

export function toPublicUser(user: PublicUserInput): PublicUser {
  const role = normalizeUserRole(user);
  const fallbackEnabled = role === 'super_admin' || Boolean(user.fallbackEnabled);
  const out: PublicUser = {
    id: user.id,
    username: user.username,
    displayName: sanitizeNickname(user.displayName),
    role,
  };
  if (role === 'super_admin') {
    out.permissions = [...ADMIN_PERMISSIONS];
  } else if (role === 'admin') {
    out.permissions = normalizeAdminPermissions(user.permissions);
  }
  if (fallbackEnabled) {
    out.fallbackEnabled = true;
  }
  return out;
}

async function loadUserWithEpoch(db: DrizzleD1Database, userId: number) {
  try {
    return await db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        permissions: userAccessGrants.permissionsJson,
        fallbackEnabled: userAccessGrants.fallbackEnabled,
        validAfter: userSessionEpochs.validAfter,
      })
      .from(users)
      .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
      .leftJoin(userSessionEpochs, eq(userSessionEpochs.userId, users.id))
      .where(eq(users.id, userId))
      .get();
  } catch (err) {
    if (!isMissingExtensionTableError(err)) throw err;
    const base = await db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
      })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    return base ? { ...base, permissions: null, fallbackEnabled: null, validAfter: null } : undefined;
  }
}

export async function getAuthUser(request: Request, env: WorkerBindings, { readOnly = false } = {}): Promise<AuthUser | null> {
  if (!env?.DB) return null;
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;

  // 1) Stateless HMAC-SHA256 Web cookie (`ehs2.*`) — 0 D1 writes!
  if (isStatelessSessionToken(token)) {
    const secret = getSessionSecret(env);
    const payload = await verifyStatelessSessionToken(secret, token);
    if (!payload) return null;
    const db = drizzle(env.DB);
    try {
      const row = await loadUserWithEpoch(db, payload.uid);
      if (!row) return null;
      if (row.validAfter !== null && payload.iat < Number(row.validAfter)) {
        return null;
      }
      return { ...toPublicUser(row), token, authMethod: 'cookie' };
    } catch {
      // D1 reads unavailable: check DO mirror for privileged identities, otherwise degrade safely to plain `user`.
      const mirror = await getFallbackUserSnapshot(env, payload.u);
      if (mirror && mirror.id === payload.uid && mirror.fallbackEnabled) {
        const isSuper = mirror.username.toLowerCase() === SUPER_ADMIN_USERNAME;
        return {
          ...toPublicUser({
            id: mirror.id,
            username: mirror.username,
            displayName: mirror.displayName,
            role: isSuper ? 'super_admin' : 'user',
            fallbackEnabled: true,
          }),
          token,
          authMethod: 'cookie',
        };
      }
      return {
        ...toPublicUser({
          id: payload.uid,
          username: payload.u,
          displayName: payload.d,
          role: 'user',
          fallbackEnabled: false,
        }),
        token,
        authMethod: 'cookie',
      };
    }
  }

  // 2) Legacy opaque DB session (`sessions` table, 64-hex)
  const db = drizzle(env.DB);
  const tokenHash = await sha256(token);
  const findByStoredToken = async (stored: string) => {
    try {
      return await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          permissions: userAccessGrants.permissionsJson,
          fallbackEnabled: userAccessGrants.fallbackEnabled,
          expiresAt: sessions.expiresAt,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
        .where(eq(sessions.token, stored))
        .get();
    } catch (err) {
      if (!isMissingExtensionTableError(err)) throw err;
      const base = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          expiresAt: sessions.expiresAt,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(eq(sessions.token, stored))
        .get();
      return base ? { ...base, permissions: null, fallbackEnabled: null } : undefined;
    }
  };

  let row: Awaited<ReturnType<typeof findByStoredToken>>;
  let legacy = false;
  try {
    row = await findByStoredToken(tokenHash);
    legacy = !row;
    if (legacy) row = await findByStoredToken(token);
  } catch {
    row = undefined;
    legacy = false;
  }

  if (!row) {
    if (/^[a-f0-9]{64}$/.test(token)) {
      const fallback = await getAdminFallbackSession(env, tokenHash);
      if (fallback && canUseFallback(fallback.user)) {
        return { ...toPublicUser(fallback.user), token, authMethod: 'cookie' };
      }
    }
    return null;
  }

  const saverActive = isSaverOrWorse();
  if (Number(row.expiresAt) <= Date.now()) {
    if (!readOnly && !saverActive) {
      await db.delete(sessions).where(eq(sessions.token, legacy ? token : tokenHash)).catch(() => {});
    }
    return null;
  }
  if (legacy && !readOnly && !saverActive) {
    await db.update(sessions).set({ token: tokenHash }).where(eq(sessions.token, token)).catch(() => {});
  }

  return { ...toPublicUser(row), token, authMethod: 'cookie' };
}

export async function prepareDeviceToken(userId: number, rawLabel?: string) {
  const label = Array.from(rawLabel?.trim() || 'App 设备').slice(0, 64).join('');
  const token = randomHex(32);
  const now = Date.now();
  const expiresAt = now + DEVICE_TTL_MS;
  return { token, values: { userId, tokenHash: await sha256(token), label, createdAt: now, lastSeenAt: now, expiresAt } };
}

export async function issueDeviceToken(d1: D1Database, userId: number, rawLabel?: string) {
  await ensureDeviceTokensTable(d1);
  const db = drizzle(d1);
  const { token, values } = await prepareDeviceToken(userId, rawLabel);
  const device = await db.insert(deviceTokens).values(values).returning({
    id: deviceTokens.id, label: deviceTokens.label, expiresAt: deviceTokens.expiresAt,
  }).get();
  return { token, device };
}

export async function revokeDeviceToken(d1: D1Database, userId: number, deviceId: number) {
  await ensureDeviceTokensTable(d1);
  const db = drizzle(d1);
  const owned = and(eq(deviceTokens.id, deviceId), eq(deviceTokens.userId, userId));
  const revoked = await db.update(deviceTokens).set({ revokedAt: Date.now() })
    .where(and(owned, isNull(deviceTokens.revokedAt))).returning({ id: deviceTokens.id }).get();
  return Boolean(revoked || await db.select({ id: deviceTokens.id }).from(deviceTokens).where(owned).get());
}

export function readBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization');
  const match = header?.match(/^Bearer(?:\s+(.*))?$/i);
  return match ? match[1] ?? '' : null;
}

export async function resolveAuthUser(request: Request, env: WorkerBindings, { readOnly = false } = {}): Promise<AuthUser | null> {
  const token = readBearerToken(request);
  if (token === null) return getAuthUser(request, env, { readOnly });
  if (!env?.DB) throw new HTTPException(401, { message: '请先登录' });

  // Stateless fallback device bearer token (`ehd2.*`, issued when D1 write unavailable or local_only)
  if (isStatelessDeviceToken(token)) {
    const secret = getSessionSecret(env);
    const payload = await verifyStatelessDeviceToken(secret, token);
    if (!payload) throw new HTTPException(401, { message: '请先登录' });
    const db = drizzle(env.DB);
    try {
      const row = await loadUserWithEpoch(db, payload.uid);
      if (!row || (row.validAfter !== null && payload.iat < Number(row.validAfter))) {
        throw new HTTPException(401, { message: '请先登录' });
      }
      return {
        ...toPublicUser(row),
        authMethod: 'bearer',
        deviceTokenId: 990_000_000 + (payload.uid % 9_000_000),
        token: '',
      };
    } catch (err) {
      if (err instanceof HTTPException) throw err;
      return {
        ...toPublicUser({
          id: payload.uid,
          username: payload.u,
          displayName: payload.d,
          role: 'user',
          fallbackEnabled: false,
        }),
        authMethod: 'bearer',
        deviceTokenId: 990_000_000 + (payload.uid % 9_000_000),
        token: '',
      };
    }
  }

  if (!/^[a-f0-9]{64}$/.test(token)) throw new HTTPException(401, { message: '请先登录' });

  const db = drizzle(env.DB);
  const now = Date.now();
  const active = and(isNull(deviceTokens.revokedAt), gt(deviceTokens.expiresAt, now));
  const tokenHash = await sha256(token);
  let row: {
    id: number; username: string; displayName: string; role: string;
    permissions: string | null; fallbackEnabled: number | null;
    deviceTokenId: number; lastSeenAt: number;
  } | undefined;
  try {
    if (!isSaverOrWorse()) {
      await ensureDeviceTokensTable(env.DB).catch(() => {});
    }
    try {
      row = await db.select({
        id: users.id, username: users.username, displayName: users.displayName, role: users.role,
        permissions: userAccessGrants.permissionsJson, fallbackEnabled: userAccessGrants.fallbackEnabled,
        deviceTokenId: deviceTokens.id, lastSeenAt: deviceTokens.lastSeenAt,
      }).from(deviceTokens)
        .innerJoin(users, eq(users.id, deviceTokens.userId))
        .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
        .where(and(eq(deviceTokens.tokenHash, tokenHash), active)).get();
    } catch (err) {
      if (!isMissingExtensionTableError(err)) throw err;
      const base = await db.select({
        id: users.id, username: users.username, displayName: users.displayName, role: users.role,
        deviceTokenId: deviceTokens.id, lastSeenAt: deviceTokens.lastSeenAt,
      }).from(deviceTokens)
        .innerJoin(users, eq(users.id, deviceTokens.userId))
        .where(and(eq(deviceTokens.tokenHash, tokenHash), active)).get();
      row = base ? { ...base, permissions: null, fallbackEnabled: null } : undefined;
    }
  } catch {
    row = undefined;
  }
  if (!row) {
    const fallback = await getAdminFallbackDevice(env, tokenHash);
    if (fallback && canUseFallback(fallback.user)) {
      return {
        ...toPublicUser(fallback.user), authMethod: 'bearer',
        deviceTokenId: fallback.device.id, token: '',
      };
    }
    throw new HTTPException(401, { message: '请先登录' });
  }

  const cutoff = now - DAY_MS;
  if (!readOnly && !isSaverOrWorse() && row.lastSeenAt <= cutoff) {
    await db.update(deviceTokens).set({ lastSeenAt: now, expiresAt: now + DEVICE_TTL_MS })
      .where(and(eq(deviceTokens.id, row.deviceTokenId), active, lte(deviceTokens.lastSeenAt, cutoff)))
      .catch(() => {});
  }
  return { ...toPublicUser(row), authMethod: 'bearer', deviceTokenId: row.deviceTokenId, token: '' };
}

export function isAdminUser(
  user: { username: string; role?: string | null } | null | undefined
): boolean {
  return isSuperAdminUser(user);
}

export const requireAuth = createMiddleware<WorkerAppEnv>(async (c, next) => {
  const user = await resolveAuthUser(c.req.raw, c.env);
  if (!user) {
    return c.json({ error: '请先登录' }, 401);
  }
  c.set('authUser', user);
  await next();
});

export async function verifyFallbackLoginUser(
  env: WorkerBindings,
  username: string,
  password: string
): Promise<'not_found' | 'invalid_password' | { user: PublicUser }> {
  const normalized = sanitizeNickname(username);
  const snapshot =
    (await getFallbackUserSnapshot(env, username)) ??
    (normalized !== username ? await getFallbackUserSnapshot(env, normalized) : null);
  if (!snapshot || !snapshot.fallbackEnabled) return 'not_found';

  const ok = await verifyPassword(password, snapshot.passwordSalt, snapshot.passwordHash);
  if (!ok) return 'invalid_password';

  const isSuper = snapshot.username.toLowerCase() === SUPER_ADMIN_USERNAME;
  return {
    user: toPublicUser({
      id: snapshot.id,
      username: snapshot.username,
      displayName: snapshot.displayName,
      role: isSuper ? 'super_admin' : 'user',
      fallbackEnabled: true,
    }),
  };
}

export async function syncFallbackUserMirror(
  env: WorkerBindings,
  user: {
    id: number;
    username: string;
    displayName: string;
    role?: string | null;
    fallbackEnabled?: boolean | number | null;
    passwordHash: string;
    passwordSalt: string;
  }
): Promise<void> {
  if (!canUseFallback(user)) return;
  await upsertFallbackUserSnapshot(env, {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    passwordHash: user.passwordHash,
    passwordSalt: user.passwordSalt,
    fallbackEnabled: true,
    updatedAt: Date.now(),
  }).catch(() => {});
}

export const requireAdminRole = createMiddleware<WorkerAppEnv>(async (c, next) => {
  const user = c.get('authUser');
  if (user.authMethod === 'bearer' || !isSuperAdminUser(user)) {
    return c.json({ error: '需要管理员权限' }, 403);
  }
  await next();
});
