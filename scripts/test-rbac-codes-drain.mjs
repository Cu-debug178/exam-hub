import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { test } from 'node:test';
import { localWorker } from './sync-sqlite.mjs';

class MemoryKV {
  rows = new Map();
  async get(key, type) {
    const value = this.rows.get(key) ?? null;
    if (value === null) return null;
    return type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.rows.set(key, typeof value === 'string' ? value : String(value));
  }
  async delete(key) {
    this.rows.delete(key);
  }
  async list({ prefix = '', limit = 1000, cursor = '' } = {}) {
    const names = [...this.rows.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
    const keys = names.slice(0, limit).map((name) => ({ name }));
    return {
      keys,
      list_complete: names.length <= limit,
      cursor: keys.at(-1)?.name,
    };
  }
  get stash() {
    return [...this.rows.keys()].filter((k) => k.startsWith('backup_stash:'));
  }
}

function makeCheckpoint(savedAt, name = '测试节点', padChars = 0) {
  const filler = padChars > 0 ? '中'.repeat(padChars) : '';
  return {
    v: 2,
    algorithmVersion: 1,
    name,
    savedAt,
    subjectId: 'sqt',
    subjectName: '软件测试',
    bankId: 'sqt-401',
    bankTitle: '软测题库',
    bookType: null,
    mode: 'practice',
    seeds: { pool: 'p', order: 'o', options: 'x' },
    ordered: true,
    currentSetIds: ['q1'],
    currentIndex: 0,
    flaggedIds: [],
    elapsedMs: 1000,
    paused: false,
    filter: {
      includeTypes: [],
      excludeTypes: [],
      examTags: [],
      topics: [],
      skipMastered: false,
      batchSize: 10,
      practiceOrder: 'by-type',
      shuffleOptions: true,
      masteryThreshold: 2,
      autoNextOnCorrect: true,
    },
    seenInCycleIds: [],
    cycleCount: 1,
    drafts: filler
      ? {
          q1: {
            isAnswerVisible: false,
            hasPeeked: false,
            hasAnswered: false,
            lastSubmissionCorrect: null,
            selectedOptions: [],
            blankInputs: [],
            wrongBlankIndices: [],
            shortDraft: filler,
            isNextLocked: false,
            blankFailedOnce: false,
            markedMasteredOnVisit: false,
            streakBase: null,
            setOutcome: 'unanswered',
          },
        }
      : {},
    optionOrders: {},
    states: {},
    streaks: {},
    reciteAllRevealed: false,
    reciteRevealOverrides: {},
  };
}

async function createFixture(t) {
  const kv = new MemoryKV();
  const adminSecret = 'test-super-secret-' + randomUUID();
  const instances = new Map();
  let envRef;

  const ns = {
    idFromName: (name) => name,
    get: (name) => ({
      fetch: (url, init) => getDo(name).instance.fetch(new Request(url, init)),
    }),
  };

  let d1Broken = false;
  const rawBindings = {
    OPS_KV: kv,
    BACKUP_COORDINATOR: ns,
    ADMIN_SECRET: adminSecret,
    ADMIN_USER_ID: '1',
  };
  const { db: rawDb, worker: _rawWorker, close } = await localWorker(rawBindings);
  t.after(close);

  const { BackupCoordinator, default: app } = await import('../src/worker/index.ts');

  function getDo(name) {
    let entry = instances.get(name);
    if (!entry) {
      const storage = new Map();
      let alarmAt = null;
      const instance = new BackupCoordinator();
      instance.env = envRef;
      instance.ctx = {
        blockConcurrencyWhile: (task) => task(),
        storage: {
          async get(k) {
            return structuredClone(storage.get(k));
          },
          async put(k, v) {
            if (typeof v === 'string') {
              assert.ok(Buffer.byteLength(v, 'utf8') <= 128 * 1024, `DO value ${k} exceeded 128 KiB`);
            }
            storage.set(k, structuredClone(v));
          },
          async list({ prefix = '', limit } = {}) {
            const matched = [...storage.entries()].filter(([k]) => k.startsWith(prefix));
            return new Map(limit !== undefined ? matched.slice(0, limit) : matched);
          },
          async delete(keys) {
            const arr = Array.isArray(keys) ? keys : [keys];
            for (const key of arr) storage.delete(key);
          },
          async setAlarm(at) {
            alarmAt = at;
          },
        },
      };
      entry = {
        instance,
        storage,
        get alarmAt() {
          return alarmAt;
        },
        async runAlarm() {
          assert.ok(alarmAt !== null, 'expected an alarm to be scheduled');
          alarmAt = null;
          await instance.alarm();
        },
      };
      instances.set(name, entry);
    }
    return entry;
  }

  const db = {
    prepare(sql) {
      if (d1Broken) throw new Error('D1 read/write exhausted');
      const stmt = rawDb.prepare(sql);
      return {
        bind(...params) {
          stmt.bind(...params);
          return this;
        },
        execute() {
          if (d1Broken) throw new Error('D1 read/write exhausted');
          return stmt.execute();
        },
        async run() {
          if (d1Broken) throw new Error('D1 read/write exhausted');
          return stmt.run();
        },
        async all() {
          if (d1Broken) throw new Error('D1 read/write exhausted');
          return stmt.all();
        },
        async first(key) {
          if (d1Broken) throw new Error('D1 read/write exhausted');
          return stmt.first(key);
        },
        raw() {
          if (d1Broken) throw new Error('D1 read/write exhausted');
          return stmt.raw();
        },
      };
    },
    async batch(queries) {
      if (d1Broken) throw new Error('D1 read/write exhausted');
      return rawDb.batch(queries);
    },
  };

  // Serve raw static assets directly from `public/` (matching Cloudflare Workers ASSETS binding)
  // rather than recursing through `_rawWorker.fetch`, which intercepts `/banks/*` for public filtering.
  const headerRules = readFileSync('public/_headers', 'utf8')
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((block) => ({
      pattern: block.split(/\r?\n/)[0],
      cache: block.match(/Cache-Control: (.+)/i)?.[1]?.trim(),
    }));
  const localAssets = {
    async fetch(request) {
      const url = typeof request === 'string' ? new URL(request, 'http://localhost') : new URL(request.url);
      const pathname = url.pathname;
      if (!/^\/(banks|images)\/[\w./-]+$/.test(pathname)) {
        return new Response(null, { status: 404 });
      }
      const headers = new Headers({
        'Content-Type': pathname.endsWith('.json') ? 'application/json' : 'image/webp',
      });
      for (const { pattern, cache } of headerRules) {
        if (cache && matchesGlob(pathname, pattern)) headers.set('Cache-Control', cache);
      }
      try {
        return new Response(readFileSync('public' + pathname), { headers });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return new Response(null, { status: 404 });
      }
    },
  };
  assert.equal((await localAssets.fetch(new Request('http://localhost/banks/catalog.json'))).status, 200);

  envRef = {
    ...rawBindings,
    DB: db,
    ASSETS: localAssets,
  };

  const worker = {
    fetch: (path, init) => app.request(path, init, envRef),
  };

  function req(path, { method = 'GET', body, cookie = '', bearer = '', ip, headers = {} } = {}) {
    return worker.fetch(path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        ...(ip ? { 'CF-Connecting-IP': ip } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function register(username, password = 'pass-' + randomUUID().slice(0, 8), extra = {}) {
    const res = await req('/api/auth/register', {
      method: 'POST',
      body: { username, password, ...extra },
      ip: extra.ip,
    });
    const json = await res.json();
    const setCookie = res.headers.get('Set-Cookie');
    return {
      status: res.status,
      res,
      json,
      user: json.user,
      password,
      cookie: setCookie ? setCookie.split(';')[0] : '',
    };
  }

  // Bootstrap super_admin (id=1): 'zhoushoutong' / 'admin' are reserved by nicknameBlockError
  const superAdmin = await register('reviewer', 'super-pass-123');
  assert.equal(superAdmin.status, 201);
  await rawDb
    .prepare("UPDATE users SET username = 'zhoushoutong', role = 'super_admin' WHERE id = ?")
    .bind(superAdmin.user.id)
    .run();
  superAdmin.user.username = 'zhoushoutong';
  superAdmin.user.role = 'super_admin';
  envRef.ADMIN_USER_ID = String(superAdmin.user.id);

  return {
    app,
    env: envRef,
    kv,
    db: rawDb,
    worker,
    req,
    register,
    superAdmin,
    adminSecret,
    getDo,
    setD1Broken: (flag) => {
      d1Broken = flag;
    },
    blockTableWrite: (table, op = 'INSERT') =>
      rawDb
        .prepare(`CREATE TRIGGER reject_w_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'simulated D1 write limit'); END`)
        .run(),
    unblockTableWrite: (table, op = 'INSERT') =>
      rawDb.prepare(`DROP TRIGGER IF EXISTS reject_w_${table}_${op}`).run(),
  };
}

test('Registration 3-state (open / invite_only / closed) & atomic invite lifecycle + rate limit', async (t) => {
  const fx = await createFixture(t);

  // Default policy is open; public endpoint exposes registrationMode, requireLoginToAccess, and accessNotice
  const pub0 = await (await fx.req('/api/auth/policy')).json();
  assert.equal(pub0.registrationMode, 'open');
  assert.equal(pub0.requireLoginToAccess, false);
  assert.equal(typeof pub0.accessNotice, 'string');

  // Create invite code (maxUses = 2)
  const createInv = await fx.req('/api/admin/codes', {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
    body: { kind: 'invite', maxUses: 2, note: '新生邀请' },
  });
  assert.equal(createInv.status, 201);
  const { plaintext: invPlain, code: invMeta } = await createInv.json();
  assert.match(invPlain, /^INV-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/);
  assert.equal(invMeta.kind, 'invite');
  assert.equal(invMeta.maxUses, 2);
  assert.equal(invMeta.status, 'active');

  // Plaintext NEVER stored in DB
  const dbRow = await fx.db.prepare('SELECT * FROM access_codes WHERE id = ?').bind(invMeta.id).first();
  assert.ok(dbRow && dbRow.code_hash && dbRow.code_salt);
  assert.equal(JSON.stringify(dbRow).includes(invPlain), false);
  assert.equal(JSON.stringify(dbRow).includes(invPlain.split('-')[2]), false);

  // In 'open' mode, inviteCode is ignored and NOT consumed
  const openUser = await fx.register('open-u1', 'pass1234', { inviteCode: invPlain });
  assert.equal(openUser.status, 201);
  const codesAfterOpen = await (await fx.req('/api/admin/codes?kind=invite', { cookie: fx.superAdmin.cookie })).json();
  assert.equal(codesAfterOpen.codes[0].useCount, 0);

  // Switch to 'closed' -> registration rejected with 403
  const setClosed = await fx.req('/api/admin/registration-policy', {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { registrationMode: 'closed' },
  });
  assert.equal(setClosed.status, 200);
  assert.equal((await (await fx.req('/api/auth/policy')).json()).registrationMode, 'closed');
  const closedTry = await fx.register('closed-u1', 'pass1234', { inviteCode: invPlain });
  assert.equal(closedTry.status, 403);
  assert.equal(closedTry.json.code, 'registration_closed');

  // KV mirror serves public /api/auth/policy even when D1 is completely down
  fx.setD1Broken(true);
  const policyDuringOutage = await fx.req('/api/auth/policy');
  assert.equal(policyDuringOutage.status, 200);
  assert.equal((await policyDuringOutage.json()).registrationMode, 'closed');
  fx.setD1Broken(false);

  // Switch to 'invite_only'
  await fx.req('/api/admin/registration-policy', {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { registrationMode: 'invite_only' },
  });

  // Missing code -> 400 invite_code_required
  const missingCode = await fx.register('inv-missing');
  assert.equal(missingCode.status, 400);
  assert.equal(missingCode.json.code, 'invite_code_required');

  // Duplicate username does NOT burn invite code
  const dupTry = await fx.register('open-u1', 'pass1234', { inviteCode: invPlain });
  assert.equal(dupTry.status, 409);
  const afterDup = await (await fx.req('/api/admin/codes?kind=invite', { cookie: fx.superAdmin.cookie })).json();
  assert.equal(afterDup.codes.find((c) => c.id === invMeta.id).useCount, 0);

  // First valid invite use succeeds (case/dash insensitive)
  const u1 = await fx.register('inv-user-1', 'pass1234', { inviteCode: invPlain.toLowerCase().replace(/-/g, ' ') });
  assert.equal(u1.status, 201);

  // Concurrent race for the last (2nd) slot: strictly 1 wins, 1 fails with 409, no orphan user
  const [raceA, raceB] = await Promise.all([
    fx.register('inv-race-a', 'pass1234', { inviteCode: invPlain }),
    fx.register('inv-race-b', 'pass1234', { inviteCode: invPlain }),
  ]);
  assert.deepEqual([raceA.status, raceB.status].sort(), [201, 409]);
  const totalRaceUsers = await fx.db
    .prepare("SELECT COUNT(*) AS n FROM users WHERE username IN ('inv-race-a', 'inv-race-b')")
    .first('n');
  assert.equal(totalRaceUsers, 1);

  // Exhausted code -> 409
  const extra = await fx.register('inv-extra', 'pass1234', { inviteCode: invPlain });
  assert.equal(extra.status, 409);
  assert.equal(extra.json.code, 'invite_code_exhausted');

  // Audit log recorded 2 redemptions, zero ipHash/plaintext leaked
  const redRes = await fx.req(`/api/admin/codes/${invMeta.id}/redemptions`, { cookie: fx.superAdmin.cookie });
  assert.equal(redRes.status, 200);
  const { redemptions } = await redRes.json();
  assert.equal(redemptions.length, 2);
  assert.equal('ipHash' in redemptions[0], false);

  // Revoked & expired invite codes -> 410
  const inv2 = await (await fx.req('/api/admin/codes', {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
    body: { kind: 'invite', maxUses: 5 },
  })).json();
  await fx.req(`/api/admin/codes/${inv2.code.id}/revoke`, { method: 'POST', cookie: fx.superAdmin.cookie });
  const revTry = await fx.register('inv-rev', 'pass1234', { inviteCode: inv2.plaintext });
  assert.equal(revTry.status, 410);
  assert.equal(revTry.json.code, 'invite_code_revoked');

  const invExp = await (await fx.req('/api/admin/codes', {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
    body: { kind: 'invite', maxUses: 5, expiresInHours: 1 },
  })).json();
  await fx.db.prepare('UPDATE access_codes SET expires_at = ? WHERE id = ?').bind(Date.now() - 1000, invExp.code.id).run();
  const expTry = await fx.register('inv-exp', 'pass1234', { inviteCode: invExp.plaintext });
  assert.equal(expTry.status, 410);
  assert.equal(expTry.json.code, 'invite_code_expired');

  // Rate limit: 10 bad attempts from same IP -> 11th returns 429
  const badIp = '198.51.100.77';
  for (let i = 0; i < 10; i++) {
    const r = await fx.register(`brute-${i}`, 'pass1234', { inviteCode: 'INV-AAAAA-BBBBBBBBBB', ip: badIp });
    assert.equal(r.status, 400);
  }
  const limited = await fx.register('brute-11', 'pass1234', { inviteCode: 'INV-AAAAA-BBBBBBBBBB', ip: badIp });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.res.headers.get('Retry-After')) > 0);
});

test('Privilege code lifecycle: maxUses=1, cap enforcement, sub-admin permissions preserved, revoke purges DO sessions', async (t) => {
  const fx = await createFixture(t);
  const alice = await fx.register('alice');
  const bob = await fx.register('bob');
  const subAdmin = await fx.register('sub-editor');

  // Promote subAdmin with ['bank:edit'] (must NOT auto-get fallback!)
  const promoteRes = await fx.req(`/api/admin/users/${subAdmin.user.id}/role`, {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { role: 'admin', permissions: ['bank:edit'] },
  });
  assert.equal(promoteRes.status, 200);

  // Privilege code rejects maxUses !== 1
  const badPrv = await fx.req('/api/admin/codes', {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
    body: { kind: 'privilege', maxUses: 2 },
  });
  assert.equal(badPrv.status, 400);

  // Set global cap to 2
  await fx.req('/api/admin/registration-policy', {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { privilegeMaxUsers: 2 },
  });

  // Mint 3 one-time privilege codes
  const mint = async (note) => {
    const res = await fx.req('/api/admin/codes', {
      method: 'POST',
      cookie: fx.superAdmin.cookie,
      body: { kind: 'privilege', note },
    });
    assert.equal(res.status, 201);
    return res.json();
  };
  const prv1 = await mint('for-alice');
  const prv2 = await mint('for-sub');
  const prv3 = await mint('over-cap');
  assert.match(prv1.plaintext, /^PRV-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/);

  // super_admin cannot burn a privilege code
  const superRedeem = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
    body: { code: prv1.plaintext },
  });
  assert.equal(superRedeem.status, 400);
  assert.equal((await fx.db.prepare('SELECT use_count FROM access_codes WHERE id=?').bind(prv1.code.id).first('use_count')), 0);

  // Alice redeems prv1 -> succeeds & mirrors to DO
  const aliceRedeem = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: alice.cookie,
    body: { code: prv1.plaintext },
  });
  assert.equal(aliceRedeem.status, 200);
  const aliceJson = await aliceRedeem.json();
  assert.equal(aliceJson.user.fallbackEnabled, true);
  assert.equal(aliceJson.user.role, 'user');
  const fbDo = fx.getDo('admin-fallback-v1');
  assert.ok(fbDo.storage.has('fallback_user:alice'), 'DO auth snapshot mirror must be created on redeem');

  // Alice cannot redeem prv2 (already bound), and prv2 is NOT burned
  const aliceAgain = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: alice.cookie,
    body: { code: prv2.plaintext },
  });
  assert.equal(aliceAgain.status, 409);
  assert.equal((await fx.db.prepare('SELECT use_count FROM access_codes WHERE id=?').bind(prv2.code.id).first('use_count')), 0);

  // Sub-admin redeems prv2 -> gains fallbackEnabled while preserving permissions_json ['bank:edit']!
  const subRedeem = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: subAdmin.cookie,
    body: { code: prv2.plaintext },
  });
  assert.equal(subRedeem.status, 200);
  const subJson = await subRedeem.json();
  assert.equal(subJson.user.role, 'admin');
  assert.deepEqual(subJson.user.permissions, ['bank:edit']);
  assert.equal(subJson.user.fallbackEnabled, true);

  // Cap (2) is now full -> Bob's redemption fails 409 privilege_cap_reached AND prv3 is NOT burned!
  const bobOverCap = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: bob.cookie,
    body: { code: prv3.plaintext },
  });
  assert.equal(bobOverCap.status, 409);
  assert.equal((await bobOverCap.json()).code, 'privilege_cap_reached');
  assert.equal((await fx.db.prepare('SELECT use_count FROM access_codes WHERE id=?').bind(prv3.code.id).first('use_count')), 0);

  // Simulate D1 outage -> Alice logs in via DO mirror and gets a DO fallback session cookie
  fx.setD1Broken(true);
  const aliceOutageLogin = await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: alice.password },
  });
  assert.equal(aliceOutageLogin.status, 200);
  const aliceFbCookie = aliceOutageLogin.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await (await fx.req('/api/auth/me', { cookie: aliceFbCookie })).json()).user.id, alice.user.id);
  fx.setD1Broken(false);

  // Revoke prv1 with revokeBoundUser: true -> clears Alice's grant, purges DO mirror & DO fallback session!
  const revokeRes = await fx.req(`/api/admin/codes/${prv1.code.id}/revoke`, {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
    body: { revokeBoundUser: true },
  });
  assert.equal(revokeRes.status, 200);
  assert.equal(fbDo.storage.has('fallback_user:alice'), false);

  // Alice's DO fallback session is immediately invalidated
  fx.setD1Broken(true);
  assert.equal((await (await fx.req('/api/auth/me', { cookie: aliceFbCookie })).json()).user, null);
  // Alice can no longer log in during D1 outage
  assert.equal((await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: alice.password },
  })).status, 503);
  fx.setD1Broken(false);

  // Now cap has 1 free slot -> Bob can redeem prv3!
  const bobOk = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: bob.cookie,
    body: { code: prv3.plaintext },
  });
  assert.equal(bobOk.status, 200);
});

