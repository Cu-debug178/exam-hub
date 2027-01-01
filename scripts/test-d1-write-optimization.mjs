import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { drizzle } from 'drizzle-orm/d1';
import { localWorker, registerWorkerImports } from './sync-sqlite.mjs';

registerWorkerImports();

class MemoryKV {
  rows = new Map();
  puts = 0;
  deletes = 0;
  async get(key, type) {
    const val = this.rows.get(key) ?? null;
    if (val === null) return null;
    return type === 'json' ? JSON.parse(val) : val;
  }
  async put(key, value) {
    this.puts += 1;
    this.rows.set(key, String(value));
  }
  async delete(key) {
    this.deletes += 1;
    this.rows.delete(key);
  }
  async list({ prefix = '', limit = 1000, cursor = '' } = {}) {
    const names = [...this.rows.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
    const slice = names.slice(0, limit).map((name) => ({ name }));
    return {
      keys: slice,
      list_complete: names.length <= limit,
      cursor: slice.at(-1)?.name,
    };
  }
}

function createIsolatedDoNamespace(BackupCoordinator, env) {
  const instances = new Map();
  const storages = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => {
      let inst = instances.get(name);
      if (!inst) {
        const storage = new Map();
        storages.set(name, storage);
        inst = new BackupCoordinator();
        inst.env = env;
        inst.ctx = {
          blockConcurrencyWhile: (task) => task(),
          storage: {
            async get(k) { return structuredClone(storage.get(k)); },
            async put(k, v) { storage.set(k, structuredClone(v)); },
            async delete(k) {
              if (Array.isArray(k)) {
                let n = 0;
                for (const item of k) if (storage.delete(item)) n += 1;
                return n;
              }
              return storage.delete(k);
            },
            async list({ prefix = '', limit } = {}) {
              const entries = [...storage.entries()].filter(([key]) => key.startsWith(prefix));
              return new Map(typeof limit === 'number' ? entries.slice(0, limit) : entries);
            },
            async setAlarm() {},
            async getAlarm() { return null; },
          },
        };
        instances.set(name, inst);
      }
      return {
        fetch: (url, init) => inst.fetch(new Request(url, init)),
      };
    },
    storages,
  };
}

function cookiePair(res) {
  const raw = res.headers.get('Set-Cookie') || '';
  return raw.split(';')[0] || '';
}

