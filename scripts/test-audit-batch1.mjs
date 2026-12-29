import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { after, before, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { createServer } from 'vite';

import { db, sqlite, migrate } from './worker-sqlite.mjs';
const { default: worker, PkRoom } = await import('../src/worker/index.ts');
const { sessions } = await import('../src/worker/db/schema.ts');
const { consumeAiQuota, setAiDefaults, getAiDefaults } = await import('../src/worker/lib/ai-quota.ts');
const { verifyPassword } = await import('../src/worker/lib/crypto.ts');
const { notifyNewFeedback } = await import('../src/worker/lib/feedback-notify.ts');
const env = { DB: db, WORKBUDDY_KEY: randomUUID() };
const request = (path, cookie, body, method = body === undefined ? 'GET' : 'POST', bindings = env) =>
  worker.request(path, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, bindings);
const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0];
async function register(username) {
  const res = await request('/api/auth/register', '', { username, password: randomUUID() });
  assert.equal(res.status, 201);
  return { cookie: cookieOf(res), id: (await res.json()).user.id };
}
const server = await createServer({
  cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-audit',
  configFile: false, logLevel: 'error', appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  plugins: [svelte({ compilerOptions: { generate: 'client' } })],
  resolve: { conditions: ['browser', 'module', 'import', 'default'] },
  ssr: { resolve: { conditions: ['browser', 'module', 'import', 'default'] } },
});
const { createSyncStore } = await server.ssrLoadModule('/src/client/stores/sync.svelte.ts');
const { createQuizStore } = await server.ssrLoadModule('/src/client/stores/quiz.svelte.ts');
const { createMockPaperStore } = await server.ssrLoadModule('/src/client/stores/mock-papers.svelte.ts');
after(() => server.close());

let admin, student;
before(async () => {
  migrate();
  admin = await register('Reviewer');
  sqlite.prepare("UPDATE users SET username = 'zhoushoutong', role = 'admin' WHERE id = ?").run(admin.id);
  student = await register('Student');
});
after(() => sqlite.close());

test('0014 可重跑，SQLite 与 Drizzle 的 sessions 索引列序相同', () => {
  sqlite.exec(readFileSync('drizzle/migrations/0014_sessions_user_expires_index.sql', 'utf8'));
  const expected = ['user_id', 'expires_at'];
  assert.deepEqual(sqlite.prepare("PRAGMA index_info('idx_sessions_user_expires')").all().map((r) => r.name), expected);
  const index = getTableConfig(sessions).indexes.find((i) => i.config.name === 'idx_sessions_user_expires');
  assert.deepEqual(index.config.columns.map((c) => c.name), expected);
});

test('超长选区、非法消息、未配置模型和零额度不扣量，并发争抢只放行上限次数', async () => {
  const limits = { ask: 3, grade: 0, explain: 10 };
  await setAiDefaults(env, limits);
  assert.deepEqual(await getAiDefaults(env), limits);
  const messages = [{ role: 'user', content: '测试' }];
  const ask = '/api/ai/ask';
  assert.equal((await request(ask, student.cookie, { messages, selection: '选'.repeat(2001) })).status, 400);
  assert.equal((await request(ask, student.cookie, { messages: [null] })).status, 400);
  assert.equal((await request(ask, student.cookie, { messages }, 'POST', { DB: db })).status, 503);
  assert.equal(await consumeAiQuota(env, student.id, 'grade'), false);
  assert.equal(await consumeAiQuota(env, student.id, 'ask', AbortSignal.abort()), false);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM ai_usage').get().n, 0);
  const results = await Promise.all(Array.from({ length: 24 }, () => consumeAiQuota(env, student.id, 'ask')));
  assert.equal(results.filter(Boolean).length, 3);
  assert.equal(sqlite.prepare('SELECT count FROM ai_usage WHERE user_id = ?').get(student.id).count, 3);
  assert.equal((await request(ask, student.cookie, { messages })).status, 429);
});

