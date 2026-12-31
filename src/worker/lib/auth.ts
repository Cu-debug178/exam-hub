import { and, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import deviceTokenSchema from '../../../drizzle/migrations/0018_device_tokens.sql';
import { tableInitializer } from '../db/ensure-tables';
import { deviceTokens, sessions, userAccessGrants, users } from '../db/schema';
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
import { sha256 } from './key-store';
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

/**
 * 严格判定唯一超级管理员（指定用户名 `zhoushoutong` 且角色为 `super_admin` 或旧版 `admin`）。
 * 兼容 0024 迁移前及既有测试把 `zhoushoutong` 设为 `role='admin'` 的情况。
 */
export function isSuperAdminUser(
  user: { username: string; role?: string | null } | null | undefined
): boolean {
  return Boolean(
    user &&
      user.username.toLowerCase() === SUPER_ADMIN_USERNAME &&
      (user.role === 'super_admin' || user.role === 'admin')
  );
}

/**
 * 判定用户是否有权使用 D1 额度耗尽时的 DO 备用通道（登录/同步/存档）：
 * 仅超级管理员或经一次性特权码/超管显式授权的用户可用；普通子管理员默认无此权限。
 */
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

function isMissingGrantsTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const cause =
    err instanceof Error && 'cause' in err ? String((err as { cause?: unknown }).cause ?? '') : '';
  return /no such table:\s*user_access_grants/i.test(`${msg} ${cause}`);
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
export async function prepareSession(userId: number, request: Request) {
  const token = randomHex(SESSION_TOKEN_BYTES);
  const now = Date.now();
  const expiresAt = now + SESSION_MAX_AGE_SECONDS * 1000;
  return {
    // 与设备令牌同口径：D1 只存摘要，数据库副本不能直接当 cookie 用。
    values: { token: await sha256(token), userId, expiresAt, createdAt: new Date(now).toISOString() },
    cookie: buildSessionCookieHeader(token, SESSION_MAX_AGE_SECONDS, request),
  };
}

export async function createSessionCookie(
  db: DrizzleD1Database,
  userId: number,
  request: Request
): Promise<string> {
  const session = await prepareSession(userId, request);
  await db.insert(sessions).values(session.values);
  return session.cookie;
}

export async function deleteSession(d1: D1Database, token: string): Promise<void> {
  const db = drizzle(d1);
  // 兼容哈希化之前的明文行，退出时两种存法都清掉。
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

// 后台 resolveAdminPrincipal 也调用这里。必须只认 cookie，不能让管理员的设备令牌进入后台。
export async function getAuthUser(request: Request, env: WorkerBindings, { readOnly = false } = {}): Promise<AuthUser | null> {
  if (!env?.DB) return null;
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;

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
      // 兼容 0024 尚未迁移的旧库或精简迁移测试库，避免因缺扩展表误判为 D1 故障。
      if (!isMissingGrantsTableError(err)) throw err;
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
  // 先按摘要查；查不到再认哈希化之前的明文行，命中后原地升级为摘要，
  // 存量登录不中断，明文行随使用逐步消失。
  // D1 读额度用完时查询直接抛错（2026-12-31 凌晨实测：读额度也耗尽，
  // 管理员备用会话明明在 DO 里却被这一步打成 500）——抛错与查无此行
  // 同样落到下面的备用 DO 回查，普通会话此时只能等额度恢复。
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
    // D1 写/读额度用完时，超级管理员与具备备用通道特权用户的会话落在备用 DO。
    if (/^[a-f0-9]{64}$/.test(token)) {
      const fallback = await getAdminFallbackSession(env, tokenHash);
      if (fallback && canUseFallback(fallback.user)) {
        return { ...toPublicUser(fallback.user), token, authMethod: 'cookie' };
      }
    }
    return null;
  }

  if (Number(row.expiresAt) <= Date.now()) {
    // 过期清理写失败（额度用完）不能把鉴权打成 500，反正已判定未登录。
    if (!readOnly) await db.delete(sessions).where(eq(sessions.token, legacy ? token : tokenHash)).catch(() => {});
    return null;
  }
  if (legacy && !readOnly) {
    await db.update(sessions).set({ token: tokenHash }).where(eq(sessions.token, token)).catch(() => {});
  }

  return { ...toPublicUser(row), token, authMethod: 'cookie' };
}

// 重置密码要在消费重置码的同一批事务里插入设备，先生成凭证再由调用方提交。
export async function prepareDeviceToken(userId: number, rawLabel?: string) {
  const label = Array.from(rawLabel?.trim() || 'App 设备').slice(0, 64).join('');
  const token = randomHex(32);
  const now = Date.now();
  const expiresAt = now + DEVICE_TTL_MS;
  // 明文只随本次登录返回。D1 只存摘要，避免数据库副本直接成为登录凭据。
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
  // 重复吊销保留最初的时间。他人的设备和不存在的设备一律查不到。
  return Boolean(revoked || await db.select({ id: deviceTokens.id }).from(deviceTokens).where(owned).get());
}

export function readBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization');
  // 空 Bearer 也是一次失败的令牌认证，只有缺少该方案才允许使用 cookie。
  const match = header?.match(/^Bearer(?:\s+(.*))?$/i);
  return match ? match[1] ?? '' : null;
}

