import assert from 'node:assert/strict';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { matchesGlob } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

class MemoryKV {
  rows = new Map();
  getCalls = 0;
  putCalls = 0;
  async get(key, type) {
    this.getCalls += 1;
    const value = this.rows.get(key) ?? null;
    return type === 'json' && value !== null ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.putCalls += 1;
    this.rows.set(key, typeof value === 'string' ? value : String(value));
  }
  async delete(key) {
    this.rows.delete(key);
  }
}

function localAssets() {
  const rules = readFileSync('public/_headers', 'utf8')
    .replaceAll('\r', '')
    .trim()
    .split(/\n\s*\n/)
    .map((block) => ({
      pattern: block.split('\n')[0],
      cache: block.match(/Cache-Control: (.+)/i)?.[1],
    }));
  return {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (!/^\/(banks|images)\/[\w./-]+$/.test(path)) {
        return new Response(null, { status: 404 });
      }
      const headers = new Headers({
        'Content-Type': path.endsWith('.json') ? 'application/json' : 'image/webp',
      });
      for (const { pattern, cache } of rules) {
        if (cache && matchesGlob(path, pattern)) headers.set('Cache-Control', cache);
      }
      try {
        return new Response(readFileSync('public' + path), { headers });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return new Response(null, { status: 404 });
      }
    },
  };
}

let hooksRegistered = false;
let workerSeq = 0;

function ensureWorkerHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  crypto.subtle.timingSafeEqual ??= timingSafeEqual;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'cloudflare:workers') {
        return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
      }
      const scope = context.parentURL?.match(/\.ts(\?worker=\d+)$/)?.[1];
      if (scope && specifier.startsWith('.')) {
        if (specifier.endsWith('.sql')) {
          const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
          return {
            shortCircuit: true,
            url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)),
          };
        }
        if (specifier.endsWith('.json')) return next(specifier, context);
        const path = specifier.endsWith('.ts') ? specifier : specifier + '.ts';
        return next(path + scope, context);
      }
      return next(specifier, context);
    },
  });
}

