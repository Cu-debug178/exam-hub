// npm run build && EXAM_HUB_OFFLINE=1 node --test scripts/test-secret-hiding.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startTestWorker } from './worker-harness.mjs';
import staticCatalog from '../public/banks/catalog.json' with { type: 'json' };

const ADMIN_SECRET = 'secret-hiding-test-' + randomUUID();
const memoryKvRows = new Map();
const memoryKv = {
  async get(key, type) {
    const val = memoryKvRows.get(key) ?? null;
    return type === 'json' && val !== null ? JSON.parse(val) : val;
  },
  async put(key, val) {
    memoryKvRows.set(key, typeof val === 'string' ? val : String(val));
  },
  async delete(key) {
    memoryKvRows.delete(key);
  },
};
const workerBindings =
  process.env.EXAM_HUB_OFFLINE === '1'
    ? { ADMIN_SECRET, OPS_KV: memoryKv }
    : { ADMIN_SECRET };
const { worker, db, close } = await startTestWorker(workerBindings);
after(close);

const catalogBanks = staticCatalog.subjects.flatMap((s) => s.banks);
const sqtTotal = catalogBanks.find((b) => b.id === 'sqt-401').questionCount;
const coaTotal = catalogBanks.find((b) => b.id === 'coa-exam').questionCount;
const javaeeTotal = catalogBanks.find((b) => b.id === 'javaee-exam').questionCount;

let adminCookie = '';
let studentCookie = '';

function request(path, { method = 'GET', body, cookie, activations } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (activations) {
    headers['X-Subject-Activations'] = Object.entries(activations)
      .map(([k, v]) => `${k}:${v}`)
      .join(',');
  }
  return worker.fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function json(path, options, expected = 200) {
  const res = await request(path, options);
  const text = await res.text();
  assert.equal(res.status, expected, `${path} expected HTTP ${expected}, got ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function getAdminCatalog() {
  return json('/api/admin/catalog', { cookie: adminCookie });
}

async function saveConfig(patch) {
  const current = await getAdminCatalog();
  const next = {
    ...current.config,
    ...patch,
    baseVersion: current.configVersion,
  };
  return json('/api/admin/config', { method: 'PUT', cookie: adminCookie, body: next });
}

async function resetConfig() {
  await saveConfig({
    hiddenSubjects: [],
    hiddenBanks: [],
    hiddenTopics: {},
    defaultMockSources: {},
    keyHiddenBanks: [],
    keyHiddenBooks: {},
    keyHiddenQuestions: {},
  });
}

before(async () => {
  const loginRes = await request('/api/admin/login', {
    method: 'POST',
    body: { secret: ADMIN_SECRET },
  });
  assert.equal(loginRes.status, 200);
  adminCookie = loginRes.headers.get('Set-Cookie').split(';')[0];

  // Register a regular non-admin user to verify non-admin login does NOT bypass secret hiding.
  const regRes = await request('/api/auth/register', {
    method: 'POST',
    body: { username: 'student_sec_' + randomUUID().slice(0, 6), password: 'password123' },
  });
  assert.equal(regRes.status, 201);
  studentCookie = regRes.headers.get('Set-Cookie').split(';')[0];
});

test('旧 D1 admin_config 缺省 secret 字段可平滑兼容，且新字段严格校验并持久化', async () => {
  // Insert a legacy config row missing keyHidden* fields directly into D1.
  const legacyJson = JSON.stringify({
    hiddenSubjects: [],
    hiddenBanks: [],
    hiddenTopics: {},
    defaultMockSources: {},
  });
  await db
    .prepare(
      `INSERT INTO admin_config (key, value_json, updated_at)
       VALUES ('global', ?, 1000)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    )
    .bind(legacyJson)
    .run();

  const cat = await getAdminCatalog();
  assert.deepEqual(cat.config.keyHiddenBanks, []);
  assert.deepEqual(cat.config.keyHiddenBooks, {});
  assert.deepEqual(cat.config.keyHiddenQuestions, {});

  // Reject malformed secret fields on PUT /api/admin/config
  const badRes = await request('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      ...cat.config,
      keyHiddenBanks: 'not-an-array',
      baseVersion: cat.configVersion,
    },
  });
  assert.equal(badRes.status, 400);

  const badBooksRes = await request('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      ...cat.config,
      keyHiddenBooks: { 'sqt-401': [123] },
      baseVersion: cat.configVersion,
    },
  });
  assert.equal(badBooksRes.status, 400);

  // Save valid secret fields and verify sanitization & preservation when omitted later.
  const saved = await saveConfig({
    keyHiddenBanks: ['coa-exam', 'coa-exam'],
    keyHiddenBooks: { 'javaee-exam': ['fenlu', 'fenlu', 'not-a-real-type'] },
    keyHiddenQuestions: { 'sqt-401': ['sqt-001', 'sqt-001'] },
  });
  assert.deepEqual(saved.config.keyHiddenBanks, ['coa-exam']);
  assert.deepEqual(saved.config.keyHiddenBooks, { 'javaee-exam': ['fenlu'] });
  assert.deepEqual(saved.config.keyHiddenQuestions, { 'sqt-401': ['sqt-001'] });

  // Older client PUT omitting keyHidden* fields preserves them instead of wiping.
  const latest = await getAdminCatalog();
  const { keyHiddenBanks: _b, keyHiddenBooks: _k, keyHiddenQuestions: _q, ...legacyWrite } = latest.config;
  const kept = await json('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: { ...legacyWrite, baseVersion: latest.configVersion },
  });
  assert.deepEqual(kept.config.keyHiddenBanks, ['coa-exam']);
  assert.deepEqual(kept.config.keyHiddenBooks, { 'javaee-exam': ['fenlu'] });
  assert.deepEqual(kept.config.keyHiddenQuestions, { 'sqt-401': ['sqt-001'] });

  await resetConfig();
});

