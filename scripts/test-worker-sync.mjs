import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { unstable_splitSqlQuery } from 'wrangler';
import { startTestWorker } from './worker-harness.mjs';

const { worker, db, close } = await startTestWorker();
after(close);

function post(path, body, cookie = '') {
  return worker.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
}

async function register(username) {
  const response = await post('/api/auth/register', { username, password: randomUUID() });
  assert.equal(response.status, 201);
  const { user } = await response.json();
  return { userId: user.id, cookie: response.headers.get('Set-Cookie').split(';')[0] };
}

test('a newer partial settings patch preserves an intervening write to another field', async () => {
  const { cookie } = await register('settings-test');
  const initial = await post('/api/sync', { settings: { theme: 'light', lastQid: 'q1', updatedAt: 10 } }, cookie);
  assert.equal(initial.status, 200);

  // Place the other device's write immediately before the upsert, without relying on timing.
  await db.prepare(`CREATE TRIGGER intervening_settings_write BEFORE INSERT ON user_settings
    WHEN NEW.updated_at = 30 BEGIN
      UPDATE user_settings SET theme = 'dark', updated_at = 20 WHERE user_id = NEW.user_id AND updated_at = 10;
    END`).run();

  const patch = await post('/api/sync', { settings: { answerFormat: 'brief', lastQid: null, updatedAt: 30 } }, cookie);
  assert.equal(patch.status, 200);
  const { settings } = await patch.json();
  assert.equal(settings.theme, 'dark');
  assert.equal(settings.answerFormat, 'brief');
  assert.equal(settings.lastQid, null);

  const older = await post('/api/sync', { settings: { theme: 'eink', updatedAt: 25 } }, cookie);
  assert.equal(older.status, 200);
  assert.deepEqual((await older.json()).settings, settings);

  // 同毫秒无基版时后到胜，但有基版的旧设备不能覆盖其他设备刚写入的设置。
  const stale = await sync(cookie, { settingsBase: 20, settings: { theme: 'eink', updatedAt: 30 } });
  assert.equal(stale.settingsApplied, false);
  assert.deepEqual(stale.settings, settings);
  const tied = await post('/api/sync', { settings: { theme: 'eink', updatedAt: 30 } }, cookie);
  assert.equal(tied.status, 200);
  assert.deepEqual((await tied.json()).settings, { ...settings, theme: 'eink' });
});

test('a failed legacy import rolls back and retries alongside pending device changes', async () => {
  const { userId, cookie } = await register('legacy-test');
  const mistakes = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`q${i}`, true]));
  await db.prepare('INSERT INTO user_progress (user_id, exam_id, payload, updated_at) VALUES (?, ?, ?, ?)')
    .bind(userId, 'old', JSON.stringify({ mistakes }), 10).run();
  // The last question lies beyond the first normal 500-row sync batch.
  await db.prepare(`CREATE TRIGGER fail_import BEFORE INSERT ON user_exam_states
    WHEN NEW.exam_id = 'old' BEGIN SELECT RAISE(ABORT, 'simulated import failure'); END`).run();

  const incoming = { examId: 'sqt-401', qid: 'q1', result: 'correct', isMistake: false, isMastered: true, updatedAt: 20 };
  const body = { since: 0, changes: [incoming] };
  const failed = await post('/api/sync', body, cookie);
  assert.equal(failed.status, 503);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM user_exam_states WHERE user_id = ?').bind(userId).first('n'), 0);

  await db.prepare('DROP TRIGGER fail_import').run();
  const retried = await post('/api/sync', body, cookie);
  assert.equal(retried.status, 200);
  const { changes } = await retried.json();
  assert.equal(changes.filter((item) => item.examId === 'old' && item.isMistake).length, 501);
  assert.deepEqual(changes.at(-1), incoming);
});

