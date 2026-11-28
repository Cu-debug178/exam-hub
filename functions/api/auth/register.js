import {
  createSession,
  hashPassword,
  json,
  sessionCookieHeader,
  validatePassword,
  validateUsername,
} from "../../_auth.js";

export async function onRequestPost({ request, env }) {
  if (!env || !env.DB) {
    return json({ error: "数据库未配置" }, 500);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "请求格式错误" }, 400);
  }

  const u = validateUsername(body.username);
  if (!u.ok) return json({ error: u.error }, 400);

  const p = validatePassword(body.password);
  if (!p.ok) return json({ error: p.error }, 400);

  const displayName = String(body.displayName || "").trim().slice(0, 24) || u.username;

  const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ?")
    .bind(u.username)
    .first();
  if (existing) {
    return json({ error: "该用户名已被注册，请换一个或直接登录" }, 409);
  }

  const { saltHex, hashHex } = await hashPassword(p.password);
  const nowIso = new Date().toISOString();
  const inserted = await env.DB.prepare(
    "INSERT INTO users (username, display_name, role, password_hash, password_salt, created_at) VALUES (?, ?, 'user', ?, ?, ?)"
  )
    .bind(u.username, displayName, hashHex, saltHex, nowIso)
    .run();

  const userId = inserted.meta?.last_row_id;
  const sess = await createSession(env.DB, userId);

  return json(
    {
      user: { id: userId, username: u.username, displayName, role: "user" },
    },
    201,
    { "set-cookie": sessionCookieHeader(sess.token, sess.maxAge) }
  );
}
