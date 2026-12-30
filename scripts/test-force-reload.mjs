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

class MemoryStorage {
  map = new Map();
  failOnce = false;
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error('QuotaExceededError');
    }
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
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
  const [{ default: app }, budgetMod, forceReloadWorkerMod] = await Promise.all([
    import(`../src/worker/index.ts${scope}`),
    import(`../src/worker/lib/d1-budget.ts${scope}`),
    import(`../src/worker/lib/force-reload.ts${scope}`),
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
  const adminSecret = 'force-reload-admin-secret-' + randomUUID();
  const env = {
    DB: db,
    ASSETS: localAssets(),
    OPS_KV: kv,
    ADMIN_SECRET: adminSecret,
    ...extraBindings,
  };

  async function req(path, { method = 'GET', body, rawBody, cookie = '', headers = {} } = {}) {
    const pending = [];
    const payload = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined;
    const response = await app.request(
      path,
      {
        method,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        ...(payload !== undefined ? { body: payload } : {}),
      },
      env,
      { waitUntil: (task) => pending.push(task) }
    );
    await Promise.all(pending);
    return response;
  }

  async function loginAsAdmin() {
    const res = await req('/api/admin/login', {
      method: 'POST',
      body: { secret: adminSecret },
    });
    assert.equal(res.status, 200);
    return (res.headers.get('Set-Cookie') || '').split(';')[0];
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
    forceReloadWorkerMod,
    d1Stats,
    resetD1Counts,
    totalD1Calls,
    req,
    loginAsAdmin,
    setBudgetKv,
  };
}

async function importClientController() {
  ensureWorkerHooks();
  const scope = `?worker=${++workerSeq}`;
  return import(`../src/client/lib/force-reload.ts${scope}`);
}

// ============================================================================
// 1. Worker Force-Reload Command & Report Engine Tests
// ============================================================================

test('Worker force-reload: admin auth enforced, issue command, public poll, auth report & anti-spoof', async (t) => {
  const { req, loginAsAdmin } = await createFixture(t);

  // Anonymous rejected on admin endpoints
  assert.equal((await req('/api/admin/force-reload')).status, 401);
  assert.equal((await req('/api/admin/force-reload', { method: 'POST', body: { reason: 'x' } })).status, 401);

  // Regular student rejected on admin endpoints
  const regRes = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'stu_fr_1', password: 'pass-' + randomUUID() },
  });
  assert.equal(regRes.status, 201);
  const { user: student } = await regRes.json();
  const studentCookie = (regRes.headers.get('Set-Cookie') || '').split(';')[0];

  assert.equal((await req('/api/admin/force-reload', { cookie: studentCookie })).status, 401);
  assert.equal(
    (await req('/api/admin/force-reload', { method: 'POST', cookie: studentCookie, body: { reason: 'hijack' } })).status,
    401
  );

  // Public poll initially returns command: null with Cache-Control: no-store
  const initPoll = await req('/api/force-reload');
  assert.equal(initPoll.status, 200);
  assert.match(initPoll.headers.get('Cache-Control') || '', /no-store/i);
  const initData = await initPoll.json();
  assert.equal(initData.command, null);
  assert.equal(typeof initData.serverTime, 'number');

  // Admin issues command
  const adminCookie = await loginAsAdmin();
  const issueRes = await req('/api/admin/force-reload', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: '更新 JavaEE 题库与修复补丁' },
  });
  assert.equal(issueRes.status, 200);
  const issued = await issueRes.json();
  assert.equal(issued.ok, true);
  assert.match(issued.command.id, /^fr-\d+-[0-9a-f]{8}$/);
  assert.equal(issued.command.reason, '更新 JavaEE 题库与修复补丁');
  assert.ok(issued.command.issuedBy);

  // Public poll returns active command without issuedBy
  const pollRes = await req('/api/force-reload');
  assert.equal(pollRes.status, 200);
  assert.match(pollRes.headers.get('Cache-Control') || '', /no-store/i);
  const pollData = await pollRes.json();
  assert.deepEqual(pollData.command, {
    id: issued.command.id,
    issuedAt: issued.command.issuedAt,
    reason: '更新 JavaEE 题库与修复补丁',
  });
  assert.equal('issuedBy' in pollData.command, false);

  // Student reports failure (and attempts to spoof userId/username — server MUST ignore client userId)
  const failReport = await req('/api/force-reload/report', {
    method: 'POST',
    cookie: studentCookie,
    body: {
      commandId: issued.command.id,
      savedOk: false,
      errorMessage: '云端同步超时（503）',
      page: 'quiz',
      examId: 'javaee-exam',
      mode: 'practice',
      qid: 'javaee-12',
      clientId: 'client-stu-1',
      userId: 99999,
      username: 'spoofed_admin',
    },
  });
  assert.equal(failReport.status, 200);
  assert.deepEqual(await failReport.json(), { ok: true });

  // Guest reports success
  const okReport = await req('/api/force-reload/report', {
    method: 'POST',
    body: {
      commandId: issued.command.id,
      savedOk: true,
      errorMessage: null,
      page: 'home',
      examId: null,
      mode: null,
      qid: null,
      clientId: 'client-guest-1',
    },
  });
  assert.equal(okReport.status, 200);

  // Admin inspects state
  const adminRes = await req('/api/admin/force-reload', { cookie: adminCookie });
  assert.equal(adminRes.status, 200);
  const adminData = await adminRes.json();
  assert.equal(adminData.command.id, issued.command.id);
  assert.deepEqual(adminData.summary, {
    totalReported: 2,
    savedOkCount: 1,
    savedFailedCount: 1,
  });
  assert.equal(adminData.reports.length, 2);

  const failedEntry = adminData.reports.find((r) => r.clientId === 'client-stu-1');
  assert.ok(failedEntry);
  assert.equal(failedEntry.savedOk, false);
  assert.equal(failedEntry.errorMessage, '云端同步超时（503）');
  assert.equal(failedEntry.userId, student.id);
  assert.equal(failedEntry.username, 'stu_fr_1');
  assert.equal(failedEntry.page, 'quiz');
  assert.equal(failedEntry.examId, 'javaee-exam');
  assert.equal(failedEntry.mode, 'practice');
  assert.equal(failedEntry.qid, 'javaee-12');

  const okEntry = adminData.reports.find((r) => r.clientId === 'client-guest-1');
  assert.ok(okEntry);
  assert.equal(okEntry.savedOk, true);
  assert.equal(okEntry.userId, null);
  assert.equal(okEntry.username, null);
});

