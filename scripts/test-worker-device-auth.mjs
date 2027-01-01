import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startTestWorker } from './worker-harness.mjs';

const { worker, db, close } = await startTestWorker();
after(close);
const day = 86_400_000;
const cookieOf = res => ({ Cookie: res.headers.get('Set-Cookie').split(';')[0] });
const bearer = token => ({ Authorization: 'Bearer ' + token });
const get = (path, headers) => worker.fetch(path, { headers });
function post(path, body, headers) {
  return worker.fetch(path, {
    method: 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: JSON.stringify(body),
  });
}

async function register(username) {
  const credentials = { username, password: randomUUID() };
  const res = await post('/api/auth/register', credentials);
  assert.equal(res.status, 201);
  const { user } = await res.json();
  return { user, credentials, cookie: cookieOf(res) };
}

async function login({ credentials }, label) {
  const response = await post('/api/auth/device-login', { ...credentials, label });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Set-Cookie'), null);
  const { user, token, device } = await response.json();
  assert.match(token, /^[0-9a-f]{64}$/);
  return { user, token, device, headers: bearer(token) };
}

const row = id => db.prepare('SELECT * FROM device_tokens WHERE id = ?').bind(id).first();
const me = headers => get('/api/auth/me', headers);
const sync = (headers, changes = []) => post('/api/sync', { since: 0, sinceVersion: 0, changes }, headers);
const revoke = (headers, deviceId) => post('/api/auth/device-revoke', deviceId === undefined ? undefined : { deviceId }, headers);
async function denied(headers) {
  assert.equal((await me(headers)).status, 401);
  assert.equal((await sync(headers)).status, 401);
}

let admin;
before(async () => {
  admin = await register('reviewer');
  await db.prepare("UPDATE users SET username='zhoushoutong', role='admin' WHERE id=?").bind(admin.user.id).run();
  admin.credentials.username = 'zhoushoutong';
});

test('设备登录兼容旧用户名，标签按字符截断，明文只回一次且不创建会话', async () => {
  const account = await register('周之父');
  const { user, token, device } = await login(account, '  ' + '📱'.repeat(65) + '  ');
  assert.deepEqual(user, account.user);
  assert.equal(device.label, '📱'.repeat(64));
  const saved = await row(device.id);
  assert.equal(saved.user_id, user.id);
  assert.equal(saved.label, device.label);
  assert.notEqual(saved.token_hash, token);
  assert.equal(saved.token_hash, createHash('sha256').update(token).digest('hex'));
  assert.equal(saved.revoked_at, null);
  assert.equal(saved.last_seen_at, saved.created_at);
  assert.equal(saved.expires_at, saved.created_at + 180 * day);
  assert.equal(device.expiresAt, saved.expires_at);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').bind(user.id).first('n'), 1);
  assert.equal((await login(account)).device.label, 'App 设备');
});

test('两种登录对错误密码和未知账号返回同样的 401', async () => {
  const account = await register('login-errors');
  for (const path of ['/api/auth/login', '/api/auth/device-login']) {
    for (const username of [account.user.username, 'unknown-user']) {
      const res = await post(path, { username, password: randomUUID() });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: '用户名或密码错误' });
      assert.equal(res.headers.get('Set-Cookie'), null);
    }
  }
});

test('App 提交题态，另一台设备与 Web 读到同一进度，Web 更新可同步回 App', async () => {
  const account = await register('sync-student');
  const phone = await login(account);
  const tablet = await login(account);
  const web = await post('/api/auth/login', account.credentials);
  assert.equal(web.status, 200);
  assert.deepEqual(await web.json(), { user: account.user });
  const cookie = cookieOf(web);
  assert.match(cookie.Cookie, /^exam_sid=/);
  for (const headers of [phone.headers, tablet.headers, cookie]) {
    const res = await me(headers);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { user: account.user });
  }
  const answer = { examId: 'sqt-401', qid: 'q1', result: 'correct', isMistake: false, isMastered: false, updatedAt: 10 };
  const pushed = await sync(phone.headers, [answer]);
  assert.equal(pushed.status, 200);
  const { changes } = await pushed.json();
  assert.deepEqual(changes, [{ ...answer, version: 1 }]);
  for (const headers of [tablet.headers, cookie]) {
    const response = await sync(headers);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).changes, changes);
  }
  const mastered = { ...answer, isMastered: true, updatedAt: 20 };
  assert.equal((await sync(cookie, [mastered])).status, 200);
  assert.deepEqual((await (await sync(phone.headers)).json()).changes, [{ ...mastered, version: 2 }]);
});

