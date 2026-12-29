import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { tableInitializer } from '../src/worker/db/ensure-tables.ts';
import { startTestWorker } from './worker-harness.mjs';

const { worker, db, close } = await startTestWorker();
after(close);
const base = '/api/timetable';
const event = { id: 'personal_1', title: '自习', weekday: 2, start: 3, end: 4 };
const shared = { ...event, id: 'course-1', title: '实践课', pools: ['2415'] };
const bearer = token => ({ Authorization: 'Bearer ' + token });

async function request(method, path, headers, body, status = 200) {
  const response = await worker.fetch(path, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, status, method + ' ' + path + ' 返回 ' + response.status);
  const data = await response.json();
  if (status >= 400) assert.ok(data.error);
  return data;
}
const list = (query = '', headers) => request('GET', base + '/events' + query, headers);
const save = (body, headers, status) => request('POST', base + '/events', headers, body, status);
const remove = (id, headers, status) => request('DELETE', base + '/events/' + id, headers, undefined, status);
const setWeek = (week, headers, status) => request('POST', base + '/current-week', headers, { week }, status);
const ids = data => data.events.map(row => row.id).sort();
const stored = id => db.prepare('SELECT * FROM timetable_events WHERE id = ?').bind(id).first();

let owner, cookie, other, admin, fakeAdmin, deviceId;
before(async () => {
  // 模拟生产只跑到 0017，设备登录、课表读取都必须能在旧库上直接工作。
  for (const table of ['device_tokens', 'timetable_events', 'timetable_meta', 'pool_members', 'timetable_tombstones']) {
    await db.prepare('DROP TABLE ' + table).run();
  }
  const credentials = { username: 'timetable-owner', password: randomUUID() };
  const registration = await worker.fetch('/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
  });
  assert.equal(registration.status, 201);
  cookie = { Cookie: registration.headers.get('Set-Cookie').split(';')[0] };
  const login = await request('POST', '/api/auth/device-login', {}, credentials);
  owner = bearer(login.token);
  deviceId = login.device.id;
  const register = username => request('POST', '/api/auth/register', {}, {
    username, password: randomUUID(), deviceLabel: '课表测试',
  }, 201);
  other = bearer((await register('timetable-other')).token);
  // 管理员判定与全站一致：role=admin + 指定用户名 + cookie，设备令牌不行使管理员权。
  const manager = await worker.fetch('/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'timetable-boss', password: randomUUID() }),
  });
  assert.equal(manager.status, 201);
  const managerBody = await manager.json();
  await db.prepare("UPDATE users SET username = 'zhoushoutong', role = 'admin' WHERE id = ?").bind(managerBody.user.id).run();
  admin = { Cookie: manager.headers.get('Set-Cookie').split(';')[0] };
  // 仅 role=admin 的其他账号（误标/班级管理员）没有管理员权。
  const fake = await register('timetable-manager');
  await db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(fake.user.id).run();
  fakeAdmin = bearer(fake.token);
});

test('并发建表共享同一批语句，失败后重试，成功后不再写', async () => {
  for (const migration of ['0018_device_tokens', '0019_timetable']) {
    const ensure = tableInitializer(readFileSync('drizzle/migrations/' + migration + '.sql', 'utf8'));
    let calls = 0;
    const fake = {
      prepare: sql => sql,
      async batch(statements) {
        assert.ok(statements.length >= 2);
        if (++calls === 1) throw new Error('temporary failure');
      },
    };
    await assert.rejects(Promise.all([ensure(fake), ensure(fake)]), /temporary failure/);
    assert.equal(calls, 1);
    await Promise.all([ensure(fake), ensure(fake)]);
    await ensure(fake);
    assert.equal(calls, 2);
  }
});