test('单题/题型书/整库密钥隐藏：普通用户完全不可见，管理员免密钥全可见，fenlu 与 javaee-ai 完整保留', async () => {
  // Fetch real question IDs from sqt-401 first.
  const fullSqt = await json('/api/banks/sqt-401', { cookie: adminCookie });
  const hiddenSqtQs = fullSqt.questions.slice(0, 3);
  const hiddenSqtQids = hiddenSqtQs.map((q) => q.id);

  await saveConfig({
    keyHiddenBanks: ['coa-exam'],
    keyHiddenBooks: { 'javaee-exam': ['fenlu'] },
    keyHiddenQuestions: { 'sqt-401': hiddenSqtQids },
  });

  // 1. Anonymous & non-admin student checks
  for (const cookie of [undefined, studentCookie]) {
    const pubCat = await json('/api/catalog', { cookie });

    // keyHiddenBanks: coa-exam dropped -> coa subject has 0 visible banks so subject dropped cleanly
    assert.equal(pubCat.subjects.find((s) => s.id === 'coa'), undefined, 'coa 整库隐藏后对普通用户不可见');
    assert.notEqual(pubCat.preloadBankId, 'coa-exam', 'preloadBankId 不得泄漏隐藏整库');

    // keyHiddenBooks: javaee-exam fenlu (2题) stripped -> 473题，走 /api/banks/javaee-exam
    const pubJavaee = pubCat.subjects.find((s) => s.id === 'javaee')?.banks.find((b) => b.id === 'javaee-exam');
    assert.ok(pubJavaee);
    assert.equal(pubJavaee.questionCount, javaeeTotal - 2);
    assert.equal(pubJavaee.typeCounts.fenlu, undefined, '隐藏分录书不得泄漏分录题数');
    assert.equal(pubJavaee.file, '/api/banks/javaee-exam');
    assert.equal(pubJavaee.loadMode, 'api');

    // keyHiddenQuestions: sqt-401 stripped by 3 questions -> exact reduced counts & API file
    const pubSqt = pubCat.subjects.find((s) => s.id === 'sqt')?.banks.find((b) => b.id === 'sqt-401');
    assert.ok(pubSqt);
    assert.equal(pubSqt.questionCount, sqtTotal - 3);
    assert.equal(pubSqt.file, '/api/banks/sqt-401');
    assert.equal(pubSqt.loadMode, 'api');

    // /api/banks/:id checks
    assert.equal((await request('/api/banks/coa-exam', { cookie })).status, 404);

    const pubJavaeeBank = await json('/api/banks/javaee-exam', { cookie });
    assert.equal(pubJavaeeBank.questions.length, javaeeTotal - 2);
    assert.equal(pubJavaeeBank.questions.some((q) => q.id === 'javaee-mock-41' || q.id === 'javaee-mock-42'), false);
    assert.equal(JSON.stringify(pubJavaeeBank).includes('javaee-mock-41'), false, 'presetPapers 亦不得泄漏隐藏题号');

    const pubSqtBank = await json('/api/banks/sqt-401', { cookie });
    assert.equal(pubSqtBank.questions.length, sqtTotal - 3);
    for (const qid of hiddenSqtQids) {
      assert.equal(pubSqtBank.questions.some((q) => q.id === qid), false, `隐藏题 ${qid} 不得出现`);
    }

    // /api/banks-manifest zero-leak check
    const pubManifest = await json('/api/banks-manifest', { cookie });
    assert.equal(pubManifest.banks['coa-exam'], undefined);
    assert.equal(pubManifest.banks['javaee-exam']?.questionCount, javaeeTotal - 2);
    assert.equal(pubManifest.banks['javaee-exam']?.file, '/api/banks/javaee-exam');
    assert.equal(pubManifest.banks['sqt-401']?.questionCount, sqtTotal - 3);
    assert.equal(pubManifest.banks['sqt-401']?.file, '/api/banks/sqt-401');

    // javaee-ai private bank stays completely hidden for non-admin users
    assert.equal(pubCat.subjects.find((s) => s.id === 'javaee-ai'), undefined);
    assert.equal((await request('/api/banks/javaee-ai-exam', { cookie })).status, 404);
  }

  // 2. Admin (ZERO subject/secret keys needed!) sees EVERYTHING with full counts & API channel
  const admCat = await json('/api/catalog', { cookie: adminCookie });
  const admCoa = admCat.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  assert.ok(admCoa, '管理员免密钥可见 keyHiddenBanks');
  assert.equal(admCoa.questionCount, coaTotal);
  assert.equal(admCoa.file, '/api/banks/coa-exam');
  assert.equal(admCoa.loadMode, 'api');
  assert.equal(admCoa.requiresActivation, true);

  const admJavaee = admCat.subjects.find((s) => s.id === 'javaee')?.banks.find((b) => b.id === 'javaee-exam');
  assert.ok(admJavaee);
  assert.equal(admJavaee.questionCount, javaeeTotal);
  assert.equal(admJavaee.typeCounts.fenlu, 2);
  assert.equal(admJavaee.file, '/api/banks/javaee-exam');
  assert.equal(admJavaee.loadMode, 'api');
  assert.equal(admJavaee.requiresActivation, true);

  const admSqt = admCat.subjects.find((s) => s.id === 'sqt')?.banks.find((b) => b.id === 'sqt-401');
  assert.ok(admSqt);
  assert.equal(admSqt.questionCount, sqtTotal);
  assert.equal(admSqt.file, '/api/banks/sqt-401');
  assert.equal(admSqt.loadMode, 'api');
  assert.equal(admSqt.requiresActivation, true);

  // Admin bank endpoints return full questions with fenlu preserved
  const admCoaBank = await json('/api/banks/coa-exam', { cookie: adminCookie });
  assert.equal(admCoaBank.questions.length, coaTotal);

  const admJavaeeBank = await json('/api/banks/javaee-exam', { cookie: adminCookie });
  assert.equal(admJavaeeBank.questions.length, javaeeTotal);
  const mock41 = admJavaeeBank.questions.find((q) => q.id === 'javaee-mock-41');
  const mock42 = admJavaeeBank.questions.find((q) => q.id === 'javaee-mock-42');
  assert.equal(mock41?.type, 'fenlu');
  assert.equal(mock42?.type, 'fenlu');

  const admSqtBank = await json('/api/banks/sqt-401', { cookie: adminCookie });
  assert.equal(admSqtBank.questions.length, sqtTotal);
  for (const qid of hiddenSqtQids) {
    assert.ok(admSqtBank.questions.some((q) => q.id === qid));
  }

  // javaee-ai private bank remains 100% intact for admin
  const admJavaeeAi = await json('/api/banks/javaee-ai-exam', { cookie: adminCookie });
  assert.equal(admJavaeeAi.questions.length, 5);
  assert.ok(admJavaeeAi.questions.every((q) => q.type === 'fenlu'));

  // Admin manifest includes full counts
  const admManifest = await json('/api/banks-manifest', { cookie: adminCookie });
  assert.equal(admManifest.banks['coa-exam']?.questionCount, coaTotal);
  assert.equal(admManifest.banks['javaee-exam']?.questionCount, javaeeTotal);
  assert.equal(admManifest.banks['sqt-401']?.questionCount, sqtTotal);

  await resetConfig();
});