test('Full RBAC permission matrix: super_admin immutability, sub-admin scoping, hidden/private bank isolation & config field guards', async (t) => {
  const fx = await createFixture(t);
  const bankEditor = await fx.register('sub-bank-edit');
  const bankHider = await fx.register('sub-bank-hide');
  const inviter = await fx.register('sub-invite');
  const granter = await fx.register('sub-privilege');
  const opsUser = await fx.register('sub-ops');
  const plainUser = await fx.register('plain-student');

  // super_admin immutability & anti-escalation guards
  assert.equal(
    (await fx.req(`/api/admin/users/${fx.superAdmin.user.id}/role`, {
      method: 'PUT',
      cookie: fx.superAdmin.cookie,
      body: { role: 'user', permissions: [] },
    })).status,
    400
  );
  // Even via ADMIN_SECRET cookie, super_admin zhoushoutong cannot be demoted (403)
  const secretLogin = await fx.req('/api/admin/login', {
    method: 'POST',
    body: { secret: fx.adminSecret },
  });
  const secretCookie = secretLogin.headers.get('Set-Cookie').split(';')[0];
  assert.equal(
    (await fx.req(`/api/admin/users/${fx.superAdmin.user.id}/role`, {
      method: 'PUT',
      cookie: secretCookie,
      body: { role: 'user', permissions: [] },
    })).status,
    403
  );
  assert.equal(
    (await fx.req(`/api/admin/users/${plainUser.user.id}/role`, {
      method: 'PUT',
      cookie: fx.superAdmin.cookie,
      body: { role: 'super_admin', permissions: [] },
    })).status,
    400
  );

  // Assign scoped permissions to each sub-admin
  for (const [u, perms] of [
    [bankEditor, ['bank:edit']],
    [bankHider, ['bank:hide']],
    [inviter, ['invite:create']],
    [granter, ['privilege:grant']],
    [opsUser, ['ops:refresh']],
  ]) {
    const r = await fx.req(`/api/admin/users/${u.user.id}/role`, {
      method: 'PUT',
      cookie: fx.superAdmin.cookie,
      body: { role: 'admin', permissions: perms },
    });
    assert.equal(r.status, 200);
  }

  // GET /api/admin/me reflects exact role & permissions
  const meSuper = await (await fx.req('/api/admin/me', { cookie: fx.superAdmin.cookie })).json();
  assert.equal(meSuper.authenticated, true);
  assert.equal(meSuper.role, 'super_admin');
  assert.equal(meSuper.permissions.length, 6);

  const meEditor = await (await fx.req('/api/admin/me', { cookie: bankEditor.cookie })).json();
  assert.equal(meEditor.authenticated, true);
  assert.equal(meEditor.role, 'admin');
  assert.deepEqual(meEditor.permissions, ['bank:edit']);

  // GET /api/admin/users role filter & extended fields
  const adminsOnly = await (await fx.req('/api/admin/users?role=admin', { cookie: fx.superAdmin.cookie })).json();
  assert.equal(adminsOnly.total, 5);
  assert.ok(adminsOnly.users.every((u) => u.role === 'admin' && u.fallbackEnabled === false));
  const superOnly = await (await fx.req('/api/admin/users?role=super_admin', { cookie: fx.superAdmin.cookie })).json();
  assert.equal(superOnly.total, 1);
  assert.equal(superOnly.users[0].username, 'zhoushoutong');

  // Sub-admin bank:edit sees public subjects in /catalog, NEVER private subjects (dip / javaee-ai)
  const editorCatRes = await fx.req('/api/admin/catalog', { cookie: bankEditor.cookie });
  assert.equal(editorCatRes.status, 200);
  const editorCat = await editorCatRes.json();
  assert.equal(editorCat.subjects.some((s) => s.id === 'dip' || s.id === 'javaee-ai'), false);
  assert.ok(editorCat.subjects.some((s) => s.id === 'coa'));

  // Sub-admin bank:edit gets 403 on private banks
  assert.equal((await fx.req('/api/admin/banks/dip-exam', { cookie: bankEditor.cookie })).status, 403);
  assert.equal((await fx.req('/api/admin/banks/javaee-ai-exam', { cookie: bankEditor.cookie })).status, 403);
  assert.equal((await fx.req('/api/admin/questions?bankId=dip-exam', { cookie: bankEditor.cookie })).status, 403);

  // Sub-admin bank:edit CANNOT call super_admin routes (403)
  for (const [method, path] of [
    ['GET', '/api/admin/overview'],
    ['GET', '/api/admin/users'],
    ['GET', '/api/admin/subject-keys'],
    ['GET', '/api/admin/backup'],
    ['GET', '/api/admin/announcements'],
    ['GET', '/api/admin/telemetry'],
    ['GET', '/api/admin/features'],
    ['GET', '/api/admin/ai/overview'],
    ['PUT', '/api/admin/registration-policy'],
    ['POST', '/api/admin/ops/drain'],
  ]) {
    assert.equal(
      (await fx.req(path, { method, cookie: bankEditor.cookie, body: method === 'GET' ? undefined : {} })).status,
      403,
      `Expected 403 for bank:edit on ${method} ${path}`
    );
  }

  // PUT /api/admin/config field-level guards (bank:edit vs bank:hide)
  let cfgVersion = editorCat.configVersion;
  // bank:edit CAN change subjectNames (non-hidden field)
  const editNonHidden = await fx.req('/api/admin/config', {
    method: 'PUT',
    cookie: bankEditor.cookie,
    body: {
      baseVersion: cfgVersion,
      hiddenSubjects: [],
      hiddenBanks: [],
      hiddenTopics: {},
      defaultMockSources: {},
      subjectNames: { coa: '计组(编辑)' },
    },
  });
  assert.equal(editNonHidden.status, 200);
  cfgVersion = (await editNonHidden.json()).configVersion;

  // bank:edit CANNOT mutate hiddenBanks (403)
  const editHiddenDenied = await fx.req('/api/admin/config', {
    method: 'PUT',
    cookie: bankEditor.cookie,
    body: {
      baseVersion: cfgVersion,
      hiddenSubjects: [],
      hiddenBanks: ['coa-exam'],
      hiddenTopics: {},
      defaultMockSources: {},
      subjectNames: { coa: '计组(编辑)' },
    },
  });
  assert.equal(editHiddenDenied.status, 403);

  // bank:hide CAN mutate hiddenBanks (200), CANNOT mutate subjectNames (403)
  const hideDenied = await fx.req('/api/admin/config', {
    method: 'PUT',
    cookie: bankHider.cookie,
    body: {
      baseVersion: cfgVersion,
      hiddenSubjects: [],
      hiddenBanks: [],
      hiddenTopics: {},
      defaultMockSources: {},
      subjectNames: { coa: '越权改名' },
    },
  });
  assert.equal(hideDenied.status, 403);

  const hideOk = await fx.req('/api/admin/config', {
    method: 'PUT',
    cookie: bankHider.cookie,
    body: {
      baseVersion: cfgVersion,
      hiddenSubjects: [],
      hiddenBanks: ['coa-exam'],
      hiddenTopics: {},
      defaultMockSources: {},
      subjectNames: { coa: '计组(编辑)' },
    },
  });
  assert.equal(hideOk.status, 200);

  // GET /api/admin/questions reports hidden & hiddenReason and supports ?hidden=only|visible
  const qOnly = await (await fx.req('/api/admin/questions?bankId=coa-exam&hidden=only&limit=10', { cookie: bankHider.cookie })).json();
  assert.ok(qOnly.total > 0);
  assert.equal(qOnly.items[0].hidden, true);
  assert.equal(qOnly.items[0].hiddenReason, 'bank');
  const qVisible = await (await fx.req('/api/admin/questions?bankId=coa-exam&hidden=visible&limit=10', { cookie: bankHider.cookie })).json();
  assert.equal(qVisible.total, 0);

  // Kind-scoped permissions on codes: inviter vs granter
  const invCreated = await fx.req('/api/admin/codes', {
    method: 'POST',
    cookie: inviter.cookie,
    body: { kind: 'invite', maxUses: 1 },
  });
  assert.equal(invCreated.status, 201);
  const invId = (await invCreated.json()).code.id;
  assert.equal(
    (await fx.req('/api/admin/codes', { method: 'POST', cookie: inviter.cookie, body: { kind: 'privilege' } })).status,
    403
  );
  assert.equal((await fx.req('/api/admin/codes?kind=privilege', { cookie: inviter.cookie })).status, 403);
  assert.equal((await fx.req('/api/admin/privilege-users', { cookie: inviter.cookie })).status, 403);

  const prvCreated = await fx.req('/api/admin/codes', {
    method: 'POST',
    cookie: granter.cookie,
    body: { kind: 'privilege' },
  });
  assert.equal(prvCreated.status, 201);
  const prvId = (await prvCreated.json()).code.id;
  assert.equal(
    (await fx.req('/api/admin/codes', { method: 'POST', cookie: granter.cookie, body: { kind: 'invite' } })).status,
    403
  );
  assert.equal((await fx.req(`/api/admin/codes/${invId}/revoke`, { method: 'POST', cookie: granter.cookie })).status, 403);
  assert.equal((await fx.req(`/api/admin/codes/${prvId}/revoke`, { method: 'POST', cookie: inviter.cookie })).status, 403);
  assert.equal((await fx.req('/api/admin/privilege-users', { cookie: granter.cookie })).status, 200);

  // ops:refresh sub-admin can inspect quota (even when D1 is down -> 200 exhausted!), cannot trigger drain (403)
  assert.equal((await fx.req('/api/admin/ops/drain', { method: 'POST', cookie: opsUser.cookie })).status, 403);
  const quotaNormal = await fx.req('/api/admin/ops/quota', { cookie: opsUser.cookie });
  assert.equal(quotaNormal.status, 200);
  const qnJson = await quotaNormal.json();
  assert.equal(qnJson.alertLevel, 'normal');
  assert.equal(qnJson.d1.reachable, true);

  // Sub-admin does NOT auto-get DO fallback during D1 write outage!
  await fx.blockTableWrite('user_exam_states');
  const subSync = await fx.req('/api/sync', {
    method: 'POST',
    cookie: bankEditor.cookie,
    body: {
      since: 0,
      changes: [{ examId: 'sqt-401', qid: 'q1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 100 }],
    },
  });
  assert.equal(subSync.status, 503, 'Sub-admin without privilege MUST NOT auto-get DO fallback');
  await fx.unblockTableWrite('user_exam_states');
});

test('D1 outage fallback: mirror login (never escalates to admin), chunked checkpoints (>150 KiB), normal-user 503 & small-batch LWW auto-drain', async (t) => {
  const fx = await createFixture(t);
  const privUser = await fx.register('priv-u', 'priv-pass-99');
  const subWithPriv = await fx.register('sub-priv', 'sub-pass-99');
  const normalUser = await fx.register('normal-u', 'norm-pass-99');

  // Grant sub-admin role to subWithPriv, and grant fallback privilege to privUser & subWithPriv
  await fx.req(`/api/admin/users/${subWithPriv.user.id}/role`, {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { role: 'admin', permissions: ['bank:edit'] },
  });
  for (const u of [privUser, subWithPriv]) {
    const r = await fx.req(`/api/admin/users/${u.user.id}/fallback`, {
      method: 'PUT',
      cookie: fx.superAdmin.cookie,
      body: { enabled: true },
    });
    assert.equal(r.status, 200);
  }

  // Seed newer primary D1 data BEFORE outage so we can prove auto-drain NEVER overwrites newer D1 rows!
  const seedSync = await fx.req('/api/sync', {
    method: 'POST',
    cookie: privUser.cookie,
    body: {
      since: 0,
      sinceVersion: 0,
      settings: { theme: 'dark', updatedAt: 500 },
      changes: [
        { examId: 'sqt-401', qid: 'q-newer-in-d1', result: 'correct', isMistake: false, isMastered: true, updatedAt: 500 },
      ],
    },
  });
  assert.equal(seedSync.status, 200);

  // Seed D1 checkpoints on slot 1 (savedAt=100), slot 2 (savedAt=400), slot 3 (savedAt=500)
  for (const [slot, ts, name] of [
    [1, 100, 'd1-old-slot1'],
    [2, 400, 'd1-newer-slot2'],
    [3, 500, 'd1-newer-slot3'],
  ]) {
    const r = await fx.req(`/api/checkpoints/${slot}?expected=0`, {
      method: 'PUT',
      cookie: privUser.cookie,
      body: makeCheckpoint(ts, name),
    });
    assert.equal(r.status, 200);
  }

  // Simulate full D1 outage (both reads & writes throw)
  fx.setD1Broken(true);

  // 1) Quota inspection MUST NOT 500 when D1 is down (using ADMIN_SECRET cookie)
  const secretLogin = await fx.req('/api/admin/login', {
    method: 'POST',
    body: { secret: fx.adminSecret },
  });
  const secretCookie = secretLogin.headers.get('Set-Cookie').split(';')[0];
  const outageQuotaRes = await fx.req('/api/admin/ops/quota', { cookie: secretCookie });
  assert.equal(outageQuotaRes.status, 200);
  const outageQuota = await outageQuotaRes.json();
  assert.equal(outageQuota.alertLevel, 'exhausted');
  assert.equal(outageQuota.d1.reachable, false);

  // 2) Sub-admin with privilege logs in via DO mirror -> role is downgraded to 'user' (NEVER 'admin')
  const subOutageLogin = await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'sub-priv', password: subWithPriv.password },
  });
  assert.equal(subOutageLogin.status, 200);
  const subOutageJson = await subOutageLogin.json();
  assert.equal(subOutageJson.user.role, 'user');
  assert.equal(subOutageJson.user.fallbackEnabled, true);
  const subOutageCookie = subOutageLogin.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await fx.req('/api/admin/catalog', { cookie: subOutageCookie })).status, 401);

  // 3) Privilege user logs in via DO mirror (both cookie & device Bearer token)
  const privOutageLogin = await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'priv-u', password: privUser.password },
  });
  assert.equal(privOutageLogin.status, 200);
  const privFbCookie = privOutageLogin.headers.get('Set-Cookie').split(';')[0];

  const privDevLogin = await fx.req('/api/auth/device-login', {
    method: 'POST',
    body: { username: 'priv-u', password: privUser.password, label: '手机' },
  });
  assert.equal(privDevLogin.status, 200);
  const { token: privDevToken } = await privDevLogin.json();
  assert.equal((await fx.req('/api/auth/me', { bearer: privDevToken })).status, 200);

  // 4) Normal user login during D1 outage -> 503
  assert.equal(
    (await fx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'normal-u', password: normalUser.password },
    })).status,
    503
  );

  // 5) Privilege user sync during D1 outage -> succeeds via DO fallback, arms drain!
  const fbSync = await fx.req('/api/sync', {
    method: 'POST',
    cookie: privFbCookie,
    body: {
      since: 0,
      sinceVersion: 0,
      resetGeneration: 0,
      settings: { theme: 'light', updatedAt: 200 }, // OLDER than D1's 500 -> must NOT overwrite D1 on drain!
      changes: [
        { examId: 'sqt-401', qid: 'q-newer-in-d1', result: 'other', isMistake: true, isMastered: false, updatedAt: 200 }, // OLDER than D1's 500!
        { examId: 'sqt-401', qid: 'q-from-fallback', result: 'correct', isMistake: false, isMastered: true, updatedAt: 700 },
      ],
    },
  });
  assert.equal(fbSync.status, 200);

  // 6) Privilege user large chunked checkpoint (>150 KiB UTF-8, >1 DO chunk) on slot 1 during D1 outage!
  const largeCp = makeCheckpoint(600, 'fallback-big-slot1', 60_000); // ~180 KiB UTF-8 -> 2 chunks <= 100 KiB
  const cpPut1 = await fx.req('/api/checkpoints/1?expected=100', {
    method: 'PUT',
    cookie: privFbCookie,
    body: largeCp,
  });
  assert.equal(cpPut1.status, 200);
  const cpPut1Json = await cpPut1.json();
  assert.equal(cpPut1Json.fallback, true);
  assert.equal(cpPut1Json.summary.name, 'fallback-big-slot1');

  // Verify chunks stored in DO are strictly <= 100 KiB UTF-8 and >= 2 chunks
  const fbDo = fx.getDo('admin-fallback-v1');
  const meta1 = fbDo.storage.get(`cp_fb_meta:${privUser.user.id}:1`);
  assert.ok(meta1 && meta1.chunks >= 2);
  for (let i = 0; i < meta1.chunks; i++) {
    const chunk = fbDo.storage.get(`cp_fb_chunk:${privUser.user.id}:1:${i}`);
    assert.ok(typeof chunk === 'string' && Buffer.byteLength(chunk, 'utf8') <= 100 * 1024);
  }

  // CAS mismatch on slot 1 returns 409
  const cpConflict = await fx.req('/api/checkpoints/1?expected=100', {
    method: 'PUT',
    cookie: privFbCookie,
    body: makeCheckpoint(700, 'bad-cas'),
  });
  assert.equal(cpConflict.status, 409);

  // Write an OLDER fallback checkpoint on slot 2 (savedAt=150 vs D1's 400) & OLDER tombstone on slot 3 (savedAt=200 vs D1's 500)
  const cpPut2 = await fx.req('/api/checkpoints/2?expected=0', {
    method: 'PUT',
    cookie: privFbCookie,
    body: makeCheckpoint(150, 'fallback-older-slot2'),
  });
  assert.equal(cpPut2.status, 200);
  const cpDel3 = await fx.req('/api/checkpoints/3?expected=200', {
    method: 'DELETE',
    cookie: privFbCookie,
  });
  assert.equal(cpDel3.status, 200);
  assert.equal((await cpDel3.json()).fallback, true);

  // GET /api/checkpoints/:slot reads back reassembled large snapshot cleanly
  const cpGet1 = await fx.req('/api/checkpoints/1', { cookie: privFbCookie });
  assert.equal(cpGet1.status, 200);
  assert.equal((await cpGet1.json()).snapshot.drafts.q1.shortDraft.length, 60_000);

  // Restore D1 reads, block ONLY D1 writes to test normal user 503 on checkpoints & KV staging on sync
  fx.setD1Broken(false);
  await fx.blockTableWrite('quiz_checkpoints');
  await fx.blockTableWrite('user_exam_states');

  const normCpPut = await fx.req('/api/checkpoints/1?expected=0', {
    method: 'PUT',
    cookie: normalUser.cookie,
    body: makeCheckpoint(900, 'normal-cp'),
  });
  assert.equal(normCpPut.status, 503);
  assert.equal(normCpPut.headers.get('Retry-After'), '300');
  const normCpErr = await normCpPut.json();
  assert.equal(normCpErr.code, 'd1_unavailable');
  assert.equal(normCpErr.retryAfter, 300);

  const normSync = await fx.req('/api/sync', {
    method: 'POST',
    cookie: normalUser.cookie,
    body: {
      since: 0,
      resetGeneration: 0,
      changes: [
        { examId: 'sqt-401', qid: 'q-normal-kv', result: 'correct', isMistake: false, isMastered: false, updatedAt: 900 },
      ],
    },
  });
  assert.equal(normSync.status, 503);
  assert.equal(fx.kv.stash.length, 1);

  // Inject one permanently broken KV stash entry to prove auto-drain skips it without infinite loop
  await fx.kv.put('backup_stash:broken', '{not-json');

  // Unblock D1 writes so recovery can run!
  await fx.unblockTableWrite('quiz_checkpoints');
  await fx.unblockTableWrite('user_exam_states');

  // While D1 budget level is 2, auto-drain defers without touching D1
  const today = new Date().toISOString().slice(0, 10);
  await fx.kv.put('d1_budget_level', JSON.stringify({ level: 2, rowsRead: 3_600_000, rowsWritten: 75_000, date: today, updatedAt: Date.now() }));
  await fbDo.runAlarm();
  assert.ok(fbDo.storage.has(`admin_fallback:${privUser.user.id}`), 'Drain must defer when D1 budget level >= 2');

  // Budget recovers to level 0 -> super_admin manual kick (or alarm) drains Phases A, B, C cleanly
  await fx.kv.put('d1_budget_level', JSON.stringify({ level: 0, rowsRead: 100_000, rowsWritten: 2_000, date: today, updatedAt: Date.now() }));
  const kickRes = await fx.req('/api/admin/ops/drain', { method: 'POST', cookie: fx.superAdmin.cookie });
  assert.equal(kickRes.status, 200);
  assert.equal((await kickRes.json()).scheduled, true);

  for (let i = 0; i < 10 && fbDo.alarmAt !== null; i++) {
    await fbDo.runAlarm();
  }
  assert.equal(fbDo.alarmAt, null, 'Auto-drain must terminate cleanly without spin loop');

  const readBucketMap = async (uid, examId = 'sqt-401') => {
    const raw = await fx.db
      .prepare('SELECT states_json FROM user_exam_states WHERE user_id = ? AND exam_id = ?')
      .bind(uid, examId)
      .first('states_json');
    return raw ? JSON.parse(raw) : {};
  };

  // Verify Phase A: q-newer-in-d1 & settings NOT overwritten; q-from-fallback drained!
  const privBucket = await readBucketMap(privUser.user.id);
  const d1Newer = privBucket['q-newer-in-d1'];
  assert.ok(d1Newer);
  assert.equal(d1Newer[3], 500);
  assert.equal(d1Newer[0], 1);
  assert.equal(d1Newer[2], 1);

  const d1FromFb = privBucket['q-from-fallback'];
  assert.ok(d1FromFb);
  assert.equal(d1FromFb[3], 700);
  assert.equal(d1FromFb[0], 1);

  const d1Settings = await fx.db
    .prepare('SELECT theme, updated_at FROM user_settings WHERE user_id=?')
    .bind(privUser.user.id)
    .first();
  assert.equal(d1Settings.theme, 'dark');
  assert.equal(d1Settings.updated_at, 500);

  // Verify Phase B: slot 1 updated to large fallback (600), slot 2 preserved D1 newer (400), slot 3 preserved D1 newer (500)!
  const cpRows = (
    await fx.db
      .prepare('SELECT slot, saved_at, summary_json FROM quiz_checkpoints WHERE user_id=? ORDER BY slot')
      .bind(privUser.user.id)
      .all()
  ).results;
  assert.equal(cpRows.length, 3);
  assert.equal(cpRows[0].saved_at, 600);
  assert.equal(JSON.parse(cpRows[0].summary_json).name, 'fallback-big-slot1');
  assert.equal(cpRows[1].saved_at, 400);
  assert.equal(JSON.parse(cpRows[1].summary_json).name, 'd1-newer-slot2');
  assert.equal(cpRows[2].saved_at, 500);
  assert.equal(JSON.parse(cpRows[2].summary_json).name, 'd1-newer-slot3');

  // Verify Phase C: normal user's KV entry replayed to D1 & deleted, broken entry skipped & retained
  const normBucket = await readBucketMap(normalUser.user.id);
  const d1Normal = normBucket['q-normal-kv'];
  assert.ok(d1Normal);
  assert.equal(d1Normal[3], 900);
  assert.deepEqual(fx.kv.stash, ['backup_stash:broken']);

  // Verify Quota Inspection reflects clean drained state + read/write metrics
  const finalQuota = await (await fx.req('/api/admin/ops/quota', { cookie: fx.superAdmin.cookie })).json();
  assert.equal(finalQuota.alertLevel, 'normal');
  assert.equal(finalQuota.d1.read.used, 100_000);
  assert.equal(finalQuota.d1.write.used, 2_000);
  assert.equal(finalQuota.d1.write.known, true);
  assert.equal(finalQuota.fallback.pendingSyncUsers, 0);
  assert.equal(finalQuota.fallback.pendingCheckpoints, 0);
  assert.equal(finalQuota.fallback.drain.pending, false);
  assert.ok(finalQuota.fallback.drain.lastSuccessAt > 0);
});