test('Worker force-reload: validation, deduplication, failure-priority ring buffer (100 cap), and reset on new command', async (t) => {
  const { req, loginAsAdmin } = await createFixture(t);
  const adminCookie = await loginAsAdmin();

  const cmd1 = (
    await (await req('/api/admin/force-reload', { method: 'POST', cookie: adminCookie, body: { reason: 'r1' } })).json()
  ).command;

  // Reject invalid reports
  assert.equal(
    (await req('/api/force-reload/report', { method: 'POST', body: { commandId: 'nonexistent', savedOk: true } })).status,
    400
  );
  assert.equal(
    (await req('/api/force-reload/report', { method: 'POST', body: { commandId: 'x'.repeat(81), savedOk: true } })).status,
    400
  );
  assert.equal(
    (await req('/api/force-reload/report', { method: 'POST', body: { commandId: cmd1.id, savedOk: 'yes' } })).status,
    400
  );
  // Reject oversized > 4 KiB payload
  assert.equal(
    (
      await req('/api/force-reload/report', {
        method: 'POST',
        rawBody: JSON.stringify({ commandId: cmd1.id, savedOk: false, errorMessage: 'a'.repeat(5000) }),
      })
    ).status,
    413
  );

  // Deduplication per (commandId, clientId)
  for (let i = 0; i < 3; i++) {
    const r = await req('/api/force-reload/report', {
      method: 'POST',
      body: {
        commandId: cmd1.id,
        savedOk: false,
        errorMessage: 'IndexedDB blocked',
        page: 'quiz',
        clientId: 'dup-client',
      },
    });
    assert.equal(r.status, 200);
  }

  let snap = await (await req('/api/admin/force-reload', { cookie: adminCookie })).json();
  assert.deepEqual(snap.summary, { totalReported: 1, savedOkCount: 0, savedFailedCount: 1 });
  assert.equal(snap.reports.length, 1);

  // Add 4 more distinct failures (total 5 failures), then 115 distinct successes -> total 120 reports
  for (let i = 1; i <= 4; i++) {
    const r = await req('/api/force-reload/report', {
      method: 'POST',
      body: {
        commandId: cmd1.id,
        savedOk: false,
        errorMessage: `save-err-${i}`,
        page: 'quiz',
        clientId: `fail-client-${i}`,
      },
    });
    assert.equal(r.status, 200);
  }

  for (let i = 1; i <= 115; i++) {
    const r = await req('/api/force-reload/report', {
      method: 'POST',
      body: {
        commandId: cmd1.id,
        savedOk: true,
        page: 'home',
        clientId: `ok-client-${i}`,
      },
    });
    assert.equal(r.status, 200);
  }

  snap = await (await req('/api/admin/force-reload', { cookie: adminCookie })).json();
  assert.deepEqual(snap.summary, { totalReported: 120, savedOkCount: 115, savedFailedCount: 5 });
  assert.equal(snap.reports.length, 100, 'Ring buffer must cap reports at 100');

  const storedFailures = snap.reports.filter((r) => !r.savedOk);
  assert.equal(storedFailures.length, 5, 'ALL 5 failure reports must survive eviction by 115 successes');
  assert.ok(storedFailures.some((r) => r.clientId === 'dup-client'));
  for (let i = 1; i <= 4; i++) {
    assert.ok(storedFailures.some((r) => r.clientId === `fail-client-${i}`));
  }

  // Issuing a new command resets counters/reports, while still accepting stale reports for cmd1 without polluting cmd2
  const cmd2 = (
    await (await req('/api/admin/force-reload', { method: 'POST', cookie: adminCookie, body: { reason: 'r2' } })).json()
  ).command;
  assert.notEqual(cmd2.id, cmd1.id);

  const staleRes = await req('/api/force-reload/report', {
    method: 'POST',
    body: { commandId: cmd1.id, savedOk: true, page: 'home', clientId: 'late-client' },
  });
  assert.equal(staleRes.status, 200);

  const snap2 = await (await req('/api/admin/force-reload', { cookie: adminCookie })).json();
  assert.equal(snap2.command.id, cmd2.id);
  assert.deepEqual(snap2.summary, { totalReported: 0, savedOkCount: 0, savedFailedCount: 0 });
  assert.equal(snap2.reports.length, 0);
});