test('改卷校验失败和讲解缓存命中都不扣量，反馈在 D1 返回前取消会退回额度', async (t) => {
  const user = await register('CacheUser');
  const question = { id: 'q1', type: 'judge', stem: '判断题', correctAnswer: 'T', topic: '判断' };
  const bindings = { ...env, ASSETS: { fetch: () => Response.json({ id: 'sample', subjectId: 'demo', questions: [question] }) } };
  const model = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: '讲解' } }] }));
  const call = (kind, body) => request('/api/ai/' + kind, user.cookie, body, 'POST', bindings);
  const input = { bankId: 'sample', questionId: 'q1' };
  assert.equal((await call('grade', { ...input, answer: 'T' })).status, 400);
  assert.equal((await call('explain', { ...input, questionId: 'missing' })).status, 404);
  assert.equal((await (await call('explain', input)).json()).cached, false);
  assert.equal((await (await call('explain', input)).json()).cached, true);
  assert.equal(model.mock.callCount(), 1);
  const controller = new AbortController();
  const cancelOnInsert = { ...db, prepare(sql) {
    const stmt = db.prepare(sql);
    if (sql.includes('INSERT INTO ai_usage')) {
      stmt.all = async () => { const result = stmt.execute(); controller.abort(); return result; };
    }
    return stmt;
  } };
  assert.equal(await consumeAiQuota({ DB: cancelOnInsert }, user.id, 'ask', controller.signal), false);
  const quota = await (await request('/api/ai/quota', user.cookie)).json();
  assert.deepEqual([quota.ask.used, quota.grade.used, quota.explain.used], [0, 0, 1]);
});

test('配置 PUT 拒绝缺字段和错误类型，保留旧客户端未传项，允许显式清空，损坏时拒绝覆盖', async () => {
  let baseVersion = 0;
  const put = async (body) => {
    const payload = body && !Array.isArray(body) ? { ...body, baseVersion } : body;
    const response = await request('/api/admin/config', admin.cookie, payload, 'PUT');
    if (response.ok) baseVersion = (await response.json()).configVersion;
    return response;
  };
  const read = () => sqlite.prepare("SELECT value_json FROM admin_config WHERE key = 'global'").get().value_json;
  const required = { hiddenSubjects: ['one'], hiddenBanks: ['bank'], hiddenTopics: { bank: ['topic'] },
    defaultMockSources: { one: { enabledBankIds: ['bank'], disabledTopics: ['legacy'] } } };
  const full = { ...required, preloadBankId: 'bank', subjectNames: { one: '科目' } };
  assert.equal((await put(full)).status, 200);
  const original = read();
  for (const body of [null, [], {}, ...Object.keys(required).map((key) => ({ ...full, [key]: undefined })),
    { ...required, hiddenBanks: [3] }, { ...required, hiddenTopics: { bank: null } },
    { ...required, defaultMockSources: { one: { enabledBankIds: 'x' } } },
    { ...required, subjectNames: [] }, { ...required, preloadBankId: false }]) {
    assert.equal((await put(body)).status, 400);
    assert.equal(read(), original);
  }
  assert.equal((await put({ ...required, defaultMockSources: { one: { enabledBankIds: ['bank'] } } })).status, 200);
  assert.deepEqual(JSON.parse(read()), full);
  const empty = { hiddenSubjects: [], hiddenBanks: [], hiddenTopics: {}, defaultMockSources: {}, subjectNames: {} };
  assert.equal((await put(empty)).status, 200);
  assert.deepEqual(JSON.parse(read()), { ...empty, preloadBankId: 'bank' });
  const unavailable = { ...db, prepare(sql) {
    if (/select .* from "admin_config"/i.test(sql)) throw new Error('unavailable');
    return db.prepare(sql);
  } };
  const beforeFailure = read();
  assert.equal((await request('/api/admin/config', admin.cookie, { ...full, baseVersion }, 'PUT', { DB: unavailable })).status, 503);
  assert.equal(read(), beforeFailure);
  for (const broken of ['null', '{', '{"hiddenBanks":false}']) {
    sqlite.prepare("UPDATE admin_config SET value_json = ? WHERE key = 'global'").run(broken);
    assert.equal((await put(full)).status, 503);
    assert.equal(read(), broken);
    assert.equal((await request('/api/admin/catalog', admin.cookie)).status, 503);
  }
  sqlite.prepare("UPDATE admin_config SET value_json = ? WHERE key = 'global'").run(original);
  assert.equal((await put(empty)).status, 200);
});