test('DO fallback per-user session cap (10) evicts oldest of same user & super_admin is never locked out', async (t) => {
  const fx = await createFixture(t);
  const priv = await fx.register('cap-user', 'pass-cap-1');
  await fx.req(`/api/admin/users/${priv.user.id}/fallback`, {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { enabled: true },
  });

  // Ensure super_admin also has mirror via normal login
  const superLogin = await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'zhoushoutong', password: fx.superAdmin.password },
  });
  assert.equal(superLogin.status, 200);

  fx.setD1Broken(true);

  // Create 12 fallback sessions for the same privilege user -> capped at 10, oldest 2 evicted
  const cookies = [];
  for (let i = 0; i < 12; i++) {
    const r = await fx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'cap-user', password: priv.password },
    });
    assert.equal(r.status, 200);
    cookies.push(r.headers.get('Set-Cookie').split(';')[0]);
  }
  const fbDo = fx.getDo('admin-fallback-v1');
  const sessionCount = [...fbDo.storage.keys()].filter((k) => k.startsWith('admin_session:')).length;
  assert.equal(sessionCount, 10);

  // Newest session works; oldest was evicted
  assert.equal((await (await fx.req('/api/auth/me', { cookie: cookies[11] })).json()).user.id, priv.user.id);
  assert.equal((await (await fx.req('/api/auth/me', { cookie: cookies[0] })).json()).user, null);

  // super_admin can still log in even if 500 sessions exist in DO
  for (let i = 0; i < 500; i++) {
    fbDo.storage.set(`admin_session:${String(i).padStart(64, '0')}`, {
      user: { id: 10_000 + i, username: `filler-${i}`, displayName: `filler-${i}`, role: 'user', fallbackEnabled: true },
      expiresAt: Date.now() + 86_400_000,
      createdAt: Date.now(),
    });
  }
  // Regular privilege user hits global 500 cap (503)
  assert.equal(
    (await fx.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'cap-user', password: priv.password },
    })).status,
    503
  );
  // super_admin is ALWAYS exempt from global 500 cap!
  const superOutage = await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: 'zhoushoutong', password: fx.superAdmin.password },
  });
  assert.equal(superOutage.status, 200);
});

