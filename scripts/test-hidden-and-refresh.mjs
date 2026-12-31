import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';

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

const scope = '?worker=1';
const { default: workerApp } = await import('../src/worker/index.ts' + scope);
const { adminOpsRoutes } = await import('../src/worker/routes/admin-ops.ts' + scope);
const { adminVisibilityRoutes } = await import('../src/worker/routes/admin-visibility.ts' + scope);
const { AdminStoreError } = await import('../src/worker/lib/bank-store.ts' + scope);
const { setSubjectKey, resetSubjectAccess } = await import('../src/worker/lib/subject-key-admin.ts' + scope);
const { HIDDEN_ITEMS_MIRROR_KV_KEY } = await import('../src/worker/lib/hidden-mirror.ts' + scope);
const {
  getForceRefreshCommand,
  getForceRefreshStatus,
  issueForceRefreshCommand,
  clearForceRefreshCommand,
} = await import('../src/worker/lib/ops-refresh.ts' + scope);
const { fenluBlankNumbers, validFenluPayload } = await import('../src/shared/fenlu.ts' + scope);

const ADMIN_SECRET = 'test-super-admin-secret-0123456789abcdef';

function createMemoryKv() {
  const store = new Map();
  return {
    _store: store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function createLocalAssets() {
  const assetRoot = existsSync('dist/client/banks/catalog.json') ? 'dist/client' : 'public';
  return {
    async fetch(request) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      if (!/^\/banks\/[\w.-]+$/.test(pathname)) {
        return new Response('<html>SPA fallback</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      const filePath = assetRoot + pathname;
      if (!existsSync(filePath)) {
        return new Response('<html>SPA fallback</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(readFileSync(filePath), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      });
    },
  };
}

function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of readdirSync('drizzle/migrations').filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync('drizzle/migrations/' + name, 'utf8'));
  }

  const state = { queries: 0, failAll: false };
  const check = () => {
    state.queries++;
    if (state.failAll) throw new Error('D1 read limit exceeded (simulated)');
  };

  const db = {
    _sqlite: sqlite,
    _state: state,
    prepare(sql) {
      let args = [];
      return {
        bind(...params) {
          args = /\?\d/.test(sql)
            ? [Object.fromEntries(params.map((v, i) => ['?' + (i + 1), v]))]
            : params;
          return this;
        },
        execute() {
          check();
          const results = sqlite.prepare(sql).all(...args);
          return { results, meta: { changes: sqlite.prepare('SELECT changes() AS n').get().n } };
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
          check();
          const stmt = sqlite.prepare(sql);
          stmt.setReturnArrays(true);
          return stmt.all(...args);
        },
      };
    },
    async batch(queries) {
      check();
      sqlite.exec('BEGIN');
      try {
        const result = queries.map((q) => q.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return { db, sqlite, state };
}

function createMockPkRoom() {
  const createdRooms = [];
  return {
    createdRooms,
    idFromName(name) {
      return name;
    },
    get(id) {
      return {
        async fetch(url, init) {
          if (new URL(url).pathname === '/init') {
            const payload = JSON.parse(init.body);
            createdRooms.push({ id, payload });
            return Response.json({ ok: true }, { status: 200 });
          }
          return Response.json({ ok: true }, { status: 200 });
        },
      };
    },
  };
}

// Companion Hono app mounting the new Module 3A/3B admin sub-routers under /api/admin
// (so tests work identically before and after be-auth mounts them in admin.ts).
const adminTestApp = new Hono();
adminTestApp.onError((err, c) => {
  if (err instanceof AdminStoreError) {
    return c.json(
      { error: err.message, code: err.code },
      err.code === 'admin_read_failed' ? 503 : 409,
      { 'Cache-Control': 'no-store' }
    );
  }
  return c.json({ error: err.message || 'internal error' }, 500);
});
adminTestApp.basePath('/api/admin').route('/', adminOpsRoutes).route('/', adminVisibilityRoutes);

const { db, sqlite, state: dbState } = createSqliteD1();
const kv = createMemoryKv();
const pkRoom = createMockPkRoom();
const env = {
  DB: db,
  OPS_KV: kv,
  ASSETS: createLocalAssets(),
  ADMIN_SECRET,
  PK_ROOM: pkRoom,
};

after(() => sqlite.close());

async function reqApp(app, path, { method = 'GET', headers = {}, body } = {}) {
  const h = new Headers(headers);
  let payload;
  if (body !== undefined) {
    if (!h.has('Content-Type')) h.set('Content-Type', 'application/json');
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return app.request('https://exam.zhoushoutong.us.ci' + path, { method, headers: h, body: payload }, env);
}

const workerReq = (path, opts) => reqApp(workerApp, path, opts);
const adminReq = (path, opts) => reqApp(adminTestApp, path, opts);

const cookieOf = (res) => ({ Cookie: res.headers.get('Set-Cookie').split(';')[0] });

async function registerUser(username) {
  const res = await workerReq('/api/auth/register', {
    method: 'POST',
    body: { username, password: 'Password123!' },
  });
  assert.equal(res.status, 201);
  const { user } = await res.json();
  return { user, cookie: cookieOf(res) };
}

let superAdminCookie;
let superAdminSecretCookie;
let subAdminHideCookie;
let subAdminOpsCookie;
let subAdminEditCookie;
let privUserCookie;
let normalUserCookie;
let sqtFirstQid;
let sqtSecondQid;

before(async () => {
  // 1. Register super_admin (zhoushoutong is reserved at signup, promote via SQL like test-worker-device-auth)
  const superUser = await registerUser('reviewer');
  await db
    .prepare("UPDATE users SET username = 'zhoushoutong', role = 'super_admin' WHERE id = ?")
    .bind(superUser.user.id)
    .run();
  superAdminCookie = superUser.cookie;

  const secretLogin = await workerReq('/api/admin/login', {
    method: 'POST',
    body: { secret: ADMIN_SECRET },
  });
  assert.equal(secretLogin.status, 200);
  superAdminSecretCookie = cookieOf(secretLogin);

  // 2. Register sub-admin with bank:hide only
  const subHide = await registerUser('sub_hide');
  await db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(subHide.user.id).run();
  await db
    .prepare('INSERT INTO user_access_grants (user_id, permissions_json, fallback_enabled, updated_at) VALUES (?, ?, 0, ?)')
    .bind(subHide.user.id, JSON.stringify(['bank:hide']), Date.now())
    .run();
  subAdminHideCookie = subHide.cookie;

  // 3. Register sub-admin with ops:refresh only
  const subOps = await registerUser('sub_ops');
  await db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(subOps.user.id).run();
  await db
    .prepare('INSERT INTO user_access_grants (user_id, permissions_json, fallback_enabled, updated_at) VALUES (?, ?, 0, ?)')
    .bind(subOps.user.id, JSON.stringify(['ops:refresh']), Date.now())
    .run();
  subAdminOpsCookie = subOps.cookie;

  // 4. Register sub-admin with bank:edit only (neither bank:hide nor ops:refresh)
  const subEdit = await registerUser('sub_edit');
  await db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(subEdit.user.id).run();
  await db
    .prepare('INSERT INTO user_access_grants (user_id, permissions_json, fallback_enabled, updated_at) VALUES (?, ?, 0, ?)')
    .bind(subEdit.user.id, JSON.stringify(['bank:edit']), Date.now())
    .run();
  subAdminEditCookie = subEdit.cookie;

  // 5. Register privilege-code user (fallback_enabled = 1, role = user)
  const privUser = await registerUser('priv_student');
  await db
    .prepare('INSERT INTO user_access_grants (user_id, permissions_json, fallback_enabled, updated_at) VALUES (?, ?, 1, ?)')
    .bind(privUser.user.id, '[]', Date.now())
    .run();
  privUserCookie = privUser.cookie;

  // 6. Register normal user
  const normal = await registerUser('normal_student');
  normalUserCookie = normal.cookie;

  // Read first two question IDs from sqt-401 for single-question hiding tests
  const sqtBank = JSON.parse(readFileSync('public/banks/sqt-401.json', 'utf8'));
  sqtFirstQid = sqtBank.questions[0].id;
  sqtSecondQid = sqtBank.questions[1].id;
});

async function resetVisibility() {
  const res = await adminReq('/api/admin/visibility', {
    method: 'PUT',
    headers: superAdminCookie,
    body: {
      hiddenSubjects: [],
      hiddenBanks: [],
      hiddenTopics: {},
      hiddenQuestions: {},
      partialKeySubjects: [],
    },
  });
  assert.equal(res.status, 200);
  return res.json();
}

test('静态配置文件红线：wrangler run_worker_first、_headers、sw.js 符合规范', () => {
  const wrangler = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
  assert.deepEqual(wrangler.assets.run_worker_first, ['/api/*', '/banks/*']);
  assert.equal(wrangler.d1_databases[0].database_id, 'b5cfe2ba-02e9-4c0b-853d-b1aa6347b540');

  const headersFile = readFileSync('public/_headers', 'utf8');
  assert.match(headersFile, /\/banks\/\*\.json\r?\n\s+Cache-Control:\s*no-cache/);
  assert.doesNotMatch(headersFile, /\/banks\/\*\.json\r?\n\s+Cache-Control:.*immutable/);

  const sw = readFileSync('public/sw.js', 'utf8');
  assert.ok(sw.includes("'/banks/javaee-ai-exam.json'"));
  assert.ok(sw.includes('bankNetworkFirst'));
  assert.ok(sw.includes('cache.delete'));
  assert.ok(!sw.includes('staleWhileRevalidate'));
});

test('纯公开静态库直链 Cache-Control 降为 max-age=300 / no-cache，私有直链恒 404 no-store', async () => {
  await resetVisibility();

  const withVersion = await workerReq('/banks/sqt-401.json?v=4722de2b');
  assert.equal(withVersion.status, 200);
  assert.equal(withVersion.headers.get('Cache-Control'), 'public, max-age=300');

  const withoutVersion = await workerReq('/banks/sqt-401.json');
  assert.equal(withoutVersion.status, 200);
  assert.equal(withoutVersion.headers.get('Cache-Control'), 'no-cache');

  for (const privPath of ['/banks/dip-exam.json', '/banks/javaee-ai-exam.json']) {
    const res = await workerReq(privPath, { headers: superAdminCookie });
    assert.equal(res.status, 404, privPath);
    assert.equal(res.headers.get('Cache-Control'), 'no-store', privPath);
  }
});

test('私有科目 (dip / javaee-ai)：仅 super_admin 免密钥可见，子管理员/特权用户/普通用户/游客一律不可见', async () => {
  await resetVisibility();

  // super_admin sees both dip and javaee-ai keyless
  const superCatRes = await workerReq('/api/catalog', { headers: superAdminCookie });
  assert.equal(superCatRes.status, 200);
  assert.equal(superCatRes.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(superCatRes.headers.get('Vary'), 'Cookie, X-Subject-Activations');
  const superCat = await superCatRes.json();
  const superSubjIds = superCat.subjects.map((s) => s.id);
  assert.ok(superSubjIds.includes('dip'));
  assert.ok(superSubjIds.includes('javaee-ai'));

  const superAiBankRes = await workerReq('/api/banks/javaee-ai-exam', { headers: superAdminCookie });
  assert.equal(superAiBankRes.status, 200);
  assert.equal(superAiBankRes.headers.get('Cache-Control'), 'private, no-store');
  const superAiBank = await superAiBankRes.json();
  assert.equal(superAiBank.questions.length, 5);
  for (const q of superAiBank.questions) {
    assert.equal(q.type, 'fenlu');
    assert.ok(Array.isArray(q.correctAnswer));
    assert.ok(validFenluPayload('javaee-ai', q));
  }

  // sub-admin (bank:hide), sub-admin (ops:refresh), privilege user, normal user, guest MUST NOT see dip / javaee-ai
  for (const [label, hdrs] of [
    ['subAdminHide', subAdminHideCookie],
    ['subAdminOps', subAdminOpsCookie],
    ['privUser', privUserCookie],
    ['normalUser', normalUserCookie],
    ['guest', {}],
  ]) {
    const cat = await (await workerReq('/api/catalog', { headers: hdrs })).json();
    const ids = cat.subjects.map((s) => s.id);
    assert.ok(!ids.includes('dip'), `${label} must not see dip`);
    assert.ok(!ids.includes('javaee-ai'), `${label} must not see javaee-ai`);

    const bankRes = await workerReq('/api/banks/javaee-ai-exam', { headers: hdrs });
    assert.equal(bankRes.status, 404, `${label} must get 404 on javaee-ai-exam`);
  }
});

test('整库隐藏与单题隐藏：全链路后端过滤 (/api/catalog, /api/banks/:id, /api/banks-manifest, /banks/*.json, /banks/catalog.json, AI, PK)', async () => {
  await resetVisibility();

  // Hide whole bank cloud-exam + 2 single questions in sqt-401 via toggle API
  const hideBankRes = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: subAdminHideCookie,
    body: { target: 'bank', bankId: 'cloud-exam', hidden: true },
  });
  assert.equal(hideBankRes.status, 200);

  const hideQRes = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: subAdminHideCookie,
    body: { target: 'question', bankId: 'sqt-401', qids: [sqtFirstQid, sqtSecondQid], hidden: true },
  });
  assert.equal(hideQRes.status, 200);
  const hideQJson = await hideQRes.json();
  assert.deepEqual(hideQJson.config.hiddenQuestions['sqt-401'], [sqtFirstQid, sqtSecondQid]);

  // Verify KV mirror was populated automatically
  const mirrorRaw = await kv.get(HIDDEN_ITEMS_MIRROR_KV_KEY);
  assert.ok(mirrorRaw);
  const mirror = JSON.parse(mirrorRaw);
  assert.ok(mirror.hiddenBanks.includes('cloud-exam'));
  assert.deepEqual(mirror.hiddenQuestions['sqt-401'], [sqtFirstQid, sqtSecondQid]);

  // 1. Guest, normal user, privilege user, AND sub-admin MUST see filtered views!
  for (const [label, hdrs] of [
    ['guest', {}],
    ['normal', normalUserCookie],
    ['priv', privUserCookie],
    ['subAdminHide', subAdminHideCookie],
  ]) {
    const catRes = await workerReq('/api/catalog', { headers: hdrs });
    assert.equal(catRes.status, 200);
    assert.equal(catRes.headers.get('Cache-Control'), 'private, no-store', label);
    assert.equal(catRes.headers.get('Vary'), 'Cookie, X-Subject-Activations', label);
    const cat = await catRes.json();
    const allBanks = cat.subjects.flatMap((s) => s.banks);
    assert.ok(!allBanks.some((b) => b.id === 'cloud-exam'), `${label}: cloud-exam omitted`);
    const sqtEntry = allBanks.find((b) => b.id === 'sqt-401');
    assert.ok(sqtEntry, `${label}: sqt-401 present`);
    assert.equal(sqtEntry.questionCount, 487, `${label}: sqt-401 count recomputed (489 - 2)`);
    assert.equal(sqtEntry.loadMode, 'api', `${label}: sqt-401 forced to api loadMode`);

    // /api/banks/cloud-exam -> 404
    const cloudRes = await workerReq('/api/banks/cloud-exam', { headers: hdrs });
    assert.equal(cloudRes.status, 404, `${label}: cloud-exam 404`);

    // /api/banks/sqt-401 -> 487 questions, hidden qids absent
    const sqtRes = await workerReq('/api/banks/sqt-401', { headers: hdrs });
    assert.equal(sqtRes.status, 200);
    assert.equal(sqtRes.headers.get('Cache-Control'), 'private, no-store');
    const sqtBank = await sqtRes.json();
    assert.equal(sqtBank.questions.length, 487);
    assert.ok(!sqtBank.questions.some((q) => q.id === sqtFirstQid || q.id === sqtSecondQid));

    // /api/banks-manifest -> cloud-exam omitted, sqt-401 is override with 487 questions
    const manRes = await workerReq('/api/banks-manifest', { headers: hdrs });
    assert.equal(manRes.status, 200);
    assert.equal(manRes.headers.get('Vary'), 'Cookie, X-Subject-Activations');
    const manifest = await manRes.json();
    assert.equal(manifest.banks['cloud-exam'], undefined);
    assert.equal(manifest.banks['sqt-401'].source, 'override');
    assert.equal(manifest.banks['sqt-401'].questionCount, 487);
  }

  // 2. super_admin sees FULL cloud-exam + all 489 sqt-401 questions keyless via /api/*
  const superCat = await (await workerReq('/api/catalog', { headers: superAdminCookie })).json();
  const superBanks = superCat.subjects.flatMap((s) => s.banks);
  const superCloud = superBanks.find((b) => b.id === 'cloud-exam');
  const superSqt = superBanks.find((b) => b.id === 'sqt-401');
  assert.ok(superCloud);
  assert.equal(superCloud.loadMode, 'api');
  assert.equal(superCloud.requiresActivation, true);
  assert.ok(superSqt);
  assert.equal(superSqt.questionCount, 489);
  assert.equal(superSqt.loadMode, 'api');
  assert.equal(superSqt.requiresActivation, true);
  assert.match(superSqt.contentVersion, /-unlk-/);

  const superCloudBank = await (await workerReq('/api/banks/cloud-exam', { headers: superAdminCookie })).json();
  assert.equal(superCloudBank.questions.length, 206);
  const superSqtBank = await (await workerReq('/api/banks/sqt-401', { headers: superAdminCookie })).json();
  assert.equal(superSqtBank.questions.length, 489);
  assert.ok(superSqtBank.questions.some((q) => q.id === sqtFirstQid));

  // 3. Direct static URLs (/banks/*.json & /banks/catalog.json) NEVER leak even to super_admin!
  const directCloud = await workerReq('/banks/cloud-exam.json', { headers: superAdminCookie });
  assert.equal(directCloud.status, 404);
  assert.equal(directCloud.headers.get('Cache-Control'), 'no-store');

  const directSqt = await workerReq('/banks/sqt-401.json', { headers: superAdminCookie });
  assert.equal(directSqt.status, 200);
  assert.equal(directSqt.headers.get('Cache-Control'), 'no-store');
  const directSqtBody = await directSqt.json();
  assert.equal(directSqtBody.questions.length, 487);
  assert.ok(!directSqtBody.questions.some((q) => q.id === sqtFirstQid || q.id === sqtSecondQid));

  const directCat = await workerReq('/banks/catalog.json', { headers: superAdminCookie });
  assert.equal(directCat.status, 200);
  assert.equal(directCat.headers.get('Cache-Control'), 'no-cache');
  const directCatBody = await directCat.json();
  const directBanks = directCatBody.subjects.flatMap((s) => s.banks);
  assert.ok(!directBanks.some((b) => b.id === 'cloud-exam' || b.id === 'dip-exam' || b.id === 'javaee-ai-exam'));
  assert.equal(directBanks.find((b) => b.id === 'sqt-401').questionCount, 487);

  // 4. AI endpoint returns 404 for hidden question for non-super-admin
  const aiRes = await workerReq('/api/ai/explain', {
    method: 'POST',
    headers: normalUserCookie,
    body: { bankId: 'sqt-401', questionId: sqtFirstQid },
  });
  assert.equal(aiRes.status, 404);

  // 5. PK room creation ignores super_admin bypass: cannot create room from hidden bank cloud-exam
  const pkHiddenRes = await workerReq('/api/pk/create', {
    method: 'POST',
    headers: superAdminCookie,
    body: { bankId: 'cloud-exam', count: 5, name: 'AdminHost' },
  });
  assert.equal(pkHiddenRes.status, 404);

  // PK room creation on sqt-401 by super_admin succeeds and excludes hidden questions
  pkRoom.createdRooms.length = 0;
  const pkSqtRes = await workerReq('/api/pk/create', {
    method: 'POST',
    headers: superAdminCookie,
    body: { bankId: 'sqt-401', count: 20, name: 'AdminHost' },
  });
  assert.equal(pkSqtRes.status, 201);
  assert.equal(pkRoom.createdRooms.length, 1);
  assert.ok(
    !pkRoom.createdRooms[0].payload.questions.some((q) => q.id === sqtFirstQid || q.id === sqtSecondQid),
    'PK room must not include hidden questions'
  );
});

test('partialKeySubjects 密钥部分解锁：公开题人人可见，隐藏题需密钥激活解锁', async () => {
  await resetVisibility();

  // Set subject key on sqt + mark sqt as partialKeySubjects + hide 1 question in sqt-401
  const keyRes = await setSubjectKey(env, 'sqt', 'sqt-secret-key-2026', false);
  assert.equal(keyRes.ok, true);

  const visRes = await adminReq('/api/admin/visibility', {
    method: 'PUT',
    headers: superAdminCookie,
    body: {
      hiddenSubjects: [],
      hiddenBanks: [],
      hiddenTopics: {},
      hiddenQuestions: { 'sqt-401': [sqtFirstQid] },
      partialKeySubjects: ['sqt'],
    },
  });
  assert.equal(visRes.status, 200);

  // Normal user WITHOUT activation still sees sqt with 488 public questions
  const guestCat = await (await workerReq('/api/catalog')).json();
  const guestSqt = guestCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'sqt-401');
  assert.ok(guestSqt);
  assert.equal(guestSqt.questionCount, 488);
  const guestBank = await (await workerReq('/api/banks/sqt-401')).json();
  assert.equal(guestBank.questions.length, 488);
  assert.ok(!guestBank.questions.some((q) => q.id === sqtFirstQid));

  // Activate sqt key -> user now unlocks all 489 questions including sqtFirstQid!
  const actRes = await workerReq('/api/subjects/activate', {
    method: 'POST',
    body: { key: 'sqt-secret-key-2026' },
  });
  assert.equal(actRes.status, 200);
  const act = await actRes.json();
  const actHeaders = { 'X-Subject-Activations': `${act.subjectId}:${act.token}` };

  const unlockedCatRes = await workerReq('/api/catalog', { headers: actHeaders });
  assert.equal(unlockedCatRes.headers.get('Cache-Control'), 'private, no-store');
  const unlockedCat = await unlockedCatRes.json();
  const unlockedSqt = unlockedCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'sqt-401');
  assert.equal(unlockedSqt.questionCount, 489);
  assert.equal(unlockedSqt.requiresActivation, true);
  assert.match(unlockedSqt.contentVersion, /-unlk-.*-locked-/);

  const unlockedBankRes = await workerReq('/api/banks/sqt-401', { headers: actHeaders });
  assert.equal(unlockedBankRes.headers.get('Cache-Control'), 'private, no-store');
  const unlockedBank = await unlockedBankRes.json();
  assert.equal(unlockedBank.questions.length, 489);
  assert.ok(unlockedBank.questions.some((q) => q.id === sqtFirstQid));

  // Sub-admin with bank:hide MUST get 403 trying to touch key-locked sqt or partialKeySubjects!
  const subToggleLocked = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: subAdminHideCookie,
    body: { target: 'question', bankId: 'sqt-401', qid: sqtSecondQid, hidden: true },
  });
  assert.equal(subToggleLocked.status, 403);

  const subTogglePriv = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: subAdminHideCookie,
    body: { target: 'subject', subjectId: 'dip', hidden: true },
  });
  assert.equal(subTogglePriv.status, 403);

  const subEditPartial = await adminReq('/api/admin/visibility', {
    method: 'PUT',
    headers: subAdminHideCookie,
    body: {
      hiddenSubjects: [],
      hiddenBanks: [],
      hiddenTopics: {},
      hiddenQuestions: { 'sqt-401': [sqtFirstQid] },
      partialKeySubjects: [],
    },
  });
  assert.equal(subEditPartial.status, 403);

  // Clean up sqt key
  await resetSubjectAccess(env, 'sqt', 'clear');
});

