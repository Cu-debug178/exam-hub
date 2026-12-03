const SESSION_COOKIE = "exam_sid";
const SESSION_DAYS = 30;

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHex(byteLen = 32) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

export async function hashPassword(password, saltHex) {
  const salt = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  return {
    saltHex: toHex(salt),
    hashHex: toHex(new Uint8Array(bits)),
  };
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function parseCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

export function sessionCookieHeader(token, maxAgeSeconds) {
  const base = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  if (maxAgeSeconds <= 0) return `${base}; Max-Age=0`;
  return `${base}; Max-Age=${maxAgeSeconds}`;
}

export async function createSession(db, userId) {
  const token = randomHex(32);
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 86400 * 1000;
  await db
    .prepare("INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(token, userId, expiresAt, new Date(now).toISOString())
    .run();
  return { token, maxAge: SESSION_DAYS * 86400 };
}

export async function getAuthUser(request, env) {
  if (!env || !env.DB) return null;
  const token = parseCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = ?`
  )
    .bind(token)
    .first();
  if (!row) return null;
  if (Number(row.expires_at) <= now) {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
    return null;
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role || "user",
    token,
  };
}

export function isAdmin(user) {
  return !!(user && user.role === "admin");
}

export async function requireAdmin(request, env) {
  const user = await getAuthUser(request, env);
  if (!user) return { ok: false, response: json({ error: "请先登录" }, 401) };
  if (!isAdmin(user)) return { ok: false, response: json({ error: "需要管理员权限" }, 403) };
  return { ok: true, user };
}

export function validateUsername(raw) {
  const username = String(raw || "").trim();
  if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(username)) {
    return { ok: false, error: "用户名需为 2–24 位中文、字母、数字、下划线或短横线" };
  }
  return { ok: true, username };
}

export function validatePassword(raw) {
  const password = String(raw || "");
  if (password.length < 4 || password.length > 64) {
    return { ok: false, error: "密码长度需在 4–64 位之间" };
  }
  return { ok: true, password };
}