test('filter.practiceOrder accepts by-type-topic and rejects unknown values', async () => {
  const { cookie } = await register('practice-order-test');
  const validFilter = {
    includeTypes: [],
    excludeTypes: [],
    examTags: [],
    topics: [],
    skipMastered: false,
    practiceOrder: 'by-type-topic',
  };

  const saved = await post('/api/sync', { settings: { filter: validFilter, updatedAt: 100 } }, cookie);
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(savedBody.settings.filter.practiceOrder, 'by-type-topic');

  const invalid = await post(
    '/api/sync',
    { settings: { filter: { ...validFilter, practiceOrder: 'invalid-order' }, updatedAt: 200 } },
    cookie
  );
  assert.equal(invalid.status, 400);
});

test('analysis and AI button preferences default on and round-trip independently', async () => {
  const { cookie } = await register('analysis-settings');
  const base = { includeTypes: [], excludeTypes: [], topics: [], skipMastered: false };
  const save = (values, updatedAt) => post('/api/sync', { settings: { filter: { ...base, ...values }, updatedAt } }, cookie);
  for (const [i, patch] of [{}, { showAnalysis: false }, { showAiExplainButton: false }].entries()) {
    const response = await save(patch, 100 + i);
    assert.equal(response.status, 200);
    const { settings: { filter } } = await response.json();
    assert.equal(filter.showAnalysis, patch.showAnalysis ?? true);
    assert.equal(filter.showAiExplainButton, patch.showAiExplainButton ?? true);
  }
  assert.equal((await save({ showAnalysis: 'off' }, 200)).status, 400);
  assert.equal((await save({ showAiExplainButton: 1 }, 201)).status, 400);
});

test('filter.shuffleOptions defaults to true, accepts booleans, and rejects non-booleans', async () => {
  const { cookie } = await register('shuffle-options-test');
  const baseFilter = {
    includeTypes: [],
    excludeTypes: [],
    examTags: [],
    topics: [],
    skipMastered: false,
  };

  const defaulted = await post('/api/sync', { settings: { filter: baseFilter, updatedAt: 100 } }, cookie);
  assert.equal(defaulted.status, 200);
  assert.equal((await defaulted.json()).settings.filter.shuffleOptions, true);

  const disabled = await post(
    '/api/sync',
    { settings: { filter: { ...baseFilter, shuffleOptions: false }, updatedAt: 200 } },
    cookie
  );
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).settings.filter.shuffleOptions, false);

  const invalid = await post(
    '/api/sync',
    { settings: { filter: { ...baseFilter, shuffleOptions: 'yes' }, updatedAt: 300 } },
    cookie
  );
  assert.equal(invalid.status, 400);
});

const question = (qid, updatedAt) => ({
  examId: 'sqt-401', qid, result: 'other', isMistake: true, isMastered: false, updatedAt,
});
async function sync(cookie, patch = {}) {
  const response = await post('/api/sync', { sinceVersion: 0, resetGeneration: 0, ...patch }, cookie);
  assert.equal(response.status, 200);
  return response.json();
}

test('B1 旧时间晚提交、零时间、相同时间、同题陈旧重放与旧协议共存', async () => {
  const { cookie, userId } = await register('sync-late');
  const first = await sync(cookie, { changes: [question('a', 200)] });
  assert.ok(first.version > 0);
  const old = await post('/api/sync', { since: 200, changes: [question('b', 150)] }, cookie);
  assert.equal(old.status, 200);
  assert.deepEqual((await old.json()).changes, []);
  const second = await sync(cookie, { sinceVersion: first.version, since: 200,
    changes: [question('a', 199), question('zero', 0), question('c', 150)] });
  assert.deepEqual(second.changes.map(q => q.qid), ['b', 'zero', 'c']);
  assert.ok(second.version > first.version);
  const replay = await sync(cookie, { sinceVersion: second.version, changes: [question('c', 150)] });
  assert.equal(replay.version, second.version);
  assert.equal(replay.processedChanges, 1);
  assert.deepEqual(replay.changes, []);
  const updated = await sync(cookie, { sinceVersion: second.version,
    changes: [question('a', 201), question('a', 200)] });
  assert.deepEqual(updated.changes, [{ ...question('a', 201), version: updated.version }]);
  const wrongUser = await post('/api/sync', { userId: userId + 1, changes: [question('x', 1)] }, cookie);
  assert.equal(wrongUser.status, 409);
  assert.equal((await sync(cookie)).changes.length, 4);
  for (const invalid of [{ sinceVersion: -1 }, { resetGeneration: 0.1 }, { sinceVersion: '123' }]) {
    assert.equal((await post('/api/sync', invalid, cookie)).status, 400);
  }
});

