import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { FEEDBACK_LIMITS, type FeedbackStatus } from '../../shared/types';
import { feedback } from '../db/schema';
import { todayUtc8 } from '../lib/ai-quota';
import { requireAuth } from '../lib/auth';
import { isFeatureEnabled } from '../lib/feature-flags';
import { ensureFeedbackTable, isFeedbackStatus, parseFeedback } from '../lib/feedback';
import {
  FEEDBACK_NOTIFY_HOURLY_LIMIT, notifyNewFeedback, readNotifyState, refreshNotifyState,
} from '../lib/feedback-notify';
import { isFeedbackType, reviewFeedback } from '../lib/feedback-review';
import { rateLimitAll } from '../lib/rate-limit';
import { isPlainObject } from '../sync/validation';
import type { WorkerAppEnv } from '../types';

const requireFeedback = createMiddleware<WorkerAppEnv>(async (c, next) => {
  if (!(await isFeatureEnabled(c.env, 'feedback_enabled'))) {
    return c.json({ error: '反馈功能已关闭' }, 403);
  }
  await ensureFeedbackTable(c.env.DB);
  await next();
});
// 管理员处理面不吃 feedback_enabled：关开关的意图是停收新反馈（如被刷时），
// 不能连存量反馈的查看/回复一起锁死。用户提交与「我的反馈」仍由上面守卫。
const ensureFeedbackOnly = createMiddleware<WorkerAppEnv>(async (c, next) => {
  await ensureFeedbackTable(c.env.DB);
  await next();
});
const limitBody = bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.json({ error: '反馈内容过长' }, 413) });
const dailyLimitError = { error: '今天已提交 10 条反馈，请明天再试' };
const pageSize = 20;
function offset(page = '1') {
  const n = Number(page);
  return Number.isSafeInteger(n) && n > 0 && n <= 100000 ? (n - 1) * pageSize : null;
}

function dailyCount(userId: number) {
  const start = Date.parse(todayUtc8() + 'T00:00:00+08:00');
  return sql<number>`(SELECT count(*) FROM feedback WHERE user_id = ${userId} AND created_at >= ${start})`;
}

const userFields = {
  id: feedback.id, type: feedback.type, title: feedback.title, content: feedback.content,
  status: feedback.status, reply: feedback.reply, followUp: feedback.followUp,
  createdAt: feedback.createdAt, updatedAt: feedback.updatedAt,
};

