import {
  createSession,
  hashPassword,
  json,
  safeEqual,
  sessionCookieHeader,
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

  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  if (!username || !password) {
    return json({ error: "请输入用户名和密码" }, 400);
  }

  const user = await env.DB.prepare(
    "SELECT id, username, display_name, role, password_hash, password_salt FROM users WHERE username = ?"
  )
    .bind(username)
    .first();

  if (!user) {
    return json({ error: "用户名或密码错误" }, 401);
  }

  const { hashHex } = await hashPassword(password, user.password_salt);
  if (!safeEqual(hashHex, user.password_hash)) {
    return json({ error: "用户名或密码错误" }, 401);
  }

  const sess = await createSession(env.DB, user.id);

  return json(
    {
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        role: user.role || "user",
      },
    },
    200,
    { "set-cookie": sessionCookieHeader(sess.token, sess.maxAge) }
  );
}
