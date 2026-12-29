import { and, eq, getTableColumns, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import migration from '../../../drizzle/migrations/0019_timetable.sql';
import poolMembersMigration from '../../../drizzle/migrations/0020_pool_members.sql';
import { tableInitializer } from '../db/ensure-tables';
import { poolMembers, timetableEvents as events, timetableMeta as meta } from '../db/schema';
import { requireAuth, resolveAuthUser } from '../lib/auth';
import type { WorkerAppEnv } from '../types';

// 号池只定义 id/名称；人数是 pool_members 的真实已选计数，禁止写死。
const pools = [
  { id: '2404', name: '软工2404' },
  { id: '2405', name: '软工2405' },
  { id: '2406', name: '软工2406' },
  { id: '2412', name: '软工2412' },
  { id: '2415', name: '软工2415' },
];
const poolIds = new Set(pools.map(pool => pool.id));
const ensureTimetable = tableInitializer(migration);
const ensurePoolMembers = tableInitializer(poolMembersMigration);

// 真实已选人数：按 pool_id 数 pool_members 行，无人选就是 0，不编造。
async function poolsWithCounts(d1: D1Database) {
  const rows = await drizzle(d1)
    .select({ poolId: poolMembers.poolId, n: sql<number>`count(*)` })
    .from(poolMembers)
    .groupBy(poolMembers.poolId);
  const counts = new Map(rows.map(row => [row.poolId, Number(row.n) || 0]));
  return pools.map(pool => ({ ...pool, members: counts.get(pool.id) ?? 0 }));
}
const { createdById, ...publicFields } = getTableColumns(events);
type EventInput = Omit<typeof events.$inferSelect, 'createdById' | 'updatedBy' | 'updatedAt'>;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function date(value: unknown): value is string {
  if (value === '') return true;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function time(value: unknown): value is string {
  return value === '' || (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value));
}

function parseEvent(input: unknown): EventInput | null {
  if (!isObject(input)) return null;
  const {
    id, title, room = '', weekday, start, end, kind = 'COURSE', pools = [], color = 0, teacher = '',
    weekStart = 1, weekEnd = 18, parity = 'ALL', examDate = '', examStart = '', examEnd = '',
    classes = [], groupId = '',
  } = input;
  if (!text(id, 80) || !/^[A-Za-z0-9_-]+$/.test(id) || !text(title, 100) || !title.trim() ||
      !text(room, 100) || !text(teacher, 100) || !text(groupId, 80) ||
      !integer(weekday, 1, 7) || !integer(start, 1, 12) || !integer(end, start, 12) ||
      !integer(color, 0, 15) || !integer(weekStart, 1, 25) || !integer(weekEnd, weekStart, 25) ||
      !Array.isArray(pools) || pools.length > poolIds.size || !pools.every(pool => poolIds.has(pool)) ||
      !Array.isArray(classes) || classes.length > 20 || !classes.every(name => text(name, 50)) ||
      !date(examDate) || !time(examStart) || !time(examEnd) || (examStart && examEnd && examEnd <= examStart)) return null;
  const type = typeof kind === 'string' && kind.toUpperCase();
  const weeks = typeof parity === 'string' && parity.toUpperCase();
  if ((type !== 'COURSE' && type !== 'EXAM') || (weeks !== 'ALL' && weeks !== 'ODD' && weeks !== 'EVEN')) return null;
  return {
    id, title, room, weekday, start, end, kind: type, pools: [...new Set(pools)], color, teacher,
    weekStart, weekEnd, parity: weeks, examDate, examStart, examEnd, classes, groupId,
  };
}

// 一条 JSON 参数可容纳 50 条记录，避免超出 D1 每条语句的绑定数限制。
// NOT EXISTS 检查整批，与写入同一语句。IS NOT 也能挡住创建者为 NULL 的种子。
const upsert = `
  WITH incoming AS (SELECT value AS item, value ->> '$.id' AS id FROM json_each(?))
  INSERT INTO timetable_events (
    id, title, room, weekday, start_period, end_period, kind, pools_json, color, teacher,
    week_start, week_end, parity, exam_date, exam_start, exam_end, classes_json, group_id,
    created_by_id, updated_by, updated_at
  )
  SELECT id, item ->> '$.title', item ->> '$.room', item ->> '$.weekday', item ->> '$.start',
         item ->> '$.end', item ->> '$.kind', item ->> '$.pools', item ->> '$.color', item ->> '$.teacher',
         item ->> '$.weekStart', item ->> '$.weekEnd', item ->> '$.parity', item ->> '$.examDate',
         item ->> '$.examStart', item ->> '$.examEnd', item ->> '$.classes', item ->> '$.groupId', ?, ?, ?
  FROM incoming
  WHERE ? OR NOT EXISTS (
    SELECT 1 FROM timetable_events WHERE id IN (SELECT id FROM incoming) AND created_by_id IS NOT ?
  )
  ON CONFLICT(id) DO UPDATE SET
    title = excluded.title, room = excluded.room, weekday = excluded.weekday,
    start_period = excluded.start_period, end_period = excluded.end_period, kind = excluded.kind,
    pools_json = excluded.pools_json, color = excluded.color, teacher = excluded.teacher,
    week_start = excluded.week_start, week_end = excluded.week_end, parity = excluded.parity,
    exam_date = excluded.exam_date, exam_start = excluded.exam_start, exam_end = excluded.exam_end,
    classes_json = excluded.classes_json, group_id = excluded.group_id,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at
  RETURNING id`;

export const timetableRoutes = new Hono<WorkerAppEnv>()
  .get('/pools', async c => {
    const d1 = c.env.DB;
    await ensurePoolMembers(d1);
    // 登录用户顺带拿到自己已选的班级，换设备可恢复「我的班级」。
    const user = await resolveAuthUser(c.req.raw, c.env, { readOnly: true }).catch(() => null);
    const mine = user
      ? await drizzle(d1).select({ poolId: poolMembers.poolId }).from(poolMembers)
          .where(eq(poolMembers.userId, user.id)).get()
      : undefined;
    return c.json({ pools: await poolsWithCounts(d1), myPoolId: mine?.poolId ?? null });
  })
  // 选「我的班级」上报：一人一行覆盖写，人数随即真实变化。未登录 401（本机选择登录后补报）。
  .post('/pools/my', requireAuth, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    const poolId = isObject(body) ? body.poolId : null;
    if (typeof poolId !== 'string' || !poolIds.has(poolId)) {
      return c.json({ error: '班级无效' }, 400);
    }
    const d1 = c.env.DB;
    await ensurePoolMembers(d1);
    const user = c.get('authUser');
    await drizzle(d1).insert(poolMembers)
      .values({ userId: user.id, poolId, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: poolMembers.userId,
        set: { poolId, updatedAt: Date.now() },
      });
    return c.json({ ok: true, myPoolId: poolId, pools: await poolsWithCounts(d1) });
  })
  .get('/events', async c => {
    const d1 = c.env.DB;
    await ensureTimetable(d1);
    const user = await resolveAuthUser(c.req.raw, c.env, { readOnly: true }).catch(() => null);
    const query = c.req.query('pools');
    const selected = query === undefined ? undefined : [...new Set(query.slice(0, 512).split(',').map(id => id.trim()).filter(id => poolIds.has(id)))];
    // 无参数包含所有公共事件，空参数只查本人。私有记录在 SQL 中隔离，包括管理员请求。
    const poolCount = sql`json_array_length(${events.pools})`;
    const shared = selected === undefined ? sql`${poolCount} > 0` : sql`EXISTS (
      SELECT 1 FROM json_each(${events.pools}) WHERE value IN (SELECT value FROM json_each(${JSON.stringify(selected)}))
    )`;
    const personal = user ? and(eq(poolCount, 0), eq(createdById, user.id)) : undefined;
    const db = drizzle(d1);
    const [rows, [week]] = await db.batch([
      db.select(publicFields).from(events).where(or(shared, personal))
        .orderBy(events.weekday, events.start, events.id).limit(2000),
      db.select({ value: meta.value }).from(meta).where(eq(meta.key, 'current_week')),
    ]);
    return c.json({ events: rows, currentWeek: week?.value ?? 18 });
  })
  .post('/events', requireAuth, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    const batch = isObject(body) && 'events' in body ? body.events : [body];
    if (!Array.isArray(batch) || !integer(batch.length, 1, 50)) {
      return c.json({ error: '每次需提交 1–50 条事件' }, 400);
    }
    const items: EventInput[] = [];
    const ids = new Set<string>();
    for (const value of batch) {
      const item = parseEvent(value);
      if (!item || ids.has(item.id)) return c.json({ error: '事件字段无效或 ID 重复' }, 400);
      ids.add(item.id);
      items.push(item);
    }
    const user = c.get('authUser');
    const d1 = c.env.DB;
    await ensureTimetable(d1);
    const updatedAt = Date.now();
    const result = await d1.prepare(upsert).bind(
      JSON.stringify(items), user.id, user.username, updatedAt, Number(user.role === 'admin'), user.id,
    ).all();
    if (!result.results.length) return c.json({ error: '无权修改该事件' }, 403);
    return c.json({ ok: true, events: items.map(item => ({ ...item, updatedBy: user.username, updatedAt })) });
  })
  .delete('/events/:id', requireAuth, async c => {
    const user = c.get('authUser');
    await ensureTimetable(c.env.DB);
    const db = drizzle(c.env.DB);
    const target = eq(events.id, c.req.param('id'));
    const owner = user.role === 'admin' ? undefined : eq(createdById, user.id);
    const deleted = await db.delete(events).where(and(target, owner)).returning({ id: events.id }).get();
    if (deleted) return c.json({ ok: true });
    const exists = await db.select({ id: events.id }).from(events).where(target).get();
    return exists ? c.json({ error: '无权删除该事件' }, 403) : c.json({ error: '事件不存在' }, 404);
  })
  .post('/current-week', requireAuth, async c => {
    if (c.get('authUser').role !== 'admin') return c.json({ error: '需要管理员权限' }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isObject(body) || !integer(body.week, 1, 25)) return c.json({ error: '周次应为 1–25 的整数' }, 400);
    await ensureTimetable(c.env.DB);
    await drizzle(c.env.DB).insert(meta).values({ key: 'current_week', value: body.week })
      .onConflictDoUpdate({ target: meta.key, set: { value: body.week } });
    return c.json({ ok: true, currentWeek: body.week });
  });
