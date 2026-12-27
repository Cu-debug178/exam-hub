import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { localWorker } from './sync-sqlite.mjs';

// 真正的 Hono 鉴权、请求校验、Drizzle SQL 和事务。只有 KV 与外部 HTTP 在内存中模拟。
class MemoryKV {
  rows = new Map();
  fail = new Set();
  async get(key, type) {
    if (this.fail.has('get')) throw new Error('get');
    const value = this.rows.get(key) ?? null;
    return type === 'json' && value !== null ? JSON.parse(value) : value;
  }
  async put(key, value) {
    if (this.fail.has('put')) throw new Error('put');
    this.rows.set(key, value);
  }
  async delete(key) {
    if (this.fail.has('delete')) throw new Error('delete');
    this.rows.delete(key);
  }
  async list({ prefix, limit = 2, cursor = '' }) {
    const names = [...this.rows.keys()].filter(k => k.startsWith(prefix) && k > cursor).sort();
    const keys = names.slice(0, limit).map(name => ({ name }));
    return { keys, list_complete: names.length <= limit, cursor: keys.at(-1)?.name };
  }
  get stash() { return [...this.rows.keys()].filter(k => k.startsWith('backup_stash:')); }
}

const base = '/api/admin/backup';
const kvProvider = { type: 'kv', name: 'Cloudflare KV', enabled: true };
const http = { type: 'http', name: 'archive', enabled: true, url: 'https://example.invalid/backup', secretEnv: 'BACKUP_TOKEN' };
const change = (qid, updatedAt = 40) => ({ examId: 'demo', qid, updatedAt, result: 'correct', isMastered: false, isMistake: false });
const data = { resetGeneration: 0, changes: [change('q1')], settingsBase: 0,
  settings: { updatedAt: 42, lastExamId: 'demo', lastMode: 'undone', lastQid: 'q2' } };