function todayUtc(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

async function createFixture(t, extraBindings = {}) {
  ensureWorkerHooks();
  const scope = `?worker=${++workerSeq}`;
  const [{ default: app }, budgetMod, adminAuthMod, sharedTypes] = await Promise.all([
    import(`../src/worker/index.ts${scope}`),
    import(`../src/worker/lib/d1-budget.ts${scope}`),
    import(`../src/worker/lib/admin-auth.ts${scope}`),
    import(`../src/shared/types.ts${scope}`),
  ]);

  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const name of readdirSync('drizzle/migrations').filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync('drizzle/migrations/' + name, 'utf8'));
  }

  const d1Stats = { prepares: 0, executions: 0, batches: 0 };
  const resetD1Counts = () => {
    d1Stats.prepares = 0;
    d1Stats.executions = 0;
    d1Stats.batches = 0;
  };
  const totalD1Calls = () => d1Stats.prepares + d1Stats.executions + d1Stats.batches;

  const db = {
    prepare(sql) {
      d1Stats.prepares += 1;
      let args = [];
      return {
        bind(...params) {
          args = /\?\d/.test(sql)
            ? [Object.fromEntries(params.map((v, i) => ['?' + (i + 1), v]))]
            : params;
          return this;
        },
        execute() {
          d1Stats.executions += 1;
          const results = sqlite.prepare(sql).all(...args);
          return {
            results,
            meta: { changes: sqlite.prepare('SELECT changes() AS n').get().n },
          };
        },
        async run() {
          return this.execute();
        },
        async all() {
          return this.execute();
        },
        async first(key) {
          const row = this.execute().results[0];
          return (key ? row?.[key] : row) ?? null;
        },
        raw() {
          d1Stats.executions += 1;
          const stmt = sqlite.prepare(sql);
          stmt.setReturnArrays(true);
          return stmt.all(...args);
        },
      };
    },
    async batch(queries) {
      d1Stats.batches += 1;
      sqlite.exec('BEGIN');
      try {
        const result = queries.map((q) => q.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };

  const kv = new MemoryKV();
  const adminSecret = 'd1-budget-admin-secret-' + randomUUID();
  const env = {
    DB: db,
    ASSETS: localAssets(),
    OPS_KV: kv,
    ADMIN_SECRET: adminSecret,
    ...extraBindings,
  };

  async function req(path, { method = 'GET', body, cookie = '', headers = {} } = {}) {
    const pending = [];
    const response = await app.request(
      path,
      {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
      { waitUntil: (task) => pending.push(task) }
    );
    await Promise.all(pending);
    return response;
  }

  async function setBudgetKv(payload) {
    await kv.put(budgetMod.D1_BUDGET_KV_KEY, JSON.stringify(payload));
    budgetMod.resetD1BudgetCacheForTests();
  }

  return {
    app,
    env,
    db,
    sqlite,
    kv,
    adminSecret,
    budgetMod,
    adminAuthMod,
    sharedTypes,
    d1Stats,
    resetD1Counts,
    totalD1Calls,
    req,
    setBudgetKv,
  };
}

test('D1 budget engine: constants, 50%/70%/90% read & write thresholds, and 89.9% vs 90.0% boundaries', async (t) => {
  const { env, budgetMod, setBudgetKv } = await createFixture(t);
  const today = todayUtc();

  assert.equal(budgetMod.D1_DAILY_READ_LIMIT, 5_000_000);
  assert.equal(budgetMod.D1_DAILY_WRITE_LIMIT, 100_000);
  assert.equal(budgetMod.D1_EXHAUSTED_THRESHOLD_RATIO, 0.9);

  // Read thresholds
  const readCases = [
    { rowsRead: 0, level: 0, exhausted: false },
    { rowsRead: 2_499_999, level: 0, exhausted: false },
    { rowsRead: 2_500_000, level: 1, exhausted: false }, // 50.0%
    { rowsRead: 3_499_999, level: 1, exhausted: false },
    { rowsRead: 3_500_000, level: 2, exhausted: false }, // 70.0%
    { rowsRead: 4_495_000, level: 2, exhausted: false }, // 89.9%
    { rowsRead: 4_499_999, level: 2, exhausted: false }, // 89.99998%
    { rowsRead: 4_500_000, level: 3, exhausted: true },  // 90.0%
    { rowsRead: 5_100_000, level: 3, exhausted: true },  // >100%
  ];

  for (const tc of readCases) {
    await setBudgetKv({ rowsRead: tc.rowsRead, rowsWritten: 0, date: today });
    const state = await budgetMod.getD1BudgetState(env);
    assert.equal(state.level, tc.level, `rowsRead=${tc.rowsRead} level`);
    assert.equal(state.exhausted, tc.exhausted, `rowsRead=${tc.rowsRead} exhausted`);
    assert.equal(state.adminReserved, tc.exhausted, `rowsRead=${tc.rowsRead} adminReserved`);
    assert.equal(budgetMod.isD1BudgetExhausted(state), tc.exhausted);
    assert.equal(state.readLimit, 5_000_000);
    assert.equal(state.writeLimit, 100_000);
    assert.equal(state.exhaustedThreshold, 0.9);
    assert.ok(Math.abs(state.readRatio - tc.rowsRead / 5_000_000) < 1e-12);
    assert.equal(state.writeRatio, 0);
  }

  // Write thresholds
  const writeCases = [
    { rowsWritten: 0, level: 0, exhausted: false },
    { rowsWritten: 49_999, level: 0, exhausted: false },
    { rowsWritten: 50_000, level: 1, exhausted: false }, // 50.0%
    { rowsWritten: 69_999, level: 1, exhausted: false },
    { rowsWritten: 70_000, level: 2, exhausted: false }, // 70.0%
    { rowsWritten: 89_900, level: 2, exhausted: false }, // 89.9%
    { rowsWritten: 89_999, level: 2, exhausted: false }, // 89.999%
    { rowsWritten: 90_000, level: 3, exhausted: true },  // 90.0%
    { rowsWritten: 105_000, level: 3, exhausted: true }, // >100%
  ];

  for (const tc of writeCases) {
    await setBudgetKv({ rowsRead: 10_000, rowsWritten: tc.rowsWritten, date: today });
    const state = await budgetMod.getD1BudgetState(env);
    assert.equal(state.level, tc.level, `rowsWritten=${tc.rowsWritten} level`);
    assert.equal(state.exhausted, tc.exhausted, `rowsWritten=${tc.rowsWritten} exhausted`);
    assert.equal(state.adminReserved, tc.exhausted, `rowsWritten=${tc.rowsWritten} adminReserved`);
    assert.equal(budgetMod.isD1BudgetExhausted(state), tc.exhausted);
    assert.ok(Math.abs(state.writeRatio - tc.rowsWritten / 100_000) < 1e-12);
  }

  // Cache TTL multipliers across levels
  await setBudgetKv({ rowsRead: 0, rowsWritten: 0, date: today });
  await budgetMod.getD1BudgetState(env);
  assert.equal(budgetMod.budgetCacheTtlMs(60_000), 60_000);

  await setBudgetKv({ rowsRead: 2_500_000, rowsWritten: 0, date: today });
  await budgetMod.getD1BudgetState(env);
  assert.equal(budgetMod.budgetCacheTtlMs(60_000), 300_000);

  await setBudgetKv({ rowsRead: 0, rowsWritten: 70_000, date: today });
  await budgetMod.getD1BudgetState(env);
  assert.equal(budgetMod.budgetCacheTtlMs(60_000), 900_000);

  await setBudgetKv({ rowsRead: 0, rowsWritten: 90_000, date: today });
  await budgetMod.getD1BudgetState(env);
  assert.equal(budgetMod.budgetCacheTtlMs(60_000), 1_800_000);
});

test('D1 budget engine: legacy KV payload compat, max(level, ratio), saveD1BudgetState, and UTC rollover', async (t) => {
  const { env, kv, budgetMod, setBudgetKv } = await createFixture(t);
  const today = todayUtc();

  // Legacy payload without rowsWritten still works
  await setBudgetKv({ level: 2, rowsRead: 3_600_000, date: today });
  const legacy2 = await budgetMod.getD1BudgetState(env);
  assert.equal(legacy2.level, 2);
  assert.equal(legacy2.rowsRead, 3_600_000);
  assert.equal(legacy2.rowsWritten, 0);
  assert.equal(legacy2.exhausted, false);

  // Legacy payload with explicit level 3 forces exhausted & adminReserved
  await setBudgetKv({ level: 3, rowsRead: 4_250_000, date: today });
  const legacy3 = await budgetMod.getD1BudgetState(env);
  assert.equal(legacy3.level, 3);
  assert.equal(legacy3.exhausted, true);
  assert.equal(legacy3.adminReserved, true);

  // Stale lower level in KV cannot mask >=90% read or write ratio
  await setBudgetKv({ level: 1, rowsRead: 100, rowsWritten: 90_000, date: today });
  const forced3 = await budgetMod.getD1BudgetState(env);
  assert.equal(forced3.level, 3);
  assert.equal(forced3.exhausted, true);
  assert.equal(forced3.adminReserved, true);

  // UTC date rollover: yesterday's level 3 resets cleanly to level 0
  const yesterday = todayUtc(Date.now() - 86_400_000);
  await setBudgetKv({ level: 3, rowsRead: 4_900_000, rowsWritten: 99_000, date: yesterday });
  const rolled = await budgetMod.getD1BudgetState(env);
  assert.equal(rolled.level, 0);
  assert.equal(rolled.rowsRead, 0);
  assert.equal(rolled.rowsWritten, 0);
  assert.equal(rolled.exhausted, false);
  assert.equal(rolled.adminReserved, false);
  assert.equal(rolled.date, today);

  // saveD1BudgetState writes KV and refreshes isolate cache immediately
  const saved = await budgetMod.saveD1BudgetState(env, { rowsRead: 1_000_000, rowsWritten: 91_000 });
  assert.equal(saved.level, 3);
  assert.equal(saved.exhausted, true);
  assert.equal(saved.adminReserved, true);
  assert.equal(saved.date, today);
  assert.ok(typeof saved.updatedAt === 'number' && saved.updatedAt > 0);
  assert.equal(budgetMod.getCachedD1BudgetLevel(), 3);

  const kvRaw = JSON.parse(await kv.get(budgetMod.D1_BUDGET_KV_KEY));
  assert.equal(kvRaw.rowsWritten, 91_000);
  assert.equal(kvRaw.level, 3);

  // Simulated clock advancing across UTC midnight resets getCachedD1BudgetLevel and getD1BudgetState
  const tomorrowMs = Date.parse(`${today}T00:00:00.000Z`) + 86_400_000 + 1000;
  const origDateNow = Date.now;
  Date.now = () => tomorrowMs;
  try {
    assert.equal(budgetMod.getCachedD1BudgetLevel(), 0);
    const nextDay = await budgetMod.getD1BudgetState(env);
    assert.equal(nextDay.level, 0);
    assert.equal(nextDay.exhausted, false);
    assert.equal(nextDay.date, todayUtc(tomorrowMs));
  } finally {
    Date.now = origDateNow;
  }
});

test('90% budget cutoff blocks all non-admin D1 reads & writes with ZERO D1 calls', async (t) => {
  const { req, setBudgetKv, resetD1Counts, totalD1Calls, sharedTypes } = await createFixture(t);
  const today = todayUtc();

  // Register a regular student while budget is normal (level 0)
  const studentPassword = 'student-pass-' + randomUUID();
  const regRes = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'student_cutoff', password: studentPassword },
  });
  assert.equal(regRes.status, 201);
  const studentCookie = regRes.headers.get('Set-Cookie').split(';')[0];

  // Trigger 90% write exhaustion (reads still low -> verifies write ratio triggers cutoff!)
  await setBudgetKv({ rowsRead: 100_000, rowsWritten: 90_000, date: today });
  resetD1Counts();

  // 1. GET /api/catalog -> degraded static catalog (0 D1 calls, no dip)
  const catRes = await req('/api/catalog', { cookie: studentCookie });
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();
  assert.equal(cat.degraded, true);
  assert.equal(cat.degradedLevel, 3);
  assert.equal(cat.subjects.some((s) => s.id === 'dip'), false);
  assert.ok(cat.subjects.some((s) => s.id === 'coa'));
  assert.equal(totalD1Calls(), 0, 'GET /api/catalog must make 0 D1 calls');

  // 2. GET /api/banks/:id -> static fallback for public bank, 404 for private dip (0 D1 calls)
  const bankRes = await req('/api/banks/coa-exam', { cookie: studentCookie });
  assert.equal(bankRes.status, 200);
  const bank = await bankRes.json();
  assert.equal(bank.id, 'coa-exam');
  assert.ok(Array.isArray(bank.questions) && bank.questions.length > 0);
  const dipRes = await req('/api/banks/dip-exam', { cookie: studentCookie });
  assert.equal(dipRes.status, 404);
  assert.equal(totalD1Calls(), 0, 'GET /api/banks/:id must make 0 D1 calls');

  // 3. GET /api/banks-manifest -> 503 d1_budget_exhausted (0 D1 calls)
  const manRes = await req('/api/banks-manifest', { cookie: studentCookie });
  assert.equal(manRes.status, 503);
  const manBody = await manRes.json();
  assert.equal(manBody.code, 'd1_budget_exhausted');
  assert.equal(manBody.degraded, true);
  assert.equal(totalD1Calls(), 0, 'GET /api/banks-manifest must make 0 D1 calls');

  // 4. GET /api/announcements -> 200 empty degraded (0 D1 calls)
  const annRes = await req('/api/announcements');
  assert.equal(annRes.status, 200);
  const annBody = await annRes.json();
  assert.deepEqual(annBody.announcements, []);
  assert.equal(annBody.degraded, true);
  assert.ok(typeof annBody.serverTime === 'number');
  assert.equal(totalD1Calls(), 0, 'GET /api/announcements must make 0 D1 calls');

  // 5. GET /api/features -> 200 default flags degraded (0 D1 calls)
  const featRes = await req('/api/features');
  assert.equal(featRes.status, 200);
  const featBody = await featRes.json();
  assert.deepEqual(featBody.flags, sharedTypes.defaultFeatureFlags());
  assert.equal(featBody.degraded, true);
  assert.equal(totalD1Calls(), 0, 'GET /api/features must make 0 D1 calls');

  // 6. POST /api/telemetry/beacon -> 202 skipped (0 D1 calls)
  const telRes = await req('/api/telemetry/beacon', {
    method: 'POST',
    cookie: studentCookie,
    body: { type: 'visit', clientId: randomUUID() },
  });
  assert.equal(telRes.status, 202);
  assert.deepEqual(await telRes.json(), { ok: true, skipped: 'd1_budget_exhausted' });
  assert.equal(totalD1Calls(), 0, 'POST /api/telemetry/beacon must make 0 D1 calls');

  // 7. GET /api/health -> 200 db: skipped with full d1Budget (0 D1 calls)
  const healthRes = await req('/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.db, 'skipped');
  assert.equal(health.d1Budget.exhausted, true);
  assert.equal(health.d1Budget.adminReserved, true);
  assert.equal(health.d1Budget.rowsWritten, 90_000);
  assert.equal(totalD1Calls(), 0, 'GET /api/health must make 0 D1 calls');

  // 8. POST /api/auth/login for non-admin username -> 503 without querying D1!
  const loginRes = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'student_cutoff', password: studentPassword },
  });
  assert.equal(loginRes.status, 503);
  assert.equal((await loginRes.json()).code, 'd1_budget_exhausted');
  assert.equal(totalD1Calls(), 0, 'Non-admin login must make 0 D1 calls');

  // 9. GET /api/auth/me for anonymous & regular student -> 503 (never logs out student!) with 0 D1 calls
  for (const cookie of ['', studentCookie, 'exam_sid=forged-not-hex']) {
    const meRes = await req('/api/auth/me', { cookie });
    assert.equal(meRes.status, 503);
    const meBody = await meRes.json();
    assert.equal(meBody.code, 'd1_budget_exhausted');
    assert.equal(meBody.degraded, true);
  }
  assert.equal(totalD1Calls(), 0, 'Non-admin /api/auth/me must make 0 D1 calls');

  // 10. All other non-admin D1 routes -> 503 + Retry-After: 300 with 0 D1 calls
  const blockedRoutes = [
    ['/api/sync', 'POST', { since: 0, changes: [] }],
    ['/api/checkpoints', 'GET', undefined],
    ['/api/study-labels', 'GET', undefined],
    ['/api/feedback/updates', 'GET', undefined],
    ['/api/ai/quota', 'GET', undefined],
    ['/api/timetable/pools', 'GET', undefined],
    ['/api/subjects/activate', 'POST', { key: 'some-key' }],
    ['/api/auth/register', 'POST', { username: 'new_student', password: 'password123' }],
    ['/api/auth/reset-password', 'POST', { username: 'student_cutoff', code: '123456', newPassword: 'password123' }],
    ['/api/auth/display-name', 'GET', undefined],
    ['/api/auth/profile', 'GET', undefined],
  ];

  for (const [path, method, body] of blockedRoutes) {
    const res = await req(path, { method, body, cookie: studentCookie });
    assert.equal(res.status, 503, `${method} ${path} must return 503`);
    assert.equal(res.headers.get('Retry-After'), '300', `${method} ${path} Retry-After`);
    const json = await res.json();
    assert.equal(json.code, 'd1_budget_exhausted', `${method} ${path} code`);
    assert.equal(json.degraded, true, `${method} ${path} degraded`);
    assert.equal(json.d1Budget?.exhausted, true, `${method} ${path} d1Budget`);
  }
  assert.equal(totalD1Calls(), 0, 'All non-admin D1 routes must make 0 D1 calls');

  // Also test 89.9% boundary vs 90.0% boundary at the HTTP route level for both reads and writes
  await setBudgetKv({ rowsRead: 4_495_000, rowsWritten: 89_900, date: today });
  const syncAt899 = await req('/api/sync', {
    method: 'POST',
    cookie: studentCookie,
    body: { since: 0, sinceVersion: 0, resetGeneration: 0, changes: [] },
  });
  assert.equal(syncAt899.status, 200, 'At 89.9% read & write, non-admin /api/sync must still succeed');
  const meAt899 = await req('/api/auth/me', { cookie: studentCookie });
  assert.equal(meAt899.status, 200, 'At 89.9%, non-admin /api/auth/me must still succeed');

  // Test read-ratio 90.0% cutoff with low writes
  await setBudgetKv({ rowsRead: 4_500_000, rowsWritten: 100, date: today });
  resetD1Counts();
  const readCutoffSync = await req('/api/sync', {
    method: 'POST',
    cookie: studentCookie,
    body: { since: 0, changes: [] },
  });
  assert.equal(readCutoffSync.status, 503);
  assert.equal((await readCutoffSync.json()).code, 'd1_budget_exhausted');
  assert.equal(totalD1Calls(), 0, 'Read-ratio 90% cutoff must make 0 D1 calls');
});

