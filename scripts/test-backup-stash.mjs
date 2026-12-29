import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { writeImportSql } from './full-backup-to-sql.mjs';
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
  const ns = { idFromName: name => name, get: () => ({ fetch: (url, init) => instance.fetch(new Request(url, init)) }) };
  const env = { OPS_KV: kv, BACKUP_TOKEN: token, BACKUP_COORDINATOR: ns };
  const { db, worker, close } = await localWorker(env);
  const { BackupCoordinator, default: app } = await import('../src/worker/index.ts');
  env.DB = db;
  const storage = new Map();
  let pending = false;
  const instance = new BackupCoordinator();
  instance.env = env;
  instance.ctx = {
    blockConcurrencyWhile: task => task(),
    storage: {
      async get(k) { return structuredClone(storage.get(k)); },
      async put(k, v) {
        if (k.startsWith('tmp:')) assert.ok(v.byteLength + 32 <= 128 * 1024, 'DO 单值还要留出序列化开销');
        storage.set(k, structuredClone(v));
      },
      async list({ prefix, limit }) { return new Map([...storage].filter(([k]) => k.startsWith(prefix)).slice(0, limit)); },
      async delete(keys) { for (const key of keys) storage.delete(key); },
      async setAlarm() { pending = true; },
    },
  };
  const scheduled = scheduledTime => app.scheduled({ scheduledTime }, env);
  const tick = async () => {
    assert.ok(pending, '任务必须安排后续 alarm');
    pending = false;
    await instance.alarm();
  };
  const finish = async () => {
    for (let n = 0; n < 100 && pending; n++) await tick();
    assert.equal(pending, false);
    assert.deepEqual([...storage.keys()], ['state']);
    return (await api('/full')).json();
  };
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
  return { api, kv, token, user, admin, db, request, sync, config, probe, replay, block, unblock, scheduled, tick, finish };
}