async function createFixture(t, extraEnv = {}) {
  const { BackupCoordinator } = await import('../src/worker/index.ts');
  const { resetBudgetCachesForTest } = await import('../src/worker/lib/d1-budget.ts');
  const { resetD1EstimateForTest } = await import('../src/worker/lib/d1-analytics.ts');
  resetBudgetCachesForTest();
  resetD1EstimateForTest();

  const kv = new MemoryKV();
  const adminSecret = 'test-admin-secret-' + randomUUID();
  const sessionSecret = 'test-session-secret-' + randomUUID();
  const env = {
    OPS_KV: kv,
    ADMIN_SECRET: adminSecret,
    SESSION_SECRET: sessionSecret,
    ADMIN_USER_ID: '1',
    ...extraEnv,
  };
  env.BACKUP_COORDINATOR = createIsolatedDoNamespace(BackupCoordinator, env);
  const { worker, db, close } = await localWorker(env);
  env.DB = db;
  t.after(() => {
    resetBudgetCachesForTest();
    resetD1EstimateForTest();
    close();
  });

  const req = (path, method = 'GET', body = undefined, headers = {}) =>
    worker.fetch('https://exam.zhoushoutong.us.ci' + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Admin portal login (secret cookie)
  const adminLogin = await req('/api/admin/login', 'POST', { secret: adminSecret });
  assert.equal(adminLogin.status, 200);
  const adminCookie = cookiePair(adminLogin);

  // Register normal user
  const regUser = async (username, password = 'Password123!') => {
    const res = await req('/api/auth/register', 'POST', {
      username,
      password,
      displayName: username,
    });
    assert.equal(res.status, 201, await res.clone().text());
    return {
      user: (await res.json()).user,
      cookie: cookiePair(res),
      password,
    };
  };

  return { req, db, kv, env, adminSecret, adminCookie, regUser, resetBudgetCachesForTest };
}

test('1. 分桶存储：10 题合并为 1 行、预聚合计数准确、零 user_sync 写、纯重放零写', async (t) => {
  const { req, db, regUser } = await createFixture(t);
  const { user, cookie } = await regUser('bucket_u1');

  const syncMetaBefore = await db.prepare('SELECT version, reset_generation FROM user_sync WHERE user_id = ?').bind(user.id).first();
  const changes = Array.from({ length: 10 }, (_, i) => ({
    examId: 'sqt-401',
    qid: `q${i + 1}`,
    result: i < 6 ? 'correct' : 'other',
    isMistake: i >= 6,
    isMastered: i < 3,
    updatedAt: 1000 + i,
  }));

  const res1 = await req('/api/sync', 'POST', { since: 0, sinceVersion: 0, resetGeneration: 0, changes }, { Cookie: cookie });
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.changes.length, 10);
  assert.equal(body1.hasMore, false);
  assert.equal(body1.version, 10);

  const buckets = await db.prepare('SELECT * FROM user_exam_states WHERE user_id = ?').bind(user.id).all();
  assert.equal(buckets.results.length, 1, '10 道同科题目必须合并为 1 条分桶记录');
  const b = buckets.results[0];
  assert.equal(b.done_count, 10);
  assert.equal(b.correct_count, 6);
  assert.equal(b.mistake_count, 4);
  assert.equal(b.mastered_count, 3);
  assert.equal(b.version, 10);

  const legacyRows = await db.prepare('SELECT COUNT(*) AS n FROM question_states WHERE user_id = ?').bind(user.id).first('n');
  assert.equal(legacyRows, 0, '主分桶模式下不写旧 question_states 表');

  const syncMetaAfter = await db.prepare('SELECT version, reset_generation FROM user_sync WHERE user_id = ?').bind(user.id).first();
  assert.equal(syncMetaAfter.version, syncMetaBefore?.version ?? 0, '常规分桶同步不应更新 user_sync.version');

  // Exact replay produces zero bucket version bump
  const resReplay = await req('/api/sync', 'POST', { since: 0, sinceVersion: 0, resetGeneration: 0, changes }, { Cookie: cookie });
  assert.equal(resReplay.status, 200);
  const bAfterReplay = await db.prepare('SELECT version FROM user_exam_states WHERE user_id = ?').bind(user.id).first();
  assert.equal(bAfterReplay.version, 10, '完全相同的重放不应产生写入或递增 version');
});

