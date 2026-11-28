import { getAuthUser, json } from "../_auth.js";

export async function onRequestGet({ request, env }) {
  const user = await getAuthUser(request, env);
  if (!user) return json({ error: "请先登录" }, 401);

  const rows = await env.DB.prepare(
    "SELECT exam_id, payload, updated_at FROM user_progress WHERE user_id = ?"
  )
    .bind(user.id)
    .all();

  const progress = {};
  for (const row of rows.results || []) {
    try {
      progress[row.exam_id] = {
        payload: JSON.parse(row.payload),
        updatedAt: Number(row.updated_at) || 0,
      };
    } catch {
      // ignore corrupted row
    }
  }

  return json({
    user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role || "user" },
    progress,
  });
}

export async function onRequestPost({ request, env }) {
  const user = await getAuthUser(request, env);
  if (!user) return json({ error: "请先登录" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "请求格式错误" }, 400);
  }

  const entries = [];
  if (body && typeof body.examId === "string" && body.payload && typeof body.payload === "object") {
    entries.push([body.examId.trim(), body.payload]);
  } else if (body && body.batch && typeof body.batch === "object") {
    for (const [k, v] of Object.entries(body.batch)) {
      if (typeof k === "string" && v && typeof v === "object") {
        entries.push([k.trim(), v]);
      }
    }
  }

  if (!entries.length) {
    return json({ error: "缺少同步数据" }, 400);
  }

  const now = Date.now();
  for (const [examId, payload] of entries) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(examId)) continue;
    const serialized = JSON.stringify(payload);
    if (serialized.length > 600000) {
      return json({ error: "单套进度数据过大" }, 413);
    }
    await env.DB.prepare(
      `INSERT INTO user_progress (user_id, exam_id, payload, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, exam_id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at`
    )
      .bind(user.id, examId, serialized, now)
      .run();
  }

  return json({ ok: true, updatedAt: now });
}