test('fenlu 分录题隐藏与取消隐藏：保持 type=fenlu、correctAnswer 数组与 ______n______ 原位标记完全不变', async () => {
  await resetVisibility();

  // Hide one fenlu question (javaee-mock-41) in javaee-exam
  const hideRes = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: superAdminCookie,
    body: { target: 'question', bankId: 'javaee-exam', qid: 'javaee-mock-41', hidden: true },
  });
  assert.equal(hideRes.status, 200);

  // Normal user: catalog typeCounts.fenlu === 1, questionCount === 474; remaining fenlu (mock-42) intact
  const normCat = await (await workerReq('/api/catalog', { headers: normalUserCookie })).json();
  const normJavaee = normCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'javaee-exam');
  assert.equal(normJavaee.questionCount, 474);
  assert.equal(normJavaee.typeCounts.fenlu, 1);

  const normBank = await (await workerReq('/api/banks/javaee-exam', { headers: normalUserCookie })).json();
  assert.equal(normBank.questions.length, 474);
  assert.ok(!normBank.questions.some((q) => q.id === 'javaee-mock-41'));
  const mock42 = normBank.questions.find((q) => q.id === 'javaee-mock-42');
  assert.ok(mock42);
  assert.equal(mock42.type, 'fenlu');
  assert.ok(Array.isArray(mock42.correctAnswer));
  assert.equal(mock42.correctAnswer.length, 15);
  assert.equal(fenluBlankNumbers(mock42.stem).length, 15);
  assert.ok(validFenluPayload('javaee', mock42));
  // Any preset paper referencing hidden javaee-mock-41 must be dropped for normal user
  for (const paper of normBank.presetPapers ?? []) {
    const referenced = paper.sections.flatMap((s) => s.questionIds);
    assert.ok(!referenced.includes('javaee-mock-41'), 'presetPaper must not reference hidden qid');
  }

  // super_admin still sees both fenlu questions intact
  const superCat = await (await workerReq('/api/catalog', { headers: superAdminCookie })).json();
  const superJavaee = superCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'javaee-exam');
  assert.equal(superJavaee.questionCount, 475);
  assert.equal(superJavaee.typeCounts.fenlu, 2);

  // Unhide javaee-mock-41 -> normal user sees both fenlu questions with intact payload
  const unhideRes = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: superAdminCookie,
    body: { target: 'question', bankId: 'javaee-exam', qid: 'javaee-mock-41', hidden: false },
  });
  assert.equal(unhideRes.status, 200);

  const restoredBank = await (await workerReq('/api/banks/javaee-exam', { headers: normalUserCookie })).json();
  assert.equal(restoredBank.questions.length, 475);
  const mock41 = restoredBank.questions.find((q) => q.id === 'javaee-mock-41');
  assert.ok(mock41);
  assert.equal(mock41.type, 'fenlu');
  assert.ok(Array.isArray(mock41.correctAnswer));
  assert.equal(mock41.correctAnswer.length, 15);
  assert.equal(fenluBlankNumbers(mock41.stem).length, 15);
  assert.ok(validFenluPayload('javaee', mock41));
});