test('B1 2000 + 5 跨批、分页重放及中途更新均与全量一致', async () => {
  const { cookie } = await register('sync-pages');
  const changes = Array.from({ length: 2005 }, (_, i) => question('q' + i, 1001 + i));
  changes[0].updatedAt = 3006;
  await sync(cookie, { changes: changes.slice(0, 2000) });
  const first = await sync(cookie);
  assert.equal(first.hasMore, true);
  assert.equal(first.changes.length, 1000);
  assert.equal(first.version, first.changes.at(-1).version);
  const second = await sync(cookie, { sinceVersion: first.version });
  assert.equal(second.hasMore, false);
  assert.equal(second.changes.length, 1000);
  await sync(cookie, { changes: changes.slice(2000) });
  const tail = await sync(cookie, { sinceVersion: second.version });
  assert.deepEqual(tail.changes.map(q => q.qid), changes.slice(2000).map(q => q.qid));
  assert.deepEqual((await sync(cookie, { sinceVersion: second.version })).changes, tail.changes);
  const all = [...first.changes, ...second.changes, ...tail.changes];
  assert.ok(all.every((q, i) => !i || q.version > all[i - 1].version));
  assert.deepEqual(all.map(({ version, ...rest }) => rest), changes);
  const legacy = await (await post('/api/sync', { since: 0 }, cookie)).json();
  assert.equal(legacy.changes.length, 2005);
  assert.deepEqual(legacy.changes.at(-1), changes[0]);
  // 拉完第一页后，已读和未读的题各被修改一次。后续页必须带回两条新版本。
  const edits = [question('q0', 3007), question('q1001', 2100)];
  await sync(cookie, { sinceVersion: tail.version, changes: edits });
  const local = new Map(first.changes.map(row => [row.qid, row]));
  let page = first;
  while (page.hasMore) {
    page = await sync(cookie, { sinceVersion: page.version });
    for (const row of page.changes) local.set(row.qid, row);
  }
  assert.equal(local.size, changes.length);
  assert.deepEqual(page.changes.slice(-2).map(({ version, ...row }) => row), edits);
  for (const row of [...changes, ...edits]) {
    const { version, ...saved } = local.get(row.qid);
    assert.deepEqual(saved, edits.find(edit => edit.qid === row.qid) ?? row);
  }
});

test('B2 基版冲突返回最新设置，未确认部分可重放且题态独立提交', async () => {
  const { cookie } = await register('sync-prefs');
  const filter = { includeTypes: [], excludeTypes: [], skipMastered: false, topics: [], shortcuts: { help: 'j' } };
  const first = await sync(cookie, { settingsBase: 0, settings: { updatedAt: 20, theme: 'dark', filter } });
  assert.equal(first.settingsApplied, true);
  const anchor = { lastExamId: 'demo', lastQid: 'q', lastMode: 'practice' };
  const collision = await sync(cookie, { settingsBase: 0, settings: { updatedAt: 30, ...anchor }, changes: [question('q', 1)] });
  assert.equal(collision.settingsApplied, false);
  assert.deepEqual(collision.settings, first.settings);
  assert.equal(collision.processedChanges, 1);
  assert.deepEqual(collision.changes.map(row => row.qid), ['q']);
  const applied = await sync(cookie, { sinceVersion: collision.version,
    settingsBase: first.settings.updatedAt, settings: { ...anchor, updatedAt: 30 } });
  assert.equal(applied.settingsApplied, true);
  assert.deepEqual(applied.settings, { ...first.settings, ...anchor, updatedAt: 30 });
  assert.deepEqual(applied.changes, []);
  assert.equal((await post('/api/sync', { settingsBase: 30, settings: { updatedAt: 30 } }, cookie)).status, 400);
});