export async function resolveAuthUser(request: Request, env: WorkerBindings, { readOnly = false } = {}): Promise<AuthUser | null> {
  const token = readBearerToken(request);
  if (token === null) return getAuthUser(request, env, { readOnly });
  if (!env?.DB || !/^[a-f0-9]{64}$/.test(token)) throw new HTTPException(401, { message: '请先登录' });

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
    // 建表 DDL 是写操作，写额度用完时先抛错；表在生产早已存在，
    // 建表失败不能挡住后面的只读校验，更不能挡备用设备令牌。
    await ensureDeviceTokensTable(env.DB).catch(() => {});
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
      if (!isMissingGrantsTableError(err)) throw err;
      const base = await db.select({
        id: users.id, username: users.username, displayName: users.displayName, role: users.role,
        deviceTokenId: deviceTokens.id, lastSeenAt: deviceTokens.lastSeenAt,
      }).from(deviceTokens)
        .innerJoin(users, eq(users.id, deviceTokens.userId))
        .where(and(eq(deviceTokens.tokenHash, tokenHash), active)).get();
      row = base ? { ...base, permissions: null, fallbackEnabled: null } : undefined;
    }
  } catch {
    // D1 读额度用完（2026-12-31 凌晨）：落到备用 DO 设备令牌回查。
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

  // 12-26 写额度事故：同步等高频请求不能逐次写 D1。满 24 小时才续期，
  // 写入时再检查时间和吊销状态，避免并发重复写或给已吊销的设备续期。
  // 续期写失败（额度用完）不能把已通过的鉴权打成 500。
  const cutoff = now - DAY_MS;
  if (!readOnly && row.lastSeenAt <= cutoff) {
    await db.update(deviceTokens).set({ lastSeenAt: now, expiresAt: now + DEVICE_TTL_MS })
      .where(and(eq(deviceTokens.id, row.deviceTokenId), active, lte(deviceTokens.lastSeenAt, cutoff)))
      .catch(() => {});
  }
  return { ...toPublicUser(row), authMethod: 'bearer', deviceTokenId: row.deviceTokenId, token: '' };
}

/**
 * Strictly delegates to `isSuperAdminUser` (`zhoushoutong` with `super_admin`/`admin`)
 * so legacy callers (PK answer-key, timetable admin, reset, etc.) never accidentally
 * elevate delegated sub-admins (`role === 'admin'`).
 */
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

/**
 * D1 读额度耗尽时的备用镜像验密（供 `verifyLogin` 在 D1 `users` 查询抛错后调用）：
 * 从 `admin-fallback-v1` DO 查询已登记的 PBKDF2 盐+哈希镜像并验密。
 * - `zhoushoutong` 保持 `super_admin`；其他特权用户强制返回 `role: 'user'` + `fallbackEnabled: true`
 *   （绝不提权为 `admin` 或免密钥访问隐藏题库）。
 * - 返回 `'not_found'` 表示无镜像，`'invalid_password'` 表示密码错误，或 `{ user }` 表示验密通过。
 */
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

/**
 * 正常 D1 登录/改密/改名成功后，为具备备用通道权限的账号同步刷新 DO 认证镜像（仅存 PBKDF2 盐+哈希）。
 */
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