test('无凭据不能同步，空或无效 Bearer 即使混带有效 cookie 也不能回退', async () => {
  const { cookie, user } = await register('no-fallback');
  assert.equal((await sync()).status, 401);
  assert.deepEqual(await (await me()).json(), { user: null });
  const forged = bearer(randomBytes(32).toString('hex'));
  await denied(forged);
  for (const headers of [forged, { Authorization: 'bEaReR' }, bearer('invalid')]) {
    await denied({ ...cookie, ...headers });
  }
  assert.equal((await post('/api/auth/logout', {}, { ...cookie, ...forged })).status, 401);
  assert.deepEqual(await (await me(cookie)).json(), { user });
});

test('列表只含自己的未吊销设备，按 ID 吊销幂等，不能探知或吊销他人设备', async () => {
  const account = await register('device-owner');
  const phone = await login(account, '  手机  ');
  const tablet = await login(account, '平板');
  const other = await login(await register('other-owner'));
  const list = async headers => {
    const res = await get('/api/auth/devices', headers);
    assert.equal(res.status, 200);
    const { devices } = await res.json();
    for (const item of devices) {
      assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'current', 'expiresAt', 'id', 'label', 'lastSeenAt']);
    }
    return devices.sort((a, b) => a.id - b.id);
  };
  const devices = await list(phone.headers);
  assert.deepEqual(devices.map(d => [d.id, d.label, d.current]), [
    [phone.device.id, '手机', true], [tablet.device.id, '平板', false],
  ]);
  assert.ok((await list(account.cookie)).every(d => !d.current));
  assert.equal((await revoke(account.cookie)).status, 400);
  assert.equal((await revoke(phone.headers, null)).status, 400);
  const foreign = await revoke(phone.headers, other.device.id);
  const missing = await revoke(phone.headers, other.device.id + 1000);
  assert.equal(foreign.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await foreign.json(), await missing.json());
  assert.equal((await me(other.headers)).status, 200);

  assert.equal((await revoke(phone.headers, tablet.device.id)).status, 200);
  await denied(tablet.headers);
  const timestamp = (await row(tablet.device.id)).revoked_at;
  assert.ok(timestamp > 0);
  assert.deepEqual(await (await revoke(account.cookie, tablet.device.id)).json(), { ok: true });
  assert.equal((await row(tablet.device.id)).revoked_at, timestamp);
  assert.deepEqual(await list(phone.headers), [devices[0]]);
  assert.equal((await revoke(phone.headers)).status, 200);
  await denied(phone.headers);
  assert.deepEqual(await list(account.cookie), []);
});

test('Bearer 退出只吊销本机，cookie 退出保留其他设备令牌', async () => {
  const { cookie, credentials } = await register('logout-test');
  const first = await login({ credentials });
  const second = await login({ credentials });
  const logout = await post('/api/auth/logout', {}, { ...cookie, ...first.headers });
  assert.equal(logout.status, 200);
  assert.equal(logout.headers.get('Set-Cookie'), null);
  await denied(first.headers);
  assert.equal((await sync(cookie)).status, 200);
  const webLogout = await post('/api/auth/logout', {}, cookie);
  assert.equal(webLogout.status, 200);
  assert.match(webLogout.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal((await sync(cookie)).status, 401);
  assert.equal((await sync(second.headers)).status, 200);
});

test('管理员 Bearer 不能进后台或取 PK 答案，同一账号的 cookie 仍能通过管理员校验', async () => {
  const { headers, user } = await login(admin);
  assert.equal(user.role, 'super_admin');
  const student = await register('progress-reset');
  const reset = '/api/admin/users/' + student.user.id + '/reset';
  const key = '/api/pk/invalid/answer-key';
  for (const auth of [headers, { ...headers, ...admin.cookie }]) {
    assert.equal((await get('/api/admin/overview', auth)).status, 401);
    assert.equal((await post(reset, {}, auth)).status, 401);
    assert.equal((await post(key, {}, auth)).status, 403);
  }
  assert.equal((await get('/api/admin/overview', admin.cookie)).status, 200);
  assert.equal((await post(reset, {}, admin.cookie)).status, 200);
  // 无需依赖 PK 房间实例，管理员通过后才会校验房间号。
  assert.equal((await post(key, {}, admin.cookie)).status, 400);
});

test('管理员强制下线同时清掉账号会话并吊销所有设备', async () => {
  const account = await register('force-logout');
  const first = await login(account);
  const second = await login(account);
  const res = await post('/api/admin/users/' + account.user.id + '/sessions/revoke', {}, admin.cookie);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).revoked, 3);
  await denied(first.headers);
  await denied(second.headers);
  assert.equal((await sync(account.cookie)).status, 401);
});