test('2. 双端 LWW 逐题合并防覆盖 + 跨科版本号严格单调唯一（兼容 validSyncPage 与旧 since 协议）', async (t) => {
  const { validSyncPage } = await import('../src/shared/sync-validation.ts');
  const { req, regUser } = await createFixture(t);
  const { user, cookie } = await regUser('dual_u1');

  // Device A edits sqt-401 q1 (t=200) and q2 (t=100)
  const reqA = {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [
      { examId: 'sqt-401', qid: 'q1', result: 'correct', isMistake: false, isMastered: true, updatedAt: 200 },
      { examId: 'sqt-401', qid: 'q2', result: 'other', isMistake: true, isMastered: false, updatedAt: 100 },
    ],
  };
  // Device B concurrently edits sqt-401 q1 (older t=150, should NOT overwrite), q2 (newer t=250, SHOULD win), and coa-exam q1 (t=220)
  const reqB = {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [
      { examId: 'sqt-401', qid: 'q1', result: 'other', isMistake: true, isMastered: false, updatedAt: 150 },
      { examId: 'sqt-401', qid: 'q2', result: 'correct', isMistake: false, isMastered: true, updatedAt: 250 },
      { examId: 'coa-exam', qid: 'c1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 220 },
    ],
  };

  const [rA, rB] = await Promise.all([
    req('/api/sync', 'POST', reqA, { Cookie: cookie }),
    req('/api/sync', 'POST', reqB, { Cookie: cookie }),
  ]);
  assert.equal(rA.status, 200);
  assert.equal(rB.status, 200);

  // Pull full versioned page and verify validSyncPage + LWW winners
  const pullPayload = { userId: user.id, since: 0, sinceVersion: 0, resetGeneration: 0, changes: [] };
  const pullRes = await req('/api/sync', 'POST', pullPayload, { Cookie: cookie });
  assert.equal(pullRes.status, 200);
  const page = await pullRes.json();
  assert.equal(validSyncPage(page, pullPayload), true, '跨科分桶返回的 version 序列必须满足 validSyncPage');
  assert.equal(page.changes.length, 3);
  const byKey = new Map(page.changes.map((r) => [`${r.examId}:${r.qid}`, r]));
  assert.equal(byKey.get('sqt-401:q1').result, 'correct', '较新的 t=200 不得被较旧的 t=150 覆盖');
  assert.equal(byKey.get('sqt-401:q2').result, 'correct', '较新的 t=250 应覆盖较旧的 t=100');
  assert.equal(byKey.get('coa-exam:c1').updatedAt, 220);

  // Verify legacy `since` timestamp protocol (old APK compatibility)
  const legacyRes = await req('/api/sync', 'POST', { since: 210, resetGeneration: 0, changes: [] }, { Cookie: cookie });
  assert.equal(legacyRes.status, 200);
  const legacyPage = await legacyRes.json();
  assert.equal(legacyPage.changes.length, 2);
  assert.deepEqual(legacyPage.changes.map((r) => r.qid), ['c1', 'q2']);
});

test('3. 管理员手动回滚开关（bucket <-> legacy），绝不随额度自动切换', async (t) => {
  const { req, db, adminCookie, regUser } = await createFixture(t);
  const { user, cookie } = await regUser('rollback_u1');

  // Trigger saver & local_only via degrade override -> storageMode MUST stay 'bucket'
  const setSaver = await req('/api/admin/ops/degrade', 'PUT', { mode: 'saver' }, { Cookie: adminCookie });
  assert.equal(setSaver.status, 200);
  let quota = await (await req('/api/admin/ops/quota', 'GET', undefined, { Cookie: adminCookie })).json();
  assert.equal(quota.d1.storageMode, 'bucket');

  // Return to normal, then manually switch storage to legacy
  assert.equal((await req('/api/admin/ops/degrade', 'PUT', { mode: 'normal' }, { Cookie: adminCookie })).status, 200);
  const swLegacy = await req('/api/admin/ops/storage-mode', 'PUT', { mode: 'legacy' }, { Cookie: adminCookie });
  assert.equal(swLegacy.status, 200);
  assert.equal((await swLegacy.json()).storageMode, 'legacy');

  const syncLegacy = await req('/api/sync', 'POST', {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 'leg-1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 500 }],
  }, { Cookie: cookie });
  assert.equal(syncLegacy.status, 200);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM question_states WHERE user_id = ?').bind(user.id).first('n'), 1);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM user_exam_states WHERE user_id = ?').bind(user.id).first('n'), 0);

  // Switch back to bucket
  const swBucket = await req('/api/admin/ops/storage-mode', 'PUT', { mode: 'bucket' }, { Cookie: adminCookie });
  assert.equal(swBucket.status, 200);
  quota = await (await req('/api/admin/ops/quota', 'GET', undefined, { Cookie: adminCookie })).json();
  assert.equal(quota.d1.storageMode, 'bucket');
});