test('清空失败同批回滚；成功后旧代次、无代次和旧库均不能复活，保留偏好和重置后新题', async () => {
  const { cookie, userId } = await register('sync-reset');
  const admin = await register('sync-review');
  await db.prepare("UPDATE users SET username='zhoushoutong', role='admin' WHERE id=?").bind(admin.userId).run();
  const path = '/api/admin/users/' + userId + '/reset';
  const initial = await sync(cookie, { changes: [question('old', 100)], settings: {
    lastQid: 'old', lastMode: 'practice', lastExamId: 'demo', updatedAt: 10, theme: 'dark',
  } });
  const insertOld = () => db.prepare('INSERT INTO user_progress VALUES (?, ?, ?, ?)')
    .bind(userId, 'old', JSON.stringify({ mistakes: { legacy: true } }), 200).run();
  await insertOld();
  assert.equal((await post(path, {}, cookie)).status, 401);
  await db.prepare("CREATE TRIGGER reject_delete BEFORE DELETE ON user_progress BEGIN SELECT RAISE(ABORT, 'rollback'); END").run();
  assert.equal((await post(path, {}, admin.cookie)).status, 500);
  const unchanged = await sync(cookie);
  assert.equal(unchanged.resetGeneration, 0);
  assert.equal(unchanged.settings.lastQid, 'old');
  assert.equal(unchanged.changes.length, 1);
  await db.prepare('DROP TRIGGER reject_delete').run();
  const reset = await (await post(path, {}, admin.cookie)).json();
  assert.equal(reset.clearedStates, 1);
  assert.equal(reset.resetGeneration, 1);
  assert.ok(reset.resetAt > 0);
  await insertOld();
  const stale = { changes: [question('old', reset.resetAt + 99999)],
    settings: { lastQid: 'old', updatedAt: reset.resetAt + 99999 } };
  for (const request of [stale, { ...stale, sinceVersion: initial.version, resetGeneration: 0 }]) {
    const res = await post('/api/sync', request, cookie);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resetGeneration, 1);
    assert.equal(body.resetAt, reset.resetAt);
    assert.equal(body.settings.lastQid, null);
    assert.equal(body.settings.theme, 'dark');
    assert.deepEqual(body.changes, []);
  }
  const fresh = await sync(cookie, { resetGeneration: 1, changes: [question('fresh', 1)] });
  assert.ok(fresh.version > initial.version);
  const oldCursor = await sync(cookie, { ...stale, sinceVersion: fresh.version });
  assert.deepEqual(oldCursor.changes, fresh.changes);
  assert.equal(oldCursor.processedChanges, 0);
  await db.prepare('ALTER TABLE user_progress RENAME TO saved_progress').run();
  const resetAgain = await post(path, {}, admin.cookie);
  assert.equal(resetAgain.status, 200);
  assert.equal((await resetAgain.json()).resetGeneration, 2);
  assert.deepEqual((await sync(cookie)).changes, []);
  await db.prepare('ALTER TABLE saved_progress RENAME TO user_progress').run();
});

test('批尾失败回滚版本、题态和设置，重试从原版本继续', async () => {
  const { cookie, userId } = await register('sync-abort');
  const start = await sync(cookie, { changes: [question('first', 50)] });
  const batch = { sinceVersion: start.version, resetGeneration: 0,
    changes: Array.from({ length: 251 }, (_, i) => question('chunk' + i, 10)),
    settings: { theme: 'dark', updatedAt: 51 } };
  await db.prepare("CREATE TRIGGER reject_tail BEFORE UPDATE ON user_exam_states BEGIN SELECT RAISE(ABORT, 'tail'); END").run();
  try {
    assert.equal((await post('/api/sync', batch, cookie)).status, 503);
    assert.equal(
      await db.prepare("SELECT version FROM user_exam_states WHERE user_id=? AND exam_id='sqt-401'").bind(userId).first('version'),
      start.version
    );
    const before = await sync(cookie);
    assert.deepEqual(before.changes, start.changes);
    assert.equal(before.settings, null);
  } finally { await db.prepare('DROP TRIGGER reject_tail').run(); }
  const after = await sync(cookie, batch);
  assert.equal(after.changes.length, 251);
  assert.equal(after.version, start.version + 251);
  assert.equal(after.settings.theme, 'dark');
});