test('matching 题型书隐藏精准区分连线题与普通填空题', async () => {
  await saveConfig({ keyHiddenBooks: { 'coa-exam': ['matching'] } });

  const pubCat = await json('/api/catalog');
  const pubCoa = pubCat.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  assert.ok(pubCoa);
  assert.equal(pubCoa.questionCount, coaTotal - 24);
  assert.equal(pubCoa.typeCounts.matching, undefined);
  assert.equal(pubCoa.typeCounts.blank, 4, '普通填空题必须保留');
  assert.equal(pubCoa.file, '/api/banks/coa-exam');

  const pubCoaBank = await json('/api/banks/coa-exam');
  assert.equal(pubCoaBank.questions.length, coaTotal - 24);
  assert.equal(pubCoaBank.questions.some((q) => q.stem.includes('【连线匹配】')), false);

  // Overlapping keyHiddenBooks + keyHiddenQuestions must NOT double-subtract counts
  const fullCoa = await json('/api/banks/coa-exam', { cookie: adminCookie });
  const matchingQid = fullCoa.questions.find((q) => q.stem.includes('【连线匹配】')).id;
  const singleQid = fullCoa.questions.find((q) => q.type === 'single').id;
  await saveConfig({
    keyHiddenBooks: { 'coa-exam': ['matching'] },
    keyHiddenQuestions: { 'coa-exam': [matchingQid, singleQid] },
  });
  const overlapCat = await json('/api/catalog');
  const overlapCoa = overlapCat.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  assert.equal(overlapCoa.questionCount, coaTotal - 24 - 1, '重叠隐藏不得重复扣减题数');
  const overlapBank = await json('/api/banks/coa-exam');
  assert.equal(overlapBank.questions.length, coaTotal - 24 - 1);
  assert.equal(overlapBank.questions.some((q) => q.id === singleQid), false);

  await resetConfig();
});