test('90% budget cutoff reserves remaining 10% exclusively for verified admins (full D1 access + admin budget API)', async (t) => {
  const { req, db, adminSecret, setBudgetKv, resetD1Counts, totalD1Calls, adminAuthMod } =
    await createFixture(t);
  const today = todayUtc();

  // Create admin user account (`zhoushoutong`) before cutoff
  const adminPassword = 'admin-pass-' + randomUUID();
  const adminReg = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'reviewer_acct', password: adminPassword },
  });
  assert.equal(adminReg.status, 201);
  const adminUserId = (await adminReg.json()).user.id;
  await db
    .prepare("UPDATE users SET username = 'zhoushoutong', role = 'admin' WHERE id = ?")
    .bind(adminUserId)
    .run();

  // Create a live D1 bank override + live announcement + live feature flag using ADMIN_SECRET
  const secretLogin = await req('/api/admin/login', {
    method: 'POST',
    body: { secret: adminSecret },
  });
  assert.equal(secretLogin.status, 200);
  const adminSecretCookie = secretLogin.headers.get('Set-Cookie').split(';')[0];

  const initialCoa = await (
    await req('/api/admin/banks/coa-exam', { cookie: adminSecretCookie })
  ).json();
  const addQ = await req('/api/admin/banks/coa-exam/questions', {
    method: 'POST',
    cookie: adminSecretCookie,
    body: {
      baseVersion: initialCoa.baseVersion,
      id: 'coa-admin-reserve-q1',
      type: 'single',
      topic: '第1章 计算机系统概论',
      stem: '管理员 10% 预留额度验证题',
      options: [
        { key: 'A', text: '正确' },
        { key: 'B', text: '错误' },
      ],
      correctAnswer: 'A',
      answerFormats: { points: ['要点'], brief: '速记', detail: '解析' },
    },
  });
  assert.equal(addQ.status, 201);

  const annCreate = await req('/api/admin/announcements', {
    method: 'POST',
    cookie: adminSecretCookie,
    body: {
      title: '管理员预留测试公告',
      content: '仅管理员在 90% 降级期间也能拉到实时公告',
      kind: 'banner',
      level: 'info',
      status: 'published',
    },
  });
  assert.equal(annCreate.status, 201);

  const flagUpdate = await req('/api/admin/features/pk_duel', {
    method: 'PUT',
    cookie: adminSecretCookie,
    body: { enabled: true },
  });
  assert.equal(flagUpdate.status, 200);

  // Now engage 90% read+write exhaustion!
  await setBudgetKv({ rowsRead: 4_550_000, rowsWritten: 92_000, date: today });
  adminAuthMod.clearAllAdminSessionCache();

  // 1. Admin login via /api/auth/login (`zhoushoutong`) succeeds during 90% cutoff and caches admin token
  const adminLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'zhoushoutong', password: adminPassword },
  });
  assert.equal(adminLogin.status, 200);
  const adminLoginData = await adminLogin.json();
  assert.equal(adminLoginData.user.username, 'zhoushoutong');
  const adminUserCookie = adminLogin.headers.get('Set-Cookie').split(';')[0];

  // 2. Admin /api/auth/me returns 200 with admin user
  const adminMe = await req('/api/auth/me', { cookie: adminUserCookie });
  assert.equal(adminMe.status, 200);
  assert.equal((await adminMe.json()).user.username, 'zhoushoutong');

  // 3. Cold-isolate cache miss recovery: clearing isolate cache and hitting /api/auth/me re-verifies admin
  adminAuthMod.clearAllAdminSessionCache();
  const coldAdminMe = await req('/api/auth/me', { cookie: adminUserCookie });
  assert.equal(coldAdminMe.status, 200);
  assert.equal((await coldAdminMe.json()).user.username, 'zhoushoutong');

  // 4. Verified admin gets FULL LIVE D1 catalog & bank override (NOT degraded!)
  for (const cookie of [adminSecretCookie, adminUserCookie]) {
    const catRes = await req('/api/catalog', { cookie });
    assert.equal(catRes.status, 200);
    const cat = await catRes.json();
    assert.notEqual(cat.degraded, true);
    assert.equal(cat.degradedLevel, 0);
    const coaEntry = cat.subjects.find((s) => s.id === 'coa')?.banks.find((b) => b.id === 'coa-exam');
    assert.equal(coaEntry?.loadMode, 'api', 'Admin must see live D1 override loadMode=api');

    const bankRes = await req('/api/banks/coa-exam', { cookie });
    assert.equal(bankRes.status, 200);
    const bank = await bankRes.json();
    assert.ok(
      bank.questions.some((q) => q.id === 'coa-admin-reserve-q1'),
      'Admin must see live D1 overridden question during 90% cutoff'
    );

    const manifestRes = await req('/api/banks-manifest', { cookie });
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.banks['coa-exam']?.source, 'override');

    const annRes = await req('/api/announcements', { cookie });
    assert.equal(annRes.status, 200);
    const ann = await annRes.json();
    assert.ok(ann.announcements.some((a) => a.title === '管理员预留测试公告'));

    const featRes = await req('/api/features', { cookie });
    assert.equal(featRes.status, 200);
    const feat = await featRes.json();
    assert.equal(feat.flags.pk_duel, true);
  }

  // 5. Verified admin /api/sync writes & reads D1 normally
  const syncRes = await req('/api/sync', {
    method: 'POST',
    cookie: adminUserCookie,
    body: {
      since: 0,
      sinceVersion: 0,
      resetGeneration: 0,
      changes: [
        {
          examId: 'coa-exam',
          qid: 'coa-47',
          result: 'correct',
          isMistake: false,
          isMastered: true,
          updatedAt: Date.now(),
        },
      ],
    },
  });
  assert.equal(syncRes.status, 200);
  const syncBody = await syncRes.json();
  assert.equal(syncBody.changes.length, 1);
  assert.equal(syncBody.changes[0].qid, 'coa-47');

  // 6. GET /api/admin/overview includes d1Budget
  const overviewRes = await req('/api/admin/overview', { cookie: adminSecretCookie });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.d1Budget.exhausted, true);
  assert.equal(overview.d1Budget.adminReserved, true);
  assert.equal(overview.d1Budget.rowsRead, 4_550_000);
  assert.equal(overview.d1Budget.rowsWritten, 92_000);

  // 7. GET/PUT /api/admin/budget enforce admin auth and update live KV state
  assert.equal((await req('/api/admin/budget')).status, 401);
  assert.equal(
    (await req('/api/admin/budget', { method: 'PUT', body: { rowsRead: 0, rowsWritten: 0 } })).status,
    401
  );

  const getBudgetRes = await req('/api/admin/budget', { cookie: adminUserCookie });
  assert.equal(getBudgetRes.status, 200);
  const getBudgetBody = await getBudgetRes.json();
  assert.equal(getBudgetBody.d1Budget.level, 3);
  assert.equal(getBudgetBody.d1Budget.exhausted, true);
  assert.equal(getBudgetBody.kvBound, true);

  // Invalid payload rejected with 400
  const badBudget = await req('/api/admin/budget', {
    method: 'PUT',
    cookie: adminSecretCookie,
    body: { rowsRead: -5 },
  });
  assert.equal(badBudget.status, 400);

  // Admin lowers budget back below 90% -> non-admin immediately recovers!
  const putBudgetRes = await req('/api/admin/budget', {
    method: 'PUT',
    cookie: adminSecretCookie,
    body: { rowsRead: 1_000_000, rowsWritten: 10_000 },
  });
  assert.equal(putBudgetRes.status, 200);
  const putBudgetBody = await putBudgetRes.json();
  assert.equal(putBudgetBody.ok, true);
  assert.equal(putBudgetBody.d1Budget.level, 0);
  assert.equal(putBudgetBody.d1Budget.exhausted, false);

  const publicCatAfter = await (await req('/api/catalog')).json();
  assert.notEqual(publicCatAfter.degraded, true);
  assert.equal(publicCatAfter.degradedLevel, 0);

  // 8. Logout evicts admin token from isolate cache immediately
  await req('/api/admin/budget', {
    method: 'PUT',
    cookie: adminSecretCookie,
    body: { rowsRead: 4_600_000, rowsWritten: 95_000 },
  });
  const logoutRes = await req('/api/auth/logout', { method: 'POST', cookie: adminUserCookie });
  assert.equal(logoutRes.status, 200);

  resetD1Counts();
  const afterLogoutSync = await req('/api/sync', {
    method: 'POST',
    cookie: adminUserCookie,
    body: { since: 0, changes: [] },
  });
  assert.equal(afterLogoutSync.status, 503);
  assert.equal((await afterLogoutSync.json()).code, 'd1_budget_exhausted');
  assert.equal(totalD1Calls(), 0, 'Logged-out admin token must not hit D1 during cutoff');

  // Forged eh_admin_sid cookie cannot spoof admin bypass
  const forgedSync = await req('/api/sync', {
    method: 'POST',
    cookie: `eh_admin_sid=${Date.now() + 60_000}.nonce.deadbeef`,
    body: { since: 0, changes: [] },
  });
  assert.equal(forgedSync.status, 503);
  assert.equal(totalD1Calls(), 0, 'Forged eh_admin_sid must make 0 D1 calls');
});