test('改密只有在本次成功消费重置码时才级联吊销全部设备', async () => {
  const account = await register('password-reset');
  const phone = await login(account);
  const tablet = await login(account);
  const issue = await post('/api/admin/users/' + account.user.id + '/password-reset-code', {}, admin.cookie);
  assert.equal(issue.status, 200);
  const { code } = await issue.json();
  const newPassword = randomUUID();
  const reset = () => post('/api/auth/reset-password', { username: account.user.username, code, newPassword });
  // 模拟重置码已经被其他请求抢先消费，后续同批语句不能误伤已登录设备。
  await db.prepare('CREATE TRIGGER skip_claim BEFORE UPDATE ON password_reset_codes BEGIN SELECT RAISE(IGNORE); END').run();
  try {
    assert.equal((await reset()).status, 400);
    assert.equal((await sync(phone.headers)).status, 200);
    assert.equal((await sync(account.cookie)).status, 200);
  } finally {
    await db.prepare('DROP TRIGGER skip_claim').run();
  }
  const res = await reset();
  assert.equal(res.status, 200);
  await denied(phone.headers);
  await denied(tablet.headers);
  assert.equal((await sync(account.cookie)).status, 401);
  assert.equal((await sync(cookieOf(res))).status, 200);
  assert.equal((await post('/api/auth/device-login', account.credentials)).status, 401);
  const fresh = await login({ credentials: { username: account.user.username, password: newPassword } });
  assert.equal((await sync(fresh.headers)).status, 200);
});

test('24 小时内不写入，25 小时后续期 180 天，过期令牌无法续期', async () => {
  const { headers, device } = await login(await register('sliding-ttl'));
  const fresh = await row(device.id);
  // 连续请求即使落在同一毫秒也检查不触发 UPDATE。
  await db.prepare("CREATE TRIGGER no_touch BEFORE UPDATE ON device_tokens BEGIN SELECT RAISE(ABORT, 'unexpected update'); END").run();
  try {
    assert.equal((await me(headers)).status, 200);
    assert.equal((await me(headers)).status, 200);
    assert.equal((await row(device.id)).last_seen_at, fresh.last_seen_at);
  } finally {
    await db.prepare('DROP TRIGGER no_touch').run();
  }
  const old = Date.now() - 25 * 3600_000;
  await db.prepare('UPDATE device_tokens SET last_seen_at=?, expires_at=? WHERE id=?')
    .bind(old, old + 180 * day, device.id).run();
  assert.equal((await me(headers)).status, 200);
  const renewed = await row(device.id);
  assert.ok(renewed.last_seen_at > old);
  assert.ok(renewed.expires_at > old + 180 * day);
  assert.equal(renewed.expires_at, renewed.last_seen_at + 180 * day);
  await db.prepare('UPDATE device_tokens SET last_seen_at=?, expires_at=? WHERE id=?')
    .bind(old, Date.now() - 1000, device.id).run();
  await denied(headers);
  assert.equal((await row(device.id)).last_seen_at, old);
});

test('CORS 仅允许三个壳来源，预检略过鉴权，实际响应保留既有 Vary', async () => {
  const preflight = origin => worker.fetch('/api/sync', {
    method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-subject-activations',
    },
  });
  for (const origin of ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost']) {
    const res = await preflight(origin);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('Access-Control-Max-Age'), '86400');
    assert.deepEqual(res.headers.get('Access-Control-Allow-Headers').split(/,\s*/),
      ['Authorization', 'Content-Type', 'X-Subject-Activations', 'X-Checkpoint-User', 'X-Study-Label-User', 'If-None-Match']);
    assert.deepEqual(res.headers.get('Access-Control-Allow-Methods').split(/,\s*/), ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']);
    const actual = await me({ Origin: origin });
    const denied = await sync({ Origin: origin, ...bearer('invalid') });
    assert.equal(denied.status, 401);
    for (const response of [res, actual, denied]) {
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Credentials'), null);
      assert.equal(response.headers.get('Vary'), 'Origin');
    }
  }
  const catalog = await get('/api/catalog', { Origin: 'tauri://localhost' });
  assert.match(catalog.headers.get('Vary'), /X-Subject-Activations/i);
  assert.match(catalog.headers.get('Vary'), /Origin/i);
  for (const origin of ['https://evil.example', 'https://tauri.localhost.evil.example', 'null']) {
    for (const response of [await preflight(origin), await me({ Origin: origin })]) {
      assert.ok(![...response.headers.keys()].some(key => key.startsWith('access-control-')));
    }
  }
  assert.equal((await me()).headers.get('Access-Control-Allow-Origin'), null);
});

