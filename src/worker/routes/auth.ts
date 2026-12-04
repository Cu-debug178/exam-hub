import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { users } from '../db/schema';
import {
  buildSessionCookieHeader,
  createSession,
  deleteSession,
  getAuthUser,
  hashPassword,
  toPublicUser,
  validatePassword,
  validateUsername,
  verifyPasswordHash,
} from '../lib/auth';
import type { WorkerAppEnv } from '../types';

export interface RegisterRequestBody {
  username: string;
  password: string;
  displayName?: string;
}

export interface LoginRequestBody {
  username: string;
  password: string;
}

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message);
}

export const authRoutes = new Hono<WorkerAppEnv>()
  .post(
    '/register',
    validator('json', (value: RegisterRequestBody, c) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return c.json({ error: '请求格式错误' }, 400);
      }

      const usernameCheck = validateUsername(value.username);
      if (!usernameCheck.ok) {
        return c.json({ error: usernameCheck.error }, 400);
      }

      const passwordCheck = validatePassword(value.password);
      if (!passwordCheck.ok) {
        return c.json({ error: passwordCheck.error }, 400);
      }

      const rawDisplayName = typeof value.displayName === 'string' ? value.displayName.trim() : '';
      const displayName = rawDisplayName.slice(0, 24) || undefined;

      const validated: RegisterRequestBody = {
        username: usernameCheck.username,
        password: passwordCheck.password,
        ...(displayName !== undefined ? { displayName } : {}),
      };
      return validated;
    }),
    async (c) => {
      if (!c.env?.DB) {
        return c.json({ error: '数据库未配置' }, 500);
      }

      const { username, password, displayName: rawDisplayName } = c.req.valid('json');
      const displayName = rawDisplayName || username;
      const db = drizzle(c.env.DB);

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, username))
        .limit(1);

      if (existing.length > 0) {
        return c.json({ error: '该用户名已被注册，请换一个或直接登录' }, 409);
      }

      const { saltHex, hashHex } = await hashPassword(password);
      const nowIso = new Date().toISOString();

      let userId: number;
      try {
        const inserted = await db
          .insert(users)
          .values({
            username,
            displayName,
            role: 'user',
            passwordHash: hashHex,
            passwordSalt: saltHex,
            createdAt: nowIso,
          })
          .returning({ id: users.id });

        const created = inserted[0];
        if (!created) {
          return c.json({ error: '注册失败，请重试' }, 500);
        }
        userId = created.id;
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return c.json({ error: '该用户名已被注册，请换一个或直接登录' }, 409);
        }
        throw err;
      }

      const session = await createSession(c.env.DB, userId);
      c.header('Set-Cookie', buildSessionCookieHeader(session.token, session.maxAge, c.req.raw));

      return c.json(
        {
          user: toPublicUser({
            id: userId,
            username,
            displayName,
            role: 'user',
          }),
        },
        201
      );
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

      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          passwordHash: users.passwordHash,
          passwordSalt: users.passwordSalt,
        })
        .from(users)
        .where(eq(users.username, username))
        .limit(1);

      const user = rows[0];
      if (!user) {
        return c.json({ error: '用户名或密码错误' }, 401);
      }

      let matched = false;
      try {
        const { hashHex } = await hashPassword(password, user.passwordSalt);
        matched = await verifyPasswordHash(hashHex, user.passwordHash);
      } catch {
        matched = false;
      }

      if (!matched) {
        return c.json({ error: '用户名或密码错误' }, 401);
      }

      const session = await createSession(c.env.DB, user.id);
      c.header('Set-Cookie', buildSessionCookieHeader(session.token, session.maxAge, c.req.raw));

      return c.json(
        {
          user: toPublicUser({
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role || 'user',
          }),
        },
        200
      );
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
    if (!user) {
      return c.json({ user: null }, 200);
    }
    return c.json({ user: toPublicUser(user) }, 200);
  });