test('数据库查询计划覆盖新旧增量、代次点查和清空用户范围', async () => {
  const { registerWorkerImports } = await import('./sync-sqlite.mjs');
  registerWorkerImports();
  const { questionPage, questionWrites } = await import('../src/worker/sync/questions.ts');
  const { drizzle } = await import('drizzle-orm/d1');
  const plan = async (sql, ...args) => (await db.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...args).all())
    .results.map(row => row.detail).join('\n');
  const pagePlan = body => {
    const { sql, params } = questionPage(drizzle(db), 1, body).toSQL();
    return plan(sql, ...params);
  };
  const version = await pagePlan({ sinceVersion: 20, resetGeneration: 0 });
  assert.match(version, /SEARCH .*idx_qstates_user_version .*user_id=\? AND version>\?/);
  assert.match(version, /SEARCH user_sync USING INTEGER PRIMARY KEY/);
  assert.doesNotMatch(version, /SCAN |TEMP B-TREE/);
  assert.match(await pagePlan({ since: 20 }),
    /SEARCH .*idx_qstates_user_updated .*user_id=\? AND updated_at>\?/);
  for (const table of ['user_settings', 'user_sync']) {
    assert.match(await plan('SELECT * FROM ' + table + ' WHERE user_id=?', 1), /SEARCH .*INTEGER PRIMARY KEY/);
  }
  assert.match(await plan('SELECT exam_id, payload, updated_at FROM user_progress WHERE user_id=?', 1), /SEARCH .*user_id=\?/);
  const batch = questionWrites(drizzle(db), 1, 0, Array.from({ length: 2000 }, (_, i) => question('q' + i, i)));
  assert.equal(batch.length, 9);
  for (const statement of batch) {
    const { sql, params } = statement.toSQL();
    assert.ok(params.length <= 4);
    const writePlan = await plan(sql, ...params);
    assert.match(writePlan, /SEARCH (?:s|user_sync) USING INTEGER PRIMARY KEY/);
    assert.doesNotMatch(writePlan, /SCAN (?:question_states|user_sync)/);
  }
  for (const table of ['question_states', 'user_progress']) {
    assert.match(await plan('DELETE FROM ' + table + ' WHERE user_id=?', 1), /SEARCH .*user_id=\?/);
  }
});