test('D1 降级/故障模式：通过 OPS_KV ops:hidden_items_mirror 严格过滤，绝不泄漏隐藏库与单题', async () => {
  await resetVisibility();

  // Hide cloud-exam + 1 single question in sqt-401 (automatically mirrors to OPS_KV)
  await adminReq('/api/admin/visibility', {
    method: 'PUT',
    headers: superAdminCookie,
    body: {
      hiddenSubjects: [],
      hiddenBanks: ['cloud-exam'],
      hiddenTopics: {},
      hiddenQuestions: { 'sqt-401': [sqtFirstQid] },
      partialKeySubjects: [],
    },
  });

  // Simulate complete D1 outage!
  dbState.failAll = true;
  try {
    // Normal user on /api/catalog (degraded) -> cloud-exam omitted, sqt-401 count === 488, loadMode === 'api'
    const degCatRes = await workerReq('/api/catalog', { headers: normalUserCookie });
    assert.equal(degCatRes.status, 200);
    const degCat = await degCatRes.json();
    assert.equal(degCat.degraded, true);
    const degBanks = degCat.subjects.flatMap((s) => s.banks);
    assert.ok(!degBanks.some((b) => b.id === 'cloud-exam'));
    assert.ok(!degBanks.some((b) => b.id === 'dip-exam'));
    assert.ok(!degBanks.some((b) => b.id === 'javaee-ai-exam'));
    const degSqt = degBanks.find((b) => b.id === 'sqt-401');
    assert.equal(degSqt.questionCount, 488);
    assert.equal(degSqt.loadMode, 'api');

    // Normal user on /api/banks/cloud-exam -> 404; /api/banks/sqt-401 -> 488 questions
    assert.equal((await workerReq('/api/banks/cloud-exam', { headers: normalUserCookie })).status, 404);
    const degSqtBank = await (await workerReq('/api/banks/sqt-401', { headers: normalUserCookie })).json();
    assert.equal(degSqtBank.questions.length, 488);
    assert.ok(!degSqtBank.questions.some((q) => q.id === sqtFirstQid));

    // Direct /banks/cloud-exam.json -> 404 no-store; /banks/sqt-401.json -> 488 no-store
    const degDirectCloud = await workerReq('/banks/cloud-exam.json');
    assert.equal(degDirectCloud.status, 404);
    assert.equal(degDirectCloud.headers.get('Cache-Control'), 'no-store');

    const degDirectSqt = await workerReq('/banks/sqt-401.json');
    assert.equal(degDirectSqt.status, 200);
    assert.equal(degDirectSqt.headers.get('Cache-Control'), 'no-store');
    assert.equal((await degDirectSqt.json()).questions.length, 488);

    // super_admin (via ADMIN_SECRET cookie, zero D1) STILL sees cloud-exam, sqt-401 (489), dip, javaee-ai!
    const superDegCat = await (await workerReq('/api/catalog', { headers: superAdminSecretCookie })).json();
    assert.equal(superDegCat.degraded, true);
    const superDegBanks = superDegCat.subjects.flatMap((s) => s.banks);
    assert.ok(superDegBanks.some((b) => b.id === 'cloud-exam'));
    assert.ok(superDegBanks.some((b) => b.id === 'dip-exam'));
    assert.ok(superDegBanks.some((b) => b.id === 'javaee-ai-exam'));
    assert.equal(superDegBanks.find((b) => b.id === 'sqt-401').questionCount, 489);

    const superDegSqt = await (await workerReq('/api/banks/sqt-401', { headers: superAdminSecretCookie })).json();
    assert.equal(superDegSqt.questions.length, 489);
  } finally {
    dbState.failAll = false;
  }
});

