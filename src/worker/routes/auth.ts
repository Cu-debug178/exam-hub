import { and, eq, exists, gt, isNull, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { validator } from 'hono/validator';
import { nicknameBlockError, parseDisplayName, sanitizeNickname } from '../../shared/nickname';
import { deviceTokens, passwordResetCodes, sessions, userAccessGrants, users } from '../db/schema';
import {
  getAuthPolicy,
  redeemPrivilegeCode,
  registerUserWithInviteCode,
} from '../lib/access-codes';
import { verifyAdminSecretInput } from '../lib/admin-auth';
import {
  ADMIN_FALLBACK_DEVICE_ID_MIN,
  createAdminFallbackDevice,
  createAdminFallbackSession,
  deleteAdminFallbackDevice,
  deleteAdminFallbackSession,
  getAdminFallbackDevice,
  purgeFallbackUser,
} from '../lib/admin-fallback-session';
import {
  buildSessionCookieHeader,
  canUseFallback,
  createSessionCookie,
  deleteSession,
  ensureDeviceTokensTable,
  issueDeviceToken,
  prepareDeviceToken,
  prepareSession,
  readBearerToken,
  requireAuth,
  resolveAuthUser,
  revokeDeviceToken,
  SUPER_ADMIN_USERNAME,
  syncFallbackUserMirror,
  toPublicUser,
  verifyFallbackLoginUser,
} from '../lib/auth';
import { hashPassword, randomHex, verifyPassword } from '../lib/crypto';
import { recordD1MetaSample } from '../lib/d1-analytics';
import { isLocalOnlyMode } from '../lib/d1-budget';
import { changeDisplayName, readDisplayName } from '../lib/display-name';
import { resolveUserEditCapabilities } from '../lib/governance';
import { sha256 } from '../lib/key-store';
import {
  ensurePasswordResetTable,
  hashResetCode,
  normalizeResetCode,
  RESET_CODE_MAX_ATTEMPTS,
} from '../lib/password-reset';
import { clientIp, ipRateLimit, rateLimitAll } from '../lib/rate-limit';
import {
  bumpUserSessionEpochStatement,
  getSessionSecret,
  signStatelessDeviceToken,
  signStatelessSessionToken,
} from '../lib/session-token';
import type { WorkerAppEnv } from '../types';

export interface RegisterRequestBody {
  username: string;
  password: string;
  displayName?: string;
  deviceLabel?: string;
  inviteCode?: string;
}

export interface ResetPasswordRequestBody {
  username: string;
  code: string;
  newPassword: string;
  deviceLabel?: string;
}

export interface LoginRequestBody {
  username: string;
  password: string;
}

const usernameConflict = '该用户名已被注册，请换一个或直接登录';

// 账号类请求体都很小；超大 body 在 JSON 解析/PBKDF2 之前拒绝。
const limitAuthBody = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.json({ error: '请求过大' }, 413),
});

const limitRedeemBody = bodyLimit({
  maxSize: 4 * 1024,
  onError: (c) => c.json({ error: '请求过大' }, 413),
});

function tooMany(c: Context<WorkerAppEnv>, retry: number) {
  return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
}

function isMissingGrantsTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const cause =
    err instanceof Error && 'cause' in err ? String((err as { cause?: unknown }).cause ?? '') : '';
  return /no such table:\s*user_access_grants/i.test(`${msg} ${cause}`);
}

/** 生产 Worker 通过 waitUntil 非阻塞执行；离线 Node 测试环境无 ExecutionContext 时直接等待确保确定性。 */
async function scheduleBestEffort(c: Context<WorkerAppEnv>, task: Promise<unknown>): Promise<void> {
  const safe = task.catch(() => {});
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    await safe;
  }
}

/**
 * 登录/注册/重置的在线猜测刹车。密码下限只有 4 位且 PBKDF2 每次都要算，
 * 无限流时脚本可并行撞库并白耗 Worker CPU。维度取「IP+用户名」为主
 * （校园 NAT 同 IP 多人互不影响），IP 总量为辅（整班同时登录留足余量）；
 * 用户名全局维度只设宽松上限，防换 IP 轮换，又不让攻击者轻易锁死本人。
 */