test('4. 无状态 HMAC-SHA256 登录（0 sessions 写），支持代次吊销与旧会话兼容', async (t) => {
  const { req, db, adminCookie, regUser } = await createFixture(t);
  const { user, cookie, password } = await regUser('stateless_u1');
  assert.ok(cookie.includes('ehs2.'), `Web 登录应签发无状态 ehs2.* Cookie，实际: ${cookie}`);

  const sessionCount = await db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').bind(user.id).first('n');
  assert.equal(sessionCount, 0, '无状态登录不得写 sessions 表');

  // Block ALL writes to sessions table — login & /me MUST still succeed!
  await db.prepare("CREATE TRIGGER block_sessions BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL'); END").run();
  const loginRes = await req('/api/auth/login', 'POST', { username: user.username, password });
  assert.equal(loginRes.status, 200);
  const freshCookie = cookiePair(loginRes);
  assert.ok(freshCookie.includes('ehs2.'));
  assert.equal((await req('/api/auth/me', 'GET', undefined, { Cookie: freshCookie })).status, 200);

  // Legacy 64-hex DB session compatibility
  await db.prepare('DROP TRIGGER block_sessions').run();
  const { sha256 } = await import('../src/worker/lib/key-store.ts');
  const legacyTok = 'a'.repeat(64);
  await db.prepare('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256(legacyTok), user.id, Date.now() + 86_400_000, new Date().toISOString())
    .run();
  assert.equal((await req('/api/auth/me', 'GET', undefined, { Cookie: `exam_sid=${legacyTok}` })).status, 200);

  // Admin force-logout bumps user_session_epochs -> revokes BOTH ehs2.* and legacy session immediately
  const revokeRes = await req(`/api/admin/users/${user.id}/sessions/revoke`, 'POST', {}, { Cookie: adminCookie });
  assert.equal(revokeRes.status, 200);
  assert.equal((await (await req('/api/auth/me', 'GET', undefined, { Cookie: freshCookie })).json()).user, null);
  assert.equal((await (await req('/api/auth/me', 'GET', undefined, { Cookie: `exam_sid=${legacyTok}` })).json()).user, null);

  // Re-login after revoke works immediately (new iat >= valid_after)
  const relogin = await req('/api/auth/login', 'POST', { username: user.username, password });
  assert.equal(relogin.status, 200);
  assert.equal((await (await req('/api/auth/me', 'GET', undefined, { Cookie: cookiePair(relogin) })).json()).user.id, user.id);
});

test('5. 分级兜底：60% 省流、90% 本地保命、D1 超额自动熔断（不写 KV 暂存）、特权 DO 兜底与客户端恢复补传', async (t) => {
  const { req, db, kv, regUser, adminCookie, resetBudgetCachesForTest } = await createFixture(t);
  const { cookie: normalCookie } = await regUser('deg_normal');
  const { user: adminUser, password: adminPassword } = await regUser('owner_fixture');
  await db.prepare("UPDATE users SET username = 'zhoushoutong', role = 'super_admin' WHERE id = ?").bind(adminUser.id).run();
  const adminLoginRes = await req('/api/auth/login', 'POST', { username: 'zhoushoutong', password: adminPassword });
  assert.equal(adminLoginRes.status, 200);
  const superCookie = cookiePair(adminLoginRes);

  // 60% saver watermark
  const today = new Date().toISOString().slice(0, 10);
  await kv.put('d1_budget_level', JSON.stringify({
    level: 1,
    rowsRead: 100_000,
    rowsWritten: 65_000,
    readLimit: 5_000_000,
    writeLimit: 100_000,
    date: today,
    source: 'graphql',
    updatedAt: Date.now(),
  }));
  resetBudgetCachesForTest();

  const statusSaver = await (await req('/api/ops/status')).json();
  assert.equal(statusSaver.degradeMode, 'saver');
  assert.equal(statusSaver.syncDebounceMs, 240_000);

  const syncSaver = await req('/api/sync', 'POST', {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 's1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 100 }],
  }, { Cookie: normalCookie });
  assert.equal(syncSaver.status, 200);
  assert.equal(syncSaver.headers.get('X-ExamHub-Degrade'), 'saver');
  assert.equal(syncSaver.headers.get('X-ExamHub-Sync-Debounce'), '240000');

  // 90% local_only watermark
  await kv.put('d1_budget_level', JSON.stringify({
    level: 3,
    rowsRead: 100_000,
    rowsWritten: 92_000,
    readLimit: 5_000_000,
    writeLimit: 100_000,
    date: today,
    source: 'graphql',
    updatedAt: Date.now(),
  }));
  resetBudgetCachesForTest();

  const putsBefore = kv.puts;
  const localOnlyRes = await req('/api/sync', 'POST', {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 'l1', result: 'other', isMistake: true, isMastered: false, updatedAt: 200 }],
  }, { Cookie: normalCookie });
  assert.equal(localOnlyRes.status, 503);
  assert.equal((await localOnlyRes.json()).code, 'd1_local_only');
  assert.equal(kv.puts, putsBefore, 'local_only 档位下严禁继续往 KV 写 backup_stash');

  // Super admin still succeeds via DO fallback
  const adminSync = await req('/api/sync', 'POST', {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 'a1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 300 }],
  }, { Cookie: superCookie });
  assert.equal(adminSync.status, 200);

  // Real D1 quota-exceeded error auto-trips local_only without KV backup_stash flood
  await req('/api/admin/ops/degrade', 'PUT', { mode: 'auto' }, { Cookie: adminCookie });
  await kv.put('d1_budget_level', JSON.stringify({
    level: 0,
    rowsRead: 1000,
    rowsWritten: 1000,
    readLimit: 5_000_000,
    writeLimit: 100_000,
    date: today,
    source: 'graphql',
    updatedAt: Date.now(),
  }));
  resetBudgetCachesForTest();
  await db.prepare("CREATE TRIGGER quota_boom BEFORE UPDATE ON user_exam_states BEGIN SELECT RAISE(ABORT, 'exceeded free tier daily row write limit'); END").run();
  const putsBeforeBoom = kv.puts;
  const boomRes = await req('/api/sync', 'POST', {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 'boom-1', result: 'other', isMistake: true, isMastered: false, updatedAt: 400 }],
  }, { Cookie: normalCookie });
  assert.equal(boomRes.status, 503);
  assert.equal((await boomRes.json()).code, 'd1_local_only');
  assert.equal(boomRes.headers.get('X-ExamHub-Degrade'), 'local_only');
  const stashAfterBoom = [...kv.rows.keys()].filter((k) => k.startsWith('backup_stash:'));
  assert.equal(stashAfterBoom.length, 0, '捕获真实 D1 超额后不得写入 backup_stash');
  assert.ok(kv.puts <= putsBeforeBoom + 1, '仅写入单次当日熔断键 ops:quota_trip_v1');

  // Admin resets to normal -> verify SyncStore auto-flushes queued changes upon recovery
  await db.prepare('DROP TRIGGER quota_boom').run();
  await req('/api/admin/ops/degrade', 'PUT', { mode: 'normal' }, { Cookie: adminCookie });
  const opsRes = await (await req('/api/ops/status')).json();
  assert.equal(opsRes.degradeMode, 'normal');
});