test('secret_<subjectId> 密钥作用域注册、提前设钥、固定/限次激活、跨科隔离与即时撤销', async () => {
  // 1. Before any secrets or keys exist, secret_maogai is not in overview, yet proactive PUT succeeds.
  const beforeOverview = await json('/api/admin/subject-keys', { cookie: adminCookie });
  assert.equal(beforeOverview.subjects.some((s) => s.subjectId === 'secret_maogai'), false);

  const proactiveKey = 'proactive-' + randomUUID().slice(0, 12);
  await json('/api/admin/subjects/secret_maogai/key', {
    method: 'PUT',
    cookie: adminCookie,
    body: { key: proactiveKey, keep: true },
  });
  const afterProactive = await json('/api/admin/subject-keys', { cookie: adminCookie });
  const maogaiScope = afterProactive.subjects.find((s) => s.subjectId === 'secret_maogai');
  assert.ok(maogaiScope, '提前设钥后 overview 应展示 secret_maogai');
  assert.match(maogaiScope.name, /· 单独隐藏内容$/);
  assert.equal(maogaiScope.hasKey, true);
  await json('/api/admin/subjects/secret_maogai/key', { method: 'DELETE', cookie: adminCookie });

  // Invalid subject secret scope is still rejected with 404.
  const invalidRes = await request('/api/admin/subjects/secret_no_such_subject/key', {
    method: 'PUT',
    cookie: adminCookie,
    body: { key: 'valid-key-1234', keep: true },
  });
  assert.equal(invalidRes.status, 404);

  // 2. Configure hidden bank (coa), hidden book (javaee fenlu), hidden questions (sqt)
  const fullSqt = await json('/api/banks/sqt-401', { cookie: adminCookie });
  const hiddenSqtQids = fullSqt.questions.slice(0, 2).map((q) => q.id);
  await saveConfig({
    keyHiddenBanks: ['coa-exam'],
    keyHiddenBooks: { 'javaee-exam': ['fenlu'] },
    keyHiddenQuestions: { 'sqt-401': hiddenSqtQids },
  });

  // Overview now exposes secret_coa, secret_javaee, secret_sqt automatically even before keys are set.
  const overviewWithSecrets = await json('/api/admin/subject-keys', { cookie: adminCookie });
  for (const sid of ['secret_coa', 'secret_javaee', 'secret_sqt']) {
    const row = overviewWithSecrets.subjects.find((s) => s.subjectId === sid);
    assert.ok(row, `${sid} 应出现在密钥管理列表`);
    assert.match(row.name, /· 单独隐藏内容$/);
    assert.equal(row.hasKey, false);
  }

  // 3. Set fixed key & limited (OTK) key for secret_sqt and fixed key for secret_coa & secret_javaee
  const sqtFixedKey = 'sqt-sec-' + randomUUID().slice(0, 12);
  await json('/api/admin/subjects/secret_sqt/key', {
    method: 'PUT',
    cookie: adminCookie,
    body: { key: sqtFixedKey, keep: true },
  });
  const sqtOtk = await json('/api/admin/subjects/secret_sqt/limited-keys', {
    method: 'POST',
    cookie: adminCookie,
    body: { maxUses: 1, expiresInDays: 7, label: '单次测试' },
  });

  const coaSecretKey = 'coa-sec-' + randomUUID().slice(0, 12);
  await json('/api/admin/subjects/secret_coa/key', {
    method: 'PUT',
    cookie: adminCookie,
    body: { key: coaSecretKey, keep: true },
  });

  const javaeeSecretKey = 'jweb-sec-' + randomUUID().slice(0, 12);
  await json('/api/admin/subjects/secret_javaee/key', {
    method: 'PUT',
    cookie: adminCookie,
    body: { key: javaeeSecretKey, keep: true },
  });

  // 4. Activate fixed & limited keys for secret_sqt
  const fixedAct = await json('/api/subjects/activate', { method: 'POST', body: { key: sqtFixedKey } });
  assert.equal(fixedAct.subjectId, 'secret_sqt');
  const otkAct = await json('/api/subjects/activate', { method: 'POST', body: { key: sqtOtk.plaintext } });
  assert.equal(otkAct.subjectId, 'secret_sqt');

  // Both holders immediately see hidden questions in sqt-401 AND receive Cache-Control: private, no-store
  for (const act of [fixedAct, otkAct]) {
    const activations = { secret_sqt: act.token };
    const catRes = await request('/api/catalog', { activations });
    assert.equal(catRes.status, 200);
    assert.match(catRes.headers.get('Cache-Control') || '', /private.*no-store/);
    const cat = await catRes.json();
    const sqtSubj = cat.subjects.find((s) => s.id === 'sqt');
    assert.equal(sqtSubj.secretActivationId, act.activationId);
    const sqtBankEntry = sqtSubj.banks.find((b) => b.id === 'sqt-401');
    assert.equal(sqtBankEntry.questionCount, sqtTotal);
    assert.equal(sqtBankEntry.file, '/api/banks/sqt-401');
    assert.equal(sqtBankEntry.loadMode, 'api');
    assert.equal(sqtBankEntry.requiresActivation, true);
    assert.ok(cat.activeSubjectIds.includes('secret_sqt'));

    // Cross-subject isolation: secret_sqt does NOT unlock coa, javaee fenlu, or javaee-ai!
    assert.equal(cat.subjects.find((s) => s.id === 'coa'), undefined);
    assert.equal(cat.subjects.find((s) => s.id === 'javaee-ai'), undefined);
    const jEntry = cat.subjects.find((s) => s.id === 'javaee')?.banks.find((b) => b.id === 'javaee-exam');
    assert.equal(jEntry.questionCount, javaeeTotal - 2);

    const bankRes = await request('/api/banks/sqt-401', { activations });
    assert.equal(bankRes.status, 200);
    assert.match(bankRes.headers.get('Cache-Control') || '', /private.*no-store/);
    const sqtBank = await bankRes.json();
    assert.equal(sqtBank.questions.length, sqtTotal);
    for (const qid of hiddenSqtQids) {
      assert.ok(sqtBank.questions.some((q) => q.id === qid));
    }
  }

  // 5. Activate secret_coa and secret_javaee -> unlock hidden bank and hidden fenlu book
  const coaAct = await json('/api/subjects/activate', { method: 'POST', body: { key: coaSecretKey } });
  const javaeeAct = await json('/api/subjects/activate', { method: 'POST', body: { key: javaeeSecretKey } });

  const unlockedBoth = { secret_coa: coaAct.token, secret_javaee: javaeeAct.token };
  const unlockedCat = await json('/api/catalog', { activations: unlockedBoth });
  const unlockedCoa = unlockedCat.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
  assert.equal(unlockedCoa?.questionCount, coaTotal);
  assert.equal(unlockedCoa?.file, '/api/banks/coa-exam');
  const unlockedCoaBank = await json('/api/banks/coa-exam', { activations: unlockedBoth });
  assert.equal(unlockedCoaBank.questions.length, coaTotal);

  const unlockedJavaee = unlockedCat.subjects.find((s) => s.id === 'javaee')?.banks.find((b) => b.id === 'javaee-exam');
  assert.equal(unlockedJavaee?.questionCount, javaeeTotal);
  assert.equal(unlockedJavaee?.typeCounts.fenlu, 2);
  const unlockedJavaeeBank = await json('/api/banks/javaee-exam', { activations: unlockedBoth });
  assert.equal(unlockedJavaeeBank.questions.length, javaeeTotal);
  assert.equal(unlockedJavaeeBank.questions.find((q) => q.id === 'javaee-mock-41')?.type, 'fenlu');

  // 6. Revoke limited key -> OTK holder immediately loses access; fixed key holder keeps access
  await json(`/api/admin/subjects/secret_sqt/limited-keys/${sqtOtk.limitedKey.id}`, {
    method: 'DELETE',
    cookie: adminCookie,
  });
  const revokedOtkBank = await json('/api/banks/sqt-401', { activations: { secret_sqt: otkAct.token } });
  assert.equal(revokedOtkBank.questions.length, sqtTotal - 2, '作废限次密钥后应立即重新隐藏');
  const stillValidFixedBank = await json('/api/banks/sqt-401', { activations: { secret_sqt: fixedAct.token } });
  assert.equal(stillValidFixedBank.questions.length, sqtTotal, '固定密钥持有者应仍可见');

  // 7. Revoke-all -> fixed key holder immediately loses access
  await json('/api/admin/subjects/secret_sqt/key/revoke-all', { method: 'POST', cookie: adminCookie });
  const revokedFixedBank = await json('/api/banks/sqt-401', { activations: { secret_sqt: fixedAct.token } });
  assert.equal(revokedFixedBank.questions.length, sqtTotal - 2, 'revoke-all 后应立即重新隐藏');
  const revokedFixedCat = await json('/api/catalog', { activations: { secret_sqt: fixedAct.token } });
  assert.equal(revokedFixedCat.activeSubjectIds.includes('secret_sqt'), false);

  // 8. Deleting secret_coa key keeps coa-exam HIDDEN from normal users (fail-closed!), admin still sees it
  await json('/api/admin/subjects/secret_coa/key', { method: 'DELETE', cookie: adminCookie });
  assert.equal((await request('/api/banks/coa-exam')).status, 404);
  assert.equal((await request('/api/banks/coa-exam', { activations: { secret_coa: coaAct.token } })).status, 404);
  assert.equal((await request('/api/banks/coa-exam', { cookie: adminCookie })).status, 200);

  // 9. Holding the full subject key (`sqt`) ALSO unlocks secret items for `sqt`
  const fullSubjectKey = 'sqt-full-' + randomUUID().slice(0, 12);
  await json('/api/admin/subjects/sqt/key', {
    method: 'PUT',
    cookie: adminCookie,
    body: { key: fullSubjectKey, keep: true },
  });
  const subjAct = await json('/api/subjects/activate', { method: 'POST', body: { key: fullSubjectKey } });
  const subjUnlockedBank = await json('/api/banks/sqt-401', { activations: { sqt: subjAct.token } });
  assert.equal(subjUnlockedBank.questions.length, sqtTotal, '持有整科密钥亦可查看该科单独隐藏内容');

  // Cleanup keys & config
  await json('/api/admin/subjects/sqt/key', { method: 'DELETE', cookie: adminCookie });
  await json('/api/admin/subjects/secret_sqt/key', { method: 'DELETE', cookie: adminCookie });
  await json('/api/admin/subjects/secret_javaee/key', { method: 'DELETE', cookie: adminCookie });
  await resetConfig();
});