test('Worker force-reload: 0 D1 calls during 90% D1 budget cutoff with OPS_KV bound & javaee no-cache preserved', async (t) => {
  const { req, loginAsAdmin, setBudgetKv, resetD1Counts, totalD1Calls } = await createFixture(t);

  // Register student while budget is normal
  const regRes = await req('/api/auth/register', {
    method: 'POST',
    body: { username: 'stu_cutoff_fr', password: 'pass-' + randomUUID() },
  });
  assert.equal(regRes.status, 201);
  const studentCookie = (regRes.headers.get('Set-Cookie') || '').split(';')[0];
  const adminCookie = await loginAsAdmin();

  // Trigger 90% D1 budget cutoff
  await setBudgetKv({ rowsRead: 100_000, rowsWritten: 90_000, date: todayUtc() });
  resetD1Counts();

  // Admin issues force-reload under cutoff -> 0 D1 calls
  const issueRes = await req('/api/admin/force-reload', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: '紧急刷新' },
  });
  assert.equal(issueRes.status, 200);
  const { command } = await issueRes.json();
  assert.equal(totalD1Calls(), 0, 'POST /api/admin/force-reload must make 0 D1 calls when OPS_KV bound');

  // Student polls GET /api/force-reload under cutoff -> 200, 0 D1 calls
  const pollRes = await req('/api/force-reload', { cookie: studentCookie });
  assert.equal(pollRes.status, 200);
  const pollData = await pollRes.json();
  assert.equal(pollData.command.id, command.id);
  assert.equal(totalD1Calls(), 0, 'GET /api/force-reload must make 0 D1 calls under 90% cutoff');

  // Student reports save failure under cutoff -> 200, 0 D1 calls (must NOT call getAuthUser/D1)
  const reportRes = await req('/api/force-reload/report', {
    method: 'POST',
    cookie: studentCookie,
    body: {
      commandId: command.id,
      savedOk: false,
      errorMessage: '今日云端读写额度已达 90% 保护线',
      page: 'quiz',
      examId: 'coa-exam',
      mode: 'practice',
      qid: 'coa-1',
      clientId: 'cutoff-client-1',
    },
  });
  assert.equal(reportRes.status, 200);
  assert.equal(totalD1Calls(), 0, 'POST /api/force-reload/report must make 0 D1 calls under 90% cutoff');

  // Admin inspects reports under cutoff -> 200, 0 D1 calls
  const adminSnap = await (await req('/api/admin/force-reload', { cookie: adminCookie })).json();
  assert.equal(adminSnap.summary.savedFailedCount, 1);
  assert.equal(adminSnap.reports[0].errorMessage, '今日云端读写额度已达 90% 保护线');
  assert.equal(adminSnap.reports[0].userId, null);
  assert.equal(totalD1Calls(), 0, 'GET /api/admin/force-reload must make 0 D1 calls when OPS_KV bound');

  // Preserve /banks/javaee-exam.json no-cache wrapper from origin/main
  const bareRes = await req('/banks/javaee-exam.json');
  assert.equal(bareRes.status, 200);
  assert.equal(bareRes.headers.get('Cache-Control'), 'no-cache');
  const versionedRes = await req('/banks/javaee-exam.json?v=test1234');
  assert.equal(versionedRes.status, 200);
  assert.equal(versionedRes.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
});

