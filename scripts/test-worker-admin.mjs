import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { startTestWorker } from './worker-harness.mjs';
import staticCatalog from '../public/banks/catalog.json' with { type: 'json' };

// 静态题库持续合并更新；用独立的构建目录核对 API，不能写死旧库题数。
const catalogBanks = staticCatalog.subjects.flatMap((s) => s.banks);
const coaCount = catalogBanks.find((b) => b.id === 'coa-exam').questionCount;
const sqtCount = catalogBanks.find((b) => b.id === 'sqt-401').questionCount;

const TEST_ADMIN_SECRET = 'exam-hub-test-secret-' + randomUUID();

let worker, db;
beforeEach(async (t) => {
  const fixture = await startTestWorker({ ADMIN_SECRET: TEST_ADMIN_SECRET });
  t.after(fixture.close);
  ({ worker, db } = fixture);
});

function req(path, { method = 'GET', body, cookie = '' } = {}) {
  return worker.fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function loginAsAdmin() {
  const res = await req('/api/admin/login', {
    method: 'POST',
    body: { secret: TEST_ADMIN_SECRET },
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /eh_admin_sid=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  return setCookie.split(';')[0];
}

test('public /api/catalog and /api/banks/:id fall back to static assets and serve COA images', async () => {
  const catRes = await req('/api/catalog');
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();
  assert.deepEqual(cat.subjects.map((s) => s.id).sort(), staticCatalog.subjects.map((s) => s.id).sort());

  const sqt = cat.subjects.find((s) => s.id === 'sqt');
  const coa = cat.subjects.find((s) => s.id === 'coa');
  assert.ok(sqt && coa);
  assert.equal(sqt.banks.find((b) => b.id === 'sqt-401')?.questionCount, sqtCount);
  assert.equal(sqt.banks.some((b) => b.id === 'sqt-chapter-supp'), false);
  assert.equal(coa.banks.find((b) => b.id === 'coa-exam')?.questionCount, coaCount);

  const sqtMain = await (await req('/api/banks/sqt-401')).json();
  const coaBank = await (await req('/api/banks/coa-exam')).json();
  assert.equal(sqtMain.questions.length, sqtCount);
  assert.equal(coaBank.questions.length, coaCount);

  const coa47 = coaBank.questions.find((q) => q.id === 'coa-47');
  const coa64 = coaBank.questions.find((q) => q.id === 'coa-64');
  assert.ok(coa47?.stem.includes('![CPU数据通路模型图](/images/coa/cpu-datapath.webp)'));
  assert.ok(coa64?.answerFormats.detail.includes('![指令串行执行时空图](/images/coa/pipeline-serial.webp)'));
  assert.ok(coa64?.answerFormats.detail.includes('![标量流水线时空图](/images/coa/pipeline-scalar.webp)'));

  // Nonexistent bank returns 404 (not SPA index.html 200)
  const missing = await req('/api/banks/no-such-bank');
  assert.equal(missing.status, 404);

  // All 3 COA webp diagrams are served directly from static assets
  for (const img of ['cpu-datapath.webp', 'pipeline-scalar.webp', 'pipeline-serial.webp']) {
    const imgRes = await req(`/images/coa/${img}`);
    assert.equal(imgRes.status, 200, `${img} must return 200`);
    assert.match(imgRes.headers.get('content-type') || '', /image\/webp/i);
  }
});

test('admin auth middleware enforces ADMIN_SECRET cookie and blocks unauthenticated requests', async () => {
  const unauth = await req('/api/admin/overview');
  assert.equal(unauth.status, 401);

  const meBefore = await (await req('/api/admin/me')).json();
  assert.equal(meBefore.authenticated, false);
  assert.equal(meBefore.secretConfigured, true);

  const badLogin = await req('/api/admin/login', {
    method: 'POST',
    body: { secret: 'wrong-secret' },
  });
  assert.equal(badLogin.status, 401);

  const adminCookie = await loginAsAdmin();
  const meAfter = await (await req('/api/admin/me', { cookie: adminCookie })).json();
  assert.equal(meAfter.authenticated, true);
  assert.equal(meAfter.authMode, 'secret');

  const logoutRes = await req('/api/admin/logout', { method: 'POST', cookie: adminCookie });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('Set-Cookie') || '', /Max-Age=0/);
});

test('D1 bank override, duplicate ID rejection, 3-version history rollback, question CRUD, config & blueprint checks', async () => {
  const adminCookie = await loginAsAdmin();

  // 1. Reject duplicate question IDs on upload
  const dupRes = await req('/api/admin/banks/coa-exam', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      bank: {
        id: 'coa-exam',
        subjectId: 'coa',
        title: 'Bad Dup Bank',
        version: 2,
        questions: [
          { id: 'dup-1', type: 'single', topic: 'T1', stem: 'Q1', options: [{ key: 'A', text: '一' }, { key: 'B', text: '二' }], correctAnswer: 'A', answerFormats: { points: [], brief: '', detail: '' } },
          { id: 'dup-1', type: 'single', topic: 'T1', stem: 'Q2', options: [{ key: 'A', text: '一' }, { key: 'B', text: '二' }], correctAnswer: 'B', answerFormats: { points: [], brief: '', detail: '' } },
        ],
      },
    },
  });
  assert.equal(dupRes.status, 400);
  assert.match((await dupRes.json()).error, /重复题目 ID/);

  // 2. Single-question CRUD takes effect immediately on /api/banks/:id
  const initial = await (await req('/api/admin/banks/coa-exam', { cookie: adminCookie })).json();
  const addQ = await req('/api/admin/banks/coa-exam/questions', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      baseVersion: initial.baseVersion,
      id: 'coa-custom-99',
      type: 'single',
      topic: '第1章 计算机系统概论',
      examTag: '客观高频考点',
      tags: ['测试标签'],
      source: '后台在线新增',
      stem: '这是一道后台新增的测试题',
      options: [
        { key: 'A', text: '选项A' },
        { key: 'B', text: '选项B' },
      ],
      correctAnswer: 'A',
      answerFormats: { points: ['要点1'], brief: '速记', detail: '详细解析' },
    },
  });
  assert.equal(addQ.status, 201);

  const afterAdd = await (await req('/api/banks/coa-exam')).json();
  assert.equal(afterAdd.questions.length, coaCount + 1);
  assert.ok(afterAdd.questions.some((q) => q.id === 'coa-custom-99'));

  let version = (await addQ.json()).version;
  // Edit it three times to produce >3 history entries and verify pruning to 3
  for (let i = 1; i <= 3; i++) {
    const upd = await req('/api/admin/banks/coa-exam/questions/coa-custom-99', {
      method: 'PUT',
      cookie: adminCookie,
      body: {
        baseVersion: version,
        id: 'coa-custom-99',
        type: 'single',
        topic: '第1章 计算机系统概论',
        examTag: '客观高频考点',
        stem: `编辑版本 ${i}`,
        options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
        correctAnswer: 'A',
        answerFormats: { points: [], brief: '', detail: '' },
      },
    });
    assert.equal(upd.status, 200);
    version = (await upd.json()).version;
  }

  const detail = await (await req('/api/admin/banks/coa-exam', { cookie: adminCookie })).json();
  assert.equal(detail.isOverridden, true);
  assert.equal(detail.history.length, 3, 'Must retain at most 3 history versions per bank');

  // Rollback to oldest retained snapshot
  const rollbackTarget = detail.history[detail.history.length - 1];
  const rbRes = await req('/api/admin/banks/coa-exam/rollback', {
    method: 'POST',
    cookie: adminCookie,
    body: { historyId: rollbackTarget.id, baseVersion: detail.baseVersion },
  });
  assert.equal(rbRes.status, 200);

  const rollbackVersion = (await rbRes.json()).version;
  // Blueprint validation rejects over-sized count
  const badBp = await req('/api/admin/banks/coa-exam/blueprint', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      baseVersion: rollbackVersion,
      examBlueprint: {
        title: '无效蓝图',
        totalScore: 100,
        durationMinutes: 90,
        sections: [
          { id: 's1', title: '单选', type: 'single', examTag: '客观高频考点', count: 999, scorePerQuestion: 1, totalScore: 999 },
        ],
      },
    },
  });
  assert.equal(badBp.status, 400);
  assert.match((await badBp.json()).error, /题池数量不足/);

  // Global config hides a bank and hides a topic cleanly
  const hiddenTopic = afterAdd.questions.find((q) => q.topic)?.topic;
  assert.ok(hiddenTopic);
  assert.equal((await req('/api/banks/javaee-exam')).status, 200);
  const cfgRes = await req('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      baseVersion: (await (await req('/api/admin/catalog', { cookie: adminCookie })).json()).configVersion,
      hiddenSubjects: [],
      hiddenBanks: ['javaee-exam'],
      hiddenTopics: { 'coa-exam': [hiddenTopic] },
      defaultMockSources: { sqt: { enabledBankIds: ['sqt-401'] } },
    },
  });
  assert.equal(cfgRes.status, 200);

  const filteredCat = await (await req('/api/catalog')).json();
  assert.equal(filteredCat.subjects.some((s) => s.banks.some((b) => b.id === 'javaee-exam')), false);
  const hiddenBankRes = await req('/api/banks/javaee-exam');
  assert.equal(hiddenBankRes.status, 404);
  const coaFiltered = await (await req('/api/banks/coa-exam')).json();
  assert.equal(coaFiltered.questions.some((q) => q.topic === hiddenTopic), false);

  // Clear config & restore static default
  await req('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: { baseVersion: (await cfgRes.json()).configVersion, hiddenSubjects: [], hiddenBanks: [], hiddenTopics: {}, defaultMockSources: {} },
  });
  const restoreRes = await req('/api/admin/banks/coa-exam/override', {
    method: 'DELETE',
    cookie: adminCookie,
    body: { baseVersion: rollbackVersion },
  });
  assert.equal(restoreRes.status, 200);
  const restoredCat = await (await req('/api/catalog')).json();
  assert.equal(restoredCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'coa-exam').loadMode, 'static');
  const coaRestored = await (await req('/api/banks/coa-exam')).json();
  assert.equal(coaRestored.questions.length, coaCount);
});