test('号池人数是真实已选计数，选班/换班/取消即时变化，未登录不可上报或取消', async () => {
  const counts = data => Object.fromEntries(data.pools.map(pool => [pool.id, pool.members]));
  const empty = await request('GET', base + '/pools');
  assert.deepEqual(counts(empty), { '2404': 0, '2405': 0, '2406': 0, '2412': 0, '2415': 0 });
  assert.equal(empty.myPoolId, null);
  const has = name => db.prepare('SELECT name FROM sqlite_master WHERE name = ?').bind(name).first('name');
  assert.equal(await has('timetable_events'), null); // 号池接口不连带建课表表
  assert.equal(await has('idx_device_tokens_user'), 'idx_device_tokens_user');

  await request('POST', base + '/pools/my', {}, { poolId: '2406' }, 401);
  await request('POST', base + '/pools/my', owner, { poolId: '2407' }, 400);
  await request('POST', base + '/pools/my', owner, {}, 400);
  const picked = await request('POST', base + '/pools/my', owner, { poolId: '2406' });
  assert.equal(picked.myPoolId, '2406');
  assert.equal(counts(picked)['2406'], 1);
  // 重复选同一班不重复计数；换班后旧班减一。
  await request('POST', base + '/pools/my', owner, { poolId: '2406' });
  const moved = await request('POST', base + '/pools/my', owner, { poolId: '2405' });
  assert.deepEqual([counts(moved)['2406'], counts(moved)['2405']], [0, 1]);
  await request('POST', base + '/pools/my', other, { poolId: '2405' });
  const mine = await request('GET', base + '/pools', owner);
  assert.equal(mine.myPoolId, '2405');
  assert.equal(counts(mine)['2405'], 2);
  // 取消选班：未登录 401；只删本人，人数真实减一，他人选择不受影响；重复取消幂等成功。
  await request('DELETE', base + '/pools/my', {}, undefined, 401);
  const cancelled = await request('DELETE', base + '/pools/my', owner);
  assert.equal(cancelled.myPoolId, null);
  assert.equal(counts(cancelled)['2405'], 1);
  const again = await request('DELETE', base + '/pools/my', owner);
  assert.equal(again.myPoolId, null);
  assert.equal(counts(again)['2405'], 1);
  const otherMine = await request('GET', base + '/pools', other);
  assert.equal(otherMine.myPoolId, '2405');
  assert.equal((await request('GET', base + '/pools', owner)).myPoolId, null);
  // 取消后可重新选班，计数恢复。
  const repicked = await request('POST', base + '/pools/my', owner, { poolId: '2406' });
  assert.equal(counts(repicked)['2406'], 1);
  await request('DELETE', base + '/pools/my', owner);
  await request('DELETE', base + '/pools/my', other);
});

test('并发首次读取仅播种一次，默认第 18 周，按号池交集去重', async () => {
  const [all, subset] = await Promise.all([list(), list('?pools=2412,2415')]);
  assert.equal(all.currentWeek, 18);
  assert.equal(all.events.length, 10);
  assert.equal((await list('?pools=2406,2412')).events.length, 10);
  assert.deepEqual(ids(subset), ['seed-llm-wed', 'seed-se-fri', 'seed-se-mon', 'seed-se-tue']);
  assert.deepEqual(ids(await list('?pools=2404')), ['seed-exam-sqt', 'seed-llm-wed', 'seed-mobile-wed', 'seed-sqt-fri', 'seed-sqt-tue']);
  assert.deepEqual(ids(await list('?pools=')), []);
  const exam = all.events.find(row => row.id === 'seed-exam-coa');
  assert.deepEqual(exam, {
    id: 'seed-exam-coa', title: '计算机组成原理A', room: '西苑11-103', weekday: 4, start: 3, end: 4,
    kind: 'EXAM', pools: ['2406'], color: 3, teacher: '', weekStart: 18, weekEnd: 18, parity: 'ALL',
    examDate: '', examStart: '', examEnd: '', classes: [], groupId: '', updatedBy: 'seed', updatedAt: exam.updatedAt,
  });
  assert.ok(exam.updatedAt > 1e12);
  assert.equal((await stored(exam.id)).created_by_id, null);
});

test('未登录写操作均返回 401', async () => {
  await save(event, undefined, 401);
  await remove(event.id, undefined, 401);
  await setWeek(7, undefined, 401);
});