test('入口、遥测和异步通知日志只包含白名单字段，不泄露绑定值或异常内容', async (t) => {
  const marker = randomUUID();
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  const failure = Object.assign(new Error('SELECT params: ' + marker, { cause: marker }), { name: marker });
  const broken = { DB: { prepare() { return { bind() { return this; }, raw() { throw failure; }, all() { throw failure; } }; } } };
  const cookie = 'exam_sid=' + marker;
  assert.equal((await request('/api/auth/me?test=' + marker, cookie, undefined, 'GET', broken)).status, 500);
  const beacon = await request('/api/telemetry/beacon', cookie, { type: 'visit', clientId: randomUUID() }, 'POST', broken);
  assert.equal(beacon.status, 200);
  await notifyNewFeedback(broken, { title: marker, content: marker });
  assert.equal(JSON.stringify(logs).includes(marker), false);
  const entries = logs.map((args) => {
    assert.equal(args.length, 1);
    const entry = JSON.parse(args[0]);
    assert.ok(Object.keys(entry).every((k) => ['event', 'route', 'status', 'category'].includes(k)));
    return entry;
  });
  assert.deepEqual(entries.map((e) => e.event), ['worker-error', 'telemetry-write', 'feedback-notify']);
  assert.equal(entries[0].route, '/api/auth/me');
  assert.equal(entries[0].status, 500);
});

test('签发与重置各自原子提交，占用失败无副作用，末句失败全回滚，同毫秒仅一个请求成功', async (t) => {
  const user = await register('ResetUser');
  const issue = () => request('/api/admin/users/' + user.id + '/password-reset-code', admin.cookie, {});
  const reset = (code, newPassword = randomUUID()) => request('/api/auth/reset-password', '', { username: 'ResetUser', code, newPassword });
  const snapshot = () => ({
    user: sqlite.prepare('SELECT password_salt, password_hash FROM users WHERE id = ?').get(user.id),
    sessions: sqlite.prepare('SELECT * FROM sessions WHERE user_id = ?').all(user.id),
    codes: sqlite.prepare('SELECT * FROM password_reset_codes WHERE user_id = ? ORDER BY id').all(user.id),
  });
  const { code, createdAt, expiresAt } = await (await issue()).json();
  assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.equal(expiresAt - createdAt, 86400000);
  const initial = snapshot();
  sqlite.exec("CREATE TRIGGER no_issue BEFORE INSERT ON password_reset_codes BEGIN SELECT RAISE(ABORT, 'issue'); END");
  assert.equal((await issue()).status, 500);
  assert.deepEqual(snapshot(), initial);
  sqlite.exec('DROP TRIGGER no_issue');
  sqlite.exec('CREATE TRIGGER no_claim BEFORE UPDATE ON password_reset_codes BEGIN SELECT RAISE(IGNORE); END');
  const refused = await reset(code);
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.has('set-cookie'), false);
  assert.deepEqual(snapshot(), initial);
  sqlite.exec('DROP TRIGGER no_claim');
  sqlite.exec("CREATE TRIGGER no_login BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'session'); END");
  const failed = await reset(code);
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.has('set-cookie'), false);
  assert.deepEqual(snapshot(), initial);
  sqlite.exec('DROP TRIGGER no_login');

  const fixedTime = Date.now();
  t.mock.method(Date, 'now', () => fixedTime);
  const passwords = [randomUUID(), randomUUID()];
  const responses = await Promise.all(passwords.map((password) => reset(code.toLowerCase(), password)));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  const winner = responses.findIndex((r) => r.ok);
  assert.equal(responses[1 - winner].headers.has('set-cookie'), false);
  const cookie = cookieOf(responses[winner]);
  assert.match(cookie, /^exam_sid=/);
  const next = snapshot();
  assert.equal(next.codes[0].used_at, fixedTime);
  assert.equal(next.sessions.length, 1);
  assert.equal(await verifyPassword(passwords[winner], next.user.password_salt, next.user.password_hash), true);
  assert.equal((await (await request('/api/auth/me', user.cookie)).json()).user, null);
  assert.equal((await (await request('/api/auth/me', cookie)).json()).user.id, user.id);
  assert.equal((await reset(code)).status, 400);
  const { code: previous } = await (await issue()).json();
  const { code: current } = await (await issue()).json();
  assert.equal(snapshot().codes.filter((r) => r.used_at === null).length, 1);
  assert.equal((await reset(previous)).status, 400);
  for (let i = 0; i < 5; i++) assert.equal((await reset('wrong')).status, 400);
  assert.equal(snapshot().codes.at(-1).attempts, 5);
  assert.equal((await reset(current)).status, 400);
  assert.deepEqual(snapshot().user, next.user);
});