test('0015 存量无损、重复执行保留新版本和代次、旧 Worker 仍可写', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync, readdirSync } = await import('node:fs');
  const sql = new DatabaseSync(':memory:');
  const apply = name => {
    const script = readFileSync('drizzle/migrations/' + name + '.sql', 'utf8');
    for (const statement of unstable_splitSqlQuery(script)) sql.exec(statement);
  };
  try {
    for (const name of readdirSync('drizzle/migrations').sort()) {
      if (name.endsWith('.sql') && name < '0015') apply(name.slice(0, -4));
    }
    sql.exec(`INSERT INTO users VALUES(1, 'review', 'review', 'user', '', '', '');
      INSERT INTO question_states VALUES(1,'b','q','correct',1,0,0),(1,'b','r','other',0,1,2);`);
    sql.exec("INSERT INTO users VALUES(2, 'other', 'other', 'user', '', '', '');" +
      "INSERT INTO question_states(rowid,user_id,exam_id,qid,updated_at) VALUES(-12,2,'a','r',51),(0,2,'a','q',51);" +
      "INSERT INTO user_settings(user_id,theme,last_qid,updated_at) VALUES(2,'dark','q',50);" +
      "INSERT INTO user_progress VALUES(2,'exam','{}',123);");
    const snapshot = () => ['question_states', 'user_settings', 'user_progress'].map(table => sql.prepare(
      'SELECT ' + (table === 'question_states' ? 'rowid,user_id,exam_id,qid,result,is_mistake,is_mastered,updated_at' : '*') +
      ' FROM ' + table + ' ORDER BY 1,2,3').all());
    const before = snapshot();
    apply('0015_sync_versions');
    assert.deepEqual(snapshot(), before);
    assert.equal(sql.prepare('SELECT MIN(version) AS v FROM question_states').get().v, 1);
    const rows = sql.prepare('SELECT * FROM question_states WHERE user_id=1 ORDER BY version').all();
    assert.ok(rows[0].version > 0 && rows[1].version > rows[0].version);
    assert.equal(rows[0].updated_at, 0);
    assert.equal(sql.prepare('SELECT version FROM user_sync WHERE user_id=1').get().version, rows[1].version);
    sql.exec("UPDATE question_states SET version=77 WHERE user_id=1 AND qid='q'; UPDATE user_sync SET version=99, reset_generation=2, reset_at=45 WHERE user_id=1");
    apply('0015_sync_versions');
    assert.deepEqual(sql.prepare('SELECT * FROM question_states WHERE user_id=1 ORDER BY qid').all().map(r => ({ ...r })),
      [{ ...rows[0], version: 77 }, { ...rows[1] }]);
    assert.deepEqual({ ...sql.prepare('SELECT * FROM user_sync WHERE user_id=1').get() }, { user_id: 1, version: 99, reset_generation: 2, reset_at: 45 });
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const indexes = sql.prepare("PRAGMA index_list('question_states')").all().map(r => r.name);
    for (const index of ['idx_qstates_user_exam_updated', 'idx_qstates_user_updated', 'idx_qstates_user_version']) {
      assert.ok(indexes.includes(index));
    }
    const plan = sql.prepare(`EXPLAIN QUERY PLAN SELECT * FROM question_states WHERE user_id=1 AND version >
      (SELECT CASE WHEN reset_generation=2 THEN 4 ELSE 0 END FROM user_sync WHERE user_id=1) ORDER BY version LIMIT 1001`).all();
    assert.match(plan[0].detail, /SEARCH .*idx_qstates_user_version .*user_id=\? AND version>\?/);
    // 部署间隔内旧 Worker 仍可能省略 version。覆盖插入和仅更新 LWW 列的老 SQL。
    assert.throws(() => sql.exec("INSERT INTO question_states(user_id,exam_id,qid,updated_at) VALUES(1,'b','s',0)"), /reset/);
    assert.throws(() => sql.exec("UPDATE question_states SET updated_at=42 WHERE user_id=1 AND qid='r'"), /reset/);
    sql.exec(`UPDATE user_sync SET reset_generation=0, reset_at=0;
      INSERT INTO question_states(user_id,exam_id,qid,updated_at) VALUES(1,'b','s',0),(1,'b','t',40),(1,'b','r',42)
      ON CONFLICT(user_id,exam_id,qid) DO UPDATE SET updated_at=excluded.updated_at
        WHERE excluded.updated_at > question_states.updated_at;`);
    const versions = () => sql.prepare('SELECT version FROM question_states WHERE version>99 ORDER BY version').all().map(r => r.version);
    assert.deepEqual(versions(), [100, 101, 102]);
    sql.exec('DELETE FROM question_states WHERE user_id=2; UPDATE user_sync SET reset_generation=3, reset_at=54 WHERE user_id=2');
    apply('0015_sync_versions');
    assert.deepEqual(versions(), [100, 101, 102]);
    assert.equal(sql.prepare('SELECT reset_generation FROM user_sync WHERE user_id=2').get().reset_generation, 3);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM question_states WHERE user_id=2').get().n, 0);
    sql.exec('DELETE FROM users');
    assert.equal(sql.prepare('SELECT count(*) n FROM question_states').get().n, 0);
    assert.equal(sql.prepare('SELECT count(*) n FROM user_sync').get().n, 0);
  } finally { sql.close(); }
});