test('Edge invariants: privilege rate-limit & cap race, key-locked subject isolation, reset clears DO data, password-reset updates mirror, drain transient backoff', async (t) => {
  const fx = await createFixture(t);
  const uA = await fx.register('race-a', 'pass-a-123');
  const uB = await fx.register('race-b', 'pass-b-123');
  const subEditor = await fx.register('sub-key-check', 'pass-sub-123');
  await fx.req(`/api/admin/users/${subEditor.user.id}/role`, {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { role: 'admin', permissions: ['bank:edit'] },
  });

  // 1) Privilege code rate limit (>10 invalid attempts -> 429)
  const rlIp = '203.0.113.88';
  for (let i = 0; i < 10; i++) {
    const r = await fx.req('/api/auth/redeem-privilege', {
      method: 'POST',
      cookie: uA.cookie,
      ip: rlIp,
      body: { code: 'PRV-AAAAA-BBBBBBBBBB' },
    });
    assert.equal(r.status, 404);
  }
  const rlHit = await fx.req('/api/auth/redeem-privilege', {
    method: 'POST',
    cookie: uA.cookie,
    ip: rlIp,
    body: { code: 'PRV-AAAAA-BBBBBBBBBB' },
  });
  assert.equal(rlHit.status, 429);
  assert.ok(Number(rlHit.headers.get('Retry-After')) > 0);

  // 2) Concurrent cap race: cap=1, two users redeem two distinct codes -> 1 wins, 1 gets 409 and loser's code is NOT burned!
  await fx.req('/api/admin/registration-policy', {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { privilegeMaxUsers: 1 },
  });
  const cA = await (await fx.req('/api/admin/codes', { method: 'POST', cookie: fx.superAdmin.cookie, body: { kind: 'privilege' } })).json();
  const cB = await (await fx.req('/api/admin/codes', { method: 'POST', cookie: fx.superAdmin.cookie, body: { kind: 'privilege' } })).json();
  const uC = await fx.register('race-c', 'pass-c-123');
  const [resB, resC] = await Promise.all([
    fx.req('/api/auth/redeem-privilege', { method: 'POST', cookie: uB.cookie, ip: '203.0.113.91', body: { code: cA.plaintext } }),
    fx.req('/api/auth/redeem-privilege', { method: 'POST', cookie: uC.cookie, ip: '203.0.113.92', body: { code: cB.plaintext } }),
  ]);
  assert.deepEqual([resB.status, resC.status].sort(), [200, 409]);
  const winnerUser = resB.status === 200 ? uB : uC;
  const loserCodeId = resB.status === 200 ? cB.code.id : cA.code.id;
  assert.equal(
    await fx.db.prepare('SELECT use_count FROM access_codes WHERE id = ?').bind(loserCodeId).first('use_count'),
    0,
    'Loser privilege code must NOT be burned on cap race'
  );

  // 3) Key-locked subject isolation for sub-admins (including PUT /api/admin/config bypass guards!)
  const subHider = await fx.register('sub-hide-guard', 'pass-hide-123');
  await fx.req(`/api/admin/users/${subHider.user.id}/role`, {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { role: 'admin', permissions: ['bank:hide'] },
  });

  const lockRes = await fx.req('/api/admin/subjects/coa/key', {
    method: 'PUT',
    cookie: fx.superAdmin.cookie,
    body: { key: 'SecretKey2026!', keep: false },
  });
  assert.equal(lockRes.status, 200);
  const subCat = await (await fx.req('/api/admin/catalog', { cookie: subEditor.cookie })).json();
  assert.equal(subCat.subjects.some((s) => s.id === 'coa'), false, 'Key-locked subject must be hidden from sub-admin catalog');
  assert.equal((await fx.req('/api/admin/banks/coa-exam', { cookie: subEditor.cookie })).status, 403);
  assert.equal((await fx.req('/api/admin/questions?bankId=coa-exam', { cookie: subEditor.cookie })).status, 403);

  // Regression: bank:hide sub-admin MUST get 403 via PUT /api/admin/config on key-locked subject/bank,
  // global hiddenTopics['*'], or partialKeySubjects (even for an unlocked subject or with padded whitespace).
  const cfgSnap = await (await fx.req('/api/admin/catalog', { cookie: fx.superAdmin.cookie })).json();
  const baseCfg = {
    baseVersion: cfgSnap.configVersion,
    hiddenSubjects: cfgSnap.config.hiddenSubjects,
    hiddenBanks: cfgSnap.config.hiddenBanks,
    hiddenTopics: cfgSnap.config.hiddenTopics,
    hiddenQuestions: cfgSnap.config.hiddenQuestions ?? {},
    partialKeySubjects: cfgSnap.config.partialKeySubjects ?? [],
    defaultMockSources: cfgSnap.config.defaultMockSources,
    subjectNames: cfgSnap.config.subjectNames ?? {},
  };
  for (const [label, patch] of [
    ['key-locked hiddenSubjects', { hiddenSubjects: ['coa'] }],
    ['key-locked hiddenBanks', { hiddenBanks: ['coa-exam'] }],
    ['padded key-locked hiddenBanks', { hiddenBanks: [' coa-exam '] }],
    ['key-locked hiddenTopics', { hiddenTopics: { 'coa-exam': ['第一章'] } }],
    ['padded key-locked hiddenTopics', { hiddenTopics: { ' coa-exam ': ['第一章'] } }],
    ['key-locked hiddenQuestions', { hiddenQuestions: { 'coa-exam': ['q1'] } }],
    ['global hiddenTopics wildcard', { hiddenTopics: { '*': ['第一章'] } }],
    ['padded global hiddenTopics wildcard', { hiddenTopics: { ' * ': ['第一章'] } }],
    ['partialKeySubjects unlocked subject', { partialKeySubjects: ['sqt'] }],
    ['partialKeySubjects locked subject', { partialKeySubjects: ['coa'] }],
    ['private bank hiddenQuestions', { hiddenQuestions: { 'dip-exam': ['q1'] } }],
  ]) {
    const attempt = await fx.req('/api/admin/config', {
      method: 'PUT',
      cookie: subHider.cookie,
      body: { ...baseCfg, ...patch },
    });
    assert.equal(attempt.status, 403, `Sub-admin PUT /api/admin/config must block ${label}`);
  }
  // Unlocked subject bank remains editable by bank:hide sub-admin via PUT /api/admin/config
  const allowedCfg = await fx.req('/api/admin/config', {
    method: 'PUT',
    cookie: subHider.cookie,
    body: { ...baseCfg, hiddenBanks: ['sqt-401'] },
  });
  assert.equal(allowedCfg.status, 200);
  const allowedVer = (await allowedCfg.json()).configVersion;
  const restoredCfg = await fx.req('/api/admin/config', {
    method: 'PUT',
    cookie: subHider.cookie,
    body: { ...baseCfg, baseVersion: allowedVer, hiddenBanks: [] },
  });
  assert.equal(restoredCfg.status, 200);

  // 4) Reset clears user's DO fallback sync + checkpoints without wiping DO auth mirror
  fx.setD1Broken(true);
  const wLogin = await fx.req('/api/auth/login', {
    method: 'POST',
    body: { username: winnerUser.user.username, password: winnerUser.password },
  });
  assert.equal(wLogin.status, 200);
  const wFbCookie = wLogin.headers.get('Set-Cookie').split(';')[0];
  assert.equal(
    (await fx.req('/api/sync', {
      method: 'POST',
      cookie: wFbCookie,
      body: { since: 0, changes: [{ examId: 'sqt-401', qid: 'q-reset', result: 'correct', isMistake: false, isMastered: false, updatedAt: 100 }] },
    })).status,
    200
  );
  assert.equal(
    (await fx.req('/api/checkpoints/1?expected=0', {
      method: 'PUT',
      cookie: wFbCookie,
      body: makeCheckpoint(100, 'before-reset'),
    })).status,
    200
  );
  const fbDo = fx.getDo('admin-fallback-v1');
  assert.ok(fbDo.storage.has(`admin_fallback:${winnerUser.user.id}`));
  assert.ok(fbDo.storage.has(`cp_fb_meta:${winnerUser.user.id}:1`));

  fx.setD1Broken(false);
  const resetRes = await fx.req(`/api/admin/users/${winnerUser.user.id}/reset`, {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
  });
  assert.equal(resetRes.status, 200);
  assert.equal(fbDo.storage.has(`admin_fallback:${winnerUser.user.id}`), false);
  assert.equal(fbDo.storage.has(`cp_fb_meta:${winnerUser.user.id}:1`), false);
  assert.ok(fbDo.storage.has(`fallback_user:${winnerUser.user.username}`), 'Progress reset must keep DO auth mirror');

  // 5) Password reset revokes DO fallback session AND updates DO mirror to new password
  const issueReset = await fx.req(`/api/admin/users/${winnerUser.user.id}/password-reset-code`, {
    method: 'POST',
    cookie: fx.superAdmin.cookie,
  });
  assert.equal(issueReset.status, 200);
  const { code: resetCode } = await issueReset.json();
  const newPass = 'new-pass-456';
  const doReset = await fx.req('/api/auth/reset-password', {
    method: 'POST',
    body: { username: winnerUser.user.username, code: resetCode, newPassword: newPass },
  });
  assert.equal(doReset.status, 200);

  fx.setD1Broken(true);
  // Old DO fallback cookie is immediately dead
  assert.equal((await (await fx.req('/api/auth/me', { cookie: wFbCookie })).json()).user, null);
  // Old password rejected on DO mirror, new password accepted!
  assert.equal(
    (await fx.req('/api/auth/login', { method: 'POST', body: { username: winnerUser.user.username, password: winnerUser.password } })).status,
    401
  );
  assert.equal(
    (await fx.req('/api/auth/login', { method: 'POST', body: { username: winnerUser.user.username, password: newPass } })).status,
    200
  );

  // 6) Drain transient error triggers backoff without losing KV stash, then succeeds on recovery
  fx.setD1Broken(false);
  await fx.blockTableWrite('user_exam_states');
  assert.equal(
    (await fx.req('/api/sync', {
      method: 'POST',
      cookie: uA.cookie,
      body: { since: 0, changes: [{ examId: 'sqt-401', qid: 'q-backoff', result: 'correct', isMistake: false, isMastered: false, updatedAt: 1234 }] },
    })).status,
    503
  );
  assert.equal(fx.kv.stash.length, 1);
  // Trigger alarm while D1 writes are still blocked -> backoffStep increments, KV stash preserved!
  await fx.req('/api/admin/ops/drain', { method: 'POST', cookie: fx.superAdmin.cookie });
  await fbDo.runAlarm();
  assert.equal(fx.kv.stash.length, 1);
  assert.equal(fbDo.storage.get('drain').backoffStep, 1);
  assert.ok(fbDo.alarmAt !== null);

  // Unblock D1 -> next alarm drains cleanly and clears KV stash!
  await fx.unblockTableWrite('user_exam_states');
  await fbDo.runAlarm();
  assert.equal(fx.kv.stash.length, 0);
  assert.equal(fbDo.alarmAt, null);
  const drainedJson = await fx.db
    .prepare("SELECT states_json FROM user_exam_states WHERE user_id = ? AND exam_id = 'sqt-401'")
    .bind(uA.user.id)
    .first('states_json');
  assert.equal(JSON.parse(drainedJson)['q-backoff'][3], 1234);
});

