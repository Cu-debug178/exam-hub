import { json, requireAdmin } from "../../_auth.js";

export async function onRequestGet({ request, env }) {
  const auth = await requireAdmin(request, env);
  if (!auth.ok) return auth.response;

  const now = Date.now();
  const countsRow = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM users) AS total_users,
       (SELECT COUNT(*) FROM user_progress WHERE exam_id NOT LIKE '_eh_%') AS total_progress_rows,
       (SELECT COUNT(*) FROM sessions WHERE expires_at > ?) AS active_sessions`
  )
    .bind(now)
    .first();

  const usersRes = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
            COUNT(CASE WHEN p.exam_id NOT LIKE '_eh_%' THEN 1 END) AS synced_exams,
            MAX(p.updated_at) AS last_sync_at
     FROM users u
     LEFT JOIN user_progress p ON p.user_id = u.id
     GROUP BY u.id
     ORDER BY u.id ASC
     LIMIT 100`
  ).all();

  return json({
    admin: {
      id: auth.user.id,
      username: auth.user.username,
      displayName: auth.user.displayName,
      role: auth.user.role,
    },
    stats: {
      totalUsers: Number(countsRow?.total_users || 0),
      totalProgressRows: Number(countsRow?.total_progress_rows || 0),
      activeSessions: Number(countsRow?.active_sessions || 0),
    },
    users: (usersRes.results || []).map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role || "user",
      createdAt: r.created_at,
      syncedExams: Number(r.synced_exams || 0),
      lastSyncAt: r.last_sync_at ? Number(r.last_sync_at) : null,
    })),
  });
}