test('PUT /api/admin/visibility CAS 版本冲突检测与 RBAC 403', async () => {
  const initial = await resetVisibility();
  const staleVersion = Math.max(0, initial.configVersion - 1);

  const conflict = await adminReq('/api/admin/visibility', {
    method: 'PUT',
    headers: superAdminCookie,
    body: {
      hiddenSubjects: [],
      hiddenBanks: ['cloud-exam'],
      hiddenTopics: {},
      baseVersion: staleVersion,
    },
  });
  assert.equal(conflict.status, 409);

  // Sub-admin with bank:edit (without bank:hide) -> 403 on visibility endpoints
  const forbiddenPut = await adminReq('/api/admin/visibility', {
    method: 'PUT',
    headers: subAdminEditCookie,
    body: { hiddenSubjects: [], hiddenBanks: [], hiddenTopics: {} },
  });
  assert.equal(forbiddenPut.status, 403);

  const forbiddenToggle = await adminReq('/api/admin/visibility/toggle', {
    method: 'POST',
    headers: subAdminEditCookie,
    body: { target: 'bank', bankId: 'cloud-exam', hidden: true },
  });
  assert.equal(forbiddenToggle.status, 403);
});

test('ops:refresh 路由、RBAC 权限、零 D1 查询轮询、限流与清除', async () => {
  // Unauthorized callers -> 401 / 403
  assert.equal((await adminReq('/api/admin/ops/force-refresh')).status, 401);
  assert.equal((await adminReq('/api/admin/ops/force-refresh', { headers: normalUserCookie })).status, 401);
  assert.equal((await adminReq('/api/admin/ops/force-refresh', { headers: subAdminHideCookie })).status, 403);
  assert.equal(
    (await adminReq('/api/admin/ops/force-refresh', { method: 'POST', headers: subAdminHideCookie, body: {} })).status,
    403
  );

  // Initial status for sub-admin with ops:refresh
  const initRes = await adminReq('/api/admin/ops/force-refresh', { headers: subAdminOpsCookie });
  assert.equal(initRes.status, 200);
  assert.deepEqual(await initRes.json(), { current: null, history: [] });

  // Validation: reason > 120 chars rejected with 400
  const longReason = await adminReq('/api/admin/ops/force-refresh', {
    method: 'POST',
    headers: subAdminOpsCookie,
    body: { reason: 'x'.repeat(121) },
  });
  assert.equal(longReason.status, 400);

  // Issue force-refresh command
  const issueRes = await adminReq('/api/admin/ops/force-refresh', {
    method: 'POST',
    headers: subAdminOpsCookie,
    body: { reason: '  更新题库版本  ' },
  });
  assert.equal(issueRes.status, 200);
  const { ok, command } = await issueRes.json();
  assert.equal(ok, true);
  assert.match(command.commandId, /^fr_[a-z0-9]+_[0-9a-f]{8}$/);
  assert.equal(command.issuedBy, 'sub_ops');
  assert.equal(command.reason, '更新题库版本');
  assert.equal(command.expiresAt, command.issuedAt + 86_400_000);

  // Public poll GET /api/ops/status MUST execute ZERO D1 queries and return Cache-Control: no-store
  const queriesBefore = dbState.queries;
  const pollRes = await workerReq('/api/ops/status');
  const queriesAfter = dbState.queries;
  assert.equal(queriesAfter - queriesBefore, 0, 'GET /api/ops/status must execute 0 D1 queries');
  assert.equal(pollRes.status, 200);
  assert.equal(pollRes.headers.get('Cache-Control'), 'no-store');
  const pollBody = await pollRes.json();
  assert.equal(typeof pollBody.serverTime, 'number');
  assert.equal(pollBody.d1BudgetLevel, 0);
  assert.deepEqual(pollBody.forceRefresh, command);

  // Immediate second trigger within 15s -> 429 rate-limited with Retry-After
  const rateLimited = await adminReq('/api/admin/ops/force-refresh', {
    method: 'POST',
    headers: superAdminCookie,
    body: { reason: 'too fast' },
  });
  assert.equal(rateLimited.status, 429);
  assert.ok(Number(rateLimited.headers.get('Retry-After')) >= 1);

  // Clear active command -> poll returns null (still 0 D1 queries), history retains issued command
  const clearRes = await adminReq('/api/admin/ops/force-refresh', {
    method: 'DELETE',
    headers: subAdminOpsCookie,
  });
  assert.equal(clearRes.status, 200);
  assert.deepEqual(await clearRes.json(), { ok: true });

  const qBefore2 = dbState.queries;
  const pollAfterClear = await (await workerReq('/api/ops/status')).json();
  assert.equal(dbState.queries - qBefore2, 0);
  assert.equal(pollAfterClear.forceRefresh, null);

  const statusAfterClear = await (
    await adminReq('/api/admin/ops/force-refresh', { headers: subAdminOpsCookie })
  ).json();
  assert.equal(statusAfterClear.current, null);
  assert.equal(statusAfterClear.history.length, 1);
  assert.equal(statusAfterClear.history[0].commandId, command.commandId);
});