test('Worker force-reload: falls back cleanly to D1 admin_config when OPS_KV is unbound', async (t) => {
  const { req, loginAsAdmin, sqlite, forceReloadWorkerMod } = await createFixture(t, { OPS_KV: undefined });
  const adminCookie = await loginAsAdmin();

  const issueRes = await req('/api/admin/force-reload', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: '本地开发模式刷新' },
  });
  assert.equal(issueRes.status, 200);
  const { command } = await issueRes.json();

  const row = sqlite.prepare("SELECT key, value_json FROM admin_config WHERE key = 'force_reload'").get();
  assert.ok(row, 'Must persist into admin_config key = force_reload when OPS_KV unbound');

  // Reset isolate cache and verify it reloads from D1
  forceReloadWorkerMod.resetForceReloadCacheForTests();
  const pollData = await (await req('/api/force-reload')).json();
  assert.equal(pollData.command.id, command.id);

  const rep = await req('/api/force-reload/report', {
    method: 'POST',
    body: { commandId: command.id, savedOk: true, page: 'subject', clientId: 'local-d1-client' },
  });
  assert.equal(rep.status, 200);

  forceReloadWorkerMod.resetForceReloadCacheForTests();
  const adminData = await (await req('/api/admin/force-reload', { cookie: adminCookie })).json();
  assert.equal(adminData.summary.savedOkCount, 1);
});