export const feedbackRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth, requireFeedback)
  .post('/', limitBody, async (c) => {
    const user = c.get('authUser');
    // 追问（needsFollowUp）不落库、不占每日 10 条额度，此前可无限提交：
    // 每次都打 D1 计数且消耗一次 AI ask 配额做分诊。正常提交+补充远低于此限。
    const retry = rateLimitAll([[`feedback-post:${user.id}`, 20, 60_000]]);
    if (retry) return c.json({ error: '提交过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    const parsed = parseFeedback(await c.req.json().catch(() => null));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const input = parsed.value;
    const db = drizzle(c.env.DB);
    // 预检只为避免超限后仍消耗 AI 额度。真正的限额校验和写入必须是同一条 SQL。
    const used = await db.get<{ count: number }>(sql`SELECT ${dailyCount(user.id)} AS count`);
    if (used.count >= FEEDBACK_LIMITS.daily) return c.json(dailyLimitError, 429);
    const { type, aiType, questions } = await reviewFeedback(c.env, user.id, input);
    if (questions.length && input.supplement === undefined) {
      return c.json({ needsFollowUp: true, questions });
    }
    const context = { ...input.context, ua: (c.req.header('User-Agent') ?? '').slice(0, 512) };
    const followUp = input.supplement === undefined ? null : JSON.stringify({ questions, supplement: input.supplement });
    // 同一题同标题只聚合计数。各自的原文和回复始终分开，避免串到其他同学的反馈里。
    const titleKey = input.title.toLowerCase().replace(/[\s\p{P}]+/gu, '') || input.title;
    const matchKey = JSON.stringify([type, context.bankId, context.questionId, titleKey]);
    const now = Date.now();
    const created = await db.get<{ id: number }>(sql`
      INSERT INTO feedback (user_id, nickname, type, title, content, context_json, ai_type,
                            follow_up_json, match_key, created_at, updated_at)
      SELECT ${user.id}, ${user.displayName}, ${type}, ${input.title}, ${input.content}, ${JSON.stringify(context)},
             ${aiType}, ${followUp}, ${matchKey}, ${now}, ${now}
      WHERE ${dailyCount(user.id)} < ${FEEDBACK_LIMITS.daily}
        AND NOT EXISTS (SELECT 1 FROM feature_flags WHERE key = 'feedback_enabled' AND enabled = 0)
      RETURNING id`);
    if (!created) {
      if (!(await isFeatureEnabled(c.env, 'feedback_enabled'))) return c.json({ error: '反馈功能已关闭' }, 403);
      return c.json(dailyLimitError, 429);
    }
    // 即时通知阿澈处理：异步执行，通知失败只记日志，绝不影响提交结果。
    c.executionCtx.waitUntil(notifyNewFeedback(c.env, {
      id: created.id, userId: user.id, nickname: user.displayName,
      type, aiType, title: input.title, content: input.content,
    }));
    return c.json({ needsFollowUp: false, id: created.id }, 201);
  })
  .get('/updates', async (c) => {
    // 设置页只拉处理时间，打开「我的反馈」后才取正文。新提交不算未读回复。
    const row = await drizzle(c.env.DB).select({ latest: sql<number | null>`max(updated_at)` })
      .from(feedback).where(and(eq(feedback.userId, c.get('authUser').id), sql`updated_at > created_at`)).get();
    return c.json({ latest: row?.latest ?? 0 });
  })
  .get('/mine', async (c) => {
    const start = offset(c.req.query('page'));
    if (start === null) return c.json({ error: '页码无效' }, 400);
    const rows = await drizzle(c.env.DB).select(userFields).from(feedback)
      .where(eq(feedback.userId, c.get('authUser').id))
      .orderBy(desc(feedback.updatedAt), desc(feedback.id)).limit(pageSize + 1).offset(start);
    return c.json({ items: rows.slice(0, pageSize), hasMore: rows.length > pageSize });
  });

// 仅挂在 protectedAdminRoutes 下，先统一验证管理员；不受 feedback_enabled 限制（见 ensureFeedbackOnly）。
const adminSummary = {
  id: feedback.id, title: feedback.title, type: feedback.type, status: feedback.status,
  nickname: feedback.nickname, createdAt: feedback.createdAt,
  similarCount: sql<number>`(SELECT count(*) FROM feedback AS f WHERE f.match_key = feedback.match_key)`,
};

export const adminFeedbackRoutes = new Hono<WorkerAppEnv>()
  .use('*', ensureFeedbackOnly)
  .get('/', async (c) => {
    const { type, status, page } = c.req.query();
    const start = offset(page);
    if (start === null || (type !== undefined && !isFeedbackType(type)) || (status !== undefined && !isFeedbackStatus(status))) {
      return c.json({ error: '筛选条件或页码无效' }, 400);
    }
    const rows = await drizzle(c.env.DB).select(adminSummary).from(feedback)
      .where(and(type ? eq(feedback.type, type) : undefined, status ? eq(feedback.status, status) : undefined))
      .orderBy(desc(feedback.id)).limit(pageSize + 1).offset(start);
    return c.json({ items: rows.slice(0, pageSize), hasMore: rows.length > pageSize });
  })
  .get('/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: '反馈编号无效' }, 400);
    const item = await drizzle(c.env.DB).select({
      ...adminSummary, ...userFields, userId: feedback.userId, context: feedback.context, aiType: feedback.aiType,
    }).from(feedback).where(eq(feedback.id, id)).get();
    if (!item) return c.json({ error: '反馈不存在' }, 404);
    return c.json({ item });
  })
  .put('/:id', limitBody, async (c) => {
    const id = Number(c.req.param('id'));
    const body = await c.req.json().catch(() => null);
    if (!Number.isSafeInteger(id) || id < 1 || !isPlainObject(body) || (body.status === undefined && body.reply === undefined)) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const changes: { status?: FeedbackStatus; reply?: string } = {};
    if (body.status !== undefined) {
      if (!isFeedbackStatus(body.status)) return c.json({ error: '反馈状态无效' }, 400);
      changes.status = body.status;
    }
    if (body.reply !== undefined) {
      if (typeof body.reply !== 'string' || body.reply.length > FEEDBACK_LIMITS.reply) {
        return c.json({ error: '回复最多 2000 字' }, 400);
      }
      changes.reply = body.reply.trim();
    }
    const db = drizzle(c.env.DB);
    const current = await db.select(userFields).from(feedback).where(eq(feedback.id, id)).get();
    if (!current) return c.json({ error: '反馈不存在' }, 404);
    // 无实际变化不写库：否则 updated_at 被 bump，同学端「有新回复」未读判定
    // （updated_at > created_at）会被一次无变化保存误触发。
    const statusChanged = changes.status !== undefined && changes.status !== current.status;
    const replyChanged = changes.reply !== undefined && changes.reply !== (current.reply ?? '');
    if (!statusChanged && !replyChanged) return c.json({ item: current });
    const row = await db.update(feedback).set({ ...changes, updatedAt: Date.now() })
      .where(eq(feedback.id, id)).returning(userFields).get();
    if (!row) return c.json({ error: '反馈不存在' }, 404);
    return c.json({ item: row });
  });

// bearer 校验走常量时间比较：两边先 SHA-256 再逐字节异或累加，
// 避免普通字符串比较按首个不同字节提前返回、泄漏前缀匹配长度。
async function bearerMatches(header: string | undefined, token: string): Promise<boolean> {
  if (!header) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(header)),
    crypto.subtle.digest('SHA-256', enc.encode(`Bearer ${token}`)),
  ]);
  const av = new Uint8Array(a);
  const bv = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < av.length; i++) diff |= av[i] ^ bv[i];
  return diff === 0;
}