function authRateRetry(request: Request, kind: string, username: string): number {
  // 生产经 Cloudflare 必带 cf-connecting-ip；缺失只发生在本地 dev/离线测试，
  // 与 ipRateLimit 同口径跳过，避免测试请求挤进同一个 unknown 桶。
  if (clientIp(request) === 'unknown') return 0;
  const name = sanitizeNickname(username).toLowerCase();
  return rateLimitAll([[`auth-${kind}-user:${clientIp(request)}:${name}`, 20, 5 * 60_000]]) ||
    rateLimitAll([[`auth-${kind}-name:${name}`, 60, 5 * 60_000]]) ||
    ipRateLimit(request, [[`auth-${kind}-ip`, 300, 60_000]]);
}

// 两种登录共用输入校验、旧用户名兼容和验密，后续只区分签发的凭据。
const validateLogin = validator('json', (value: LoginRequestBody & { label?: string }, c) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return c.json({ error: '请求格式错误' }, 400);
  }

  const username = typeof value.username === 'string' ? value.username.trim() : '';
  const password = typeof value.password === 'string' ? value.password : '';
  if (!username || !password) {
    return c.json({ error: '请输入用户名和密码' }, 400);
  }

  return { username, password, ...(typeof value.label === 'string' ? { label: value.label } : {}) };
});

async function verifyLogin(c: Context<WorkerAppEnv>, { username, password }: LoginRequestBody) {
  const retry = authRateRetry(c.req.raw, 'login', username);
  if (retry) return tooMany(c, retry);
  if (!c.env?.DB) return c.json({ error: '数据库未配置' }, 500);
  const db = drizzle(c.env.DB);

  const findByUsername = async (name: string) => {
    try {
      return await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          passwordHash: users.passwordHash,
          passwordSalt: users.passwordSalt,
          permissions: userAccessGrants.permissionsJson,
          fallbackEnabled: userAccessGrants.fallbackEnabled,
        })
        .from(users)
        .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
        .where(eq(users.username, name))
        .get();
    } catch (err) {
      if (!isMissingGrantsTableError(err)) throw err;
      const base = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          passwordHash: users.passwordHash,
          passwordSalt: users.passwordSalt,
        })
        .from(users)
        .where(eq(users.username, name))
        .get();
      return base ? { ...base, permissions: null, fallbackEnabled: null } : undefined;
    }
  };

  // 兼容旧账号的原始用户名。只有查无此人时才按注册规则查找，密码只验证一次。
  const normalized = sanitizeNickname(username);
  let user: Awaited<ReturnType<typeof findByUsername>>;
  try {
    user = (await findByUsername(username)) ??
      (normalized !== username ? await findByUsername(normalized) : undefined);
  } catch {
    // D1 读额度耗尽兜底：
    // (a) 保留 zhoushoutong + ADMIN_SECRET 应急入口；
    // (b) 查询 DO 认证镜像（仅限 super_admin 与特权绑定用户），验 PBKDF2 密码，
    //     非超管一律降级为普通 user + fallbackEnabled: true（绝不提权 admin 或泄露隐藏题库）。
    if (
      username.toLowerCase() === SUPER_ADMIN_USERNAME &&
      (await verifyAdminSecretInput(password, c.env))
    ) {
      const id = Number(c.env.ADMIN_USER_ID);
      return {
        db,
        fromFallback: true,
        user: toPublicUser({
          id: Number.isSafeInteger(id) && id > 0 ? id : 2,
          username: SUPER_ADMIN_USERNAME,
          displayName: SUPER_ADMIN_USERNAME,
          role: 'super_admin',
          fallbackEnabled: true,
        }),
      };
    }

    const fallbackLogin = await verifyFallbackLoginUser(c.env, username, password);
    if (fallbackLogin === 'invalid_password') {
      return c.json({ error: '用户名或密码错误' }, 401);
    }
    if (fallbackLogin !== 'not_found') {
      return { db, fromFallback: true, user: fallbackLogin.user };
    }
    return c.json({ error: '登录服务繁忙，请稍后再试' }, 503, { 'Retry-After': '300' });
  }

  if (!user) {
    // 查无此人也走一次等量 PBKDF2，避免响应时差泄露用户名是否存在。
    await verifyPassword(password, '0'.repeat(32), '0'.repeat(64));
    return c.json({ error: '用户名或密码错误' }, 401);
  }
  if (!(await verifyPassword(password, user.passwordSalt, user.passwordHash))) {
    return c.json({ error: '用户名或密码错误' }, 401);
  }

  const publicUser = toPublicUser(user);
  if (canUseFallback(publicUser)) {
    await scheduleBestEffort(c, syncFallbackUserMirror(c.env, user));
  }
  return { db, fromFallback: false, user: publicUser };
}