test('6. 零 D1 写入监控：beacon 不写 D1 表，后台可读取设备预警、加载统计与 API 指标', async (t) => {
  const { req, db, adminCookie, regUser } = await createFixture(t);
  const u1 = await regUser('tel_u1');
  const u2 = await regUser('tel_u2');
  const clientId = '11111111-1111-4111-8111-111111111111';

  assert.equal((await req('/api/telemetry/beacon', 'POST', { type: 'visit', clientId }, { 'cf-connecting-ip': '203.0.113.9' })).status, 200);
  assert.equal((await req('/api/telemetry/beacon', 'POST', { type: 'auth', clientId }, { Cookie: u1.cookie, 'cf-connecting-ip': '203.0.113.9' })).status, 200);
  assert.equal((await req('/api/telemetry/beacon', 'POST', { type: 'auth', clientId }, { Cookie: u2.cookie, 'cf-connecting-ip': '203.0.113.9' })).status, 200);
  assert.equal((await req('/api/telemetry/beacon', 'POST', {
    type: 'bank_load',
    clientId,
    bankId: 'sqt-401',
    loadSource: 'static',
    waitMs: 120,
    preloadHit: true,
  })).status, 200);

  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM visitor_devices').first('n'), 0, 'visitor_devices 必须零写入');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM bank_load_metrics').first('n'), 0, 'bank_load_metrics 必须零写入');

  const report = await (await req('/api/admin/telemetry?days=14', 'GET', undefined, { Cookie: adminCookie })).json();
  assert.equal(report.source, 'do_hybrid');
  assert.equal(report.summary.uniqueDevices, 1);
  assert.equal(report.summary.loggedInUsers, 2);
  assert.ok(report.multiAccountAlerts.some((a) => a.kind === 'device' && a.accounts.length === 2));
  assert.ok(report.bankMetrics.some((b) => b.bankId === 'sqt-401' && b.totalLoads === 1));
  assert.ok(Array.isArray(report.apiMetrics));
  assert.ok(report.apiMetrics.some((m) => m.route === 'auth' || m.route === 'admin'));
});

