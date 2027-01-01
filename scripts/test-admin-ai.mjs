// Node 24 · 先 npm run build，再 node --test scripts/test-admin-ai.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { createWorkerFixture } from './offline-worker.mjs';
import { aiQuestionSessionKey, AI_EXPLAIN_PROMPT_VERSION } from '../src/shared/ai.ts';
import { STATIC_BANK_HASHES } from '../src/shared/bank-hashes.generated.ts';
import { ADMIN_PERMISSIONS } from '../src/shared/types.ts';
import staticCatalog from '../public/banks/catalog.json' with { type: 'json' };
import privateCatalog from '../src/worker/private-banks/catalog.json' with { type: 'json' };

const { feedback } = await import('../src/worker/db/schema.ts');
const { FEEDBACK_NOTIFY_MUTE_MS } = await import('../src/worker/lib/feedback-notify.ts');
const { request, env, sqlite, statements, assets, migrate } = createWorkerFixture({
  WORKBUDDY_KEY: randomUUID(), FEEDBACK_NOTIFY_TOKEN: randomUUID(),
});
const migration = readFileSync('drizzle/migrations/0016_admin_read_amplification.sql', 'utf8');
const entries = staticCatalog.subjects.flatMap((s) => s.banks);
const [original, untouched] = entries;
const privateEntries = privateCatalog.subjects.flatMap((s) => s.banks);
// 后台把 Worker 私有库纳入搜索和统计，正文读取断言仍只包含静态资源。
const totalBundled = [...entries, ...privateEntries].reduce((n, b) => n + b.questionCount, 0);
const staticPath = '/banks/catalog.json';
const bank = {
  id: original.id, subjectId: staticCatalog.subjects[0].id, title: '覆盖库', version: 1,
  questions: [
    { id: 'q1', type: 'single', topic: '章乙', stem: '同题干', examTag: '考点', tags: ['乙', '甲'],
      options: [{ key: 'A', text: '一' }, { key: 'B', text: '二' }], correctAnswer: 'A',
      answerFormats: { points: ['要点'], brief: '简答', detail: '详解' } },
    { id: 'q2', type: 'blank', topic: '章甲', stem: '【连线匹配】同题干', correctAnswer: ['甲'],
      answerFormats: { points: [], brief: '', detail: '' } },
    { id: 'q3', type: 'blank', topic: '章乙', stem: '普通填空', correctAnswer: ['乙'],
      answerFormats: { points: [], brief: '', detail: '' } },
  ],
};
const extra = { ...bank, id: 'extra-bank', subjectId: 'extra-sub', title: '新库' };
const empty = { hiddenBanks: [], hiddenSubjects: [], hiddenTopics: {}, defaultMockSources: {} };
const adminBank = '/api/admin/banks/' + bank.id;
const insertBank = (b) => sqlite.prepare(`INSERT INTO admin_banks
  (bank_id, subject_id, title, bank_json, question_count, updated_at) VALUES (?, ?, ?, ?, ?, 1)`)
  .run(b.id, b.subjectId, b.title, JSON.stringify(b), b.questions.length);
