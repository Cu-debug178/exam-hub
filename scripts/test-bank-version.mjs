import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { db, offlineWorker, sqlite } from './worker-sqlite.mjs';

const secret = randomUUID();
const worker = await offlineWorker(secret);
after(() => sqlite.close());
let cookie = '';
function request(path, method = 'GET', body) {
  return worker.fetch('/api/admin/' + path, {
    method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}
const login = await request('login', 'POST', { secret });
assert.equal(login.status, 200);
cookie = login.headers.get('set-cookie').split(';')[0];

const question = { id: 'q1', type: 'short', topic: 'T', stem: '问题', correctAnswer: '答案' };
const bank = (id, title) => ({ id, title, subjectId: 'coa', questions: [question] });
const save = (id, baseVersion, title = id) => request('banks/' + id, 'PUT', { bank: bank(id, title), baseVersion });
const detail = async (id) => (await request('banks/' + id)).json();
const history = (id) => sqlite.prepare('SELECT * FROM admin_bank_history WHERE bank_id = ? ORDER BY id').all(id);
const versions = (id) => history(id).map((row) => row.version);
const state = (id) => ({
  current: sqlite.prepare('SELECT * FROM admin_banks WHERE bank_id = ?').get(id), history: history(id),
});
async function conflict(response, code = 'bank_version_conflict') {
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, code);
}

// 拦住第一份已完成所有读取的写入，让两份请求确定以同一基线进入 SQL 条件写。
async function race(t, left, right) {
  let resume;
  const gate = new Promise((resolve) => { resume = resolve; });
  const original = db.batch;
  const barrier = t.mock.method(db, 'batch', async (queries) => {
    if (barrier.mock.callCount() === 1) await gate;
    else resume();
    return original(queries);
  });
  const result = await Promise.all([left(), right()]);
  barrier.mock.restore();
  assert.deepEqual(result.map((r) => r.status).sort(), [200, 409]);
  await conflict(result.find((r) => !r.ok));
  return result.find((r) => r.ok).json();
}

test('同版并发保存仅一份生效，真实回滚点保留三份，过期请求与旧客户端无副作用', async (t) => {
  const id = 'concurrent';
  for (let i = 0; i < 4; i++) assert.equal((await save(id, i, 'v' + (i + 1))).status, 200);
  const before = state(id);
  assert.deepEqual(versions(id), [1, 2, 3]);
  const winner = await race(t, () => save(id, 4, '甲'), () => save(id, 4, '乙'));
  assert.equal(winner.version, 5);
  assert.equal(state(id).current.title, winner.bank.title);
  assert.deepEqual(versions(id), [2, 3, 4]);
  assert.equal(history(id).at(-1).bank_json, before.current.bank_json);
  const after = state(id);
  await conflict(await save(id, 4));
  await conflict(await save(id, undefined));
  for (const [method, suffix] of [['DELETE', 'override'], ['DELETE', 'questions/q1'], ['POST', 'questions'],
    ['PUT', 'questions/q1'], ['POST', 'questions/bulk'], ['PUT', 'blueprint'], ['PUT', 'widgets']]) {
    await conflict(await request('banks/' + id + '/' + suffix, method, { baseVersion: 4 }));
  }
  assert.deepEqual(state(id), after);
});

test('主表写入故障回滚整个批次，随后可以用相同版本重试', async () => {
  const id = 'aborted';
  for (let i = 0; i < 4; i++) assert.equal((await save(id, i)).status, 200);
  const before = state(id);
  sqlite.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON admin_banks BEGIN SELECT RAISE(ABORT, 'fail'); END");
  try { assert.equal((await save(id, 4)).status, 500); }
  finally { sqlite.exec('DROP TRIGGER fail_write'); }
  assert.deepEqual(state(id), before);
  assert.equal((await save(id, 4)).status, 200);
  assert.deepEqual(versions(id), [2, 3, 4]);
});

test('摘要触发器失败时正文和归档同时回滚，重试后目录与正文同版', async () => {
  const id = 'catalog-atomic';
  const catalogEntry = async () => (await (await request('catalog')).json()).subjects
    .flatMap((s) => s.banks).find((b) => b.id === id);
  const summary = () => sqlite.prepare('SELECT summary_json FROM admin_bank_catalog WHERE bank_id = ?').get(id);
  assert.equal((await save(id, 0)).status, 200);
  const before = state(id);
  const oldSummary = summary();
  const original = await catalogEntry();
  sqlite.exec("CREATE TRIGGER fail_summary BEFORE UPDATE ON admin_bank_catalog BEGIN SELECT RAISE(ABORT, 'fail'); END");
  try { assert.equal((await save(id, original.baseVersion, '修改')).status, 500); }
  finally { sqlite.exec('DROP TRIGGER fail_summary'); }
  assert.deepEqual(state(id), before);
  assert.deepEqual(summary(), oldSummary);
  assert.deepEqual(await catalogEntry(), original);
  assert.equal((await save(id, original.baseVersion, '重试')).status, 200);
  const updated = await catalogEntry();
  assert.equal(updated.title, '重试');
  assert.equal(updated.baseVersion, 2);
  assert.equal(updated.baseVersion, (await detail(id)).baseVersion);
  assert.deepEqual(versions(id), [1]);
});

test('实际 SQL 零命中时，不得触发归档或裁剪已有超额历史', async (t) => {
  const id = 'zero';
  assert.equal((await save(id, 0)).status, 200);
  for (let i = 0; i < 4; i++) {
    sqlite.prepare("INSERT INTO admin_bank_history(bank_id, version, bank_json, created_at) VALUES (?, 0, '{}', 1)").run(id);
  }
  const before = state(id);
  const batch = db.batch;
  t.mock.method(db, 'batch', (queries) => {
    sqlite.prepare('UPDATE admin_banks SET version = 2 WHERE bank_id = ?').run(id);
    return batch(queries);
  });
  await conflict(await save(id, 1));
  before.current.version = 2;
  assert.deepEqual(state(id), before);
});

test('静态首建检查哈希，备份失败不首建，并发只提交一份 v0', async (t) => {
  const id = 'coa-exam';
  const { baseVersion } = await detail(id);
  assert.equal(typeof baseVersion, 'string');
  await conflict(await save(id, 0));
  await conflict(await save(id, 'old-hash'));
  sqlite.exec("CREATE TRIGGER fail_static BEFORE INSERT ON admin_bank_history BEGIN SELECT RAISE(ABORT, 'fail'); END");
  try { assert.equal((await save(id, baseVersion)).status, 500); }
  finally { sqlite.exec('DROP TRIGGER fail_static'); }
  assert.deepEqual(state(id), { current: undefined, history: [] });
  const winner = await race(t, () => save(id, baseVersion, '甲'), () => save(id, baseVersion, '乙'));
  assert.equal(winner.version, 1);
  assert.deepEqual(versions(id), [0]);
  assert.ok(JSON.parse(history(id)[0].bank_json).questions.length > 1);
});

test('并发回滚同一最旧快照只有一个成功，另一请求不消耗历史', async (t) => {
  const id = 'rollback';
  for (let i = 0; i < 4; i++) assert.equal((await save(id, i, 'v' + (i + 1))).status, 200);
  const historyId = history(id)[0].id;
  const rollback = () => request('banks/' + id + '/rollback', 'POST', { baseVersion: 4, historyId });
  const winner = await race(t, rollback, rollback);
  assert.equal(winner.bank.title, 'v1');
  assert.equal(winner.bank.version, 5);
  await conflict(await rollback());
  assert.deepEqual(versions(id), [2, 3, 4]);
});

test('单题和批量使用搜索时的基线，删除后目录立即失效，重建不复用旧版本', async (t) => {
  const id = 'partial';
  await race(t, () => save(id, 0), () => save(id, 0));
  const search = await (await request('questions?bankId=' + id)).json();
  assert.equal(search.items[0].baseVersion, 1);
  const path = 'banks/' + id;
  const winner = await race(t,
    () => request(path + '/questions/q1', 'PUT', { ...question, stem: '修改', baseVersion: 1 }),
    () => request(path + '/questions/bulk', 'POST', { action: 'set_topic', qids: ['q1'], topic: '新章', baseVersion: 1 }));
  assert.equal(winner.version, 2);
  assert.deepEqual(versions(id), [1]);
  const listed = async () => (await (await worker.fetch('/api/catalog')).json()).subjects
    .flatMap((s) => s.banks).some((b) => b.id === id);
  assert.equal(await listed(), true);
  const remove = () => request(path + '/override', 'DELETE', { baseVersion: 2 });
  assert.equal((await remove()).status, 200);
  assert.equal(await listed(), false);
  assert.equal((await worker.fetch('/api/banks/' + id)).status, 404);
  assert.equal((await (await save(id, 0)).json()).version, 3);
  await conflict(await remove());
  assert.deepEqual(versions(id), [1, 2]);
});

test('后台 D1 读取失败、静态资源失败及损坏覆盖均返回 503，不降级写入', async (t) => {
  const id = 'sqt-401';
  const { baseVersion } = await detail(id);
  const prepare = db.prepare;
  const fault = t.mock.method(db, 'prepare', (sql) => {
    // 目录只依赖 0016 摘要，详情和写前校验仍从主表读取正文。
    if (/select .* from "(?:admin_banks|admin_bank_catalog)"/i.test(sql)) throw new Error('unavailable');
    return prepare(sql);
  });
  assert.equal((await request('banks/' + id)).status, 503);
  assert.equal((await request('catalog')).status, 503);
  assert.equal((await request('questions?bankId=' + id)).status, 503);
  assert.equal((await save(id, baseVersion)).status, 503);
  fault.mock.restore();
  const assets = t.mock.method(worker.env.ASSETS, 'fetch', async () => new Response(null, { status: 500 }));
  assert.equal((await save(id, 0)).status, 503);
  assets.mock.restore();
  assert.deepEqual(state(id), { current: undefined, history: [] });
  assert.equal((await save(id, baseVersion)).status, 200);
  const original = state(id).current.bank_json;
  sqlite.prepare("UPDATE admin_banks SET bank_json = '{' WHERE bank_id = ?").run(id);
  const broken = state(id);
  assert.equal((await save(id, 1)).status, 503);
  assert.deepEqual(state(id), broken);
  sqlite.prepare('UPDATE admin_banks SET bank_json = ? WHERE bank_id = ?').run(original, id);
});

test('配置首次保存与并发修改都检查修订号，旧客户端不能覆盖', async () => {
  const put = (baseVersion, name) => request('config', 'PUT', {
    baseVersion, hiddenSubjects: [], hiddenBanks: [], hiddenTopics: {}, defaultMockSources: {}, subjectNames: { coa: name },
  });
  let version = (await (await request('catalog')).json()).configVersion;
  assert.equal(version, 0);
  for (let i = 0; i < 2; i++) {
    const results = await Promise.all([put(version, '甲'), put(version, '乙')]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    await conflict(results.find((r) => !r.ok), 'config_version_conflict');
    const winner = await results.find((r) => r.ok).json();
    assert.ok(winner.configVersion > version);
    version = winner.configVersion;
    await conflict(await put(undefined, '丙'), 'config_version_conflict');
    const catalog = await (await request('catalog')).json();
    assert.equal(catalog.configVersion, version);
    assert.deepEqual(catalog.config, winner.config);
  }
  // 预读匹配后条件写仍可能零命中，必须等 RETURNING 确认后才能报告成功。
  sqlite.exec('CREATE TRIGGER skip_config BEFORE UPDATE ON admin_config BEGIN SELECT RAISE(IGNORE); END');
  try { await conflict(await put(version, '未写入'), 'config_version_conflict'); }
  finally { sqlite.exec('DROP TRIGGER skip_config'); }
  assert.equal((await (await request('catalog')).json()).configVersion, version);
});