test('Bearer 单条创建使用默认值，个人事件仅本人可读，失效凭据按匿名处理', async () => {
  const result = await save({ ...event, createdById: 42, updatedBy: 'fake', updatedAt: 1 }, owner);
  assert.equal(result.ok, true);
  const [saved] = result.events;
  assert.deepEqual(saved, {
    ...event, room: '', kind: 'COURSE', pools: [], color: 0, teacher: '', weekStart: 1, weekEnd: 18,
    parity: 'ALL', examDate: '', examStart: '', examEnd: '', classes: [], groupId: '',
    updatedBy: 'timetable-owner', updatedAt: saved.updatedAt,
  });
  assert.ok(saved.updatedAt > 1e12);
  for (const auth of [owner, cookie]) {
    assert.deepEqual((await list('?pools=', auth)).events, [saved]);
    assert.ok(ids(await list('?pools=2405', auth)).includes(event.id));
    assert.ok(ids(await list('', auth)).includes(event.id));
  }
  for (const auth of [undefined, other, admin, { ...cookie, ...bearer(randomUUID()) }]) {
    assert.deepEqual(ids(await list('?pools=', auth)), []);
    assert.equal((await list('', auth)).events.length, 10);
  }
});

test('批量更新和新增可回读，考试和单双周统一大写', async () => {
  const exam = {
    ...event, kind: 'eXaM', room: '机房', teacher: '周老师', groupId: 'group', color: 15,
    parity: 'odd', weekStart: 25, weekEnd: 25, classes: ['一班', '二班'],
    examDate: '2028-02-29', examStart: '09:00', examEnd: '11:00',
  };
  const { events } = await save({ events: [exam, shared] }, owner);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'EXAM');
  assert.equal(events[0].parity, 'ODD');
  assert.deepEqual((await list('?pools=', cookie)).events, [events[0]]);
  assert.deepEqual((await list('?pools=2415')).events.find(row => row.id === shared.id), events[1]);
  assert.ok(!ids(await list('?pools=2406')).includes(shared.id));
});

test('非创建者与普通用户无权修改或删除，混合权限的整批写入回滚', async () => {
  const extra = { ...event, id: 'forbidden-batch' };
  for (const id of [event.id, shared.id, 'seed-se-mon']) {
    await save({ ...event, id }, other, 403);
    await remove(id, other, 403);
    await save({ events: [extra, { ...event, id }] }, other, 403);
    assert.equal(await stored(extra.id), null);
  }
  const original = (await stored(shared.id)).created_by_id;
  const { events: [edited] } = await save({ ...shared, title: '调整后的实践课' }, admin);
  assert.equal(edited.updatedBy, 'zhoushoutong');
  assert.notEqual((await stored(shared.id)).created_by_id, original, '管理员订正即接管');
  await save(shared, owner, 403);
  assert.deepEqual(await remove(shared.id, admin), { ok: true });
  await remove(shared.id, owner, 404);
});

test('仅管理员可设置 1–25 的整数周次，匿名 GET 反映修改', async () => {
  await setWeek(9, owner, 403);
  for (const week of [0, 26, 1.5, '2', null]) await setWeek(week, admin, 400);
  assert.equal((await list()).currentWeek, 18);
  assert.deepEqual(await setWeek(25, admin), { ok: true, currentWeek: 25 });
  assert.equal((await list()).currentWeek, 25);
  await setWeek(1, admin);
  assert.equal((await list()).currentWeek, 1);
});

test('非法字段与批量边界先全量校验，不落部分数据', async () => {
  const valid = { ...event, id: 'valid' };
  const long = '长'.repeat(101);
  for (const invalid of [
    { id: '' }, { id: 3 }, { id: 'bad#' }, { id: 'a'.repeat(81) }, { title: '  ' }, { title: long },
    { room: long }, { teacher: long }, { weekday: 0 }, { weekday: 8 }, { weekday: 1.5 }, { start: 0 },
    { end: 13 }, { end: 2 }, { kind: 'class' }, { pools: '2404' }, { pools: [2404] }, { pools: ['2407'] },
    { color: -1 }, { color: 16 }, { color: 1.5 }, { weekStart: 0 }, { weekEnd: 26 }, { weekStart: 19 },
    { parity: 'bad' }, { examDate: '2027-02-29' }, { examDate: '5/11' }, { examStart: '24:00' },
    { examEnd: '10:60' }, { examStart: null }, { classes: [42] }, { classes: [long] },
    { classes: Array(21).fill('一班') }, { groupId: 'a'.repeat(81) },
  ]) await save({ events: [valid, { ...event, ...invalid }] }, owner, 400);
  assert.equal(await stored(valid.id), null);
  const fifty = Array.from({ length: 50 }, (_, i) => ({ ...event, id: 'batch-' + i }));
  for (const body of [null, [], {}, { events: null }, { events: [] }, { events: [valid, valid] },
    { events: [...fifty, valid] }]) await save(body, owner, 400);
  assert.equal(await stored(fifty[0].id), null);
  assert.equal((await save({ events: fifty }, owner)).events.length, 50);
});

