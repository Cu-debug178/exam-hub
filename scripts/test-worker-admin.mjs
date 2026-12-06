import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createTestHarness } from 'wrangler';

const TEST_ADMIN_SECRET = 'exam-hub-test-secret-' + randomUUID();

const server = createTestHarness({
  workers: [
    {
      configPath: './wrangler.jsonc',
      secrets: { ADMIN_SECRET: TEST_ADMIN_SECRET },
    },
  ],
});
const worker = server.getWorker();
let db;

before(async () => {
  await server.listen();
  await worker.applyD1Migrations('DB');
  db = (await worker.getEnv()).DB;
});

after(() => server.close());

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
  assert.equal(cat.subjects.length, 2);

  const sqt = cat.subjects.find((s) => s.id === 'sqt');
  const coa = cat.subjects.find((s) => s.id === 'coa');
  assert.ok(sqt && coa);
  assert.equal(sqt.banks.find((b) => b.id === 'sqt-401')?.questionCount, 406);
  assert.equal(sqt.banks.find((b) => b.id === 'sqt-chapter-supp')?.questionCount, 83);
  assert.equal(coa.banks.find((b) => b.id === 'coa-exam')?.questionCount, 66);

  const sqtMain = await (await req('/api/banks/sqt-401')).json();
  const sqtSupp = await (await req('/api/banks/sqt-chapter-supp')).json();
  const coaBank = await (await req('/api/banks/coa-exam')).json();
  assert.equal(sqtMain.questions.length, 406);
  assert.equal(sqtSupp.questions.length, 83);
  assert.equal(coaBank.questions.length, 66);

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
          { id: 'dup-1', type: 'single', topic: 'T1', stem: 'Q1', correctAnswer: 'A', answerFormats: { points: [], brief: '', detail: '' } },
          { id: 'dup-1', type: 'single', topic: 'T1', stem: 'Q2', correctAnswer: 'B', answerFormats: { points: [], brief: '', detail: '' } },
        ],
      },
    },
  });
  assert.equal(dupRes.status, 400);
  assert.match((await dupRes.json()).error, /重复题目 ID/);

  // 2. Single-question CRUD takes effect immediately on /api/banks/:id
  const addQ = await req('/api/admin/banks/coa-exam/questions', {
    method: 'POST',
    cookie: adminCookie,
    body: {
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
  assert.equal(afterAdd.questions.length, 67);
  assert.ok(afterAdd.questions.some((q) => q.id === 'coa-custom-99'));

  // Edit it twice + delete once to produce >3 history entries and verify pruning to 3
  for (let i = 1; i <= 3; i++) {
    const upd = await req('/api/admin/banks/coa-exam/questions/coa-custom-99', {
      method: 'PUT',
      cookie: adminCookie,
      body: {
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
  }

  const detail = await (await req('/api/admin/banks/coa-exam', { cookie: adminCookie })).json();
  assert.equal(detail.isOverridden, true);
  assert.equal(detail.history.length, 3, 'Must retain at most 3 history versions per bank');

  // Rollback to oldest retained snapshot
  const rollbackTarget = detail.history[detail.history.length - 1];
  const rbRes = await req('/api/admin/banks/coa-exam/rollback', {
    method: 'POST',
    cookie: adminCookie,
    body: { historyId: rollbackTarget.id },
  });
  assert.equal(rbRes.status, 200);

  // Blueprint validation rejects over-sized count
  const badBp = await req('/api/admin/banks/coa-exam/blueprint', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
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
  const cfgRes = await req('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      hiddenSubjects: [],
      hiddenBanks: ['sqt-chapter-supp'],
      hiddenTopics: { 'coa-exam': ['第1章 计算机系统概论'] },
      defaultMockSources: { sqt: { enabledBankIds: ['sqt-401'] } },
    },
  });
  assert.equal(cfgRes.status, 200);

  const filteredCat = await (await req('/api/catalog')).json();
  const sqtAfter = filteredCat.subjects.find((s) => s.id === 'sqt');
  assert.equal(sqtAfter.banks.some((b) => b.id === 'sqt-chapter-supp'), false);
  const hiddenBankRes = await req('/api/banks/sqt-chapter-supp');
  assert.equal(hiddenBankRes.status, 404);
  const coaFiltered = await (await req('/api/banks/coa-exam')).json();
  assert.equal(coaFiltered.questions.some((q) => q.topic === '第1章 计算机系统概论'), false);

  // Clear config & restore static default
  await req('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: { hiddenSubjects: [], hiddenBanks: [], hiddenTopics: {}, defaultMockSources: {} },
  });
  const restoreRes = await req('/api/admin/banks/coa-exam/override', {
    method: 'DELETE',
    cookie: adminCookie,
  });
  assert.equal(restoreRes.status, 200);
  const coaRestored = await (await req('/api/banks/coa-exam')).json();
  assert.equal(coaRestored.questions.length, 66);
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

  // Reset that user's learning data
  const resetRes = await req(`/api/admin/users/${user.id}/reset`, {
    method: 'POST',
    cookie: adminCookie,
  });
  assert.equal(resetRes.status, 200);
  const resetBody = await resetRes.json();
  assert.equal(resetBody.clearedStates, 1);

  const countLeft = await db
    .prepare('SELECT COUNT(*) AS n FROM question_states WHERE user_id = ?')
    .bind(user.id)
    .first('n');
  assert.equal(countLeft, 0);
});