test('examId 白名单：虚构题库丢弃不落库，管理员题库放行，回执按发送条数', async () => {
  const { cookie, userId } = await register('sync-whitelist');
  const fake = { examId: 'no-such-bank', qid: 'q1', result: 'other', isMistake: true, isMastered: false, updatedAt: 10 };
  const real = question('wl-1', 10);
  const res = await sync(cookie, { changes: [fake, real] });
  assert.equal(res.processedChanges, 2, '丢弃也确认，客户端清队列不重试');
  assert.deepEqual(res.changes.map(q => q.qid), ['wl-1']);
  assert.equal(
    await db.prepare('SELECT COALESCE(SUM(done_count), 0) AS n FROM user_exam_states WHERE user_id = ?').bind(userId).first('n'),
    1
  );
  // 管理员上传题库的 examId 动态放行。
  await db.prepare(`INSERT INTO admin_banks (bank_id, subject_id, title, bank_json, question_count, version, updated_at, updated_by)
    VALUES ('custom-bank', 'custom', '自定义', '{}', 1, 1, 1, 'admin')`).run();
  const custom = await sync(cookie, { sinceVersion: res.version,
    changes: [{ ...fake, examId: 'custom-bank', qid: 'c1' }] });
  assert.deepEqual(custom.changes.map(q => q.qid), ['c1']);
});

test('同毫秒 tie 内容不同后到胜，相同重放不空转版本', async () => {
  const { cookie } = await register('sync-tie');
  const first = await sync(cookie, { changes: [question('tie', 500)] });
  const second = await sync(cookie, { sinceVersion: first.version,
    changes: [{ ...question('tie', 500), result: 'correct', isMistake: false, isMastered: true }] });
  assert.equal(second.processedChanges, 1);
  assert.deepEqual(second.changes.map(({ version, ...q }) => q),
    [{ ...question('tie', 500), result: 'correct', isMistake: false, isMastered: true }]);
  const replay = await sync(cookie, { sinceVersion: second.version,
    changes: [{ ...question('tie', 500), result: 'correct', isMistake: false, isMastered: true }] });
  assert.equal(replay.version, second.version);
  assert.deepEqual(replay.changes, []);
});

test('每用户行数上限：超限丢新增、已有行更新照常', async () => {
  const { cookie, userId } = await register('sync-rowcap');
  await sync(cookie, { changes: [question('cap-keep', 10)] });
  // 直接灌到上限（6000），模拟虚构 qid 历史存量。
  const existing = await db.prepare("SELECT states_json FROM user_exam_states WHERE user_id = ? AND exam_id = 'sqt-401'")
    .bind(userId).first('states_json');
  const map = JSON.parse(existing);
  for (let i = 0; i < 5999; i++) {
    map['bulk-' + i] = [0, 0, 0, 1, i + 100];
  }
  await db.prepare(`UPDATE user_exam_states
    SET states_json = ?, done_count = 6000, updated_at = 10, version = 6099
    WHERE user_id = ? AND exam_id = 'sqt-401'`)
    .bind(JSON.stringify(map), userId).run();
  const res = await sync(cookie, { changes: [question('cap-new', 20), question('cap-keep', 20)] });
  assert.equal(res.processedChanges, 2);
  assert.equal(
    await db.prepare('SELECT COALESCE(SUM(done_count), 0) AS n FROM user_exam_states WHERE user_id = ?').bind(userId).first('n'),
    6000,
    '缓存建立后从其他实例写满，仍应拦住下一批新增'
  );
  const afterMap = JSON.parse(
    await db.prepare("SELECT states_json FROM user_exam_states WHERE user_id = ? AND exam_id = 'sqt-401'")
      .bind(userId).first('states_json')
  );
  assert.equal(Object.hasOwn(afterMap, 'cap-new'), false, '新增被丢');
  assert.equal(afterMap['cap-keep'][3], 20, '已有更新落库');
});

test('sync 超大 body 在解析前 413', async () => {
  const { cookie } = await register('sync-body');
  const res = await worker.fetch('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sinceVersion: 0, changes: [], pad: 'x'.repeat(1024 * 1024) }),
  });
  assert.equal(res.status, 413);
});