async function fixture(t, bound = true) {
  const kv = bound ? new MemoryKV() : undefined;
  const token = randomUUID();
  const { db, worker, close } = await localWorker({ OPS_KV: kv, BACKUP_TOKEN: token });
  t.after(close);
  function request(path, method = 'GET', body, cookie = '') {
    return worker.fetch(path, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function register(username) {
    const res = await request('/api/auth/register', 'POST', { username, password: randomUUID() });
    assert.equal(res.status, 201);
    return { cookie: res.headers.get('Set-Cookie').split(';')[0], id: (await res.json()).user.id };
  }
  const admin = await register('system');
  const user = await register('reader');
  await db.prepare("UPDATE users SET username='zhoushoutong', role='admin' WHERE id=?").bind(admin.id).run();
  const api = (path = '', method = 'GET', body) => request(base + path, method, body, admin.cookie);
  const sync = body => request('/api/sync', 'POST', body, user.cookie);
  const config = providers => api('/config', 'PUT', { providers });
  const probe = name => api('/test', 'POST', { name });
  const replay = async (cursor = '') => {
    const res = await api('/replay?cursor=' + encodeURIComponent(cursor), 'POST');
    assert.equal(res.status, 200);
    return res.json();
  };
  const block = (table = 'question_states') => db.prepare(`CREATE TRIGGER reject_write BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(ABORT, 'simulated D1 limit'); END`).run();
  const unblock = () => db.prepare('DROP TRIGGER reject_write').run();
  return { api, kv, token, user, admin, db, request, sync, config, probe, replay, block, unblock };
}

test('管理员鉴权、默认开启 KV、配置白名单、HTTPS 和密钥变量校验', async t => {
  const { api, request, user, kv, token, config, probe } = await fixture(t);
  for (const [path, method] of [['', 'GET'], ['/config', 'PUT'], ['/test', 'POST'], ['/replay', 'POST']]) {
    for (const cookie of ['', user.cookie]) assert.equal((await request(base + path, method, undefined, cookie)).status, 401);
  }
  assert.deepEqual(await (await api()).json(), { kvBound: true, config: { providers: [kvProvider] },
    pendingCount: 0, oldestAt: null, lastStash: null, lastReplay: null });
  for (const invalid of [null, {}, [null], [{ ...http, enabled: 1 }], [{ ...http, type: 'local' }],
    [kvProvider, { ...kvProvider, name: 'second' }], [kvProvider, { ...http, name: ' Cloudflare KV ' }],
    [{ ...http, name: ' ' }], Array.from({ length: 7 }, (_, i) => ({ ...http, name: 'x' + i })),
    ...['http://example.org', 'https://name:abc@example.org', 'https://example.org/?key=1', 'https://example.org/#x', 'invalid'].map(url => [{ ...http, url }]),
    ...['ADMIN_SECRET', 'BACKUP_', 'BACKUP_NO-KEY', '', null].map(secretEnv => [{ ...http, secretEnv }]),
  ]) assert.equal((await config(invalid)).status, 400);
  assert.equal(kv.rows.size, 0);
  const saved = await config([kvProvider, { ...http, token, secret: token }]);
  assert.deepEqual(await saved.json(), { providers: [kvProvider, http] });
  assert.ok(!kv.rows.get('backup_config_v1').includes(token));
  assert.deepEqual(await (await probe(kvProvider.name)).json(), { name: kvProvider.name, ok: true });
  assert.deepEqual([...kv.rows.keys()], ['backup_config_v1']);
  assert.equal((await probe('unknown')).status, 404);
  assert.equal((await config([])).status, 200);
  assert.deepEqual((await (await api()).json()).config.providers, []);
});

test('未绑定 OPS_KV 明示本地模式，写入失败仍返回 503', async t => {
  const { api, block, sync, config, probe } = await fixture(t, false);
  const status = await (await api()).json();
  assert.equal(status.kvBound, false);
  assert.deepEqual(status.config.providers, []);
  for (const response of [await config([]), await probe('any'), await api('/replay', 'POST')]) assert.equal(response.status, 503);
  await block();
  assert.equal((await sync(data)).status, 503);
});

test('并发备份与探针只发白名单字段，忽略停用项，错误、响应和元数据均不泄露密钥', async t => {
  const { api, sync, kv, config, token, block, probe, user } = await fixture(t);
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    return new Response(token, { status: url === http.url ? 201 : 502 });
  });
  await config([kvProvider, http, { ...http, name: 'off', enabled: false },
    { ...http, name: 'fail', url: 'https://other.invalid' }, { ...http, name: 'missing', secretEnv: 'BACKUP_MISSING' }]);
  const probeResult = await api('/test', 'POST', { name: http.name, url: 'https://ignored.invalid' });
  assert.deepEqual(await probeResult.json(), { name: http.name, status: 201, ok: true });
  assert.equal(sent[0].url, http.url);
  assert.deepEqual(Object.keys(sent[0].body).sort(), ['at', 'kind', 'version']);
  assert.equal(sent[0].body.kind, 'probe');
  assert.equal((await (await probe('fail')).json()).status, 502);
  assert.equal((await (await probe('missing')).json()).ok, false);
  assert.equal(sent.length, 2);
  await block();
  assert.equal((await sync({ ...data, userId: user.id + 1 })).status, 409);
  assert.equal((await sync({ changes: [{}] })).status, 400);
  assert.equal((await sync({})).status, 200);
  assert.equal(kv.stash.length, 0);
  const error = await sync({ ...data, cookie: token, changes: [{ ...change('q1'), draft: token }] });
  assert.equal(error.status, 503);
  assert.equal(error.headers.get('Retry-After'), '30');
  assert.ok(!(await error.text()).includes(token));
  assert.equal(sent.length, 4);
  assert.equal(kv.stash.length, 1);
  const entry = await kv.get(kv.stash[0], 'json');
  assert.equal(kv.stash[0], `backup_stash:${user.id}:${entry.at}:${entry.id}`);
  assert.equal(entry.kind, 'sync');
  assert.equal(entry.userId, user.id);
  assert.deepEqual(entry.changes, data.changes);
  assert.equal(entry.settingsBase, 0);
  for (const { init, body } of sent) {
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.headers['Content-Type'], 'application/json');
    if (body.kind !== 'probe') assert.deepEqual(body, entry);
  }
  const status = await (await api()).json();
  assert.deepEqual(status.lastStash.results.map(r => r.ok), [true, true, false, false]);
  assert.equal(status.pendingCount, 1);
  assert.equal(status.oldestAt, entry.at);
  assert.ok(!JSON.stringify(status).includes(token));
  assert.ok(!JSON.stringify([...kv.rows]).includes(token));
  kv.fail.add('put');
  assert.equal((await sync(data)).status, 503);
  assert.equal(sent.length, 6, 'KV 写失败仍须发送 HTTP');
  kv.fail.add('get');
  assert.equal((await sync(data)).status, 503);
});