test('overview top 10 mistakes and user progress reset work against D1', async () => {
  const adminCookie = await loginAsAdmin();

  // Register a regular student user and sync a mistake state
  const regRes = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'reset-demo', password: randomUUID() },
  });
  assert.equal(regRes.status, 201);
  const { user } = await regRes.json();
  const studentCookie = regRes.headers.get('Set-Cookie').split(';')[0];

  const syncRes = await req('/api/sync', {
    method: 'POST',
    cookie: studentCookie,
    body: {
      since: 0,
      settings: { lastExamId: 'coa-exam', lastMode: 'practice', lastQid: 'coa-47', updatedAt: Date.now() },
      changes: [
        { examId: 'coa-exam', qid: 'coa-47', result: 'other', isMistake: true, isMastered: false, updatedAt: Date.now() },
      ],
    },
  });
  assert.equal(syncRes.status, 200);

  const overview = await (await req('/api/admin/overview', { cookie: adminCookie })).json();
  assert.ok(overview.stats.totalUsers >= 1);
  assert.ok(overview.topMistakes.some((m) => m.bankId === 'coa-exam' && m.qid === 'coa-47' && m.mistakeCount >= 1));

  // 清空同时使离线队列失效，单独的后台密钥会话不能代替指定管理员账号。
  const resetPath = `/api/admin/users/${user.id}/reset`;
  assert.equal((await req(resetPath, { method: 'POST', cookie: adminCookie })).status, 401);
  const reviewer = await req('/api/auth/register', {
    method: 'POST', body: { username: 'reviewer', password: randomUUID() },
  });
  const accountCookie = reviewer.headers.get('Set-Cookie').split(';')[0];
  const reviewerId = (await reviewer.json()).user.id;
  await db.prepare("UPDATE users SET username='zhoushoutong', role='admin' WHERE id=?").bind(reviewerId).run();
  const resetRes = await req(resetPath, { method: 'POST', cookie: accountCookie });
  assert.equal(resetRes.status, 200);
  const resetBody = await resetRes.json();
  assert.equal(resetBody.clearedStates, 1);

  const countLeft = await db
    .prepare('SELECT COUNT(*) AS n FROM question_states WHERE user_id = ?')
    .bind(user.id)
    .first('n');
  assert.equal(countLeft, 0);
});