test('App 注册和改密直接签发设备令牌，抢码失败不写入，成功只保留新设备', async () => {
  const credentials = { username: 'app-signup', password: randomUUID() };
  const registered = await post('/api/auth/register', { ...credentials, deviceLabel: ' 手机 ' });
  assert.equal(registered.status, 201);
  assert.equal(registered.headers.has('Set-Cookie'), false);
  const { user, token, device } = await registered.json();
  const count = table => db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE user_id=?').bind(user.id).first('n');
  assert.equal(await count('sessions'), 0);
  assert.equal(device.label, '手机');
  assert.equal((await sync(bearer(token))).status, 200);
  const cookie = cookieOf(await post('/api/auth/login', credentials));
  const issue = await post('/api/admin/users/' + user.id + '/password-reset-code', {}, admin.cookie);
  const { code } = await issue.json();
  const newPassword = randomUUID();
  const reset = () => post('/api/auth/reset-password', { username: user.username, code, newPassword, deviceLabel: '平板' });
  await db.prepare('CREATE TRIGGER skip_app_claim BEFORE UPDATE ON password_reset_codes BEGIN SELECT RAISE(IGNORE); END').run();
  try {
    assert.equal((await reset()).status, 400);
    assert.equal(await count('device_tokens'), 1);
    assert.equal((await sync(bearer(token))).status, 200);
    assert.equal((await sync(cookie)).status, 200);
  } finally {
    await db.prepare('DROP TRIGGER skip_app_claim').run();
  }
  const res = await reset();
  assert.equal(res.status, 200);
  assert.equal(res.headers.has('Set-Cookie'), false);
  const fresh = await res.json();
  assert.deepEqual(fresh.user, user);
  assert.equal(fresh.device.label, '平板');
  assert.equal((await row(fresh.device.id)).token_hash, createHash('sha256').update(fresh.token).digest('hex'));
  assert.equal(await count('sessions'), 0);
  assert.equal((await sync(cookie)).status, 401);
  await denied(bearer(token));
  assert.equal((await sync(bearer(fresh.token))).status, 200);
  assert.equal((await reset()).status, 400);
  assert.equal(await count('device_tokens'), 2);
});

test('节点列表使用设备身份和所属账号，预检允许 X-Checkpoint-User，后台不返回跨域头', async () => {
  const { user, headers } = await login(await register('app-checkpoint'));
  const Origin = 'tauri://localhost';
  const preflight = await worker.fetch('/api/checkpoints/1', { method: 'OPTIONS', headers: {
    Origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization,content-type,x-checkpoint-user',
  } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-Checkpoint-User/i);
  const list = id => get('/api/checkpoints', { ...headers, Origin, 'X-Checkpoint-User': String(id) });
  assert.deepEqual(await (await list(user.id)).json(), { slots: [] });
  assert.equal((await list(user.id + 1)).status, 403);
  for (const path of ['/api/admin', '/api/admin/overview', '/api/admin/login']) {
    const options = await worker.fetch(path, { method: 'OPTIONS', headers: { Origin, 'Access-Control-Request-Method': 'GET' } });
    const actual = await get(path, { ...admin.cookie, Origin });
    if (path.endsWith('/overview')) assert.equal(actual.status, 200);
    for (const res of [options, actual]) assert.ok(![...res.headers.keys()].some(k => k.startsWith('access-control-')));
  }
});

test('遥测按认证方式关联用户，无效 Bearer 即使混带 Cookie 也只记匿名访问', async () => {
  const account = await register('app-beacon');
  const { headers } = await login(account);
  const cases = [
    ['auth', headers, account.user.id],
    ['visit', account.cookie, account.user.id],
    ['visit', { ...account.cookie, ...bearer('invalid') }, null],
    ['visit', {}, null],
  ];
  const before = await (await get('/api/admin/telemetry?days=1', admin.cookie)).json();
  for (const [type, auth] of cases) {
    const clientId = randomUUID();
    const res = await post('/api/telemetry/beacon', { type, clientId }, auth);
    assert.equal(res.status, 200);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM visitor_devices WHERE client_id=?').bind(clientId).first('n'), 0);
  }
  const after = await (await get('/api/admin/telemetry?days=1', admin.cookie)).json();
  assert.equal(after.summary.uniqueDevices - before.summary.uniqueDevices, 4);
  assert.equal(after.summary.anonymousOnlyDevices - before.summary.anonymousOnlyDevices, 2);
  assert.equal(after.summary.loggedInUsers - before.summary.loggedInUsers, 1);
  assert.equal(after.multiAccountAlerts.length, before.multiAccountAlerts.length);
});