// ============================================================================
// 2. Client Force-Reload Controller Tests (src/client/lib/force-reload.ts)
// ============================================================================

test('Client controller: save succeeds -> stores restore node, marks seen, reports savedOk=true, calls reload()', async () => {
  const ctrl = await importClientController();
  const ls = new MemoryStorage();
  const ss = new MemoryStorage();
  const events = [];
  const reports = [];
  let reloaded = 0;

  const sampleNode = {
    url: '/?subject=coa&exam=coa-exam&mode=practice',
    view: 'quiz',
    subjectId: 'coa',
    examId: 'coa-exam',
    mode: 'practice',
    qid: 'coa-47',
    scrollY: 320,
    checkpoint: { v: 2, bankId: 'coa-exam', currentIndex: 3 },
  };

  const result = await ctrl.handleForceReloadCommand(
    { id: 'fr-1000-abcd1234', issuedAt: 1000, reason: '更新题库' },
    {
      localStorage: ls,
      sessionStorage: ss,
      now: () => 5000,
      captureNode: () => {
        events.push('capture');
        return sampleNode;
      },
      forceSave: async (node) => {
        events.push('save');
        assert.equal(node.qid, 'coa-47');
        // Restore snapshot must ALREADY be written before forceSave finishes
        assert.ok(ss.getItem(ctrl.FORCE_RELOAD_RESTORE_KEY), 'Restore node must be saved BEFORE forceSave');
        return { savedOk: true };
      },
      report: async (payload) => {
        events.push('report');
        reports.push(payload);
      },
      reload: () => {
        events.push('reload');
        // Seen ID must already be persisted BEFORE reload() is called
        assert.equal(ctrl.getSeenForceReloadCommandId(ls), 'fr-1000-abcd1234');
        reloaded += 1;
      },
    }
  );

  assert.equal(result.executed, true);
  assert.equal(result.savedOk, true);
  assert.equal(reloaded, 1);
  assert.deepEqual(events, ['capture', 'save', 'report', 'reload']);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].commandId, 'fr-1000-abcd1234');
  assert.equal(reports[0].savedOk, true);
  assert.equal(reports[0].errorMessage, null);
  assert.equal(reports[0].examId, 'coa-exam');
  assert.equal(reports[0].qid, 'coa-47');
  assert.ok(reports[0].clientId.length > 0);
});

test('Client controller: same command ID delivered twice is skipped (idempotency & in-flight guard)', async () => {
  const ctrl = await importClientController();
  const ls = new MemoryStorage();
  const ss = new MemoryStorage();
  let saveCalls = 0;
  let reloadCalls = 0;
  let reportCalls = 0;

  let releaseFirstSave;
  const firstSaveGate = new Promise((resolve) => {
    releaseFirstSave = resolve;
  });

  const makeDeps = () => ({
    localStorage: ls,
    sessionStorage: ss,
    captureNode: () => ({
      url: '/',
      view: 'home',
      subjectId: null,
      examId: null,
      mode: null,
      qid: null,
      scrollY: 0,
      checkpoint: null,
    }),
    forceSave: async () => {
      saveCalls += 1;
      await firstSaveGate;
      return { savedOk: true };
    },
    report: async () => {
      reportCalls += 1;
    },
    reload: () => {
      reloadCalls += 1;
    },
  });

  const cmd = { id: 'fr-2000-11223344', issuedAt: 2000, reason: '一次执行' };
  const p1 = ctrl.handleForceReloadCommand(cmd, makeDeps());
  // Second concurrent call while first is in-flight must immediately skip
  const concurrentRes = await ctrl.handleForceReloadCommand(cmd, makeDeps());
  assert.deepEqual(concurrentRes, { executed: false, reason: 'already_seen' });

  releaseFirstSave();
  const firstRes = await p1;
  assert.equal(firstRes.executed, true);
  assert.equal(saveCalls, 1);
  assert.equal(reloadCalls, 1);
  assert.equal(reportCalls, 1);

  // Subsequent call after completion with the same command ID must also skip
  const secondRes = await ctrl.handleForceReloadCommand(cmd, makeDeps());
  assert.deepEqual(secondRes, { executed: false, reason: 'already_seen' });
  assert.equal(saveCalls, 1);
  assert.equal(reloadCalls, 1);
  assert.equal(reportCalls, 1);
});