test('static/api catalog routing, _headers caching, preloadBankId, and root widgets preservation', async () => {
  const adminCookie = await loginAsAdmin();

  // 1. Static bank Cache-Control headers: no 1-year immutable pinning so hidden banks take effect immediately
  const staticBankRes = await req('/banks/coa-exam.json');
  assert.equal(staticBankRes.status, 200);
  assert.equal(staticBankRes.headers.get('cache-control'), 'no-cache');
  const versionedBankRes = await req('/banks/coa-exam.json?v=12345678');
  assert.equal(versionedBankRes.status, 200);
  assert.equal(versionedBankRes.headers.get('cache-control'), 'public, max-age=300');
  const staticCatRes = await req('/banks/catalog.json');
  assert.equal(staticCatRes.status, 200);
  assert.equal(staticCatRes.headers.get('cache-control'), 'no-cache');

  // 2. Clean static banks advertise loadMode='static' + 8-char SHA-256 contentVersion
  const cat1 = await (await req('/api/catalog')).json();
  const coa1 = cat1.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  assert.equal(coa1?.loadMode, 'static');
  assert.equal(coa1?.file, '/banks/coa-exam.json');
  assert.match(coa1?.contentVersion || '', /^[0-9a-f]{8}$/);

  // 3. Configure preloadBankId + hiddenTopics -> hidden-topic bank flips to loadMode='api'
  const cfgSave = await req('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      baseVersion: (await (await req('/api/admin/catalog', { cookie: adminCookie })).json()).configVersion,
      hiddenSubjects: [],
      hiddenBanks: [],
      hiddenTopics: { 'coa-exam': ['第1章 计算机系统概论'] },
      defaultMockSources: {},
      preloadBankId: 'sqt-401',
    },
  });
  assert.equal(cfgSave.status, 200);
  const cat2 = await (await req('/api/catalog')).json();
  assert.equal(cat2.preloadBankId, 'sqt-401');
  const coa2 = cat2.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  const sqt2 = cat2.subjects.find((s) => s.id === 'sqt')?.banks.find((b) => b.id === 'sqt-401');
  assert.equal(coa2?.loadMode, 'api');
  assert.equal(sqt2?.loadMode, 'static');

  // 4. D1 bank override with root `widgets` preserves `widgets` across upload, single-question edit, export, and public read
  const sampleWidgets = {
    'cfg-demo': {
      kind: 'cfg',
      title: '演示控制流图',
      nodes: [
        { id: '1', label: 'start' },
        { id: '2', label: 'end' },
      ],
      edges: [{ from: '1', to: '2' }],
      paths: [{ id: 'p1', label: '路径 1', nodes: ['1', '2'] }],
    },
  };
  const uploadRes = await req('/api/admin/banks/coa-exam', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      baseVersion: coa1.contentVersion,
      bank: {
        id: 'coa-exam',
        subjectId: 'coa',
        title: 'COA 含 Widgets 覆盖库',
        version: 2,
        widgets: sampleWidgets,
        questions: [
          {
            id: 'coa-w1',
            type: 'short',
            topic: '第2章 数据的表示和运算',
            stem: '演示题',
            correctAnswer: '答',
            answerFormats: {
              points: ['要点'],
              brief: '速记',
              detail: '```eh-widget\n{"use":"cfg-demo","activePath":"p1"}\n```',
            },
          },
        ],
      },
    },
  });
  assert.equal(uploadRes.status, 200);

  // Edit single question -> root `widgets` must remain intact
  const editQRes = await req('/api/admin/banks/coa-exam/questions/coa-w1', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      baseVersion: (await uploadRes.json()).version,
      id: 'coa-w1',
      type: 'short',
      topic: '第2章 数据的表示和运算',
      stem: '演示题（已编辑）',
      correctAnswer: '答',
      answerFormats: {
        points: ['要点'],
        brief: '速记',
        detail: '```eh-widget\n{"use":"cfg-demo","activePath":"p1"}\n```',
      },
    },
  });
  assert.equal(editQRes.status, 200);

  const adminDetail = await (await req('/api/admin/banks/coa-exam', { cookie: adminCookie })).json();
  assert.deepEqual(adminDetail.bank.widgets, sampleWidgets);
  const publicBank = await (await req('/api/banks/coa-exam')).json();
  assert.deepEqual(publicBank.widgets, sampleWidgets);

  // Clean up override & config
  await req('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: { baseVersion: (await cfgSave.json()).configVersion, hiddenSubjects: [], hiddenBanks: [], hiddenTopics: {}, defaultMockSources: {}, preloadBankId: null },
  });
  await req('/api/admin/banks/coa-exam/override', { method: 'DELETE', cookie: adminCookie, body: { baseVersion: adminDetail.baseVersion } });
});

