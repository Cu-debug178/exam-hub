import { and, eq, exists, gt, isNull, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { passwordResetCodes, sessions, users } from '../db/schema';
import {
  buildSessionCookieHeader,
  createSessionCookie,
  deleteSession,
  getAuthUser,
  prepareSession,
  requireAuth,
  toPublicUser,
} from '../lib/auth';
import { hashPassword, randomHex, verifyPassword } from '../lib/crypto';
import { changeDisplayName, readDisplayName } from '../lib/display-name';
import {
  ensurePasswordResetTable,
  hashResetCode,
  normalizeResetCode,
  RESET_CODE_MAX_ATTEMPTS,
} from '../lib/password-reset';
import type { WorkerAppEnv } from '../types';
import { nicknameBlockError, parseDisplayName, sanitizeNickname } from '../../shared/nickname';

export interface RegisterRequestBody {
  username: string;
  password: string;
  displayName?: string;
}

export interface ResetPasswordRequestBody {
  username: string;
  code: string;
  newPassword: string;
}

export interface LoginRequestBody {
  username: string;
  password: string;
}

const usernameConflict = '该用户名已被注册，请换一个或直接登录';

export const authRoutes = new Hono<WorkerAppEnv>()
  .post(
    '/register',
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
      };
      return validated;
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }

      const { username, password, displayName = username } = c.req.valid('json');
      const db = drizzle(c.env.DB);

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, username))
        .get();

      if (existing) {
        return c.json({ error: usernameConflict }, 409);
      }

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
      c.header('Set-Cookie', await createSessionCookie(db, created.id, c.req.raw));
      return c.json({ user: toPublicUser({ id: created.id, username, displayName, role: 'user' }) }, 201);
    }
  )
  .post(
    '/login',
    validator('json', (value: LoginRequestBody, c) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return c.json({ error: '请求格式错误' }, 400);
      }

      const username = typeof value.username === 'string' ? value.username.trim() : '';
      const password = typeof value.password === 'string' ? value.password : '';
      if (!username || !password) {
        return c.json({ error: '请输入用户名和密码' }, 400);
      }

      return { username, password };
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }

      const { username, password } = c.req.valid('json');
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

      if (!user || !(await verifyPassword(password, user.passwordSalt, user.passwordHash))) {
        return c.json({ error: '用户名或密码错误' }, 401);
      }
      c.header('Set-Cookie', await createSessionCookie(db, user.id, c.req.raw));
      return c.json({ user: toPublicUser(user) }, 200);
    }
  )
  .post(
    '/reset-password',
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
      return { username, code, newPassword };
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }
      const { username, code, newPassword } = c.req.valid('json');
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

      const { saltHex, hashHex } = await hashPassword(newPassword);
      const { values, cookie } = prepareSession(user.id, c.req.raw);
      // 已消费的摘要不再参与验证，原位换成本次操作标记。不能只比 used_at，同毫秒也可能并发。
      const marker = 'used:' + randomHex(16);
      const claimedAt = Date.now();
      const mine = and(
        eq(passwordResetCodes.id, active.id), eq(passwordResetCodes.userId, user.id),
        eq(passwordResetCodes.usedAt, claimedAt), eq(passwordResetCodes.codeHash, marker)
      );
      const claimedHere = exists(db.select({ id: passwordResetCodes.id }).from(passwordResetCodes).where(mine));
      const [claimed] = await db.batch([
        db.update(passwordResetCodes).set({ usedAt: claimedAt, codeHash: marker })
          .where(usableAt(claimedAt)).returning({ id: passwordResetCodes.id }),
        db.update(users).set({ passwordHash: hashHex, passwordSalt: saltHex })
          .where(and(eq(users.id, user.id), claimedHere)),
        db.delete(sessions).where(and(eq(sessions.userId, user.id), claimedHere)),
        db.insert(sessions).select(db.select({
          token: sql<string>`${values.token}`.as('token'),
          userId: passwordResetCodes.userId,
          expiresAt: sql<number>`${values.expiresAt}`.as('expires_at'),
          createdAt: sql<string>`${values.createdAt}`.as('created_at'),
        }).from(passwordResetCodes).where(mine)),
      ]);
      if (!claimed.length) return invalid();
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
    validator('json', (body: { displayName: string }, c) => {
      const parsed = parseDisplayName(body?.displayName);
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      return { displayName: parsed.value };
    }),
    async (c) => {
      const user = c.get('authUser');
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
    const user = await getAuthUser(c.req.raw, c.env);
    if (user && c.env?.DB) {
      await deleteSession(c.env.DB, user.token);
    }
    c.header('Set-Cookie', buildSessionCookieHeader('', 0, c.req.raw));
    return c.json({ ok: true }, 200);
  })
  .get('/me', async (c) => {
    const user = await getAuthUser(c.req.raw, c.env);
    return c.json({ user: user ? toPublicUser(user) : null }, 200);
  });