class LocalStorage {
  data = new Map();
  full = false;
  getItem(key) { return this.data.get(key) ?? null; }
  removeItem(key) { this.data.delete(key); }
  setItem(key, value) {
    if (this.full) throw new DOMException('full', 'QuotaExceededError');
    this.data.set(key, value);
  }
}

const paperInput = {
  bankId: 'bank', subjectId: 'subject', blueprintTitle: '测试', durationMinutes: 30, totalMax: 10,
  items: ['first', 'missing'].map((qid, globalIndex) => ({ qid, sectionId: 'section', type: 'short',
    sectionTitle: '简答', score: 5, globalIndex, indexInSection: globalIndex + 1, sectionCount: 2 })),
};
const progress = { submitted: false, selfScores: {}, objectiveResults: {}, objectiveScore: 0,
  subjectiveScore: 0, totalScore: 0, drafts: {} };

test('第 41 套保留全部未交卷，后续只淘汰最早的已交卷', () => {
  const storage = new LocalStorage();
  const store = createMockPaperStore({ storage });
  const created = Array.from({ length: 41 }, () => store.createFromDrawn(paperInput));
  assert.equal(createMockPaperStore({ storage }).papers.length, 41);
  assert.deepEqual(store.papers.map((p) => p.id), created.map((p) => p.id).reverse());
  for (const i of [2, 4, 6]) store.syncProgress(created[i].id, { ...progress, submitted: true });
  const added = store.createFromDrawn(paperInput);
  assert.equal(added.persisted, true);
  const reloaded = createMockPaperStore({ storage });
  assert.equal(reloaded.papers.length, 40);
  assert.equal(reloaded.papers[0].id, added.id);
  assert.equal(reloaded.papers.at(-1).id, created[0].id);
  assert.equal(reloaded.getById(created[2].id), null);
  assert.equal(reloaded.getById(created[4].id), null);
  assert.ok(reloaded.getById(created[6].id));
});

test('真实 QuizStore 打开缺题卷，修改和清空只影响能加载的题', () => {
  const storage = new LocalStorage();
  const sync = createSyncStore({ storage, autoAttachListeners: false });
  const mockPapers = createMockPaperStore({ storage });
  const paper = mockPapers.createFromDrawn(paperInput);
  const draft = { selectedOptions: [], blankInputs: [], shortDraft: '原答案' };
  mockPapers.syncProgress(paper.id, { ...progress, drafts: { first: draft, missing: draft }, optionOrders: { missing: ['B', 'A'] } });
  const quiz = createQuizStore({ storage, sync, mockPapers });
  const bank = { id: 'bank', subjectId: 'subject', title: '测试', version: 2,
    questions: [{ id: 'first', type: 'short', stem: '测试题', topic: '测试', correctAnswer: '答' }] };
  quiz.loadBank(bank, { mode: 'mock', savedMockPaper: mockPapers.getById(paper.id) });
  assert.deepEqual(quiz.currentSetIds, ['first']);
  const reload = () => createMockPaperStore({ storage }).getById(paper.id);
  quiz.setShortDraft('修改');
  quiz.flushPendingMockPersist();
  assert.equal(reload().drafts.first.shortDraft, '修改');
  assert.deepEqual(reload().drafts.missing, draft);
  quiz.clearSetDrafts();
  assert.equal(reload().drafts.first, undefined);
  assert.deepEqual(reload().drafts.missing, draft);
  assert.deepEqual(reload().optionOrders.missing, ['B', 'A']);
  assert.equal(reload().items.length, 2);
  storage.full = true;
  assert.match(quiz.submitMockExam().saveError, /未保存/);
  assert.equal(reload().submitted, false);
  storage.full = false;
  quiz.flushPendingMockPersist();
  assert.equal(reload().submitted, true);
  assert.deepEqual(reload().drafts.missing, draft);
  sync.destroy();
});