export const authRoutes = new Hono<WorkerAppEnv>()
  .get('/policy', async (c) => {
    const policy = await getAuthPolicy(c.env, { kvFirst: true });
    // 公开策略暴露注册模式、登录墙开关与公告文案，绝不泄露特权上限或操作人信息。
    return c.json({
      registrationMode: policy.registrationMode,
      requireLoginToAccess: Boolean(policy.requireLoginToAccess),
      accessNotice: policy.accessNotice ?? '',
    }, 200);
  })
  .post(
    '/register',
    limitAuthBody,
    validator('json', (value: RegisterRequestBody, c) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return c.json({ error: '请求格式错误' }, 400);
      }

      const username = typeof value.username === 'string' ? value.username.trim() : '';
      if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(username)) {
        return c.json({ error: '用户名需为 2–24 位中文、字母、数字、下划线或短横线' }, 400);
      }
      const password = typeof value.password === 'string' ? value.password : '';
      if (password.length < 4 || password.length > 64) {
        return c.json({ error: '密码长度需在 4–64 位之间' }, 400);
      }

      const blockError = nicknameBlockError(username);
      if (blockError) return c.json({ error: blockError }, 400);
      const rawDisplayName = typeof value.displayName === 'string' ? value.displayName.trim() : '';
      const parsed = parseDisplayName(rawDisplayName || username);
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      const inviteCode = typeof value.inviteCode === 'string' ? value.inviteCode.trim() : undefined;
      const validated: RegisterRequestBody = {
        username: sanitizeNickname(username),
        password,
        displayName: parsed.value,
        deviceLabel: typeof value.deviceLabel === 'string' ? value.deviceLabel : undefined,
        ...(inviteCode ? { inviteCode } : {}),
      };
      return validated;
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }

      const { username, password, displayName = username, deviceLabel, inviteCode } = c.req.valid('json');
      const retry = authRateRetry(c.req.raw, 'register', username);
      if (retry) return tooMany(c, retry);

      const policy = await getAuthPolicy(c.env, { fresh: true });
      if (policy.registrationMode === 'closed') {
        return c.json({ error: '当前已暂停新用户注册', code: 'registration_closed' }, 403);
      }

      const db = drizzle(c.env.DB);

      if (policy.registrationMode === 'invite_only') {
        if (!inviteCode) {
          return c.json({ error: '当前仅限邀请码注册，请输入邀请码', code: 'invite_code_required' }, 400);
        }
        if (deviceLabel !== undefined) await ensureDeviceTokensTable(c.env.DB);
        const result = await registerUserWithInviteCode(c.env, c.req.raw, {
          username,
          displayName,
          password,
          inviteCode,
        });
        if (!result.ok) {
          return c.json(
            { error: result.error, code: result.code },
            result.status,
            result.retryAfter ? { 'Retry-After': String(result.retryAfter) } : undefined
          );
        }
        const user = toPublicUser({ id: result.userId, username, displayName, role: 'user' });
        if (deviceLabel !== undefined) {
          recordD1MetaSample(c.env, 2, 4, (p) => scheduleBestEffort(c, p));
          return c.json({ user, ...await issueDeviceToken(c.env.DB, user.id, deviceLabel) }, 201);
        }
        recordD1MetaSample(c.env, 1, getSessionSecret(c.env) ? 3 : 4, (p) => scheduleBestEffort(c, p));
        c.header('Set-Cookie', await createSessionCookie(db, result.userId, c.req.raw, c.env, { username, displayName }));
        return c.json({ user }, 201);
      }

      // open 模式：忽略且绝不消耗 inviteCode
      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, username))
        .get();

      if (existing) {
        return c.json({ error: usernameConflict }, 409);
      }

      if (deviceLabel !== undefined) await ensureDeviceTokensTable(c.env.DB);
      const { saltHex, hashHex } = await hashPassword(password);
      const created = await db.insert(users)
        .values({
          username,
          displayName,
          role: 'user',
          passwordHash: hashHex,
          passwordSalt: saltHex,
          createdAt: new Date().toISOString(),
        })
        .onConflictDoNothing({ target: users.username })
        .returning({ id: users.id })
        .get();

      // A concurrent registration may claim the name while PBKDF2 is running.
      if (!created) return c.json({ error: usernameConflict }, 409);
      const user = toPublicUser({ id: created.id, username, displayName, role: 'user' });
      if (deviceLabel !== undefined) {
        recordD1MetaSample(c.env, 1, 4, (p) => scheduleBestEffort(c, p));
        return c.json({ user, ...await issueDeviceToken(c.env.DB, user.id, deviceLabel) }, 201);
      }
      recordD1MetaSample(c.env, 1, getSessionSecret(c.env) ? 3 : 4, (p) => scheduleBestEffort(c, p));
      c.header('Set-Cookie', await createSessionCookie(db, created.id, c.req.raw, c.env, { username, displayName }));
      return c.json({ user }, 201);
    }
  )
  .post('/login', limitAuthBody, validateLogin, async (c) => {
    const login = await verifyLogin(c, c.req.valid('json'));
    if (login instanceof Response) return login;
    const secret = getSessionSecret(c.env);
    // Stateless HMAC-SHA256 login (0 D1 writes) works even when D1 write quota is completely exhausted,
    // except during a D1 outage mirror login (`login.fromFallback === true`), which must stay on a
    // revocable DO fallback session so session caps and immediate revocations keep working.
    if (secret && !login.fromFallback) {
      recordD1MetaSample(c.env, 2, 0, (p) => scheduleBestEffort(c, p));
      c.header(
        'Set-Cookie',
        await createSessionCookie(login.db, login.user.id, c.req.raw, c.env, {
          username: login.user.username,
          displayName: login.user.displayName,
        })
      );
      return c.json({ user: login.user }, 200);
    }
    if (!login.fromFallback) {
      try {
        c.header('Set-Cookie', await createSessionCookie(login.db, login.user.id, c.req.raw, c.env));
        recordD1MetaSample(c.env, 2, 1, (p) => scheduleBestEffort(c, p));
        return c.json({ user: login.user }, 200);
      } catch {
        // D1 写额度耗尽，下方对超管与特权用户回落 DO 备用会话。
      }
    }
    if (canUseFallback(login.user)) {
      const session = await prepareSession(login.user.id, c.req.raw);
      const stored = await createAdminFallbackSession(c.env, session.values.token, {
        user: login.user,
        expiresAt: session.values.expiresAt,
      });
      if (stored) {
        c.header('Set-Cookie', session.cookie);
        return c.json({ user: login.user }, 200);
      }
    }
    return c.json({ error: '登录服务繁忙，请稍后再试' }, 503, { 'Retry-After': '300' });
  })
  .post('/device-login', limitAuthBody, validateLogin, async (c) => {
    const input = c.req.valid('json');
    const login = await verifyLogin(c, input);
    if (login instanceof Response) return login;
    if (!login.fromFallback && !isLocalOnlyMode()) {
      try {
        const issued = await issueDeviceToken(c.env.DB, login.user.id, input.label);
        recordD1MetaSample(c.env, 2, 1, (p) => scheduleBestEffort(c, p));
        return c.json({ user: login.user, ...issued }, 200);
      } catch {
        // D1 写额度耗尽，下方回落 DO 备用或无状态签名设备令牌。
      }
    }
    if (canUseFallback(login.user)) {
      const prepared = await prepareDeviceToken(login.user.id, input.label);
      const device = {
        id: ADMIN_FALLBACK_DEVICE_ID_MIN + (parseInt(randomHex(3), 16) % 90_000_000),
        label: prepared.values.label,
        expiresAt: prepared.values.expiresAt,
      };
      const stored = await createAdminFallbackDevice(c.env, prepared.values.tokenHash, {
        user: login.user,
        device,
        expiresAt: prepared.values.expiresAt,
      });
      if (stored) return c.json({ user: login.user, token: prepared.token, device }, 200);
    }
    // Zero-D1-write stateless device bearer fallback so App users can always sign in during write outages.
    const secret = getSessionSecret(c.env);
    if (secret) {
      const issued = await signStatelessDeviceToken(secret, {
        id: login.user.id,
        username: login.user.username,
        displayName: login.user.displayName,
      });
      const label = Array.from(input.label?.trim() || 'App 设备').slice(0, 64).join('');
      const device = {
        id: 990_000_000 + (login.user.id % 9_000_000),
        label,
        expiresAt: issued.expiresAt,
      };
      return c.json({ user: login.user, token: issued.token, device }, 200);
    }
    return c.json({ error: '登录服务繁忙，请稍后再试' }, 503, { 'Retry-After': '300' });
  })
  .post('/redeem-privilege', requireAuth, limitRedeemBody, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误', code: 'privilege_code_invalid' }, 400);
    }
    const rawCode =
      body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { code?: unknown }).code === 'string'
        ? (body as { code: string }).code.trim()
        : '';
    if (!rawCode) {
      return c.json({ error: '请输入特权码', code: 'privilege_code_invalid' }, 400);
    }
    const result = await redeemPrivilegeCode(c.env, c.req.raw, c.get('authUser'), rawCode);
    if (!result.ok) {
      return c.json(
        { error: result.error, code: result.code },
        result.status,
        result.retryAfter ? { 'Retry-After': String(result.retryAfter) } : undefined
      );
    }
    return c.json({ ok: true, user: result.user }, 200);
  })
  .post('/device-revoke', requireAuth, limitAuthBody, async (c) => {
    const user = c.get('authUser');
    // 无 body 表示吊销当前设备；空流的 json() 会抛错，先读文本再判空。
    const raw = await c.req.text().catch(() => '');
    let body: { deviceId?: number } | null = {};
    if (raw.trim()) {
      try { body = JSON.parse(raw); } catch { body = null; }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const deviceId = body.deviceId === undefined ? user.deviceTokenId : body.deviceId;
    if (typeof deviceId !== 'number' || !Number.isSafeInteger(deviceId) || deviceId <= 0) {
      return c.json({ error: '请指定有效的设备 ID' }, 400);
    }
    if (deviceId >= ADMIN_FALLBACK_DEVICE_ID_MIN) {
      const rawToken = readBearerToken(c.req.raw) ?? '';
      const fallback = rawToken ? await getAdminFallbackDevice(c.env, await sha256(rawToken)) : null;
      if (!fallback || fallback.device.id !== deviceId ||
          !await deleteAdminFallbackDevice(c.env, await sha256(rawToken))) {
        return c.json({ error: '未找到指定设备' }, 404);
      }
      return c.json({ ok: true }, 200);
    }
    let revoked: boolean;
    try {
      revoked = await revokeDeviceToken(c.env.DB, user.id, deviceId);
    } catch {
      return c.json({ error: '登录服务繁忙，请稍后再试' }, 503, { 'Retry-After': '300' });
    }
    if (!revoked) {
      return c.json({ error: '未找到指定设备' }, 404);
    }
    return c.json({ ok: true }, 200);
  })
  .get('/devices', requireAuth, async (c) => {
    const user = c.get('authUser');
    try {
      await ensureDeviceTokensTable(c.env.DB).catch(() => {});
      const devices = await drizzle(c.env.DB).select({
        id: deviceTokens.id, label: deviceTokens.label, createdAt: deviceTokens.createdAt,
        lastSeenAt: deviceTokens.lastSeenAt, expiresAt: deviceTokens.expiresAt,
      }).from(deviceTokens)
        .where(and(eq(deviceTokens.userId, user.id), isNull(deviceTokens.revokedAt),
          gt(deviceTokens.expiresAt, Date.now())));
      return c.json({ devices: devices.map(device => ({ ...device, current: device.id === user.deviceTokenId })) });
    } catch {
      // D1 额度用完时设备列表只回当前备用设备，不打 500 挡住设置页。
      const raw = readBearerToken(c.req.raw) ?? '';
      const fallback = raw ? await getAdminFallbackDevice(c.env, await sha256(raw)) : null;
      const devices = fallback && canUseFallback(fallback.user)
        ? [{ ...fallback.device, createdAt: 0, lastSeenAt: 0, current: true }]
        : [];
      return c.json({ devices });
    }
  })
  .post(
    '/reset-password',
    limitAuthBody,
    validator('json', (value: ResetPasswordRequestBody, c) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return c.json({ error: '请求格式错误' }, 400);
      }
      const username = typeof value.username === 'string' ? value.username.trim() : '';
      const code = typeof value.code === 'string' ? normalizeResetCode(value.code) : '';
      const newPassword = typeof value.newPassword === 'string' ? value.newPassword : '';
      if (!username || !code) {
        return c.json({ error: '请输入用户名和重置码' }, 400);
      }
      if (newPassword.length < 4 || newPassword.length > 64) {
        return c.json({ error: '新密码长度需在 4–64 位之间' }, 400);
      }
      const deviceLabel = typeof value.deviceLabel === 'string' ? value.deviceLabel : undefined;
      const validated: ResetPasswordRequestBody = { username, code, newPassword, deviceLabel };
      return validated;
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }
      const { username, code, newPassword, deviceLabel } = c.req.valid('json');
      const retry = authRateRetry(c.req.raw, 'reset', username);
      if (retry) return tooMany(c, retry);
      const db = drizzle(c.env.DB);
      await ensurePasswordResetTable(db);
      const invalid = () => c.json({ error: '用户名或重置码无效，或重置码已过期、已使用' }, 400);
      const now = Date.now();

      let user: {
        id: number;
        username: string;
        displayName: string;
        role: string;
        permissions: string | null;
        fallbackEnabled: number | null;
      } | undefined;
      try {
        user = await db
          .select({
            id: users.id,
            username: users.username,
            displayName: users.displayName,
            role: users.role,
            permissions: userAccessGrants.permissionsJson,
            fallbackEnabled: userAccessGrants.fallbackEnabled,
          })
          .from(users)
          .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
          .where(eq(users.username, username))
          .get();
      } catch (err) {
        if (!isMissingGrantsTableError(err)) throw err;
        const base = await db
          .select({
            id: users.id,
            username: users.username,
            displayName: users.displayName,
            role: users.role,
          })
          .from(users)
          .where(eq(users.username, username))
          .get();
        user = base ? { ...base, permissions: null, fallbackEnabled: null } : undefined;
      }
      if (!user) return invalid();

      // 当前有效的重置码：未使用且未过期（同一账号同时最多一个，生成新码会作废旧码）
      const active = await db
        .select({
          id: passwordResetCodes.id,
          codeHash: passwordResetCodes.codeHash,
          attempts: passwordResetCodes.attempts,
        })
        .from(passwordResetCodes)
        .where(
          and(
            eq(passwordResetCodes.userId, user.id),
            isNull(passwordResetCodes.usedAt),
            gt(passwordResetCodes.expiresAt, now)
          )
        )
        .orderBy(sql`${passwordResetCodes.id} DESC`)
        .get();
      if (!active || active.attempts >= RESET_CODE_MAX_ATTEMPTS) return invalid();

      const candidateHash = await hashResetCode(user.id, code);
      const encoder = new TextEncoder();
      const [a, b] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(candidateHash)),
        crypto.subtle.digest('SHA-256', encoder.encode(active.codeHash)),
      ]);
      const usableAt = (time: number) => and(
        eq(passwordResetCodes.id, active.id),
        eq(passwordResetCodes.userId, user.id),
        eq(passwordResetCodes.codeHash, active.codeHash),
        isNull(passwordResetCodes.usedAt),
        gt(passwordResetCodes.expiresAt, time),
        lt(passwordResetCodes.attempts, RESET_CODE_MAX_ATTEMPTS)
      );
      if (!crypto.subtle.timingSafeEqual(a, b)) {
        await db
          .update(passwordResetCodes)
          .set({ attempts: sql`${passwordResetCodes.attempts} + 1` })
          .where(usableAt(Date.now()));
        return invalid();
      }

      await ensureDeviceTokensTable(c.env.DB);
      const { saltHex, hashHex } = await hashPassword(newPassword);
      const credential = deviceLabel === undefined
        ? await prepareSession(user.id, c.req.raw) : await prepareDeviceToken(user.id, deviceLabel);
      // 已消费的摘要不再参与验证，原位换成本次操作标记。不能只比 used_at，同毫秒也可能并发。
      const marker = 'used:' + randomHex(16);
      const claimedAt = Date.now();
      const mine = and(
        eq(passwordResetCodes.id, active.id), eq(passwordResetCodes.userId, user.id),
        eq(passwordResetCodes.usedAt, claimedAt), eq(passwordResetCodes.codeHash, marker)
      );
      const claimedHere = exists(db.select({ id: passwordResetCodes.id }).from(passwordResetCodes).where(mine));
      const hasEpochTable = Boolean(
        await db.get(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_session_epochs'`)
      );
      const changes = [
        db.update(passwordResetCodes).set({ usedAt: claimedAt, codeHash: marker })
          .where(usableAt(claimedAt)).returning({ id: passwordResetCodes.id }),
        db.update(users).set({ passwordHash: hashHex, passwordSalt: saltHex })
          .where(and(eq(users.id, user.id), claimedHere)),
        db.delete(sessions).where(and(eq(sessions.userId, user.id), claimedHere)),
        db.update(deviceTokens).set({ revokedAt: claimedAt })
          .where(and(eq(deviceTokens.userId, user.id), isNull(deviceTokens.revokedAt), claimedHere)),
        ...(hasEpochTable ? [bumpUserSessionEpochStatement(db, user.id, claimedAt, claimedHere)] : []),
      ] as const;

      const syncMirrorAfterReset = async () => {
        if (!canUseFallback(user)) return;
        await purgeFallbackUser(c.env, user.id).catch(() => {});
        await syncFallbackUserMirror(c.env, {
          ...user,
          passwordHash: hashHex,
          passwordSalt: saltHex,
        });
      };

      // 新设备必须在旧设备吊销后、同一事务内签发。未抢到重置码的请求不能插入凭证。
      if ('token' in credential) {
        const { values, token } = credential;
        const insert = db.insert(deviceTokens).select(db.select({
          id: sql<number>`null`.as('id'),
          userId: passwordResetCodes.userId,
          tokenHash: sql<string>`${values.tokenHash}`.as('token_hash'),
          label: sql<string>`${values.label}`.as('label'),
          createdAt: sql<number>`${values.createdAt}`.as('created_at'),
          lastSeenAt: sql<number>`${values.lastSeenAt}`.as('last_seen_at'),
          expiresAt: sql<number>`${values.expiresAt}`.as('expires_at'),
          revokedAt: sql<null>`null`.as('revoked_at'),
        }).from(passwordResetCodes).where(mine)).returning({
          id: deviceTokens.id, label: deviceTokens.label, expiresAt: deviceTokens.expiresAt,
        });
        const batchRes = await db.batch([...changes, insert]);
        const claimed = batchRes[0] as { id: number }[];
        const [device] = batchRes[batchRes.length - 1] as { id: number; label: string; expiresAt: number }[];
        if (!claimed.length || !device) return invalid();
        await scheduleBestEffort(c, syncMirrorAfterReset());
        return c.json({ ok: true, user: toPublicUser(user), token, device }, 200);
      }
      const { values, cookie } = credential;
      const secret = getSessionSecret(c.env);
      const batchRes = secret
        ? await db.batch([...changes])
        : await db.batch([
            ...changes,
            db.insert(sessions).select(db.select({
              token: sql<string>`${values.token}`.as('token'),
              userId: passwordResetCodes.userId,
              expiresAt: sql<number>`${values.expiresAt}`.as('expires_at'),
              createdAt: sql<string>`${values.createdAt}`.as('created_at'),
            }).from(passwordResetCodes).where(mine)),
          ]);
      const claimed = batchRes[0] as { id: number }[];
      if (!claimed.length) return invalid();
      recordD1MetaSample(c.env, 3, 4, (p) => scheduleBestEffort(c, p));
      await scheduleBestEffort(c, syncMirrorAfterReset());
      let nextCookie = cookie;
      if (secret) {
        const minted = await signStatelessSessionToken(
          secret,
          { id: user.id, username: user.username, displayName: user.displayName },
          Math.max(Date.now(), claimedAt + 1)
        );
        nextCookie = buildSessionCookieHeader(minted.token, 30 * 86400, c.req.raw);
      }
      c.header('Set-Cookie', nextCookie);
      return c.json({ ok: true, user: toPublicUser(user) }, 200);
    }
  )
  .get('/display-name', requireAuth, async (c) => {
    return c.json(await readDisplayName(c.env.DB, c.get('authUser').id));
  })
  .post(
    '/display-name',
    requireAuth,
    limitAuthBody,
    validator('json', (body: { displayName: string }, c) => {
      const parsed = parseDisplayName(body?.displayName);
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      return { displayName: parsed.value };
    }),
    async (c) => {
      const user = c.get('authUser');
      // 改名每天只成功一次，但每次尝试都跑一遍 D1 batch 写；先限流防脚本刷写额度。
      const retry = rateLimitAll([[`display-name:${user.id}`, 10, 60_000]]);
      if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
      const { displayName } = c.req.valid('json');
      if (displayName !== user.displayName) {
        const updated = await changeDisplayName(c.env.DB, user.id, displayName);
        if (updated) {
          if (canUseFallback(user)) {
            await scheduleBestEffort(
              c,
              drizzle(c.env.DB)
                .select({
                  id: users.id,
                  username: users.username,
                  displayName: users.displayName,
                  role: users.role,
                  passwordHash: users.passwordHash,
                  passwordSalt: users.passwordSalt,
                })
                .from(users)
                .where(eq(users.id, user.id))
                .get()
                .then((row) =>
                  row
                    ? syncFallbackUserMirror(c.env, {
                        ...row,
                        fallbackEnabled: user.fallbackEnabled,
                      })
                    : undefined
                )
            );
          }
          return c.json(updated, 200);
        }
      }
      // 另一台设备可能刚改过，返回最新昵称和额度，避免前端仍显示可用。
      const status = await readDisplayName(c.env.DB, user.id);
      if (!status.remaining) return c.json({ ...status, error: '今天已改过，明天再来' }, 429);
      return c.json({ error: '新昵称与当前昵称相同' }, 400);
    }
  )
  .post('/logout', async (c) => {
    const user = await resolveAuthUser(c.req.raw, c.env);
    if (user?.authMethod === 'bearer') {
      const raw = readBearerToken(c.req.raw) ?? '';
      if (user.deviceTokenId >= ADMIN_FALLBACK_DEVICE_ID_MIN) {
        if (raw) await deleteAdminFallbackDevice(c.env, await sha256(raw));
      } else {
        // 额度用完时 D1 吊销失败也不能卡住退出。
        await revokeDeviceToken(c.env.DB, user.id, user.deviceTokenId).catch(() => {});
        if (raw) await deleteAdminFallbackDevice(c.env, await sha256(raw));
      }
    } else {
      if (user) {
        // D1 与备用 DO 两处都清；额度用完时 D1 删除失败也不能卡住退出。
        await deleteSession(c.env.DB, user.token).catch(() => {});
        await deleteAdminFallbackSession(c.env, await sha256(user.token));
      }
      c.header('Set-Cookie', buildSessionCookieHeader('', 0, c.req.raw));
    }
    return c.json({ ok: true }, 200);
  })
  .get('/me', async (c) => {
    const user = await resolveAuthUser(c.req.raw, c.env);
    if (!user) return c.json({ user: null }, 200);
    const publicUser = toPublicUser(user);
    publicUser.editCapabilities = await resolveUserEditCapabilities(c.env, publicUser).catch(() => undefined);
    return c.json({ user: publicUser }, 200);
  });