test('Client controller: save fails (throw, explicit error, timeout) -> STILL saves local restore node, reports failure, and reloads', async () => {
  const ctrl = await importClientController();

  // Case A: forceSave throws
  {
    const ls = new MemoryStorage();
    const ss = new MemoryStorage();
    const reports = [];
    let reloaded = 0;

    const res = await ctrl.handleForceReloadCommand(
      { id: 'fr-err-throw', issuedAt: 3000, reason: 'throw test' },
      {
        localStorage: ls,
        sessionStorage: ss,
        now: () => 10_000,
        captureNode: () => ({
          url: '/?exam=sqt-401&mode=practice',
          view: 'quiz',
          subjectId: 'sqt',
          examId: 'sqt-401',
          mode: 'practice',
          qid: 'sqt-10',
          scrollY: 120,
          checkpoint: null,
        }),
        forceSave: async () => {
          throw new Error('D1 写入异常');
        },
        report: async (p) => reports.push(p),
        reload: () => {
          reloaded += 1;
        },
      }
    );

    assert.equal(res.executed, true);
    assert.equal(res.savedOk, false);
    assert.equal(reloaded, 1, 'Must STILL reload when forceSave throws');
    assert.equal(ctrl.getSeenForceReloadCommandId(ls), 'fr-err-throw');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].savedOk, false);
    assert.match(reports[0].errorMessage, /D1 写入异常/);

    const restored = ctrl.readPendingForceReloadRestore(10_500, ss);
    assert.ok(restored);
    assert.equal(restored.examId, 'sqt-401');
    assert.equal(restored.qid, 'sqt-10');
    assert.equal(restored.savedOk, false);
    assert.match(restored.errorMessage, /D1 写入异常/);
  }

  // Case B: forceSave returns { savedOk: false, errorMessage }
  {
    const ls = new MemoryStorage();
    const ss = new MemoryStorage();
    const reports = [];
    let reloaded = 0;

    const res = await ctrl.handleForceReloadCommand(
      { id: 'fr-err-sync', issuedAt: 3100, reason: 'sync error' },
      {
        localStorage: ls,
        sessionStorage: ss,
        now: () => 20_000,
        captureNode: () => ({
          url: '/?exam=coa-exam&mode=wrong',
          view: 'quiz',
          subjectId: 'coa',
          examId: 'coa-exam',
          mode: 'wrong',
          qid: 'coa-5',
          scrollY: 44,
          checkpoint: null,
        }),
        forceSave: async () => ({ savedOk: false, errorMessage: '云端同步失败（503）' }),
        report: async (p) => reports.push(p),
        reload: () => {
          reloaded += 1;
        },
      }
    );

    assert.equal(res.executed, true);
    assert.equal(res.savedOk, false);
    assert.equal(reloaded, 1);
    assert.equal(reports[0].savedOk, false);
    assert.equal(reports[0].errorMessage, '云端同步失败（503）');
    assert.equal(ctrl.readPendingForceReloadRestore(20_100, ss)?.qid, 'coa-5');
  }

  // Case C: forceSave hangs beyond saveTimeoutMs
  {
    const ls = new MemoryStorage();
    const ss = new MemoryStorage();
    const reports = [];
    let reloaded = 0;

    const res = await ctrl.handleForceReloadCommand(
      { id: 'fr-err-timeout', issuedAt: 3200, reason: 'timeout test' },
      {
        localStorage: ls,
        sessionStorage: ss,
        now: () => 30_000,
        saveTimeoutMs: 40,
        captureNode: () => ({
          url: '/?exam=javaee-exam&mode=practice',
          view: 'quiz',
          subjectId: 'javaee',
          examId: 'javaee-exam',
          mode: 'practice',
          qid: 'javaee-9',
          scrollY: 0,
          checkpoint: null,
        }),
        forceSave: () => new Promise(() => {}), // never resolves
        report: async (p) => reports.push(p),
        reload: () => {
          reloaded += 1;
        },
      }
    );

    assert.equal(res.executed, true);
    assert.equal(res.savedOk, false);
    assert.equal(reloaded, 1, 'Must STILL reload on forceSave timeout');
    assert.equal(reports[0].savedOk, false);
    assert.match(reports[0].errorMessage, /超时/);
    assert.equal(ctrl.readPendingForceReloadRestore(30_100, ss)?.qid, 'javaee-9');
  }
});

