import { and, eq, exists, gt, isNull, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { validator } from 'hono/validator';
import { deviceTokens, passwordResetCodes, sessions, users } from '../db/schema';
import {
  buildSessionCookieHeader,
  createSessionCookie,
  deleteSession,
  ensureDeviceTokensTable,
  isAdminUser,
  issueDeviceToken,
  prepareDeviceToken,
  prepareSession,
  requireAuth,
  resolveAuthUser,
  revokeDeviceToken,
  toPublicUser,
} from '../lib/auth';
import {
  ADMIN_USERNAME,
  clearAdminSessionToken,
  clearAllAdminSessionCache,
  extractRequestSessionToken,
  inspectAdminSessionDuringBudgetCutoff,
  markAdminSessionToken,
} from '../lib/admin-auth';
import { getD1BudgetState, isD1BudgetExhausted } from '../lib/d1-budget';
import { hashPassword, randomHex, verifyPassword } from '../lib/crypto';
import { changeDisplayName, readDisplayName } from '../lib/display-name';
import {
  ensurePasswordResetTable,
  hashResetCode,
  normalizeResetCode,
  RESET_CODE_MAX_ATTEMPTS,
} from '../lib/password-reset';
import { clientIp, ipRateLimit, rateLimitAll } from '../lib/rate-limit';
import type { WorkerAppEnv } from '../types';
import { nicknameBlockError, parseDisplayName, sanitizeNickname } from '../../shared/nickname';

export interface RegisterRequestBody {
  username: string;
  password: string;
  displayName?: string;
  deviceLabel?: string;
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

function tooMany(c: Context<WorkerAppEnv>, retry: number) {
  return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
}

function extractSessionTokenFromSetCookie(cookieHeader: string): string {
  const firstPart = cookieHeader.split(';')[0] ?? '';
  const eqIdx = firstPart.indexOf('=');
  if (eqIdx === -1) return '';
  const raw = firstPart.slice(eqIdx + 1).trim();
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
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
  // 90% 读写额度用完预案：仅允许管理员账号尝试登录，非管理员在查询 D1 前直接拒绝（0 D1 读写）。
  const budget = await getD1BudgetState(c.env);
  if (isD1BudgetExhausted(budget)) {
    const rawLower = username.trim().toLowerCase();
    const normLower = sanitizeNickname(username).toLowerCase();
    if (rawLower !== ADMIN_USERNAME && normLower !== ADMIN_USERNAME) {
      return c.json(
        {
          error: '今日云端读写额度已达 90% 保护线，登录暂仅对管理员开放，请稍后再试',
          code: 'd1_budget_exhausted',
          degraded: true,
          d1Budget: budget,
        },
        503,
        { 'Retry-After': '300' }
      );
    }
  }
  const retry = authRateRetry(c.req.raw, 'login', username);
  if (retry) return tooMany(c, retry);
  if (!c.env?.DB) return c.json({ error: '数据库未配置' }, 500);
  const db = drizzle(c.env.DB);

  const findByUsername = (name: string) => db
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

  // 兼容旧账号的原始用户名。只有查无此人时才按注册规则查找，密码只验证一次。
  const normalized = sanitizeNickname(username);
  const user = (await findByUsername(username)) ??
    (normalized !== username ? await findByUsername(normalized) : undefined);

  if (!user) {
    // 查无此人也走一次等量 PBKDF2，避免响应时差泄露用户名是否存在。
    await verifyPassword(password, '0'.repeat(32), '0'.repeat(64));
    return c.json({ error: '用户名或密码错误' }, 401);
  }
  if (!(await verifyPassword(password, user.passwordSalt, user.passwordHash))) {
    return c.json({ error: '用户名或密码错误' }, 401);
  }
  return { db, user: toPublicUser(user) };
}

export const authRoutes = new Hono<WorkerAppEnv>()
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
      const validated: RegisterRequestBody = {
        username: sanitizeNickname(username),
        password,
        displayName: parsed.value,
        deviceLabel: typeof value.deviceLabel === 'string' ? value.deviceLabel : undefined,
      };
      return validated;
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }

      const { username, password, displayName = username, deviceLabel } = c.req.valid('json');
      const retry = authRateRetry(c.req.raw, 'register', username);
      if (retry) return tooMany(c, retry);
      const db = drizzle(c.env.DB);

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
        const issued = await issueDeviceToken(c.env.DB, user.id, deviceLabel);
        await markAdminSessionToken(issued.token, false);
        return c.json({ user, ...issued }, 201);
      }
      const cookieHeader = await createSessionCookie(db, created.id, c.req.raw);
      const token = extractSessionTokenFromSetCookie(cookieHeader);
      if (token) await markAdminSessionToken(token, false);
      c.header('Set-Cookie', cookieHeader);
      return c.json({ user }, 201);
    }
  )
  .post('/login', limitAuthBody, validateLogin, async (c) => {
    const login = await verifyLogin(c, c.req.valid('json'));
    if (login instanceof Response) return login;
    const cookieHeader = await createSessionCookie(login.db, login.user.id, c.req.raw);
    const token = extractSessionTokenFromSetCookie(cookieHeader);
    if (token) await markAdminSessionToken(token, isAdminUser(login.user));
    c.header('Set-Cookie', cookieHeader);
    return c.json({ user: login.user }, 200);
  })
  .post('/device-login', limitAuthBody, validateLogin, async (c) => {
    const input = c.req.valid('json');
    const login = await verifyLogin(c, input);
    if (login instanceof Response) return login;
    const issued = await issueDeviceToken(c.env.DB, login.user.id, input.label);
    await markAdminSessionToken(issued.token, isAdminUser(login.user));
    return c.json({ user: login.user, ...issued }, 200);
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
    if (!await revokeDeviceToken(c.env.DB, user.id, deviceId)) {
      return c.json({ error: '未找到指定设备' }, 404);
    }
    if (isAdminUser(user)) {
      clearAllAdminSessionCache();
    } else if (deviceId === user.deviceTokenId) {
      const token = extractRequestSessionToken(c.req.raw);
      if (token) await clearAdminSessionToken(token);
    }
    return c.json({ ok: true }, 200);
  })
  .get('/devices', requireAuth, async (c) => {
    const user = c.get('authUser');
    await ensureDeviceTokensTable(c.env.DB);
    const devices = await drizzle(c.env.DB).select({
      id: deviceTokens.id, label: deviceTokens.label, createdAt: deviceTokens.createdAt,
      lastSeenAt: deviceTokens.lastSeenAt, expiresAt: deviceTokens.expiresAt,
    }).from(deviceTokens)
      .where(and(eq(deviceTokens.userId, user.id), isNull(deviceTokens.revokedAt),
        gt(deviceTokens.expiresAt, Date.now())));
    return c.json({ devices: devices.map(device => ({ ...device, current: device.id === user.deviceTokenId })) });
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

      const user = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
        })
        .from(users)
        .where(eq(users.username, username))
        .get();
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
      const changes = [
        db.update(passwordResetCodes).set({ usedAt: claimedAt, codeHash: marker })
          .where(usableAt(claimedAt)).returning({ id: passwordResetCodes.id }),
        db.update(users).set({ passwordHash: hashHex, passwordSalt: saltHex })
          .where(and(eq(users.id, user.id), claimedHere)),
        db.delete(sessions).where(and(eq(sessions.userId, user.id), claimedHere)),
        db.update(deviceTokens).set({ revokedAt: claimedAt })
          .where(and(eq(deviceTokens.userId, user.id), isNull(deviceTokens.revokedAt), claimedHere)),
      ] as const;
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
        const [claimed, , , , [device]] = await db.batch([...changes, insert]);
        if (!claimed.length || !device) return invalid();
        const admin = isAdminUser(user);
        if (admin) clearAllAdminSessionCache();
        await markAdminSessionToken(token, admin);
        return c.json({ ok: true, user: toPublicUser(user), token, device }, 200);
      }
      const { values, cookie } = credential;
      const [claimed] = await db.batch([
        ...changes,
        db.insert(sessions).select(db.select({
          token: sql<string>`${values.token}`.as('token'),
          userId: passwordResetCodes.userId,
          expiresAt: sql<number>`${values.expiresAt}`.as('expires_at'),
          createdAt: sql<string>`${values.createdAt}`.as('created_at'),
        }).from(passwordResetCodes).where(mine)),
      ]);
      if (!claimed.length) return invalid();
      const admin = isAdminUser(user);
      if (admin) clearAllAdminSessionCache();
      const rawToken = extractSessionTokenFromSetCookie(cookie);
      if (rawToken) await markAdminSessionToken(rawToken, admin);
      c.header('Set-Cookie', cookie);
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
        if (updated) return c.json(updated, 200);
      }
      // 另一台设备可能刚改过，返回最新昵称和额度，避免前端仍显示可用。
      const status = await readDisplayName(c.env.DB, user.id);
      if (!status.remaining) return c.json({ ...status, error: '今天已改过，明天再来' }, 429);
      return c.json({ error: '新昵称与当前昵称相同' }, 400);
    }
  )
  .post('/logout', async (c) => {
    const rawToken = extractRequestSessionToken(c.req.raw);
    const user = await resolveAuthUser(c.req.raw, c.env);
    if (rawToken) await clearAdminSessionToken(rawToken);
    if (user?.authMethod === 'bearer') {
      await revokeDeviceToken(c.env.DB, user.id, user.deviceTokenId);
    } else {
      if (user) await deleteSession(c.env.DB, user.token);
      c.header('Set-Cookie', buildSessionCookieHeader('', 0, c.req.raw));
    }
    return c.json({ ok: true }, 200);
  })
  .get('/me', async (c) => {
    const budget = await getD1BudgetState(c.env);
    if (isD1BudgetExhausted(budget)) {
      const exhaustedReply = () =>
        c.json(
          {
            error: '今日云端读写额度已达 90% 保护线，已切换本地模式，剩余额度保留给管理员使用',
            code: 'd1_budget_exhausted',
            degraded: true,
            d1Budget: budget,
          },
          503,
          { 'Retry-After': '300' }
        );
      const status = await inspectAdminSessionDuringBudgetCutoff(c.req.raw, c.env);
      if (status === 'non-admin') {
        return exhaustedReply();
      }
      const rawToken = extractRequestSessionToken(c.req.raw);
      if (status === 'admin' && !rawToken) {
        return c.json({ user: null }, 200);
      }
      // 冷 isolate 未命中缓存时允许对格式合法的 64 位十六进制会话做一次只读 D1 校验以恢复管理员识别，并做 IP 限流防探测。
      if (status === 'uncached-candidate') {
        const retry = ipRateLimit(c.req.raw, [['auth-me-cutoff-probe', 15, 60_000]]);
        if (retry) return exhaustedReply();
      }
      let user = null;
      try {
        user = await resolveAuthUser(c.req.raw, c.env, { readOnly: true });
      } catch {
        user = null;
      }
      const admin = isAdminUser(user);
      if (rawToken) await markAdminSessionToken(rawToken, admin);
      if (!admin && status !== 'admin') {
        return exhaustedReply();
      }
      return c.json({ user: user ? toPublicUser(user) : null }, 200);
    }

    const user = await resolveAuthUser(c.req.raw, c.env);
    const rawToken = extractRequestSessionToken(c.req.raw);
    if (rawToken) await markAdminSessionToken(rawToken, isAdminUser(user));
    return c.json({ user: user ? toPublicUser(user) : null }, 200);
  });
