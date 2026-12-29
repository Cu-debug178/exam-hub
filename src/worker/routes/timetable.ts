import { and, eq, getTableColumns, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import migration from '../../../drizzle/migrations/0019_timetable.sql';
import poolMembersMigration from '../../../drizzle/migrations/0020_pool_members.sql';
import tombstoneMigration from '../../../drizzle/migrations/0021_timetable_tombstones.sql';
import { tableInitializer } from '../db/ensure-tables';
import { poolMembers, timetableEvents as events, timetableMeta as meta } from '../db/schema';
import { isAdminUser, requireAuth, resolveAuthUser } from '../lib/auth';
import { ipRateLimit, rateLimitAll } from '../lib/rate-limit';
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
const ensureTimetable = tableInitializer(migration + '\n' + tombstoneMigration);
// 共创配额：普通用户可发共享事件（班级共创），但每人共享/总量有上限，
// 防假通知刷屏与 D1 写额度被单账号打爆。管理员不受配额限制。
const MAX_SHARED_EVENTS_PER_USER = 100;
const MAX_EVENTS_PER_USER = 300;
const limitEventsBody = bodyLimit({
  maxSize: 512 * 1024,
  onError: (c) => c.json({ error: '课表请求过大' }, 413),
});
const limitSmallBody = bodyLimit({
  maxSize: 4 * 1024,
  onError: (c) => c.json({ error: '请求过大' }, 413),
});

// 管理员判定与全站一致：role=admin 且指定用户名，且只认 cookie
// （设备令牌不能行使管理员权，与 requireAdminRole 同口径）。
function isTimetableAdmin(user: { id: number; displayName: string; role: string; username: string; authMethod: string }): boolean {
  return user.authMethod !== 'bearer' && isAdminUser(user);
}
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
// 权限/墓碑检查整批与写入同一语句：任一条无权，整批不落（混合批次回滚）。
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
  WHERE NOT EXISTS (
    SELECT 1 FROM incoming i
    LEFT JOIN timetable_events e ON e.id = i.id
    LEFT JOIN timetable_tombstones t ON t.id = i.id
    WHERE NOT (
      -- 已有事件：本人可改；管理员只能改共享/种子，私人事件对管理员也隔离。
      (e.id IS NOT NULL AND (e.created_by_id IS ? OR (? = 1 AND (json_array_length(e.pools_json) > 0 OR e.created_by_id IS NULL))))
      -- 新事件：墓碑 id 只有删除者本人或管理员可重建，防删后复活夺权。
      OR (e.id IS NULL AND (t.id IS NULL OR t.deleted_by_id IS ? OR ? = 1))
    )
  )
  -- 配额守卫与写入同一语句：路由层的预检是读后写，两批并发可同时过检
  -- 再一起落库超限。总量 = 现有 + 新建；共享 = 现有共享 + 本批共享
  -- - 本批覆盖掉的旧共享（私人转共享 +1、共享转私人 -1、共享改共享 0）。
  AND (? = 1 OR (
    (SELECT COUNT(*) FROM timetable_events WHERE created_by_id = ?)
    + (SELECT COUNT(*) FROM incoming i
       WHERE NOT EXISTS (SELECT 1 FROM timetable_events e WHERE e.id = i.id))
    <= ${MAX_EVENTS_PER_USER}
    AND
    (SELECT COUNT(*) FROM timetable_events
     WHERE created_by_id = ? AND json_array_length(pools_json) > 0)
    + (SELECT COUNT(*) FROM incoming i WHERE json_array_length(i.item -> '$.pools') > 0)
    - (SELECT COUNT(*) FROM incoming i
       JOIN timetable_events e ON e.id = i.id
       WHERE e.created_by_id = ? AND json_array_length(e.pools_json) > 0)
    <= ${MAX_SHARED_EVENTS_PER_USER}
  ))
  ON CONFLICT(id) DO UPDATE SET
    title = excluded.title, room = excluded.room, weekday = excluded.weekday,
    start_period = excluded.start_period, end_period = excluded.end_period, kind = excluded.kind,
    pools_json = excluded.pools_json, color = excluded.color, teacher = excluded.teacher,
    week_start = excluded.week_start, week_end = excluded.week_end, parity = excluded.parity,
    exam_date = excluded.exam_date, exam_start = excluded.exam_start, exam_end = excluded.exam_end,
    classes_json = excluded.classes_json, group_id = excluded.group_id,
    -- 管理员订正他人共享事件即接管所有权，原作者不能用旧副本反改订正；
    -- 种子（created_by_id 为 NULL）保持官方身份不变。
    created_by_id = CASE
      WHEN ? = 1 AND timetable_events.created_by_id IS NOT NULL
        AND timetable_events.created_by_id <> excluded.created_by_id
        AND json_array_length(timetable_events.pools_json) > 0
      THEN excluded.created_by_id ELSE timetable_events.created_by_id END,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at
  RETURNING id`;

export const timetableRoutes = new Hono<WorkerAppEnv>()
  .get('/pools', async c => {
    // 公开读每次都做全班计数聚合；与事件列表一并加 IP 刹车防脚本刷 D1 读额度。
    const retry = ipRateLimit(c.req.raw, [['timetable-pools', 600, 60_000]]);
    if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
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
  .post('/pools/my', requireAuth, limitSmallBody, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    const poolId = isObject(body) ? body.poolId : null;
    if (typeof poolId !== 'string' || !poolIds.has(poolId)) {
      return c.json({ error: '班级无效' }, 400);
    }
    const d1 = c.env.DB;
    await ensurePoolMembers(d1);
    const user = c.get('authUser');
    // 每次选班都写 D1 并回全班计数；正常用户极少改班，限流防脚本刷写额度。
    const retry = rateLimitAll([[`timetable-pool:${user.id}`, 30, 60_000]]);
    if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    await drizzle(d1).insert(poolMembers)
      .values({ userId: user.id, poolId, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: poolMembers.userId,
        set: { poolId, updatedAt: Date.now() },
      });
    return c.json({ ok: true, myPoolId: poolId, pools: await poolsWithCounts(d1) });
  })
  // 取消选班：只删本人一行，人数随即真实减少；未选过也返回成功（幂等，客户端可放心重试）。
  .delete('/pools/my', requireAuth, async c => {
    const d1 = c.env.DB;
    await ensurePoolMembers(d1);
    const user = c.get('authUser');
    const retry = rateLimitAll([[`timetable-pool:${user.id}`, 30, 60_000]]);
    if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    await drizzle(d1).delete(poolMembers).where(eq(poolMembers.userId, user.id));
    return c.json({ ok: true, myPoolId: null, pools: await poolsWithCounts(d1) });
  })
  .get('/events', async c => {
    const retry = ipRateLimit(c.req.raw, [['timetable-events-read', 600, 60_000]]);
    if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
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
  .post('/events', requireAuth, async (c, next) => {
    // 与 sync 同口径：限流在 body 读取/校验之前，无效大 body 也计数，
    // 不能靠发非法 JSON 绕过限流强制服务端反复解析 512 KiB。
    const retry = rateLimitAll([[`timetable-events:${c.get('authUser').id}`, 120, 60_000]]);
    if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    await next();
  }, limitEventsBody, async c => {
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
    const admin = isTimetableAdmin(user);
    if (!admin) {
      // 配额只数新增：已有事件的更新不占新额度。先查本人现有 id 与计数。
      const mine = await d1.prepare(
        `SELECT id, json_array_length(pools_json) AS shared FROM timetable_events WHERE created_by_id = ?`
      ).bind(user.id).all<{ id: string; shared: number }>();
      const mineById = new Map(mine.results.map(r => [r.id, r.shared > 0]));
      const sharedCount = mine.results.filter(r => r.shared > 0).length;
      const fresh = items.filter(item => !mineById.has(item.id));
      // 按写入后的总量裁决：把已有私人事件改成共享同样占共享额度，
      // 否则先建 300 条私人再逐条转共享可绕过 100 条共享上限。
      let sharedAfter = sharedCount;
      for (const item of items) {
        const wasShared = mineById.get(item.id);
        if (wasShared === undefined) {
          if (item.pools.length > 0) sharedAfter += 1;
        } else if (item.pools.length > 0 && !wasShared) sharedAfter += 1;
        else if (item.pools.length === 0 && wasShared) sharedAfter -= 1;
      }
      if (mine.results.length + fresh.length > MAX_EVENTS_PER_USER ||
          sharedAfter > MAX_SHARED_EVENTS_PER_USER) {
        return c.json({ error: '课表事件数量已达上限，请删除旧事件后再添加' }, 403);
      }
    }
    const updatedAt = Date.now();
    const adminFlag = Number(admin);
    const result = await d1.prepare(upsert).bind(
      JSON.stringify(items), user.id, user.username, updatedAt,
      user.id, adminFlag, user.id, adminFlag,
      adminFlag, user.id, user.id, user.id, adminFlag,
    ).all();
    if (!result.results.length) {
      // 整批未落可能是无权，也可能是并发下配额守卫拦截；复算区分文案。
      if (!admin) {
        const mine = await d1.prepare(
          `SELECT id, json_array_length(pools_json) AS shared FROM timetable_events WHERE created_by_id = ?`
        ).bind(user.id).all<{ id: string; shared: number }>();
        const mineShared = new Map(mine.results.map(r => [r.id, r.shared > 0]));
        const existing = await d1.prepare(
          `SELECT id FROM timetable_events WHERE id IN (SELECT value ->> '$.id' FROM json_each(?))`
        ).bind(JSON.stringify(items)).all<{ id: string }>();
        const existingIds = new Set(existing.results.map(r => r.id));
        // 本批含他人事件时是无权问题，不冒充配额问题。
        const foreign = items.some(item => existingIds.has(item.id) && !mineShared.has(item.id));
        const fresh = items.filter(item => !existingIds.has(item.id)).length;
        const sharedAfter = mine.results.filter(r => r.shared > 0).length
          + items.filter(item => item.pools.length > 0).length
          - items.filter(item => mineShared.get(item.id)).length;
        if (!foreign && (mine.results.length + fresh > MAX_EVENTS_PER_USER ||
            sharedAfter > MAX_SHARED_EVENTS_PER_USER)) {
          return c.json({ error: '课表事件数量已达上限，请删除旧事件后再添加' }, 403);
        }
      }
      return c.json({ error: '无权修改该事件' }, 403);
    }
    return c.json({ ok: true, events: items.map(item => ({ ...item, updatedBy: user.username, updatedAt })) });
  })
  .delete('/events/:id', requireAuth, async c => {
    const user = c.get('authUser');
    // 删除每次写墓碑+删行，与 POST 同口径限流，防建删循环刷 D1 写额度。
    const retry = rateLimitAll([[`timetable-events-delete:${user.id}`, 60, 60_000]]);
    if (retry) return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    await ensureTimetable(c.env.DB);
    const id = c.req.param('id');
    const adminFlag = Number(isTimetableAdmin(user));
    const now = Date.now();
    // 同批先按权限写墓碑、再删除：无权/不存在时墓碑不会落，删除与墓碑原子。
    // 管理员只能删共享/种子，他人私人事件不可盲删。
    const permission = `id = ? AND (created_by_id = ? OR (? = 1 AND (json_array_length(pools_json) > 0 OR created_by_id IS NULL)))`;
    const [, deleted] = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO timetable_tombstones (id, deleted_by_id, deleted_at)
         SELECT id, ?, ? FROM timetable_events WHERE ${permission}
         ON CONFLICT(id) DO UPDATE SET deleted_by_id = excluded.deleted_by_id, deleted_at = excluded.deleted_at`
      ).bind(user.id, now, id, user.id, adminFlag),
      c.env.DB.prepare(
        `DELETE FROM timetable_events WHERE ${permission}
         AND EXISTS (SELECT 1 FROM timetable_tombstones WHERE id = ? AND deleted_by_id = ? AND deleted_at = ?)`
      ).bind(id, user.id, adminFlag, id, user.id, now),
    ]);
    if (Number((deleted.meta as { changes?: number }).changes ?? 0) > 0) return c.json({ ok: true });
    const exists = await drizzle(c.env.DB).select({ id: events.id }).from(events)
      .where(eq(events.id, id)).get();
    return exists ? c.json({ error: '无权删除该事件' }, 403) : c.json({ error: '事件不存在' }, 404);
  })
  .post('/current-week', requireAuth, limitSmallBody, async c => {
    if (!isTimetableAdmin(c.get('authUser'))) return c.json({ error: '需要管理员权限' }, 403);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isObject(body) || !integer(body.week, 1, 25)) return c.json({ error: '周次应为 1–25 的整数' }, 400);
    await ensureTimetable(c.env.DB);
    await drizzle(c.env.DB).insert(meta).values({ key: 'current_week', value: body.week })
      .onConflictDoUpdate({ target: meta.key, set: { value: body.week } });
    return c.json({ ok: true, currentWeek: body.week });
  });