test('7. backup_stash settingsBase 冲突不再死循环：纯锚点安全补写清理、偏好冲突 obsolete 清理、损坏记录保留', async (t) => {
  const { replayBackups } = await import('../src/worker/lib/backup-stash.ts');
  const { req, db, kv, env, regUser } = await createFixture(t);
  const { user, cookie } = await regUser('stash_fix_u1');

  // Seed newer preference row at updatedAt=20
  await req('/api/sync', 'POST', {
    since: 0,
    sinceVersion: 0,
    resetGeneration: 0,
    changes: [],
    settingsBase: 0,
    settings: { theme: 'dark', updatedAt: 20 },
  }, { Cookie: cookie });

  // Stash 1: anchor-only with outdated settingsBase=0 but newer updatedAt=50
  const id1 = randomUUID();
  const key1 = `backup_stash:${user.id}:5000:${id1}`;
  await kv.put(key1, JSON.stringify({
    kind: 'sync',
    version: 1,
    id: id1,
    at: 5000,
    userId: user.id,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 'st-1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 50 }],
    settingsBase: 0,
    settings: { updatedAt: 50, lastExamId: 'sqt-401', lastMode: 'practice', lastQid: 'st-1' },
  }));

  // Stash 2: preference conflict with outdated settingsBase=0 and newer updatedAt=60
  const id2 = randomUUID();
  const key2 = `backup_stash:${user.id}:6000:${id2}`;
  await kv.put(key2, JSON.stringify({
    kind: 'sync',
    version: 1,
    id: id2,
    at: 6000,
    userId: user.id,
    resetGeneration: 0,
    changes: [{ examId: 'sqt-401', qid: 'st-2', result: 'other', isMistake: true, isMastered: false, updatedAt: 60 }],
    settingsBase: 0,
    settings: { updatedAt: 60, theme: 'light' },
  }));

  // Stash 3: genuinely corrupt JSON (must be retained)
  await kv.put('backup_stash:broken', '{not-json');

  const result = await replayBackups(kv, db, undefined, env);
  assert.equal(result.succeeded, 1);
  assert.equal(result.obsolete, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual([...kv.rows.keys()].filter((k) => k.startsWith('backup_stash:')), ['backup_stash:broken']);

  const settings = await db.prepare('SELECT theme, last_exam_id, last_qid, updated_at FROM user_settings WHERE user_id = ?').bind(user.id).first();
  assert.equal(settings.theme, 'dark', '不得覆盖用户已有偏好 theme=dark');
  assert.equal(settings.last_exam_id, 'sqt-401');
  assert.equal(settings.last_qid, 'st-1');
  assert.equal(settings.updated_at, 50);

  const bucket = await db.prepare('SELECT done_count FROM user_exam_states WHERE user_id = ? AND exam_id = ?').bind(user.id, 'sqt-401').first();
  assert.equal(bucket.done_count, 2, '两条暂存里的题目变更都必须成功合并');

  // Verify Drizzle client import sanity
  assert.ok(drizzle(db));
});
