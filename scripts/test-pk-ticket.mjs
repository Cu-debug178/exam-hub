// Node 24 离线执行真实 Worker 路由、SQLite 科目授权和 DO。只替换运行时绑定与合成题库。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { createWorkerFixture } from './offline-worker.mjs';

const { PkRoom, PkLobby } = await import('../src/worker/index.ts');
const { openPkRoomSocket, createPkRoom, fetchPkRoomMeta } = await import('../src/client/lib/pk.ts');
const SITE = 'https://example.test:8443';
const APP = ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'];
const FOREIGN = 'https://tauri.localhost.example.net';
const hash = value => createHash('sha256').update(value).digest('hex');
const createBody = { name: '房主', playerId: 'host', bankId: 'demo', count: 5 };
const bank = {
  id: 'demo', subjectId: 'demo', title: '测试',
  questions: Array.from({ length: 5 }, (_, index) => ({
    id: 'q' + index, type: 'single', stem: '题目', correctAnswer: 'A',
    options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
    answerFormats: { points: [], brief: '', detail: '' },
  })),
};

class Socket {
  readyState = WebSocket.OPEN;
  frames = [];
  accept() {}
  serializeAttachment(meta) { this.meta = structuredClone(meta); }
  deserializeAttachment() { return structuredClone(this.meta); }
  send(raw) { this.frames.push(JSON.parse(raw)); }
  close(code) { this.readyState = WebSocket.CLOSED; this.code = code; }
}

// Node 的 Response 不支持 101。保留握手头和配对的服务端 socket 供断言。
const NativeResponse = globalThis.Response;
globalThis.WebSocketPair = class {
  constructor() {
    const server = new Socket();
    return [{ server }, server];
  }
};
globalThis.Response = class extends NativeResponse {
  constructor(body, init) {
    if (init?.status === 101) return { ...init, headers: new Headers(init.headers) };
    super(body, init);
  }
};
after(() => { globalThis.Response = NativeResponse; delete globalThis.WebSocketPair; });

function namespace(Actor, env) {
  const instances = new Map();
  return {
    idFromName: id => id,
    get(id) {
      if (!instances.has(id)) {
        const data = new Map();
        const sockets = [];
        const ctx = {
          storage: {
            get: key => structuredClone(data.get(key)),
            put: (key, value) => data.set(key, structuredClone(value)),
            delete: key => data.delete(key),
            setAlarm() {},
          },
          getWebSockets: tag => sockets.filter(s => !tag || s.meta?.playerId === tag),
          acceptWebSocket: s => sockets.push(s),
          blockConcurrencyWhile: fn => fn(),
        };
        const wake = () => Object.assign(new Actor(), { ctx, env });
        instances.set(id, { data, wake, fetch: (url, init) => wake().fetch(new Request(url, init)) });
      }
      return instances.get(id);
    },
  };
}

function fixture(t) {
  const { env, request, sqlite, migrate } = createWorkerFixture({ ASSETS: { fetch: () => Response.json(bank) } });
  t.after(() => sqlite.close());
  migrate();
  env.PK_ROOM = namespace(PkRoom, env);
  env.PK_LOBBY = namespace(PkLobby, env);
  const http = (path, init) => request(SITE + '/api/pk/' + path, init);
  const create = (headers = {}) => http('create', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(createBody),
  });
  const meta = (code, headers, connect = true) => http(code + '/meta' + (connect ? '?connect=1' : ''), { headers });
  async function ticket(code, headers) {
    const res = await meta(code, headers);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.ticket, /^[0-9a-f]{64}$/);
    return body.ticket;
  }
  function upgrade(code, { playerId = 'guest', origin, protocol, query, cookie, token } = {}) {
    const params = new URLSearchParams({ playerId, name: '同学', cap: 'delta' });
    if (query !== undefined) params.set('ticket', query);
    if (token) params.set('token', token);
    const headers = { Upgrade: 'websocket' };
    if (origin !== undefined) headers.Origin = origin;
    if (protocol !== undefined) headers['Sec-WebSocket-Protocol'] = 'eh-pk-v1, ' + protocol;
    if (cookie !== undefined) headers.Cookie = 'other=1; eh_pk=' + cookie + '; last=2';
    return http(code + '/ws?' + params, { headers });
  }
  async function room() {
    const res = await create();
    assert.equal(res.status, 201);
    const { roomCode: code, sessionToken } = await res.json();
    return { code, sessionToken, ...env.PK_ROOM.get(code) };
  }
  return { http, create, meta, ticket, upgrade, room, sqlite };
}

