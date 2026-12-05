import { gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { questionStates, sessions, users } from '../db/schema';
import { requireAdminRole, requireAuth, toPublicUser } from '../lib/auth';
import type { WorkerAppEnv } from '../types';

interface AdminUserSummaryRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  created_at: string;
  synced_exams: number | null;
  question_states: number | null;
  last_sync_at: number | null;
}

export const adminRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth, requireAdminRole)
  .get('/overview', async (c) => {
    const admin = c.get('authUser');
    const db = drizzle(c.env.DB);
    const now = Date.now();

    const [totalUsersRes, activeSessionsRes, totalQuestionStatesRes] = await db.batch([
      db.select({ count: sql<number>`count(*)` }).from(users),
      db
        .select({ count: sql<number>`count(*)` })
        .from(sessions)
        .where(gt(sessions.expiresAt, now)),
      db.select({ count: sql<number>`count(*)` }).from(questionStates),
    ]);

    // Legacy user_progress count is best-effort so admin overview never breaks if the old table is absent.
    let totalProgressRows = 0;
    try {
      const legacyCount = await c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM user_progress WHERE exam_id NOT LIKE '\\_eh\\_%' ESCAPE '\\'"
      ).first<{ cnt: number }>();
      totalProgressRows = Number(legacyCount?.cnt || 0);
    } catch {
      totalProgressRows = 0;
    }

    const userRows = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
              COUNT(DISTINCT qs.exam_id) AS synced_exams,
              COUNT(qs.qid) AS question_states,
              MAX(
                COALESCE(MAX(qs.updated_at), 0),
                COALESCE(MAX(us.updated_at), 0)
              ) AS last_sync_at
       FROM users u
       LEFT JOIN question_states qs ON qs.user_id = u.id
       LEFT JOIN user_settings us ON us.user_id = u.id
       GROUP BY u.id
       ORDER BY u.id ASC
       LIMIT 100`
    ).all<AdminUserSummaryRow>();

    return c.json(
      {
        admin: toPublicUser(admin),
        stats: {
          totalUsers: Number(totalUsersRes[0]?.count || 0),
          totalProgressRows,
          totalQuestionStates: Number(totalQuestionStatesRes[0]?.count || 0),
          activeSessions: Number(activeSessionsRes[0]?.count || 0),
        },
        users: (userRows.results || []).map((row: AdminUserSummaryRow) => {
          const lastSyncAt = Number(row.last_sync_at || 0);
          return {
            id: row.id,
            username: row.username,
            displayName: row.display_name,
            role: row.role || 'user',
            createdAt: row.created_at,
            syncedExams: Number(row.synced_exams || 0),
            questionStates: Number(row.question_states || 0),
            lastSyncAt: lastSyncAt > 0 ? lastSyncAt : null,
          };
        }),
      },
      200
    );
  });