const entry = (catalog, id = bank.id) => catalog.subjects.flatMap((s) => s.banks).find((b) => b.id === id);
const plan = ({ sql, args }) => sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r) => r.detail).join('\n');
const resetReads = () => { assets.length = 0; statements.length = 0; };
const bodyQueries = () => statements.filter(({ sql }) => /\bbank_json\b/i.test(sql));
let cookie, student;
async function json(path, method = 'GET', body, auth = cookie) {
  const response = await request(path, {
    method, headers: { Cookie: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(response.ok, path + ' ' + response.status + ' ' + (data.error ?? ''));
  return data;
}
async function register(username) {
  const res = await request('/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: randomUUID() }),
  });
  assert.equal(res.status, 201);
  return { cookie: res.headers.get('set-cookie').split(';')[0], id: (await res.json()).user.id };
}
before(async () => {
  // 模拟已写入覆盖库的 0014 环境，先测回填，再测正常写入。
  sqlite.exec(readFileSync('drizzle/migrations/0002_admin_tables.sql', 'utf8'));
  insertBank({ ...bank, widgets: { zebra: {}, alpha: {} } });
  migrate();
  const admin = await register('Reviewer');
  cookie = admin.cookie;
  sqlite.prepare("UPDATE users SET username = 'zhoushoutong', role = 'admin' WHERE id = ?").run(admin.id);
  student = await register('Student');
});
after(() => sqlite.close());

test('0016 可重跑，回填旧库，公开与后台目录只读摘要且保留章节、模板、连线题和静态回退', async () => {
  const before = sqlite.prepare('SELECT * FROM admin_bank_catalog').all();
  assert.equal(before.length, 1);
  sqlite.exec(migration);
  assert.deepEqual(sqlite.prepare('SELECT * FROM admin_bank_catalog').all(), before);
  const index = getTableConfig(feedback).indexes.find((i) => i.config.name === 'idx_feedback_created');
  assert.deepEqual(index.config.columns.map((c) => c.name), ['created_at']);
  assert.deepEqual(sqlite.prepare("PRAGMA index_info('idx_feedback_created')").all().map((c) => c.name), ['created_at']);
  resetReads();
  const listed = entry(await json('/api/catalog'));
  assert.deepEqual(listed.typeCounts, { single: 1, matching: 1, blank: 1 });
  assert.equal(listed.hasExamBlueprint, false);
  assert.equal(listed.questionCount, 3);
  assert.equal(listed.title, bank.title);
  assert.equal(listed.loadMode, 'api');
  assert.equal(listed.topicCounts, undefined);
  assert.equal(listed.widgetKeys, undefined);
  const admin = await json('/api/admin/catalog');
  assert.equal(admin.configVersion, 0);
  assert.equal(entry(admin).baseVersion, 1);
  assert.deepEqual(entry(admin).topics, ['章乙', '章甲']);
  assert.deepEqual(entry(admin).widgetKeys, ['zebra', 'alpha']);
  assert.equal(entry(admin).hasStaticFallback, true);
  assert.deepEqual(assets, [staticPath, staticPath]);
  assert.equal(bodyQueries().length, 0);
  assert.equal(statements.filter(({ sql }) => sql.includes('admin_bank_catalog')).length, 1);
  for (const source of entries.slice(1)) {
    const actual = entry(admin, source.id);
    assert.equal(actual.baseVersion, STATIC_BANK_HASHES[source.id]);
    const raw = JSON.parse(readFileSync('public' + source.file, 'utf8'));
    assert.deepEqual(actual.topics, [...new Set(raw.questions.map((q) => q.topic?.trim()).filter(Boolean))]);
    assert.deepEqual(actual.widgetKeys, Object.keys(raw.widgets ?? {}));
    assert.deepEqual(actual.typeCounts, source.typeCounts);
    assert.equal(actual.hasExamBlueprint, source.hasExamBlueprint);
    assert.equal(actual.questionCount, raw.questions.length);
  }
});

test('D1 新库和隐藏章节，后台保留全量结果，前台计数随配置、回滚及删除同步更新', async () => {
  const path = '/api/admin/banks/' + extra.id;
  const created = await json(path, 'PUT', { bank: extra, baseVersion: 0 });
  const hidden = await json('/api/admin/config', 'PUT', {
    ...empty, baseVersion: 0, hiddenBanks: [extra.id], hiddenTopics: { '*': ['章乙'] },
  });
  resetReads();
  // 匿名目录严格过滤隐藏库和隐藏章节；超级管理员免密钥可见隐藏库（带 requiresActivation 标记）与全量题数。
  const publicCat = await json('/api/catalog', 'GET', undefined, '');
  const admin = await json('/api/admin/catalog');
  assert.equal(entry(publicCat, extra.id), undefined);
  assert.deepEqual(entry(publicCat).typeCounts, { matching: 1 });
  assert.equal(entry(publicCat).questionCount, 1);
  assert.equal(entry(admin).questionCount, 3);
  assert.equal(admin.configVersion, hidden.configVersion);
  assert.equal(entry(admin, extra.id).baseVersion, created.version);
  assert.equal(entry(admin, extra.id).hidden, true);
  assert.equal(entry(admin, extra.id).hasStaticFallback, false);
  assert.deepEqual(entry(admin, extra.id).topics, ['章乙', '章甲']);
  assert.deepEqual(assets, [staticPath, staticPath]);
  assert.equal(bodyQueries().length, 0);
  const superAdminCat = await json('/api/catalog');
  assert.equal(entry(superAdminCat, extra.id)?.requiresActivation, true);
  assert.equal(entry(superAdminCat, extra.id)?.questionCount, 3);
  assert.equal(entry(superAdminCat).questionCount, 3);
  const topic = entry(admin, untouched.id).topics[0];
  const filteredConfig = await json('/api/admin/config', 'PUT', {
    ...empty, baseVersion: admin.configVersion, hiddenTopics: { [extra.id]: ['章甲'], [untouched.id]: [topic] },
  });
  resetReads();
  const visible = await json('/api/catalog', 'GET', undefined, '');
  assert.deepEqual(entry(visible, extra.id).typeCounts, { single: 1, blank: 1 });
  assert.deepEqual(assets, [staticPath]);
  assert.equal(bodyQueries().length, 0);
  const filtered = await json('/api/banks/' + untouched.id, 'GET', undefined, '');
  assert.equal(entry(visible, untouched.id).questionCount, filtered.questions.length);
  assert.ok(filtered.questions.length < untouched.questionCount);
  await json('/api/admin/config', 'PUT', { ...empty, baseVersion: filteredConfig.configVersion });
  const saved = await json(path, 'PUT', {
    bank: { ...extra, title: '新版', questions: [extra.questions[1]] }, baseVersion: entry(admin, extra.id).baseVersion,
  });
  assert.deepEqual(entry(await json('/api/catalog'), extra.id).typeCounts, { matching: 1 });
  const rolled = await json(path + '/rollback', 'POST', { historyId: saved.history[0].id, baseVersion: saved.version });
  assert.equal(entry(await json('/api/catalog'), extra.id).questionCount, 3);
  const restored = entry(await json('/api/admin/catalog'), extra.id);
  assert.equal(restored.overrideVersion, 3);
  assert.equal(restored.baseVersion, rolled.version);
  await json(path + '/override', 'DELETE', { baseVersion: restored.baseVersion });
  assert.equal(entry(await json('/api/catalog'), extra.id), undefined);
  assert.equal(entry(await json('/api/admin/catalog'), extra.id), undefined);
  assert.equal((await request('/api/banks/' + extra.id)).status, 404);
});

test('指定题库搜索只取目标正文，全库搜索保留排序、分页、总数与筛选项', async () => {
  resetReads();
  const search = '/api/admin/questions?bankId=';
  const found = await json(search + bank.id + '&q=' + encodeURIComponent('同题干'));
  assert.deepEqual(found.items.map((item) => item.question), bank.questions.slice(0, 2));
  assert.deepEqual(found.items.map((item) => item.baseVersion), [1, 1]);
  assert.equal(found.total, 2);
  assert.deepEqual(found.facets, { topics: ['章乙', '章甲'], examTags: ['考点'], tags: ['乙', '甲'].sort() });
  assert.equal(bodyQueries().length, 1);
  assert.deepEqual(bodyQueries()[0].args, [bank.id]);
  assert.deepEqual(assets, [staticPath]);
  resetReads();
  const single = await json(search + untouched.id + '&limit=10');
  assert.equal(single.total, untouched.questionCount);
  assert.equal(single.items[0].baseVersion, STATIC_BANK_HASHES[untouched.id]);
  assert.deepEqual(assets, [staticPath, untouched.file]);
  resetReads();
  assert.equal((await json(search + 'not-listed')).total, 0);
  assert.deepEqual(assets, [staticPath]);
  resetReads();
  const cross = await json('/api/admin/questions?offset=2&limit=10');
  assert.equal(cross.total, totalBundled - original.questionCount + 3);
  assert.deepEqual(cross.items, [
    {
      bankId: bank.id,
      subjectId: bank.subjectId,
      bankTitle: bank.title,
      baseVersion: 1,
      question: bank.questions[2],
      hidden: false,
      hiddenReason: null,
    },
    ...single.items.slice(0, 9),
  ]);
  assert.deepEqual(assets, [staticPath, ...entries.slice(1).map((b) => b.file)]);
  assert.equal(bodyQueries().length, 1);
});

test('概览空表补零，错题榜只取命中库，用户详情不取正文，多会话汇总与旧查询逐行一致', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  resetReads();
  const initial = await json('/api/admin/overview');
  for (const key of ['totalQuestionStates', 'totalMistakeMarks', 'totalMasteredMarks']) assert.equal(initial.stats[key], 0);
  assert.deepEqual(assets, [staticPath]);
  assert.equal(bodyQueries().length, 0);
  const inactive = await register('Offline');
  sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(inactive.id);
  const session = sqlite.prepare("INSERT INTO sessions VALUES (?, ?, ?, '')");
  for (const expires of [now - 1, now, now + 1000, now + 2000]) session.run(randomUUID(), student.id, expires);
  const day = 86400000;
  const start = Math.floor((now + 8 * 3600000) / day) * day - 8 * 3600000;
  const seedBucket = (userId, examId, entries) => {
    const map = {};
    let correct = 0;
    let mistakes = 0;
    let mastered = 0;
    let maxUpdated = 0;
    let maxVer = 0;
    for (const [qid, r, m, d, updatedAt, version] of entries) {
      map[qid] = [r, m, d, updatedAt, version];
      if (r === 1) correct += 1;
      if (m === 1) mistakes += 1;
      if (d === 1) mastered += 1;
      if (updatedAt > maxUpdated) maxUpdated = updatedAt;
      if (version > maxVer) maxVer = version;
    }
    sqlite.prepare(`INSERT INTO user_exam_states
      (user_id, exam_id, states_json, done_count, correct_count, mistake_count, mastered_count, updated_at, version)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(userId, examId, JSON.stringify(map), entries.length, correct, mistakes, mastered, maxUpdated, maxVer);
  };
  seedBucket(student.id, bank.id, [
    ['q1', 0, 1, 0, start - 1, 1],
    ['q2', 0, 1, 1, start - 2, 2],
  ]);
  seedBucket(inactive.id, bank.id, [['q1', 0, 0, 1, start, 1]]);
  seedBucket(student.id, 'removed', [['unknown', 0, 1, 0, start - 3, 3]]);
  const raw = JSON.parse(readFileSync('public' + untouched.file, 'utf8'));
  seedBucket(student.id, untouched.id, [
    [raw.questions[0].id, 0, 1, 0, start - 4, 4],
    [raw.questions[1].id, 0, 1, 0, start - 5, 5],
  ]);
  sqlite.prepare('INSERT INTO user_settings(user_id, updated_at, last_exam_id) VALUES (?, ?, ?)').run(student.id, now, bank.id);
  resetReads();
  const overview = await json('/api/admin/overview');
  assert.deepEqual(assets, [staticPath, untouched.file]);
  assert.equal(bodyQueries().length, 1);
  assert.equal(statements.filter(({ sql }) => /\b(?:FROM|JOIN)\s+"?question_states"?\b/i.test(sql)).length, 0);
  assert.equal(statements.filter(({ sql }) => /\buser_exam_states\b/i.test(sql)).length, 3);
  assert.equal(overview.stats.totalQuestions, totalBundled - original.questionCount + 3);
  assert.equal(overview.stats.totalBanks, entries.length + privateEntries.length);
  assert.equal(overview.stats.overriddenBanks, 1);
  assert.equal(overview.stats.activeSessions, 4);
  assert.equal(overview.stats.totalQuestionStates, 6);
  assert.equal(overview.stats.totalMistakeMarks, 5);
  assert.equal(overview.stats.totalMasteredMarks, 2);
  assert.deepEqual(overview.activity.slice(-2), [
    { dayStart: start - day, records: 5, users: 1 }, { dayStart: start, records: 1, users: 1 },
  ]);
  assert.deepEqual(overview.topMistakes.map((r) => r.stem), [
    bank.questions[0].stem, bank.questions[1].stem, '(题库中未找到此题)',
    ...raw.questions.slice(0, 2).map((q) => q.stem.slice(0, 120)),
  ]);
  assert.equal(overview.topMistakes[0].totalAttempts, 2);
  resetReads();
  const detail = await json('/api/admin/users/' + student.id);
  assert.deepEqual(assets, [staticPath]);
  assert.equal(bodyQueries().length, 0);
  assert.equal(detail.activeSessions, 3);
  assert.equal(detail.resume.examTitle, staticCatalog.subjects[0].shortName + ' · ' + bank.title);
  assert.equal(detail.exams.find((r) => r.examId === bank.id).bankQuestionCount, 3);
  assert.equal(detail.exams.find((r) => r.examId === 'removed').bankQuestionCount, null);
  resetReads();
  const { users } = await json('/api/admin/users');
  assert.equal(statements.filter(({ sql }) => /\b(?:FROM|JOIN)\s+"?question_states"?\b/i.test(sql)).length, 0);
  const userPages = statements.filter(({ sql }) => /\buser_exam_states\b/i.test(sql));
  assert.equal(userPages.length, 1);
  const sessionQuery = statements.find(({ sql }) => /\bFROM sessions\b/i.test(sql) && /\bGROUP BY user_id\b/i.test(sql));
  assert.ok(sessionQuery, 'expected grouped active-sessions query');
  const details = plan(sessionQuery);
  assert.match(details, /SEARCH sessions USING COVERING INDEX idx_sessions_user_expires \(user_id=\? AND expires_at>\?\)/);
  assert.doesNotMatch(details, /CORRELATED SCALAR SUBQUERY|SCAN sessions\b/);
  const previous = sqlite.prepare(`SELECT u.id, u.username, u.display_name AS displayName, u.role, u.created_at AS createdAt,
    (SELECT COUNT(*) FROM sessions s WHERE s.user_id=u.id AND s.expires_at>?) AS activeSessions,
    COUNT(ues.exam_id) AS syncedExams, COALESCE(SUM(ues.done_count), 0) AS questionStates,
    COALESCE(SUM(ues.mistake_count), 0) AS mistakeCount,
    COALESCE(SUM(ues.mastered_count), 0) AS masteredCount,
    MAX(COALESCE(MAX(ues.updated_at),0), COALESCE(MAX(us.updated_at),0)) AS lastSyncAt
    FROM users u LEFT JOIN user_exam_states ues ON ues.user_id=u.id LEFT JOIN user_settings us ON us.user_id=u.id
    GROUP BY u.id ORDER BY u.id ASC LIMIT 500`).all(now).map((row) => {
    const isSuper = row.username === 'zhoushoutong';
    return {
      ...row,
      role: isSuper ? 'super_admin' : row.role,
      permissions: isSuper ? [...ADMIN_PERMISSIONS] : [],
      fallbackEnabled: isSuper,
      fallbackGrantedAt: null,
      fallbackCodeId: null,
      lastSyncAt: row.lastSyncAt || null,
    };
  });
  assert.deepEqual(users, previous);
  assert.deepEqual(overview.users, previous.map(({ activeSessions, ...rest }) => rest));
});

test('讲解键与页面会话键随正确答案、选项文案、顺序、详细解析、提示版本隔离，命中不扣量', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    calls.push(JSON.parse(body).messages[1].content);
    return Response.json({ choices: [{ message: { content: '讲解' + calls.length } }] });
  });
  const input = { bankId: bank.id, questionId: 'q1' };
  const explain = (optionOrder) => json('/api/ai/explain', 'POST', { ...input, optionOrder }, student.cookie);
  const admin = await json('/api/admin/catalog');
  let baseVersion = entry(admin).baseVersion;
  const edit = async (q) => {
    const saved = await json(adminBank + '/questions/q1', 'PUT', { ...q, baseVersion });
    baseVersion = saved.version;
  };
  const keys = new Set();
  const q = structuredClone(bank.questions[0]);
  async function missAndHit(order) {
    const key = aiQuestionSessionKey(bank.id, q, order);
    assert.equal(JSON.parse(key)[0], AI_EXPLAIN_PROMPT_VERSION);
    assert.ok(!keys.has(key));
    keys.add(key);
    const response = await explain(order);
    assert.equal(response.cached, false);
    assert.equal(response.text, '讲解' + keys.size);
    assert.deepEqual(await explain(order), { ...response, cached: true });
    assert.equal(calls.length, keys.size);
    assert.equal(key, aiQuestionSessionKey(bank.id, structuredClone(q), order));
  }
  await missAndHit();
  assert.match(calls[0], /标准答案：A/);
  q.correctAnswer = 'B';
  await edit(q);
  await missAndHit();
  assert.match(calls[1], /标准答案：B/);
  q.options[0].text = '新选项';
  await edit(q);
  await missAndHit();
  assert.match(calls[2], /A\. 新选项/);
  q.answerFormats.detail = '新解析';
  await edit(q);
  await missAndHit();
  assert.match(calls[3], /参考解析：新解析/);
  const order = ['B', 'A'];
  await missAndHit(order);
  assert.match(calls[4], /A\. 二；B\. 新选项/);
  assert.match(calls[4], /标准答案：A/);
  const prefix = 'explain:' + AI_EXPLAIN_PROMPT_VERSION + ':';
  const cache = sqlite.prepare('SELECT cache_key FROM ai_cache').all();
  assert.equal(cache.length, calls.length);
  assert.ok(cache.every((r) => r.cache_key.startsWith(prefix)));
  // 仅将已有行改成旧提示版本，模型输入不变也必须重新生成。
  sqlite.prepare("UPDATE ai_cache SET cache_key=replace(cache_key, ?, 'explain:old:')").run(prefix);
  assert.equal((await explain(order)).cached, false);
  assert.equal((await explain(order)).cached, true);
  assert.equal(calls.length, 6);
  assert.equal((await json('/api/ai/quota', 'GET', undefined, student.cookie)).explain.used, 6);
  const hidden = await json('/api/admin/config', 'PUT', { ...empty, baseVersion: admin.configVersion, hiddenBanks: [bank.id] });
  const denied = await request('/api/ai/explain', { method: 'POST', headers: { Cookie: student.cookie },
    body: JSON.stringify({ ...input, optionOrder: order }) });
  assert.equal(denied.status, 404);
  await json('/api/admin/config', 'PUT', { ...empty, baseVersion: hidden.configVersion });
  await json(adminBank + '/override', 'DELETE', { baseVersion });
  const restored = entry(await json('/api/catalog'));
  assert.equal(restored.loadMode, 'static');
  assert.deepEqual(restored.typeCounts, original.typeCounts);
  assert.equal(entry(await json('/api/admin/catalog')).isOverridden, false);
});

test('反馈轮询一次 SQL 与一次 KV 读取，时间和待处理数均命中索引，续期和恢复使用同一快照', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let stored = { mutedUntil: now, lastMutedAt: now - FEEDBACK_NOTIFY_MUTE_MS, lastNotifyByUser: {} };
  let reads = 0, writes = 0;
  t.after(() => { delete env.OPS_KV; });
  env.OPS_KV = {
    async get(key) { assert.equal(key, 'feedback_notify_state'); reads++; return JSON.stringify(stored); },
    async put(key, value) { assert.equal(key, 'feedback_notify_state'); writes++; stored = JSON.parse(value); },
  };
  const path = '/api/feedback-notify/state';
  assert.equal((await request(path)).status, 401);
  const poll = async () => {
    const previous = reads;
    resetReads();
    const res = await request(path, { headers: { Authorization: 'Bearer ' + env.FEEDBACK_NOTIFY_TOKEN } });
    assert.equal(res.status, 200);
    assert.equal(reads - previous, 1);
    const queries = statements.filter(({ sql }) => /^\s*SELECT/i.test(sql));
    assert.equal(queries.length, 1);
    const details = plan(queries[0]);
    assert.match(details, /SEARCH feedback USING COVERING INDEX idx_feedback_created \(created_at>\?\)/);
    assert.match(details, /SEARCH feedback USING COVERING INDEX idx_feedback_status_type \(status=\?\)/);
    assert.doesNotMatch(details, /SCAN feedback/);
    return res.json();
  };
  const insert = sqlite.prepare(`INSERT INTO feedback
    (user_id,nickname,type,title,content,context_json,status,match_key,created_at,updated_at)
    VALUES (?, 'user', 'bug', 'test', 'content', '{}', ?, '', ?, ?)`);
  for (let i = 0; i < 12; i++) insert.run(student.id, i === 0 ? 'done' : 'pending', now - 3600001 + i, now);
  const extended = await poll();
  assert.deepEqual(extended, {
    latestId: 12, pendingCount: 11, lastHourCount: 11, hourlyLimit: 10, muted: true,
    mutedUntil: now + FEEDBACK_NOTIFY_MUTE_MS, lastMutedAt: now, serverTime: now,
  });
  assert.equal(extended.mutedUntil, stored.mutedUntil);
  assert.deepEqual(await poll(), extended);
  assert.equal(writes, 1);
  now = stored.mutedUntil;
  const resumed = await poll();
  assert.equal(resumed.lastHourCount, 0);
  assert.equal(resumed.muted, false);
  assert.equal(resumed.mutedUntil, 0);
  assert.equal(stored.mutedUntil, 0);
  assert.equal(resumed.lastMutedAt, extended.lastMutedAt);
  assert.equal(writes, 2);
});

test('其他实例在缓存期改题或恢复静态，检索基线与正文一致且下次目录重读摘要', async () => {
  const saved = await json(adminBank, 'PUT', { bank, baseVersion: STATIC_BANK_HASHES[bank.id] });
  const cached = entry(await json('/api/admin/catalog'));
  assert.equal(cached.isOverridden, true);
  assert.equal(cached.baseVersion, saved.version);
  // 模拟另一实例更新主表并触发 0016，本实例仍持有旧的目录版本。
  sqlite.prepare(`UPDATE admin_banks SET version = version + 1,
    bank_json = json_set(bank_json, '$.version', version + 1, '$.questions[0].stem', '跨实例修改')
    WHERE bank_id = ?`).run(bank.id);
  resetReads();
  const changed = await json('/api/admin/questions?limit=10');
  assert.equal(changed.items[0].question.stem, '跨实例修改');
  assert.equal(changed.items[0].baseVersion, saved.version + 1);
  assert.equal(bodyQueries().length, 1);
  assert.equal(entry(await json('/api/admin/catalog')).baseVersion, saved.version + 1);
  sqlite.prepare('DELETE FROM admin_banks WHERE bank_id = ?').run(bank.id);
  resetReads();
  const search = await json('/api/admin/questions?limit=10');
  assert.equal(search.total, totalBundled);
  assert.equal(search.items[0].bankTitle, original.title);
  assert.equal(search.items[0].baseVersion, STATIC_BANK_HASHES[bank.id]);
  assert.equal(assets.filter((path) => path === original.file).length, 1);
  assert.equal(entry(await json('/api/catalog')).loadMode, 'static');
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(sqlite.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