function accepted(res, protocol = false) {
  assert.equal(res.status, 101);
  assert.equal(res.headers.get('Sec-WebSocket-Protocol'), protocol ? 'eh-pk-v1' : null);
  const { server } = res.webSocket;
  assert.equal(server.readyState, WebSocket.OPEN);
  assert.ok(['state', 'lobby_state'].includes(server.frames.at(-1)?.type));
  return server;
}

test('游客建房，普通 meta 不发票，连接票仅存摘要，子协议优先且跨通道只用一次', async t => {
  const { room, meta, upgrade, ticket } = fixture(t);
  const { code, data } = await room();
  const probe = await meta(code, {}, false);
  assert.equal(probe.status, 200);
  assert.equal('ticket' in await probe.json(), false);
  assert.equal(probe.headers.has('Set-Cookie'), false);
  assert.equal([...data.keys()].some(k => k.startsWith('ticket:')), false);

  const res = await meta(code, { Origin: APP[0] });
  const { ticket: value } = await res.json();
  assert.match(value, /^[0-9a-f]{64}$/);
  assert.equal(res.headers.has('X-PK-Ticket'), false);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Set-Cookie'),
    'eh_pk=' + value + '; Path=/api/pk/' + code + '/ws; Max-Age=30; HttpOnly; SameSite=Strict; Secure');
  const key = 'ticket:' + hash(value);
  assert.ok(data.has(key));
  assert.ok(!JSON.stringify([...data]).includes(value));
  const other = await ticket(code);
  const seat = accepted(await upgrade(code, { origin: APP[0], protocol: value, query: 'bad', cookie: other }), true);
  assert.equal(seat.frames[0].type, 'session');
  assert.equal(data.has(key), false);
  for (const source of [{ protocol: value, query: other }, { query: value, cookie: other }, { cookie: value }]) {
    assert.equal((await upgrade(code, source)).status, 403);
  }
  accepted(await upgrade(code, { playerId: 'legacy', cookie: other }));
});

test('游客未带票可进，坏票和空票拒绝，query 优先于 Cookie，其他房间不能用同一张票', async t => {
  const { room, upgrade, ticket } = fixture(t);
  const { code } = await room();
  accepted(await upgrade(code, { origin: SITE }));
  const value = await ticket(code);
  for (const bad of ['', 'malformed', '0'.repeat(64)]) {
    for (const source of [{ protocol: bad, cookie: value }, { query: bad, cookie: value }, { cookie: bad }]) {
      assert.equal((await upgrade(code, source)).status, 403);
    }
  }
  assert.equal((await upgrade((await room()).code, { query: value })).status, 403);
  accepted(await upgrade(code, { playerId: 'query', query: value, cookie: 'bad' }));
  assert.equal((await upgrade(code, { query: value })).status, 403);
});

test('30 秒到期即焚，并发消费同一张票仅成功一次', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { room, ticket, upgrade } = fixture(t);
  const { code, data } = await room();
  const expired = await ticket(code);
  const key = 'ticket:' + hash(expired);
  assert.equal(data.get(key).until, now + 30_000);
  now += 30_000;
  assert.equal((await upgrade(code, { protocol: expired })).status, 403);
  assert.equal(data.has(key), false);
  const fresh = await ticket(code);
  now += 29_999;
  const results = await Promise.all([upgrade(code, { protocol: fresh }), upgrade(code, { cookie: fresh })]);
  assert.deepEqual(results.map(r => r.status).sort(), [101, 403]);
});

test('激活科目必须持票，入房复查 pass，撤销后拒绝并焚票，原 Web Cookie 仍可用', async t => {
  const { room, sqlite, meta, ticket, upgrade } = fixture(t);
  const { code, data } = await room();
  const publicTicket = await ticket(code);
  const activation = randomBytes(32).toString('hex');
  const headers = { 'X-Subject-Activations': 'demo:' + activation };
  sqlite.exec(`INSERT INTO subject_keys VALUES ('demo', 'unused', 'unused', 1);
    INSERT INTO subject_key_meta (subject_id, legacy_retired) VALUES ('demo', 1);`);
  sqlite.prepare("INSERT INTO subject_activations (subject_id, token_hash, created_at) VALUES ('demo', ?, 10)").run(hash(activation));
  assert.equal((await meta(code)).status, 403);
  assert.equal((await upgrade(code)).status, 403);
  assert.equal((await upgrade(code, { query: publicTicket })).status, 403);
  assert.equal(data.has('ticket:' + hash(publicTicket)), false);
  assert.equal('ticket' in await (await meta(code, headers, false)).json(), false);
  const legacy = accepted(await upgrade(code, { cookie: await ticket(code, headers) }));
  assert.equal(legacy.meta.pass.subjectId, 'demo');
  const app = accepted(await upgrade(code, { playerId: 'app1', protocol: await ticket(code, headers) }), true);
  assert.equal(app.meta.pass.activationId, legacy.meta.pass.activationId);
  const revoked = await ticket(code, headers);
  sqlite.exec('UPDATE subject_key_meta SET revoked_at = 1');
  assert.equal((await upgrade(code, { protocol: revoked })).status, 403);
  assert.equal(data.has('ticket:' + hash(revoked)), false);
  const removed = await ticket(code, headers);
  sqlite.exec('DELETE FROM subject_activations');
  assert.equal((await upgrade(code, { cookie: removed })).status, 403);
  assert.equal(data.has('ticket:' + hash(removed)), false);
});