test('Client controller: post-reload restore is consumed once, expires after 120s, and handles sessionStorage quota fallback', async () => {
  const ctrl = await importClientController();
  const ls = new MemoryStorage();
  const ss = new MemoryStorage();

  // Trigger a quota error on the first setItem (when checkpoint is included) -> must retry without checkpoint
  ss.failOnce = true;

  await ctrl.handleForceReloadCommand(
    { id: 'fr-quota-1', issuedAt: 4000, reason: 'quota' },
    {
      localStorage: ls,
      sessionStorage: ss,
      now: () => 100_000,
      captureNode: () => ({
        url: '/?exam=coa-exam&mode=recite',
        view: 'quiz',
        subjectId: 'coa',
        examId: 'coa-exam',
        mode: 'recite',
        qid: 'coa-18',
        scrollY: 640,
        checkpoint: { v: 2, huge: 'x'.repeat(2048) },
      }),
      forceSave: async () => ({ savedOk: true }),
      report: async () => {},
      reload: () => {},
    }
  );

  const firstRead = ctrl.readPendingForceReloadRestore(100_500, ss);
  assert.ok(firstRead);
  assert.equal(firstRead.examId, 'coa-exam');
  assert.equal(firstRead.mode, 'recite');
  assert.equal(firstRead.qid, 'coa-18');
  assert.equal(firstRead.scrollY, 640);
  // Consumed once -> second read returns null
  assert.equal(ctrl.readPendingForceReloadRestore(100_600, ss), null);

  // Stale snapshot (> 120s) expires and returns null
  const ssStale = new MemoryStorage();
  await ctrl.handleForceReloadCommand(
    { id: 'fr-stale-1', issuedAt: 5000, reason: 'stale' },
    {
      localStorage: new MemoryStorage(),
      sessionStorage: ssStale,
      now: () => 200_000,
      captureNode: () => ({
        url: '/?exam=coa-exam',
        view: 'quiz',
        subjectId: 'coa',
        examId: 'coa-exam',
        mode: 'practice',
        qid: 'coa-1',
        scrollY: 0,
        checkpoint: null,
      }),
      forceSave: async () => ({ savedOk: true }),
      report: async () => {},
      reload: () => {},
    }
  );

  assert.equal(ctrl.readPendingForceReloadRestore(200_000 + 120_001, ssStale), null);
  assert.equal(ssStale.getItem(ctrl.FORCE_RELOAD_RESTORE_KEY), null);
});