test('管理员鉴权、默认开启 KV、配置白名单、HTTPS 和密钥变量校验', async t => {
  const { api, request, user, kv, token, config, probe } = await fixture(t);
  for (const [path, method] of [['', 'GET'], ['/config', 'PUT'], ['/test', 'POST'], ['/replay', 'POST'],
    ['/full', 'GET'], ['/full', 'POST'], ['/full/' + randomUUID(), 'GET']]) {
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

const fullConfig = { providers: [kvProvider, http], full: { targets: [kvProvider.name], keep: 1, intervalHours: 0 } };

test('全量备份需单独选择目标，定时默认关闭，手动和 Cron 互斥，禁用后停止投递', async t => {
  const { api, kv, scheduled, config, finish } = await fixture(t);
  const info = async () => (await api('/full')).json();
  const initial = { running: null, lastFullBackupAt: null, last: null, files: [], cleanupPending: false };
  await config([kvProvider, http]);
  await scheduled(Date.now());
  assert.deepEqual(await info(), initial);
  assert.equal((await api('/full', 'POST', { providers: [kvProvider, http] })).status, 400);
  for (const bad of [{ targets: ['missing'] }, { targets: [http.name, http.name] }, { targets: [], intervalHours: 1 },
    { keep: 31 }, { keep: 1.1 }, { keep: 0 }, { intervalHours: -1 }, { intervalHours: 0.5 }, { intervalHours: '1' }]) {
    assert.equal((await api('/config', 'PUT', { ...fullConfig, full: { ...fullConfig.full, ...bad } })).status, 400);
  }
  assert.equal((await api('/config', 'PUT', { ...fullConfig, providers: [{ ...kvProvider, enabled: false }] })).status, 400);
  await api('/config', 'PUT', fullConfig);
  await scheduled(Date.now());
  assert.deepEqual(await info(), initial);
  assert.equal((await api('/full', 'POST', { ...fullConfig, providers: [kvProvider] })).status, 409);
  assert.equal((await api('/full', 'POST', fullConfig)).status, 202);
  assert.equal((await api('/full', 'POST', fullConfig)).status, 409);
  const first = await finish();
  assert.equal(first.last.trigger, 'manual');
  assert.deepEqual(first.last.results, [{ name: kvProvider.name, ok: true }]);
  const at = first.lastFullBackupAt;
  const auto = { ...fullConfig, full: { ...fullConfig.full, intervalHours: 2 } };
  await api('/config', 'PUT', auto);
  await scheduled(at + 7_199_999);
  assert.deepEqual(await info(), first);
  await scheduled(at + 7_200_000);
  const running = await info();
  assert.equal(running.running.at, at + 7_200_000);
  await scheduled(at + 7_200_000);
  assert.deepEqual(await info(), running);
  await config([]);
  const failed = await finish();
  assert.equal(failed.last.trigger, 'cron');
  assert.equal(failed.last.results[0].ok, false);
  assert.deepEqual(failed.files, first.files);
  assert.equal(kv.stash.length, 0);
});

test('全库 JSON 复用 D1 读取，KV 与 HTTPS 内容一致，排除会话、设备令牌和重置码，可在空库重建', async t => {
  const { db, api, user, token, sync, finish } = await fixture(t);
  const plan = { ...fullConfig, full: { ...fullConfig.full, targets: [kvProvider.name, http.name] } };
  await api('/config', 'PUT', plan);
  assert.equal((await sync(data)).status, 200);
  const text = '题目 ;\n\u0000 "😊\' '.repeat(16000);
  const json = JSON.stringify({ title: text, questions: [] });
  await db.prepare('INSERT INTO admin_banks (bank_id, subject_id, title, bank_json, question_count, updated_at) VALUES (?,?,?,?,0,0)')
    .bind('demo', 'subj', '标题', json).run();
  await db.prepare('INSERT INTO feature_flags (key, enabled, updated_at) VALUES (?, 1, 10)').bind('demo').run();
  await db.prepare('INSERT INTO password_reset_codes (user_id, code_hash, created_at, expires_at) VALUES (?,?,?,?)')
    .bind(user.id, token, 1, 2).run();
  const deviceHash = randomUUID();
  await db.prepare('INSERT INTO device_tokens (user_id, token_hash, created_at, last_seen_at, expires_at) VALUES (?,?,1,1,2)')
    .bind(user.id, deviceHash).run();
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push({ url, init, body: await new Response(init.body).text() });
    return new Response(token, { status: 201 });
  });
  assert.equal((await api('/full', 'POST', plan)).status, 202);
  const result = await finish();
  assert.deepEqual(result.last.results.map(r => r.ok), [true, true]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, http.url);
  assert.equal(sent[0].init.redirect, 'manual');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer ' + token);
  assert.ok(!JSON.stringify(result).includes('password_hash'));
  const file = await api('/full/' + result.files[0].id);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('Cache-Control'), /no-store/);
  assert.match(file.headers.get('Content-Disposition'), /attachment/);
  const raw = await file.text();
  assert.equal(Buffer.byteLength(raw), result.last.bytes);
  assert.equal(sent[0].body, raw);
  assert.ok(!raw.includes(token));
  assert.ok(!raw.includes(deviceHash));
  const event = JSON.parse(raw);
  assert.equal(event.keep, 1);
  const { tables } = event;
  assert.deepEqual(Object.keys(tables).sort(), (await db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name NOT IN ('sessions','device_tokens','password_reset_codes','activation_rate_limits','admin_bank_catalog','ai_cache','sqlite_sequence') ORDER BY name`)
    .all()).results.map(r => r.name));
  assert.ok(tables.users[0].password_hash && tables.users[0].password_salt);
  assert.equal(tables.user_settings[0].last_qid, 'q2');
  const restored = new DatabaseSync(':memory:');
  t.after(() => restored.close());
  for (const file of readdirSync('drizzle/migrations').filter(f => f.endsWith('.sql')).sort()) {
    restored.exec(readFileSync('drizzle/migrations/' + file, 'utf8'));
  }
  writeImportSql(event, sql => {
    assert.ok(Buffer.byteLength(sql) < 100_000);
    restored.exec(sql);
  });
  assert.equal(restored.prepare('SELECT bank_json FROM admin_banks').get().bank_json, json);
  assert.equal(restored.prepare('SELECT count(*) AS n FROM admin_bank_catalog').get().n, 1);
  assert.equal(restored.prepare('SELECT qid FROM question_states').get().qid, 'q1');
  assert.equal(restored.prepare('SELECT enabled FROM feature_flags').get().enabled, 1);
  assert.equal(restored.prepare('SELECT count(*) AS n FROM device_tokens').get().n, 0);
  assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), []);
  const legacy = { ...event, tables: { ...tables, device_tokens: [{ token_hash: deviceHash }] } };
  delete legacy.tables.pool_members;
  writeImportSql(legacy, sql => assert.doesNotMatch(sql, /device_tokens/));
  delete legacy.tables.timetable_events;
  assert.throws(() => writeImportSql(legacy, () => {}), /表清单无效/);
  delete legacy.tables.timetable_meta;
  delete legacy.tables.device_tokens;
  writeImportSql(legacy, sql => assert.doesNotMatch(sql, /timetable_|pool_members|device_tokens/));
  event.tables.user_sync[0].version = 0;
  assert.throws(() => writeImportSql(event, () => {}), /同步版本/);
});

test('超过 25 MiB 时按字节分片，跨页题态完整，缺片和写失败保留旧份，清理失败可重试', async t => {
  const { db, api, kv, user, tick, finish } = await fixture(t);
  await api('/config', 'PUT', fullConfig);
  await db.prepare('INSERT INTO user_sync(user_id, version) VALUES (?,3001)').bind(user.id).run();
  await db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<3001)
    INSERT INTO question_states (user_id,exam_id,qid,updated_at,version) SELECT ?, 'bank', 'q'||x, 1, x FROM n`).bind(user.id).run();
  const huge = '中'.repeat(460000);
  for (let i = 0; i < 20; i++) {
    await db.prepare('INSERT INTO admin_bank_history (bank_id, version, bank_json, question_count, created_at) VALUES (?, ?, ?, 0, 0)')
      .bind('demo' + i, 1, huge).run();
  }
  await kv.put('backup_stash:unrelated', 'keep');
  const start = () => api('/full', 'POST', fullConfig);
  assert.equal((await start()).status, 202);
  const first = await finish();
  const id = first.files[0].id;
  const keys = [...kv.rows.keys()].filter(key => key.startsWith('backup_full:' + id));
  assert.ok(first.last.bytes > 25 * 1024 * 1024);
  assert.ok(keys.length >= 5);
  for (const key of keys) if (!key.endsWith('manifest')) assert.ok(kv.rows.get(key).byteLength <= 8 * 1024 * 1024);
  const { tables } = await (await api('/full/' + id)).json();
  assert.equal(tables.question_states.length, 3001);
  assert.equal(tables.admin_bank_history[19].bank_json, huge);
  const part = 'backup_full:' + id + ':0';
  await kv.put(part, new ArrayBuffer(4));
  assert.equal((await api('/full/' + id)).status, 503);
  await db.prepare('DELETE FROM admin_bank_history').run();
  await start();
  kv.fail.add('put');
  const failed = await finish();
  assert.equal(failed.last.results[0].ok, false);
  assert.deepEqual(failed.files, first.files);
  kv.fail.clear();
  await start();
  kv.fail.add('delete');
  while ((await (await api('/full')).json()).running) await tick();
  await tick();
  assert.equal((await (await api('/full')).json()).cleanupPending, true);
  kv.fail.clear();
  const next = await finish();
  assert.equal(next.files.length, 1);
  assert.notEqual(next.files[0].id, id);
  assert.ok(keys.every(key => !kv.rows.has(key)));
  assert.equal(kv.stash.length, 1);
  assert.equal((await api('/full/' + id)).status, 404);
});

test('跨页清空进度中止发布，HTTP 单目标不向 KV 写入全库，单端失败不淘汰旧份', async t => {
  const { api, kv, db, sync, tick, finish } = await fixture(t);
  const plan = { ...fullConfig, full: { ...fullConfig.full, targets: [http.name] } };
  await api('/config', 'PUT', plan);
  await sync(data);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls++;
    await new Response(init.body).text();
    return new Response(null, { status: 502 });
  });
  await api('/full', 'POST', plan);
  await tick();
  await db.prepare('UPDATE user_sync SET reset_generation=reset_generation+1').run();
  const interrupted = await finish();
  assert.equal(interrupted.last.results[0].ok, false);
  assert.equal(calls, 0);
  await api('/full', 'POST', plan);
  const result = await finish();
  assert.equal(calls, 1);
  assert.equal(result.last.results[0].status, 502);
  assert.deepEqual(result.files, []);
  assert.deepEqual([...kv.rows.keys()], ['backup_config_v1']);
});