test('房间和大厅 WS 允许同源、Tauri 三源及无 Origin，拒绝陌生、空和 null 源', async t => {
  const { room, upgrade } = fixture(t);
  const { code } = await room();
  for (const target of [code, 'lobby']) {
    for (const [i, origin] of [SITE, ...APP, undefined].entries()) {
      accepted(await upgrade(target, { origin, playerId: 'peer' + i }));
    }
    for (const origin of [FOREIGN, 'https://example.test', 'null', '']) {
      const denied = await upgrade(target, { origin });
      assert.equal(denied.status, 403, target + ' ' + origin);
      // 大厅也匹配 :room 中间件，不能把功能关闭或票据失败的 403 当成来源校验。
      assert.deepEqual(await denied.json(), { error: '仅允许本站连接' });
    }
  }
});

test('create、meta 向 Tauri 三源开放预检及实际响应，错误也可读，answer-key 无 CORS', async t => {
  const { http, room, create, meta } = fixture(t);
  const { code } = await room();
  function cors(res, origin) {
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), origin);
    assert.equal(res.headers.has('Access-Control-Allow-Credentials'), false);
    if (origin) assert.equal(res.headers.get('Vary'), 'Origin');
  }
  for (const origin of [...APP, FOREIGN, SITE]) {
    const headers = { Origin: origin };
    const allowed = APP.includes(origin) ? origin : null;
    for (const [path, method] of [['create', 'POST'], [code + '/meta?connect=1', 'GET']]) {
      const preflight = await http(path, { method: 'OPTIONS', headers: {
        ...headers, 'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'content-type, x-subject-activations, authorization',
      } });
      cors(preflight, allowed);
      if (allowed) {
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, POST, PUT, DELETE, OPTIONS');
        assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type, X-Subject-Activations, X-Checkpoint-User, If-None-Match');
        assert.equal(preflight.headers.get('Access-Control-Max-Age'), '86400');
      }
    }
    const created = await create(headers);
    const connected = await meta(code, headers);
    const invalid = await http('create', { method: 'POST', headers, body: '{}' });
    assert.equal(created.status, 201);
    assert.equal(connected.status, 200);
    assert.equal(invalid.status, 400);
    for (const res of [created, connected, invalid]) cors(res, allowed);
    assert.ok(connected.headers.has('Set-Cookie'));
    for (const method of ['OPTIONS', 'POST']) {
      const res = await http(code + '/answer-key', { method, headers: method === 'OPTIONS' ? {
        ...headers, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, authorization',
      } : headers });
      cors(res, null);
      assert.ok(![...res.headers.keys()].some(key => key.startsWith('access-control-')));
      if (method === 'POST') assert.equal(res.status, 401);
    }
  }
});

test('管理员通过同源会话和房间校验后，answer-key 成功响应也不发送跨域头', async t => {
  const { http, room, upgrade, sqlite } = fixture(t);
  const { code, wake, sessionToken } = await room();
  const host = accepted(await upgrade(code, { playerId: 'host', token: sessionToken }));
  accepted(await upgrade(code));
  await wake().webSocketMessage(host, JSON.stringify({ type: 'start' }));
  const sid = randomBytes(32).toString('hex');
  sqlite.exec("INSERT INTO users (id, username, display_name, role, password_hash, password_salt, created_at) VALUES (1,'zhoushoutong','管理员','admin','','','')");
  sqlite.prepare("INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?,1,?,'')").run(sid, Date.now() + 60_000);
  for (const origin of [SITE, ...APP, FOREIGN]) {
    const res = await http(code + '/answer-key', {
      method: 'POST', headers: { Origin: origin, Cookie: 'exam_sid=' + sid, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: 'host', sessionToken }),
    });
    assert.equal(res.status, 200);
    assert.ok(![...res.headers.keys()].some(key => key.startsWith('access-control-')));
  }
});