test('降级模式 (buildDegradedPublicCatalog / buildDegradedPublicBank) 不泄漏已加载的密钥隐藏项', async (t) => {
  if (process.env.EXAM_HUB_OFFLINE !== '1') {
    t.skip('OPS_KV in-memory toggle runs in EXAM_HUB_OFFLINE=1 mode');
    return;
  }

  const fullSqt = await json('/api/banks/sqt-401', { cookie: adminCookie });
  const hiddenQid = fullSqt.questions[0].id;
  await saveConfig({
    keyHiddenBanks: ['coa-exam'],
    keyHiddenBooks: { 'javaee-exam': ['fenlu'] },
    keyHiddenQuestions: { 'sqt-401': [hiddenQid] },
  });

  // Trigger D1 level-3 budget exhaustion via admin budget endpoint
  await json('/api/admin/budget', {
    method: 'PUT',
    cookie: adminCookie,
    body: { level: 3, rowsRead: 4_600_000, readLimit: 5_000_000 },
  });

  try {
    const degCat = await json('/api/catalog');
    assert.equal(degCat.degraded, true);
    assert.equal(degCat.subjects.find((s) => s.id === 'coa'), undefined, '降级目录不得泄漏 keyHiddenBanks');
    const degJavaee = degCat.subjects.find((s) => s.id === 'javaee')?.banks.find((b) => b.id === 'javaee-exam');
    assert.equal(degJavaee?.questionCount, javaeeTotal - 2);
    assert.equal(degJavaee?.typeCounts?.fenlu, undefined);
    const degSqt = degCat.subjects.find((s) => s.id === 'sqt')?.banks.find((b) => b.id === 'sqt-401');
    assert.equal(degSqt?.questionCount, sqtTotal - 1);

    assert.equal((await request('/api/banks/coa-exam')).status, 404, '降级单库不得泄漏 keyHiddenBanks');
    const degJavaeeBank = await json('/api/banks/javaee-exam');
    assert.equal(degJavaeeBank.questions.length, javaeeTotal - 2);
    assert.equal(degJavaeeBank.questions.some((q) => q.id === 'javaee-mock-41'), false);
    const degSqtBank = await json('/api/banks/sqt-401');
    assert.equal(degSqtBank.questions.length, sqtTotal - 1);
    assert.equal(degSqtBank.questions.some((q) => q.id === hiddenQid), false);
  } finally {
    await json('/api/admin/budget', {
      method: 'PUT',
      cookie: adminCookie,
      body: { level: 0, rowsRead: 0, rowsWritten: 0 },
    });
    await resetConfig();
  }
});