test('ops-refresh 单元逻辑：24h 过期、10次/10分钟限流、历史上限 10 条、无 OPS_KV 内存降级', async () => {
  const unitKv = createMemoryKv();
  const unitEnv = { OPS_KV: unitKv };
  // Use far-future base timestamps so local isolate recentIssuedTimestamps from earlier tests are outside window
  const base = Date.now() + 3_600_000;

  // Issue 10 commands spaced 20s apart (passes 1/15s, hits 10/10m ceiling)
  let lastCmd = null;
  for (let i = 0; i < 10; i++) {
    const res = await issueForceRefreshCommand(unitEnv, 'super', `batch-${i + 1}`, base + i * 20_000);
    assert.equal(res.ok, true, `command #${i + 1} should succeed`);
    lastCmd = res.command;
  }

  // 11th command within 10m window -> 429
  const eleventh = await issueForceRefreshCommand(unitEnv, 'super', 'batch-11', base + 10 * 20_000);
  assert.equal(eleventh.ok, false);
  assert.equal(eleventh.status, 429);

  // After 10m + 1s from first command, 11th succeeds and history stays capped at 10
  const afterWindow = await issueForceRefreshCommand(unitEnv, 'super', 'batch-11-ok', base + 601_000);
  assert.equal(afterWindow.ok, true);
  const status = await getForceRefreshStatus(unitEnv, base + 601_500);
  assert.equal(status.history.length, 10);
  assert.equal(status.current.commandId, afterWindow.command.commandId);

  // After 24h expiry -> getForceRefreshCommand returns null
  const expired = await getForceRefreshCommand(unitEnv, afterWindow.command.expiresAt + 1);
  assert.equal(expired, null);
  assert.ok(lastCmd);

  // Local dev fallback when OPS_KV is unbound
  const memEnv = {};
  const memTs = base + 2_000_000;
  const memRes = await issueForceRefreshCommand(memEnv, 'local-admin', 'mem-test', memTs);
  assert.equal(memRes.ok, true);
  assert.equal((await getForceRefreshCommand(memEnv, memTs + 1000)).commandId, memRes.command.commandId);
  await clearForceRefreshCommand(memEnv);
  assert.equal(await getForceRefreshCommand(memEnv, memTs + 2000), null);
});