test('游客对战掉线后换票持原席位恢复，首帧含本人作答和离线期间的最新排名', async t => {
  const { room, ticket, upgrade } = fixture(t);
  const { code, wake, sessionToken } = await room();
  const join = async (playerId, token) => accepted(await upgrade(code, {
    origin: APP[1], playerId, token, protocol: await ticket(code),
  }), true);
  const host = await join('host', sessionToken);
  const guest = await join('guest');
  const { token } = guest.frames[0];
  const send = (s, msg) => wake().webSocketMessage(s, JSON.stringify(msg));
  await send(host, { type: 'start' });
  assert.equal(guest.frames.at(-1).state.seq, 0);
  await send(guest, { type: 'answer', questionIndex: 0, choice: 'A' });
  assert.equal(guest.frames.at(-1).type, 'race_delta');
  await wake().webSocketClose(guest, 1006, '');
  await send(host, { type: 'answer', questionIndex: 0, choice: 'B' });
  const rejoined = await join('guest', token);
  assert.deepEqual(rejoined.frames.map(m => m.type), ['state']);
  const { state } = rejoined.frames[0];
  assert.equal(state.seq, 2);
  assert.equal(state.myAnswers.length, 1);
  assert.deepEqual(state.players, host.frames.at(-1).state.players);
  assert.equal(state.players.find(p => p.id === 'host').answered, 1);
  await send(rejoined, { type: 'answer', questionIndex: 1, choice: 'A' });
  assert.equal(rejoined.frames.at(-1).seq, 3);
  await send(host, { type: 'finish' });
  assert.equal(rejoined.frames.at(-1).state.status, 'finished');
  assert.equal(rejoined.frames.at(-1).state.myAnswers.length, 2);
});

test('拒绝无席位凭证的连接也协商协议名，便于浏览器接收错误帧和关闭码', async t => {
  const { room, ticket, upgrade } = fixture(t);
  const { code } = await room();
  const rejected = await upgrade(code, { playerId: 'host', protocol: await ticket(code) });
  assert.equal(rejected.status, 101);
  assert.equal(rejected.headers.get('Sec-WebSocket-Protocol'), 'eh-pk-v1');
  assert.equal(rejected.webSocket.server.frames[0].type, 'error');
  assert.equal(rejected.webSocket.server.code, 4009);
});

test('Web 建房、取票保留相对路径，WS 主机、端口、编码逐字一致，App 直连且 URL 无入场票', async t => {
  const { http } = fixture(t);
  const { deviceToken } = await import('../src/client/lib/platform-adapter.ts');
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor(url, protocols) { this.url = url; this.protocols = protocols; } };
  t.after(async () => { await deviceToken.clear(); delete globalThis.window; globalThis.WebSocket = originalSocket; });
  let expectedMode, expectedToken;
  const urls = [];
  t.mock.method(globalThis, 'fetch', (url, init) => {
    urls.push(url);
    assert.equal(init.credentials, expectedMode);
    assert.equal(new Headers(init.headers).get('Authorization'), expectedToken);
    return http(url.split('/api/pk/')[1], init);
  });
  for (const [page, base, ws] of [
    ['http://localhost:5173', '', 'ws://localhost:5173'],
    [SITE, '', 'wss://example.test:8443'],
    [APP[0], 'https://exam.zhoushoutong.us.ci', 'wss://exam.zhoushoutong.us.ci'],
  ]) {
    globalThis.window = { location: new URL(page), __TAURI_INTERNALS__: base && { invoke: async () => null } };
    const device = crypto.randomUUID();
    if (base) await deviceToken.set(device);
    expectedMode = base ? 'omit' : 'same-origin';
    expectedToken = base ? 'Bearer ' + device : null;
    const { roomCode, sessionToken } = await createPkRoom(createBody);
    const probe = await fetchPkRoomMeta(roomCode);
    const meta = await fetchPkRoomMeta(roomCode, true);
    assert.equal(probe.ticket, undefined);
    assert.match(meta.ticket, /^[a-f0-9]{64}$/);
    const path = '/api/pk/' + roomCode;
    assert.deepEqual(urls.splice(0), [base + '/api/pk/create', base + path + '/meta', base + path + '/meta?connect=1']);
    const prefix = ws + path + '/ws?name=%E5%90%8C%E5%AD%A6&playerId=guest&cap=delta';
    const legacy = openPkRoomSocket(roomCode.toLowerCase(), '  同学 ', 'guest');
    assert.equal(legacy.url, prefix);
    assert.equal(legacy.protocols, undefined);
    const socket = openPkRoomSocket(roomCode, '同学', 'guest', ' ' + sessionToken + ' ', meta.ticket);
    assert.equal(socket.url, prefix + '&token=' + sessionToken);
    assert.deepEqual(socket.protocols, ['eh-pk-v1', meta.ticket]);
  }
});
