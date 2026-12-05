import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { users } from '../db/schema';
import {
  buildSessionCookieHeader,
  createSessionCookie,
  deleteSession,
  getAuthUser,
  toPublicUser,
} from '../lib/auth';
import { hashPassword, verifyPassword } from '../lib/crypto';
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

      const rawDisplayName = typeof value.displayName === 'string' ? value.displayName.trim() : '';
      const displayName = rawDisplayName.slice(0, 24) || undefined;

      const validated: RegisterRequestBody = {
        username,
        password,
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

      const user = await db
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
        .get();

      if (!user || !(await verifyPassword(password, user.passwordSalt, user.passwordHash))) {
        return c.json({ error: '用户名或密码错误' }, 401);
      }
      c.header('Set-Cookie', await createSessionCookie(db, user.id, c.req.raw));
      return c.json({ user: toPublicUser(user) }, 200);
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