test('telemetry beacon collects anonymous/auth visitors, multi-account IP/device alerts, and load metrics', async () => {
  const adminCookie = await loginAsAdmin();

  // Admin telemetry endpoint must reject unauthenticated calls
  const unauthTel = await req('/api/admin/telemetry');
  assert.equal(unauthTel.status, 401);

  // Reject malformed clientId / unknown loadSource
  const badBeacon = await worker.fetch('/api/telemetry/beacon', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'visit', clientId: 'not-a-uuid' }),
  });
  assert.equal(badBeacon.status, 400);

  const anonClient = randomUUID();
  const sharedDevClient = randomUUID();
  const otherDevSameIpClient = randomUUID();

  // 1. Anonymous visitor heartbeat
  const anonRes = await worker.fetch('/api/telemetry/beacon', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.10',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
    },
    body: JSON.stringify({ type: 'visit', clientId: anonClient }),
  });
  assert.equal(anonRes.status, 200);

  // 2. Register two distinct accounts and associate them on the same device & same IP
  const regA = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'tel-user-a', password: randomUUID() },
  });
  assert.equal(regA.status, 201);
  const cookieA = regA.headers.get('Set-Cookie').split(';')[0];

  const regB = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'tel-user-b', password: randomUUID() },
  });
  assert.equal(regB.status, 201);
  const cookieB = regB.headers.get('Set-Cookie').split(';')[0];

  // User A signs in on sharedDevClient from IP 198.51.100.42
  await worker.fetch('/api/telemetry/beacon', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieA,
      'CF-Connecting-IP': '198.51.100.42',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0',
    },
    body: JSON.stringify({ type: 'auth', clientId: sharedDevClient }),
  });

  // User B signs in on BOTH sharedDevClient (same device) AND otherDevSameIpClient (same IP)
  await worker.fetch('/api/telemetry/beacon', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieB,
      'CF-Connecting-IP': '198.51.100.42',
    },
    body: JSON.stringify({ type: 'auth', clientId: sharedDevClient }),
  });
  await worker.fetch('/api/telemetry/beacon', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieB,
      'CF-Connecting-IP': '198.51.100.42',
    },
    body: JSON.stringify({ type: 'visit', clientId: otherDevSameIpClient }),
  });

  // 3. Report bank load metrics across memory / idb / static / api
  const deviceBefore = await db.prepare('SELECT * FROM visitor_devices WHERE client_id=?').bind(anonClient).first();
  const loads = [
    { bankId: 'sqt-401', loadSource: 'static', waitMs: 180, preloadHit: false },
    { bankId: 'sqt-401', loadSource: 'idb', waitMs: 12, preloadHit: true },
    { bankId: 'sqt-401', loadSource: 'memory', waitMs: 0, preloadHit: true },
    { bankId: 'coa-exam', loadSource: 'api', waitMs: 240, preloadHit: false },
  ];
  for (const item of loads) {
    const r = await worker.fetch('/api/telemetry/beacon', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.11',
        Cookie: cookieA,
      },
      body: JSON.stringify({ type: 'bank_load', clientId: anonClient, ...item }),
    });
    assert.equal(r.status, 200);
  }

  // 4. Inspect GET /api/admin/telemetry
  assert.deepEqual(await db.prepare('SELECT * FROM visitor_devices WHERE client_id=?').bind(anonClient).first(),
    deviceBefore, '加载样本不得刷新访客时间、账号或 IP 索引');
  const telRes = await req('/api/admin/telemetry?days=14', { cookie: adminCookie });
  assert.equal(telRes.status, 200);
  const tel = await telRes.json();

  assert.ok(tel.summary.uniqueDevices >= 3);
  assert.ok(tel.summary.anonymousOnlyDevices >= 1);
  assert.ok(tel.summary.loggedInUsers >= 2);
  assert.equal(tel.summary.totalLoads, 4);
  assert.equal(tel.summary.sourceCounts.static, 1);
  assert.equal(tel.summary.sourceCounts.api, 1);
  assert.equal(tel.summary.sourceCounts.idb, 1);
  assert.equal(tel.summary.sourceCounts.memory, 1);
  assert.equal(tel.summary.staticDirectRatio, 50);
  assert.equal(tel.summary.cachePreloadHitRate, 50);
  assert.equal(tel.summary.maxWaitMs, 240);

  const ipAlert = tel.multiAccountAlerts.find(
    (a) => a.kind === 'ip' && a.ip === '198.51.100.42'
  );
  assert.ok(ipAlert, 'Expected same-IP multi-account alert');
  assert.equal(ipAlert.accounts.length, 2);
  assert.equal(ipAlert.deviceCount, 2);

  const devAlert = tel.multiAccountAlerts.find(
    (a) => a.kind === 'device' && a.key === sharedDevClient
  );
  assert.ok(devAlert, 'Expected same-device multi-account alert');
  assert.equal(devAlert.accounts.length, 2);

  const sqtMetric = tel.bankMetrics.find((m) => m.bankId === 'sqt-401');
  assert.ok(sqtMetric);
  assert.equal(sqtMetric.totalLoads, 3);
  assert.equal(sqtMetric.preloadHitCount, 2);
});