test('scheduled cron backup skips at level >= 2 or exhausted, while manual admin backup stays allowed', async (t) => {
  let cronCalls = 0;
  let manualCalls = 0;
  const fakeCoordinator = {
    idFromName: (name) => name,
    get: () => ({
      fetch: async (url) => {
        if (String(url).endsWith('/cron')) cronCalls += 1;
        if (String(url).endsWith('/manual')) manualCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      },
    }),
  };

  const { app, env, kv, req, adminSecret, setBudgetKv } = await createFixture(t, {
    BACKUP_COORDINATOR: fakeCoordinator,
  });
  const today = todayUtc();

  const backupCfg = {
    providers: [{ type: 'kv', name: 'Cloudflare KV', enabled: true }],
    full: { intervalHours: 6, keep: 2, targets: ['Cloudflare KV'] },
  };
  await kv.put('backup_config_v1', JSON.stringify(backupCfg));

  // Level 1 (60%): cron runs
  await setBudgetKv({ rowsRead: 3_000_000, rowsWritten: 10_000, date: today });
  await app.scheduled({ scheduledTime: Date.now() }, env);
  assert.equal(cronCalls, 1);

  // Level 2 via writes (70%): cron skipped
  await setBudgetKv({ rowsRead: 100_000, rowsWritten: 70_000, date: today });
  await app.scheduled({ scheduledTime: Date.now() }, env);
  assert.equal(cronCalls, 1);

  // Level 3 via writes (90% exhausted): cron skipped, but manual admin backup still allowed!
  await setBudgetKv({ rowsRead: 100_000, rowsWritten: 90_000, date: today });
  await app.scheduled({ scheduledTime: Date.now() }, env);
  assert.equal(cronCalls, 1);

  const loginRes = await req('/api/admin/login', {
    method: 'POST',
    body: { secret: adminSecret },
  });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('Set-Cookie').split(';')[0];

  const manualRes = await req('/api/admin/backup/full', {
    method: 'POST',
    cookie: adminCookie,
    body: backupCfg,
  });
  assert.equal(manualRes.status, 202);
  assert.equal(manualCalls, 1);
});