// 阿澈侧每分钟轮询的新反馈唤醒接口（与邮件并行的即时通道）。
// 只回计数与熔断状态、不回反馈内容；用 Worker secret 做 bearer 校验，未配置时一律拒绝。
export const feedbackNotifyRoutes = new Hono<WorkerAppEnv>().get('/state', async (c) => {
  const token = c.env.FEEDBACK_NOTIFY_TOKEN;
  if (!token || !(await bearerMatches(c.req.header('Authorization'), token))) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  await ensureFeedbackTable(c.env.DB);
  const now = Date.now();
  const [row, snapshot] = await Promise.all([
    drizzle(c.env.DB).get<{ latestId: number | null; pending: number; lastHour: number }>(sql`
      SELECT (SELECT max(id) FROM feedback) AS latestId,
             (SELECT count(*) FROM feedback WHERE status = 'pending') AS pending,
             (SELECT count(*) FROM feedback WHERE created_at >= ${now - 60 * 60 * 1000}) AS lastHour`),
    readNotifyState(c.env),
  ]);
  const state = await refreshNotifyState(c.env, snapshot, now, row.lastHour);
  return c.json({
    latestId: row.latestId ?? 0,
    pendingCount: row.pending,
    lastHourCount: row.lastHour,
    hourlyLimit: FEEDBACK_NOTIFY_HOURLY_LIMIT,
    muted: state.mutedUntil > now,
    mutedUntil: state.mutedUntil,
    lastMutedAt: state.lastMutedAt,
    serverTime: now,
  });
});