test('admin widgets endpoint and question editor validate and persist kind: "grid-stepper"', async () => {
  const adminCookie = await loginAsAdmin();

  // COA 已有题目引用根组件，测试只增删自己的模板，保留现有引用。
  const { bank, baseVersion } = await (await req('/api/admin/banks/coa-exam', { cookie: adminCookie })).json();
  const existing = bank.widgets ?? {};
  const validGridWidget = {
    kind: 'grid-stepper',
    title: '主存交叉编址解析',
    modes: [
      {
        id: 'low',
        label: '低位交叉编址',
        summary: 'M0 → M1',
        columns: [
          { id: 'm0', title: 'M0', cells: [{ id: 'a0', title: '地址 0', sub: '000 · 体内0' }] },
          { id: 'm1', title: 'M1', cells: [{ id: 'a1', title: '地址 1', sub: '001 · 体内0' }] },
        ],
        steps: [
          { label: '地址 0', activeCol: 'm0', activeCells: ['a0'], desc: '命中 M0' },
          { label: '地址 1', activeCol: 'm1', activeCells: ['a1'], desc: '命中 M1' },
        ],
      },
    ],
  };

  // 1. Reject invalid grid-stepper (bad activeCells) in PUT /api/admin/banks/:id/widgets
  const badWidget = structuredClone(validGridWidget);
  badWidget.modes[0].steps[0].activeCells = ['no-such-cell'];
  const badRes = await req('/api/admin/banks/coa-exam/widgets', {
    method: 'PUT',
    cookie: adminCookie,
    body: { baseVersion, widgets: { ...existing, 'mem-grid': badWidget } },
  });
  assert.equal(badRes.status, 400);

  // 2. Save valid grid-stepper template into bank root widgets
  const saveWidgetsRes = await req('/api/admin/banks/coa-exam/widgets', {
    method: 'PUT',
    cookie: adminCookie,
    body: { baseVersion, widgets: { ...existing, 'mem-grid': validGridWidget } },
  });
  assert.equal(saveWidgetsRes.status, 200);

  // Verify admin catalog exposes widgetKeys
  const adminCat = await (await req('/api/admin/catalog', { cookie: adminCookie })).json();
  const coaEntry = adminCat.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  assert.deepEqual(coaEntry?.widgetKeys.slice().sort(), [...Object.keys(existing), 'mem-grid'].sort());

  // 3. Create question referencing root `mem-grid` with `activeMode` + `activeStep`
  const addQOk = await req('/api/admin/banks/coa-exam/questions', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      baseVersion: coaEntry.baseVersion,
      id: 'coa-gs-test',
      type: 'short',
      topic: '第3章 存储系统',
      stem: '简述主存低位交叉编址原理。',
      correctAnswer: '按低位地址选体并行访存。',
      answerFormats: {
        points: ['低位选体'],
        brief: '低位交叉并行',
        detail: '```eh-widget\n{"use":"mem-grid","activeMode":"low","activeStep":1}\n```',
      },
    },
  });
  assert.equal(addQOk.status, 201);

  const editedVersion = (await addQOk.json()).version;
  // 4. Reject question with broken `activeStep` reference
  const addQBad = await req('/api/admin/banks/coa-exam/questions', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      baseVersion: editedVersion,
      id: 'coa-gs-bad',
      type: 'short',
      topic: '第3章 存储系统',
      stem: '非法步骤引用测试',
      correctAnswer: '答',
      answerFormats: {
        points: [],
        brief: '',
        detail: '```eh-widget\n{"use":"mem-grid","activeMode":"low","activeStep":99}\n```',
      },
    },
  });
  assert.equal(addQBad.status, 400);

  // 5. Reject deleting root widget while an existing question still uses it
  const removeInUse = await req('/api/admin/banks/coa-exam/widgets', {
    method: 'PUT',
    cookie: adminCookie,
    body: { baseVersion: editedVersion, widgets: existing },
  });
  assert.equal(removeInUse.status, 400);

  // Cleanup override
  const restoreRes = await req('/api/admin/banks/coa-exam/override', {
    method: 'DELETE',
    body: { baseVersion: editedVersion },
    cookie: adminCookie,
  });
  assert.equal(restoreRes.status, 200);
});