test('整科隐藏、COA 连线计数保真、javaee-ai 密钥激活与 D1 预算 level=2 零 D1 查询过滤', async () => {
  await resetVisibility();

  // 1. Whole-subject hiding (maogai) + single non-matching question hiding in coa-exam
  const coaBank = JSON.parse(readFileSync('public/banks/coa-exam.json', 'utf8'));
  const coaSingleQ = coaBank.questions.find((q) => q.type === 'single');
  assert.ok(coaSingleQ);

  assert.equal(
    (
      await adminReq('/api/admin/visibility/toggle', {
        method: 'POST',
        headers: subAdminHideCookie,
        body: { target: 'subject', subjectId: 'maogai', hidden: true },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await adminReq('/api/admin/visibility/toggle', {
        method: 'POST',
        headers: subAdminHideCookie,
        body: { target: 'question', bankId: 'coa-exam', qid: coaSingleQ.id, hidden: true },
      })
    ).status,
    200
  );

  // Normal user: maogai omitted & 404; coa-exam matching count stays exact (24), single decremented by 1
  const normCat = await (await workerReq('/api/catalog', { headers: normalUserCookie })).json();
  assert.ok(!normCat.subjects.some((s) => s.id === 'maogai'));
  const coaEntry = normCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'coa-exam');
  assert.equal(coaEntry.questionCount, 655);
  assert.equal(coaEntry.typeCounts.matching, 24);
  assert.equal(coaEntry.typeCounts.single, 338);
  assert.equal((await workerReq('/api/banks/maogai-exam', { headers: normalUserCookie })).status, 404);
  assert.equal((await workerReq('/banks/maogai-exam.json', { headers: superAdminCookie })).status, 404);

  // super_admin still sees maogai via /api/catalog & /api/banks/maogai-exam
  const superCat = await (await workerReq('/api/catalog', { headers: superAdminCookie })).json();
  assert.ok(superCat.subjects.some((s) => s.id === 'maogai'));
  assert.equal((await workerReq('/api/banks/maogai-exam', { headers: superAdminCookie })).status, 200);

  // 2. Private javaee-ai key activation unlocks all 5 fenlu questions for normal user
  const setAiKey = await setSubjectKey(env, 'javaee-ai', 'javaee-ai-key-2026', false);
  assert.equal(setAiKey.ok, true);
  const mirrorAfterKey = JSON.parse(await kv.get(HIDDEN_ITEMS_MIRROR_KV_KEY));
  assert.ok(mirrorAfterKey.keyLockedSubjects.includes('javaee-ai'));

  const aiActRes = await workerReq('/api/subjects/activate', {
    method: 'POST',
    body: { key: 'javaee-ai-key-2026' },
  });
  assert.equal(aiActRes.status, 200);
  const aiAct = await aiActRes.json();
  const aiActHeaders = { 'X-Subject-Activations': `${aiAct.subjectId}:${aiAct.token}` };
  const aiBankRes = await workerReq('/api/banks/javaee-ai-exam', { headers: aiActHeaders });
  assert.equal(aiBankRes.status, 200);
  assert.equal(aiBankRes.headers.get('Cache-Control'), 'private, no-store');
  const aiBank = await aiBankRes.json();
  assert.equal(aiBank.questions.length, 5);
  assert.ok(aiBank.questions.every((q) => q.type === 'fenlu' && validFenluPayload('javaee-ai', q)));
  await resetSubjectAccess(env, 'javaee-ai', 'clear');

  // 3. D1 budget level=2 (via OPS_KV) -> uses hidden mirror with ZERO D1 queries for anonymous traffic
  // Load fresh module instance so d1-budget 60s isolate cache reads the new level=2 from KV.
  const scope2 = '?worker=2';
  const { default: workerApp2 } = await import('../src/worker/index.ts' + scope2);
  const todayUtc = new Date().toISOString().slice(0, 10);
  await kv.put('d1_budget_level', JSON.stringify({ level: 2, rowsRead: 4_000_000, date: todayUtc, updatedAt: Date.now() }));
  try {
    const q0 = dbState.queries;
    const budCatRes = await reqApp(workerApp2, '/api/catalog');
    const budBankRes = await reqApp(workerApp2, '/api/banks/coa-exam');
    const budMaogaiRes = await reqApp(workerApp2, '/api/banks/maogai-exam');
    const budStaticRes = await reqApp(workerApp2, '/banks/coa-exam.json');
    const budStaticMaogai = await reqApp(workerApp2, '/banks/maogai-exam.json');
    const budOpsRes = await reqApp(workerApp2, '/api/ops/status');
    assert.equal(dbState.queries - q0, 0, 'level=2 degraded requests must execute 0 D1 queries');

    const budCat = await budCatRes.json();
    assert.equal(budCat.degraded, true);
    assert.equal(budCat.degradedLevel, 2);
    assert.ok(!budCat.subjects.some((s) => s.id === 'maogai'));
    assert.equal(budCat.subjects.flatMap((s) => s.banks).find((b) => b.id === 'coa-exam').questionCount, 655);

    assert.equal((await budBankRes.json()).questions.length, 655);
    assert.equal(budMaogaiRes.status, 404);
    assert.equal(budStaticRes.status, 200);
    assert.equal(budStaticRes.headers.get('Cache-Control'), 'no-store');
    assert.equal((await budStaticRes.json()).questions.length, 655);
    assert.equal(budStaticMaogai.status, 404);
    assert.equal((await budOpsRes.json()).d1BudgetLevel, 2);
  } finally {
    await kv.delete('d1_budget_level');
  }
});