test('逐条搬回，故障保留、成功删除、重复播放和删除失败不会覆盖新记录', async t => {
  const { api, block, unblock, kv, config, replay, sync, db } = await fixture(t);
  await block('user_sync');
  assert.equal((await sync({})).status, 503);
  assert.equal(kv.stash.length, 0, '空拉取不会暂存');
  assert.equal((await sync(data)).status, 503);
  await unblock();
  await block();
  assert.equal((await sync({ changes: [change('bad')] })).status, 503);
  assert.equal(kv.stash.length, 2);
  await config([]);
  assert.equal((await replay()).failed, 2);
  assert.equal(kv.stash.length, 2);
  await unblock();
  await db.prepare("CREATE TRIGGER reject_write BEFORE INSERT ON question_states WHEN NEW.qid='bad' BEGIN SELECT RAISE(ABORT, 'rollback'); END").run();
  const partial = await replay();
  assert.equal(partial.failed, 1);
  assert.equal(partial.succeeded, 1);
  assert.equal(kv.stash.length, 1);
  const cloud = await (await sync({ sinceVersion: 0 })).json();
  assert.equal(cloud.changes[0].qid, 'q1');
  assert.equal(cloud.settings.lastMode, 'undone');
  assert.equal(cloud.settings.lastQid, 'q2');
  await unblock();
  kv.fail.add('delete');
  assert.equal((await replay()).failed, 1);
  assert.equal(kv.stash.length, 1);
  assert.equal((await sync({ changes: [change('bad', 88)] })).status, 200);
  kv.fail.clear();
  const { cursor, ...result } = await replay();
  assert.equal(cursor, null);
  assert.equal(result.succeeded, 1);
  assert.equal(kv.stash.length, 0);
  const state = await (await api()).json();
  assert.deepEqual(state.lastReplay, result);
  assert.equal(state.oldestAt, null);
  assert.equal((await (await sync({})).json()).changes.find(q => q.qid === 'bad').updatedAt, 88);
});

test('设置基版冲突保留，旧代次不能复活，错误账号与损坏的 KV 记录不能误删', async t => {
  const { sync, kv, block, unblock, request, admin, user, replay } = await fixture(t);
  await block('user_settings');
  assert.equal((await sync({ settings: data.settings, settingsBase: 0 })).status, 503);
  await unblock();
  await sync({ settings: { theme: 'dark', updatedAt: 20 } });
  assert.equal((await replay()).failed, 1);
  assert.equal(kv.stash.length, 1);
  assert.equal((await (await sync({})).json()).settings.lastQid, null);
  await sync({ settings: data.settings, settingsBase: 20 });
  assert.equal((await replay()).succeeded, 1);
  await block();
  await sync(data);
  await unblock();
  assert.equal((await request('/api/admin/users/' + user.id + '/reset', 'POST', {}, admin.cookie)).status, 200);
  const raw = await kv.get(kv.stash[0], 'json');
  await kv.put(`backup_stash:${admin.id}:${raw.at}:${raw.id}`, JSON.stringify(raw));
  await kv.put('backup_stash:broken', '{');
  const outcome = await replay();
  assert.equal(outcome.obsolete, 1);
  assert.equal(outcome.failed, 2);
  assert.equal(kv.stash.length, 2);
  const cloud = await (await sync({ resetGeneration: 1 })).json();
  assert.deepEqual(cloud.changes, []);
  assert.equal(cloud.settings.lastQid, null);
});

test('积压统计跨页取最早时间，游标搬回超出单批的记录，保留其他运维键', async t => {
  const { api, kv, replay, user, admin } = await fixture(t);
  for (let i = 0; i < 13; i++) {
    const id = randomUUID();
    const userId = i ? admin.id : user.id;
    const at = 1000 + i;
    await kv.put(`backup_stash:${userId}:${at}:${id}`, JSON.stringify({
      kind: 'sync', version: 1, id, at, userId, changes: [change('q' + i)], resetGeneration: 0,
    }));
  }
  await kv.put('d1_budget_level', '{}');
  const status = await (await api()).json();
  assert.equal(status.pendingCount, 13);
  assert.equal(status.oldestAt, 1000);
  const first = await replay();
  assert.ok(first.cursor);
  const last = await replay(first.cursor);
  assert.equal(first.succeeded + last.succeeded, 13);
  assert.equal(last.cursor, null);
  assert.equal(kv.stash.length, 0);
  assert.equal(await kv.get('d1_budget_level'), '{}');
});