test('课表 GET 不刷新超过一天未使用的设备，也不清理过期会话', async () => {
  const old = Date.now() - 2 * 86_400_000;
  await db.prepare('UPDATE device_tokens SET last_seen_at = ? WHERE id = ?').bind(old, deviceId).run();
  // 只过期 owner 的会话（管理员 cookie 会话后续还要用）。
  await db.prepare(`UPDATE sessions SET expires_at = ?
    WHERE user_id = (SELECT id FROM users WHERE username = 'timetable-owner')`).bind(old).run();
  assert.ok(ids(await list('?pools=', owner)).includes(event.id));
  assert.deepEqual(ids(await list('?pools=', cookie)), []);
  assert.equal(await db.prepare('SELECT last_seen_at FROM device_tokens WHERE id = ?').bind(deviceId).first('last_seen_at'), old);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM sessions').first('n'), 2, 'owner+管理员两条会话均不清理');
});

test('管理员覆盖种子保留空创建者，删除后重读、清空后重放迁移均不复活', async () => {
  const id = 'seed-se-mon';
  await save({ ...shared, id }, admin);
  assert.equal((await stored(id)).created_by_id, null);
  await remove(id, admin);
  assert.ok(!ids(await list()).includes(id));
  await db.prepare('DELETE FROM timetable_events').run();
  const sql = readFileSync('drizzle/migrations/0019_timetable.sql', 'utf8');
  const statements = sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
  await db.batch(statements.map(s => db.prepare(s)));
  assert.deepEqual(await list('', owner), { events: [], currentWeek: 1 });
});

test('管理员判定一致：仅 role=admin 无权，管理员不可盲改/盲删他人私人事件', async () => {
  await setWeek(9, fakeAdmin, 403);
  await save({ ...shared, id: 'seed-se-mon' }, fakeAdmin, 403);
  await save({ ...event, id: 'private-keep', title: '私人自习' }, owner);
  await save({ ...event, id: 'private-keep', title: '被改成共享', pools: ['2406'] }, admin, 403);
  await remove('private-keep', admin, 403);
  assert.equal((await stored('private-keep')).title, '私人自习');
  assert.deepEqual(ids(await list('?pools=', owner)), ['private-keep']);
});

test('删除墓碑：管理员删的共享事件他人不可复活夺权，本人删的可重建', async () => {
  const tomb = { ...shared, id: 'tomb-1', title: '共创课' };
  await save(tomb, owner);
  await remove('tomb-1', admin);
  await save(tomb, other, 403);
  await save(tomb, owner, 403);
  await save(tomb, admin);
  await remove('tomb-1', admin);
  const mine = { ...event, id: 'tomb-2' };
  await save(mine, owner);
  await remove('tomb-2', owner);
  await save(mine, other, 403);
  await save(mine, owner);
});

test('共创配额：普通用户共享事件上限 100，超限拒绝但私人事件不受影响', async () => {
  const quotaUser = bearer((await request('POST', '/api/auth/register', {}, {
    username: 'timetable-quota', password: randomUUID(), deviceLabel: '配额测试',
  }, 201)).token);
  for (const start of [0, 50]) {
    const batch = Array.from({ length: 50 }, (_, i) => ({
      ...shared, id: 'quota-' + (start + i), title: '共创' + (start + i),
    }));
    assert.equal((await save({ events: batch }, quotaUser)).events.length, 50);
  }
  await save({ ...shared, id: 'quota-100' }, quotaUser, 403);
  assert.equal(await stored('quota-100'), null);
  // 更新已有共享事件不占新额度，私人事件仍可建。
  await save({ ...shared, id: 'quota-0', title: '改名' }, quotaUser);
  await save({ ...event, id: 'quota-private' }, quotaUser);
});

test('课表超大 body 413', async () => {
  const response = await worker.fetch(base + '/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...owner },
    body: JSON.stringify({ ...event, id: 'too-big', pad: 'x'.repeat(512 * 1024) }),
  });
  assert.equal(response.status, 413);
  assert.equal(await stored('too-big'), null);
});