test('配额耗尽时新建和更新均报未保存，内存保留，快照待发且可重试落盘', () => {
  const storage = new LocalStorage();
  const store = createMockPaperStore({ storage });
  storage.full = true;
  const created = store.createFromDrawn(paperInput);
  assert.equal(created.persisted, false);
  assert.match(store.lastError, /未保存.*内存.*刷新/);
  const patch = { ...progress, drafts: { first: { selectedOptions: [], blankInputs: [], shortDraft: '作答' } } };
  assert.equal(store.syncProgress(created.id, patch), false);
  assert.equal(store.getById(created.id).drafts.first.shortDraft, '作答');
  assert.equal(createMockPaperStore({ storage }).getById(created.id), null);
  const sync = createSyncStore({ storage, autoAttachListeners: false });
  sync.updateQuestionState('bank', 'first', { isMistake: true });
  assert.match(sync.lastError, /未保存/);
  assert.equal(sync.pendingChangeCount, 1);
  storage.full = false;
  sync.destroy(); // 模拟 pagehide 再次 flush，没有新编辑也要重试上次失败的快照。
  assert.equal(sync.lastError, null);
  const restored = createSyncStore({ storage, autoAttachListeners: false });
  assert.equal(restored.pendingChangeCount, 1);
  restored.destroy();
  assert.equal(store.syncProgress(created.id, patch), true);
  assert.equal(store.lastError, null);
  assert.equal(createMockPaperStore({ storage }).getById(created.id).drafts.first.shortDraft, '作答');
  assert.match(readFileSync('src/client/App.svelte', 'utf8'), /role="alert">[^]*?mockPaperStore\.lastError/);
  assert.match(readFileSync('src/client/pages/Quiz.svelte', 'utf8'), /if \(created\.persisted\) showToast\(.*保存到科目书架/);
});

test('App 登录后同步走远端并带设备令牌，Web 仍使用同源 cookie', async t => {
  const calls = [];
  const options = {
    storage: new LocalStorage(), autoAttachListeners: false,
    async fetch(url, init) {
      const res = await worker.request(url, init, env);
      const bearer = new Headers(init.headers).get('Authorization')?.startsWith('Bearer ') ?? false;
      calls.push({ url, credentials: init.credentials, bearer, status: res.status });
      return res;
    },
  };
  const web = createSyncStore(options);
  t.after(() => web.destroy());
  await web.ready;
  await web.checkSession();
  assert.deepEqual(calls.pop(), { url: '/api/auth/me', credentials: 'same-origin', bearer: false, status: 200 });

  globalThis.window = { __TAURI_INTERNALS__: {} };
  t.after(() => { delete globalThis.window; });
  const app = createSyncStore({ ...options, baseUrl: 'https://other.example/' });
  t.after(() => app.destroy());
  await app.ready;
  assert.equal((await app.register('sync-device', randomUUID())).ok, true);
  assert.deepEqual(calls.at(-1), {
    url: 'https://exam.zhoushoutong.us.ci/api/sync', credentials: 'omit', bearer: true, status: 200,
  });
  await app.logout();
  assert.deepEqual(calls.at(-1), {
    url: 'https://exam.zhoushoutong.us.ci/api/auth/device-revoke', credentials: 'omit', bearer: true, status: 200,
  });
  const afterLogout = calls.length;
  assert.equal(await app.checkSession(), null);
  assert.equal(app.localOwnerId, 0);
  assert.equal(calls.length, afterLogout);
});

test('PK 终止码不因 online / visibility 复活，1006 按退避时间最多重连 8 次', async () => {
  const { pkReconnectDelayMs } = await import('../src/client/lib/pk.ts');
  const page = readFileSync('src/client/pages/PkRoom.svelte', 'utf8');
  const constants = page.slice(page.indexOf('const TERMINAL_CLOSE_CODES'), page.indexOf('type ConnStatus'));
  const cleanup = page.slice(page.indexOf('function clearReconnectTimer'), page.indexOf('function resetMatchLocalState'));
  const effect = page.slice(page.lastIndexOf('$effect(', page.indexOf('let disposed = false')), page.indexOf('function submitNameGate'));
  // 执行页面的连接副作用，另检查终止变量在副作用内且未绑定 rune（VM 不模拟响应式调度）。
  assert.match(effect, /let terminalClose = false;/);
  assert.doesNotMatch(page, /terminalClose\s*=\s*\$state/);
  const step = () => new Promise((resolve) => setImmediate(resolve));
  for (const code of [4001, 4004, 4009, 1006]) {
    const sockets = [], timers = [];
    const window = new EventTarget(), document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    let dispose;
    class TestSocket { constructor() { sockets.push(this); } }
    runInNewContext(stripTypeScriptTypes(constants + cleanup + effect), {
      pkReconnectDelayMs, isAppShell: () => false, advanceTimer: null, copyTimer: null,
      normalizedCode: 'ROOM01', activeName: '玩家', playerId: 'test', needsNameGate: false,
      $effect(fn) { dispose = fn(); }, untrack(fn) { return fn(); }, window, document, reconnectTimer: null, wsRef: null,
      fetchPkRoomMeta: async () => ({}), getPkSessionToken: () => null, getPkRoomSession: () => ({ playerId: 'test', token: null }), savePkRoomSession() {}, resetPkRoomSession() {}, openPkRoomSocket: () => new TestSocket(),
      WebSocket: TestSocket,
      setTimeout(fn, ms) { timers.push({ fn, ms }); return 1; }, clearTimeout() {},
    });
    await step();
    const delays = code === 1006 ? [500, 1000, 2000, 4000, 8000, 8000, 8000, 8000] : [];
    for (let i = 0; i <= delays.length; i++) {
      assert.equal(sockets.length, i + 1);
      sockets[i].onopen();
      sockets[i].onclose({ code });
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      await step();
      assert.equal(sockets.length, i + 1);
      if (i === delays.length) break;
      assert.equal(timers.length, 1);
      const timer = timers.shift();
      assert.equal(timer.ms, delays[i]);
      timer.fn();
      await step();
    }
    assert.equal(timers.length, 0);
    dispose();
  }
});

// 让真实 PkRoom 在每次事件时都重新从持久化快照加载，避免共享引用掩盖漏存。
function raceFixture(t) {
  let now = 1800000000000, alarmAt;
  const start = now;
  t.mock.method(Date, 'now', () => now);
  const data = new Map();
  const storage = {
    get(key) { return structuredClone(data.get(key)); },
    put(key, value) { data.set(key, structuredClone(value)); },
    delete(key) { return data.delete(key); },
    deleteAll() { data.clear(); },
    setAlarm(time) { alarmAt = time; },
  };
  const players = ['host', 'viewer', 'other'].map((id) => ({
    id, name: id, connected: true, score: 0, answered: 0, correct: 0, totalTimeMs: 0,
  }));
  const sockets = players.map(({ id }) => ({
    readyState: WebSocket.OPEN, states: [], deserializeAttachment: () => ({ playerId: id }),
    close() { this.readyState = WebSocket.CLOSED; },
    send(raw) { const msg = JSON.parse(raw); if (msg.type === 'state') this.states.push(msg.state); },
  }));
  const [host, viewer, other] = sockets;
  const ctx = { storage, getWebSockets: () => sockets.filter((s) => s.readyState === WebSocket.OPEN),
    blockConcurrencyWhile: (fn) => fn() };
  const instance = () => Object.assign(new PkRoom(), { ctx, env });
  storage.put('room', { roomCode: 'ROOM01', hostId: 'host', subjectId: 'subject', bankId: 'bank', bankTitle: '测试',
    mode: 'race', createdAt: start, startedAt: start, finishedAt: null, status: 'playing', players, duel: null,
    questions: [{ id: 'q1', index: 0, type: 'judge', stem: '判断', options: [{ key: 'T', text: '对' }], correctAnswer: 'T' }],
  });
  const send = (socket, type) => instance().webSocketMessage(socket, JSON.stringify({ type, questionIndex: 0, choice: ['T'] }));
  return { host, viewer, other, send, start, storage, room: () => storage.get('room'), deadline: () => alarmAt,
    at(ms) { now = start + ms; }, alarm: () => instance().alarm(),
    disconnect: (ws) => instance().webSocketClose(ws, 1006, '', false),
    reconnect(ws) { ws.readyState = WebSocket.OPEN; return instance().reconcileConnections(); },
  };
}

test('竞速房主掉线，宽限内重连可继续，再次断线后到期结算，重赛选出在座主持人', async (t) => {
  const r = raceFixture(t);
  await r.disconnect(r.host);
  await r.send(r.viewer, 'answer');
  await r.send(r.other, 'answer');
  assert.equal(r.deadline(), r.start + 120000);
  r.at(119999);
  await r.alarm();
  assert.equal(r.room().status, 'playing');
  assert.equal(r.room().players[0].offlineSince, r.start);
  await r.reconnect(r.host);
  assert.equal(r.room().players[0].offlineSince, undefined);
  assert.equal(r.deadline(), r.start + 300000, '仍在竞速，下一次唤醒为五分钟总时限');
  r.at(121000);
  await r.disconnect(r.host);
  r.at(122000);
  await r.disconnect(r.host);
  assert.equal(r.deadline(), r.start + 241000);
  r.at(241000);
  await r.alarm();
  assert.equal(r.room().status, 'finished');
  const state = r.viewer.states.at(-1);
  assert.equal(state.status, 'finished');
  assert.equal(state.players.find((p) => p.id === 'viewer').score, 150);
  assert.ok(state.players.every((p) => !('offlineSince' in p)));
  await r.send(r.viewer, 'rematch_request');
  await r.send(r.other, 'rematch_accept');
  assert.equal(r.room().status, 'playing');
  assert.equal(r.room().hostId, 'viewer');
  assert.deepEqual(r.room().players.map((p) => p.score), [0, 0]);
});

test('竞速等未完成的在线玩家，跳过已过宽限，最后一人答完即结算', async (t) => {
  const r = raceFixture(t);
  await r.disconnect(r.host);
  r.at(1000);
  await r.disconnect(r.other);
  assert.equal(r.deadline(), r.start + 120000);
  r.at(120000);
  await r.alarm();
  assert.equal(r.deadline(), r.start + 121000);
  r.at(121000);
  await r.alarm();
  assert.equal(r.room().status, 'playing');
  assert.equal(r.deadline(), r.start + 300000, '仍在竞速，下一次唤醒为五分钟总时限');
  await r.send(r.viewer, 'answer');
  assert.equal(r.viewer.states.at(-1).status, 'finished');
});

test('竞速 alarm 延迟到 TTL 时，先广播成绩和作答再清空房间', async (t) => {
  const r = raceFixture(t);
  await r.send(r.viewer, 'answer');
  await r.send(r.other, 'answer');
  await r.disconnect(r.host);
  r.at(86400000);
  await r.alarm();
  const last = r.viewer.states.at(-1);
  assert.equal(last.status, 'finished');
  assert.equal(last.myAnswers.length, 1);
  assert.equal(r.room(), undefined);
});