test('Client controller: startForceReloadWatcher skips admin portal and reacts to poll/visibilitychange/pageshow', async () => {
  const ctrl = await importClientController();
  const ls = new MemoryStorage();
  const ss = new MemoryStorage();

  const docListeners = new Map();
  const winListeners = new Map();
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  };
  const fakeWin = {
    addEventListener(type, fn) {
      winListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  };

  let onAdmin = true;
  let reloaded = 0;
  const activeCommand = { id: 'fr-watch-1', issuedAt: 9000, reason: 'watch test' };

  const stop = ctrl.startForceReloadWatcher({
    isAdminPortal: () => onAdmin,
    pollIntervalMs: 60_000,
    localStorage: ls,
    sessionStorage: ss,
    documentTarget: fakeDoc,
    windowTarget: fakeWin,
    fetch: async (url) => {
      if (String(url).includes('/api/force-reload/report')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ command: activeCommand, serverTime: Date.now() }), { status: 200 });
    },
    captureNode: () => ({
      url: '/',
      view: 'home',
      subjectId: null,
      examId: null,
      mode: null,
      qid: null,
      scrollY: 0,
      checkpoint: null,
    }),
    forceSave: async () => ({ savedOk: true }),
    reload: () => {
      reloaded += 1;
    },
  });

  // Let initial poll run while onAdmin === true -> must NOT reload
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reloaded, 0, 'Must skip auto-reload while on admin portal');

  // Leave admin portal and trigger visibilitychange (visible) -> must execute once and reload
  onAdmin = false;
  docListeners.get('visibilitychange')?.();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(reloaded, 1);

  // Trigger pageshow with same command -> must NOT reload a second time
  winListeners.get('pageshow')?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reloaded, 1);

  stop();
  assert.equal(docListeners.size, 0);
  assert.equal(winListeners.size, 0);
});

test('Client controller: default report falls back to sendBeacon when fetch fails, and worker cache invalidates immediately on new command', async (t) => {
  // Part A: Client sendBeacon fallback when fetch fails
  const ctrl = await importClientController();
  const ls = new MemoryStorage();
  const ss = new MemoryStorage();
  const beacons = [];
  let reloaded = 0;

  await ctrl.handleForceReloadCommand(
    { id: 'fr-beacon-1', issuedAt: 10_000, reason: 'beacon fallback' },
    {
      localStorage: ls,
      sessionStorage: ss,
      fetch: async () => {
        throw new Error('network down');
      },
      sendBeacon: (url, data) => {
        beacons.push({ url, data });
        return true;
      },
      captureNode: () => ({
        url: '/?exam=coa-exam',
        view: 'quiz',
        subjectId: 'coa',
        examId: 'coa-exam',
        mode: 'practice',
        qid: 'coa-2',
        scrollY: 0,
        checkpoint: null,
      }),
      forceSave: async () => ({ savedOk: false, errorMessage: '离线无法同步' }),
      reload: () => {
        reloaded += 1;
      },
    }
  );

  assert.equal(reloaded, 1);
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].url, '/api/force-reload/report');
  const beaconText = typeof beacons[0].data === 'string'
    ? beacons[0].data
    : await beacons[0].data.text();
  const beaconJson = JSON.parse(beaconText);
  assert.equal(beaconJson.commandId, 'fr-beacon-1');
  assert.equal(beaconJson.savedOk, false);
  assert.equal(beaconJson.errorMessage, '离线无法同步');

  // Part B: Worker 10s isolate read cache invalidates immediately on issue
  const { req, loginAsAdmin, kv } = await createFixture(t);
  const adminCookie = await loginAsAdmin();

  // Warm the 10s isolate cache with null state
  assert.equal((await (await req('/api/force-reload')).json()).command, null);
  const kvGetsBefore = kv.getCalls;
  // Second poll within 10s hits isolate cache (0 additional KV reads)
  assert.equal((await (await req('/api/force-reload')).json()).command, null);
  assert.equal(kv.getCalls, kvGetsBefore, 'Repeated public polls within 10s should hit isolate cache');

  // Issuing a command immediately invalidates & updates cache so next poll returns new command right away
  const { command } = await (
    await req('/api/admin/force-reload', { method: 'POST', cookie: adminCookie, body: { reason: '立即生效' } })
  ).json();
  const afterIssue = await (await req('/api/force-reload')).json();
  assert.equal(afterIssue.command.id, command.id);
});

