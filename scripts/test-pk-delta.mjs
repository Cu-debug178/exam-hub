// Node 24 离线回放真实 DO 消息处理器。只替换运行时、网络和存储，题目均为合成数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      if (specifier.endsWith('.sql')) {
        const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
        return { shortCircuit: true, url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)) };
      }
      if (!specifier.endsWith('.ts') && !specifier.endsWith('.json')) return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { PkRoom } = await import('../src/worker/pk-room.ts');
const { PkLobby } = await import('../src/worker/pk-lobby.ts');
const { mergeRaceDelta, mergeLobbyDelta } = await import('../src/shared/pk-delta.ts');
const { openPkRoomSocket, PK_RESUME_TIMEOUT_MS, pkReconnectDelayMs } = await import('../src/client/lib/pk.ts');
const { PK_WS_PROTOCOL } = await import('../src/shared/types.ts');

const START = 1800000000000;
const send = (doInstance, socket, msg) => doInstance.webSocketMessage(socket, JSON.stringify(msg));
const answer = (questionIndex, choice = 'A') => ({ type: 'answer', questionIndex, choice });
const playerId = (i) => 'p' + String(i).padStart(5, '0');
const idle = { type: 'presence', name: '同学', status: 'idle', bankTitle: null, roomCode: null, hidden: false };
const waiting = { ...idle, status: 'waiting', bankTitle: '测试', roomCode: 'ROOM01',
  room: { subject: '测试', questionCount: 5, types: ['single'], waitingSince: 42, roomCode: 'ROOM01' } };

class Socket {
  readyState = WebSocket.OPEN;
  frames = [];
  constructor(meta) { this.serializeAttachment(meta); }
  serializeAttachment(meta) { this.meta = structuredClone(meta); }
  deserializeAttachment() { return structuredClone(this.meta); }
  send(raw) { assert.equal(this.readyState, WebSocket.OPEN); this.frames.push(raw); }
  close() { this.readyState = WebSocket.CLOSED; }
  drain() { return this.frames.splice(0).map((raw) => JSON.parse(raw)); }
}

function fixture(Actor, count = 0, delta = true) {
  const data = new Map();
  const io = { roomGets: 0, answerGets: 0, puts: 0, alarms: 0 };
  const sockets = Array.from({ length: count }, (_, i) => new Socket({ playerId: playerId(i), delta }));
  const ctx = {
    getWebSockets: (tag) => sockets.filter((s) => !tag || s.meta?.playerId === tag),
    acceptWebSocket: (s) => sockets.push(s),
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get(k) {
        if (k === 'room') io.roomGets++;
        if (k.startsWith('ans:')) io.answerGets++;
        return structuredClone(data.get(k));
      },
      put(k, v) { io.puts++; data.set(k, structuredClone(v)); },
      delete(k) { return data.delete(k); },
      setAlarm(at) { io.alarms++; ctx.alarmAt = at; },
    },
  };
  const env = { DB: { batch: async () => [], prepare: () => ({ all: async () => ({ results: [] }) }) } };
  const wake = () => Object.assign(new Actor(), { ctx, env });
  return { data, sockets, io, wake, actor: wake(), alarmAt: () => ctx.alarmAt };
}

// Node 原生 Response 不接受 101。仅在本次握手时替换，真实 fetch 负责能力协商与首次快照。
async function connect(f, id, cap = 'delta', token = '', lobbyToken = '') {
  const NativeResponse = globalThis.Response;
  globalThis.WebSocketPair = class { 0 = {}; 1 = new Socket(); };
  globalThis.Response = class extends NativeResponse {
    constructor(body, init) {
      if (init?.status === 101) return init;
      super(body, init);
    }
  };
  try {
    const params = new URLSearchParams({ playerId: id, name: '同学', token });
    if (cap) params.set('cap', cap);
    if (lobbyToken) params.set('lt', lobbyToken);
    const res = await f.wake().fetch(new Request('http://pk/ws?' + params, { headers: { Upgrade: 'websocket' } }));
    assert.equal(res.status, 101);
    return f.sockets.at(-1);
  } finally {
    globalThis.Response = NativeResponse;
    delete globalThis.WebSocketPair;
  }
}

function race(count, delta, size = 20) {
  const f = fixture(PkRoom, count, delta);
  const players = f.sockets.map(({ meta }) => ({ id: meta.playerId, name: '同学', connected: true,
    score: 0, answered: 0, correct: 0, totalTimeMs: 0, hp: 0, streak: 0 }));
  const questions = Array.from({ length: size }, (_, index) => ({
    id: 'q' + index, index, type: 'single', topic: '测试', stem: '题'.repeat(40), correctAnswer: 'A',
    options: [...'ABCD'].map((key, i) => ({ key, text: '甲乙丙丁'[i].repeat(10) })),
    answerFormats: { points: [], brief: '', detail: '解'.repeat(80) },
  }));
  f.data.set('room', { roomCode: 'ROOM01', hostId: players[0].id, subjectId: 'demo', bankId: 'test', bankTitle: '测试',
    mode: 'race', status: 'playing', createdAt: START, startedAt: START, finishedAt: null,
    players, questions, rematchRequestedBy: null, duel: null });
  return f;
}

function measure(sockets) {
  const stats = {};
  for (const socket of sockets) {
    for (const raw of socket.frames.splice(0)) {
      const { type } = JSON.parse(raw);
      const bucket = stats[type] ??= { count: 0, bytes: 0 };
      bucket.count++;
      bucket.bytes += Buffer.byteLength(raw);
    }
  }
  return stats;
}

function total(stats) {
  return Object.values(stats).reduce((sum, { count, bytes }) => ({
    count: sum.count + count, bytes: sum.bytes + bytes,
  }), { count: 0, bytes: 0 });
}

test('12 人 × 20 题，逐答统计出站帧与存储操作，包含最后一次结算', async (t) => {
  let now;
  let baseline, final;
  t.mock.method(Date, 'now', () => now);
  for (const legacyCount of [12, 1, 0]) {
    now = START;
    const { actor, sockets, io, data, alarmAt } = race(12, true);
    for (const s of sockets.slice(0, legacyCount)) delete s.meta.delta;
    await actor.scheduleAlarm(data.get('room'));
    assert.equal(alarmAt(), START + 20 * 60_000);
    io.alarms = 0;
    for (let q = 0; q < 20; q++) {
      for (const socket of sockets) {
        now += 100;
        await send(actor, socket, answer(q));
      }
    }
    const reviews = sockets.map((s) => JSON.parse(s.frames.at(-1)).state);
    assert.ok(reviews.every((state) => state.status === 'finished' && state.myAnswers.length === 20));
    const stats = measure(sockets);
    const sent = total(stats);
    t.diagnostic(JSON.stringify({ legacyCount, stats, sent, io }));
    assert.equal(stats.state.count + (stats.race_delta?.count ?? 0), 2880);
    assert.equal(io.roomGets, 240);
    assert.equal(io.puts, 480);
    assert.equal(io.alarms, 1, '竞速结束后从答题时限改回清理时限，只改排一次');
    assert.equal(alarmAt(), START + 86400000);
    if (legacyCount === 12) {
      assert.equal(stats.result.count, 240);
      assert.equal(stats.state.count, 2880);
      assert.equal(sent.count, 3120);
      baseline = sent.bytes;
      final = reviews;
    } else {
      assert.equal(stats.race_delta.count, 239 * (12 - legacyCount));
      assert.equal(stats.state.count, 12 + 239 * legacyCount);
      assert.equal(stats.result.count, 1 + 20 * legacyCount);
      assert.equal(sent.count, 2881 + 20 * legacyCount);
      assert.equal(io.answerGets, 240 + 11 + (239 - 20) * legacyCount);
      assert.deepEqual(reviews, final, '个人结算、排名与原始键复盘保持一致');
      assert.ok(sent.bytes < baseline * (legacyCount ? 0.12 : 0.03));
    }
  }
});

test('100 人大厅，重复 idle 与单人改名', async (t) => {
  for (const delta of [false, true]) {
    const { actor, sockets } = fixture(PkLobby, 100, delta);
    for (const s of sockets) s.serializeAttachment({ ...s.meta, name: idle.name, status: 'idle', bankTitle: null,
      roomCode: null, room: null, hidden: false, waitingSince: null, lastRequestAt: 0 });
    await send(actor, sockets[0], idle);
    const repeated = measure(sockets);
    await send(actor, sockets[0], { ...idle, name: '同窗' });
    const renamed = measure(sockets);
    t.diagnostic(JSON.stringify({ delta, repeated, renamed }));
    assert.deepEqual(repeated, {});
    if (delta) {
      assert.equal(renamed.lobby_delta.count, 100);
      assert.ok(renamed.lobby_delta.bytes < 20000);
      assert.equal(renamed.lobby_state, undefined);
    } else assert.equal(renamed.lobby_state.count, 100);
  }
});

function snapshot(s) {
  const messages = s.drain();
  assert.deepEqual(messages.map((m) => m.type), ['state']);
  return messages[0].state;
}

test('房间和大厅只向明确声明 cap=delta 的连接发送增量', async (t) => {
  t.mock.method(Date, 'now', () => START + 100);
  for (const cap of ['', 'Delta', 'other']) {
    const f = race(2, true, 5);
    const [first, peer] = f.sockets;
    const legacy = await connect(f, first.meta.playerId, cap);
    assert.equal(legacy.drain().at(-1).state.seq, undefined);
    assert.equal(snapshot(peer).seq, 0);
    await send(f.wake(), legacy, answer(0));
    assert.deepEqual(legacy.drain().map((msg) => msg.type), ['result', 'state']);
    assert.deepEqual(peer.drain().map((msg) => msg.type), ['race_delta']);
    const lobby = fixture(PkLobby);
    const old = await connect(lobby, 'viewer', cap);
    assert.equal(old.drain()[0].seq, undefined);
    const host = await connect(lobby, 'host');
    await send(lobby.wake(), host, waiting);
    const [full] = old.drain();
    assert.equal(full.type, 'lobby_state');
    assert.equal(full.seq, undefined);
    assert.equal(full.entries.length, 2);
    assert.doesNotMatch(JSON.stringify(full), /ROOM0|roomCode|pending|requestId/);
  }
});

test('竞速混跑与唤醒，按排名移位，个人展示键与快照一致，拒绝重复提交', async (t) => {
  t.mock.method(Date, 'now', () => START + 100);
  const f = race(3, true, 5);
  const [a, b, old] = f.sockets;
  delete old.meta.delta; // 升级前已存在的休眠连接
  f.data.get('room').questions[2].type = 'multi';
  f.data.get('room').questions[2].correctAnswer = ['A', 'C'];
  await f.actor.broadcastState(f.data.get('room'));
  const views = [snapshot(a), snapshot(b)];
  assert.equal(snapshot(old).seq, undefined);
  assert.equal(views[0].seq, 0);
  assert.notDeepEqual(views[0].questions, views[1].questions);
  const display = (i, q, text) => views[i].questions[q].options.filter((o) => text.includes(o.text[0])).map((o) => o.key);
  for (const [index, [sender, q, keys]] of [
    [b, 0, display(1, 0, '甲')], [a, 0, display(0, 0, '甲')],
    [b, 2, display(1, 2, '甲丙').reverse()], [b, 1, display(1, 1, '乙')], [old, 0, 'B'],
  ].entries()) {
    const reads = f.io.answerGets;
    await send(f.wake(), sender, answer(q, keys));
    assert.equal(f.io.answerGets - reads, sender === old ? 1 : 2);
    const legacy = old.drain();
    assert.deepEqual(legacy.map((m) => m.type), sender === old ? ['result', 'state'] : ['state']);
    for (const [i, s] of [a, b].entries()) {
      const [d, ...extra] = s.drain();
      assert.deepEqual(extra, []);
      assert.equal(d.type, 'race_delta');
      assert.equal(d.seq, index + 1);
      assert.equal(d.myAnswer !== undefined, sender === s);
      assert.doesNotMatch(JSON.stringify(d), /questions|correctAnswer|originKey|offlineSince/);
      if (sender !== s) assert.doesNotMatch(JSON.stringify(d), /choice|questionIndex|answeredAt/);
      const next = mergeRaceDelta(views[i], d);
      assert.equal(mergeRaceDelta(null, d), null);
      assert.equal(mergeRaceDelta({ ...views[i], seq: undefined }, d), null);
      assert.equal(mergeRaceDelta(views[i], { ...d, playerId: 'absent' }), null);
      assert.equal(mergeRaceDelta(views[i], { ...d, rank: 0 }), null);
      if (d.myAnswer) {
        assert.equal(mergeRaceDelta(views[i], { ...d, myAnswer: undefined }), null);
        assert.equal(mergeRaceDelta(next, { ...d, seq: d.seq + 1, answered: d.answered + 1 }), null);
      }
      assert.equal(next.questions, views[i].questions);
      assert.equal(mergeRaceDelta(next, d), next, '重复帧不触发二次反馈');
      assert.equal(mergeRaceDelta(next, { ...d, startedAt: START - 1 }), null);
      assert.deepEqual(next.players, legacy.at(-1).state.players);
      if (index === 1) assert.equal(next.players[0].id, a.meta.playerId, '同分同用时按入座顺序');
      await send(f.wake(), s, { type: 'resync' });
      assert.deepEqual(snapshot(s), next);
      views[i] = next;
    }
    assert.equal(old.frames.length, 0, 'resync 不广播给旁人');
  }
  const puts = f.io.puts;
  await send(f.wake(), b, answer(2));
  assert.deepEqual(b.drain().map((m) => m.type), ['error']);
  assert.equal(f.io.puts, puts);
  assert.equal(a.frames.length, 0);
  f.sockets.push(new Socket(old.meta), new Socket(a.meta));
  a.close();
  const before = f.io.answerGets;
  await f.wake().broadcastState(f.data.get('room'));
  assert.equal(f.io.answerGets - before, 3, '同席位并行读取去重');
  assert.equal(a.frames.length, 0);
});

// 同现有 test-audit-batch1，离线执行页面的实际消息处理函数，观察 resync 请求和答题反馈。
function roomClient(state) {
  const page = readFileSync('src/client/pages/PkRoom.svelte', 'utf8');
  const start = page.indexOf('function findFirstUnansweredIndex');
  const source = page.slice(start, page.indexOf('$effect(', start));
  const client = {
    roomState: state, awaitingResync: false, requests: [], sounds: [], submittingQuestion: null,
    mergeRaceDelta, pkLobbyStore: { connStatus: 'idle' }, hasInitializedQuestionCursor: true,
    activeIndex: 0, advanceTimer: null, syncStore: {},
    get myAnswersByIndex() { return Object.fromEntries(client.roomState.myAnswers.map((a) => [a.questionIndex, a])); },
    setTimeout(fn, ms) { assert.equal(ms, 900); return fn; }, clearTimeout() {},
    sendWs(m) { client.requests.push(structuredClone(m)); return true; }, triggerSfx(sound) { client.sounds.push(sound); },
  };
  runInNewContext(stripTypeScriptTypes(source), client);
  return client;
}

// 同时运行页面的连接 effect，控制网络事件和计时器，避免只测到纯合并函数。
const flush = () => new Promise(resolve => setImmediate(resolve));
async function connectedClient(t, app = true) {
  const page = readFileSync('src/client/pages/PkRoom.svelte', 'utf8');
  const client = roomClient(null);
  const timers = new Set();
  const sockets = [];
  const tickets = [];
  Object.assign(client, {
    PK_RESUME_TIMEOUT_MS, pkReconnectDelayMs,
    openPkRoomSocket(code, name, id, _token, ticket) {
      assert.deepEqual([code, name, id], ['ROOM01', '同学', playerId(0)]);
      return new client.WebSocket('wss://test.invalid', ticket ? [PK_WS_PROTOCOL, ticket] : undefined);
    },
    isAppShell: () => app,
    window: new EventTarget(), document: new EventTarget(), untrack: fn => fn(),
    $effect(fn) { t.after(fn()); },
    normalizedCode: 'ROOM01', activeName: '同学', needsNameGate: false, TypeError,
    wsRef: null, reconnectTimer: null, copyTimer: null,
    getPkRoomSession: () => ({ playerId: playerId(0), token: null }),
    async fetchPkRoomMeta(code, connect) {
      assert.equal(code, 'ROOM01');
      assert.equal(connect, true);
      const ticket = app ? String(tickets.length + 1).padStart(64, '0') : undefined;
      tickets.push(ticket);
      return { ticket };
    },
    WebSocket: class extends Socket {
      static OPEN = WebSocket.OPEN;
      constructor(url, protocols) { super(); this.url = url; this.protocols = protocols; sockets.push(this); }
      receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
      end(code = 1006) { this.close(); this.onclose({ code }); }
    },
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  const effect = page.lastIndexOf('$effect(', page.indexOf('const code = normalizedCode;'));
  const source = page.slice(page.indexOf('const TERMINAL_CLOSE_CODES'), page.indexOf('type ConnStatus')) +
    page.slice(page.indexOf('function clearReconnectTimer'), page.indexOf('function resetMatchLocalState')) +
    page.slice(effect, page.indexOf('function submitNameGate'));
  runInNewContext(stripTypeScriptTypes(source), client);
  await flush();
  async function tick(ms) {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.equal(timer.ms, ms);
    timers.delete(timer);
    timer.fn();
    await flush();
  }
  function visible() {
    client.document.visibilityState = 'visible';
    client.document.dispatchEvent(new Event('visibilitychange'));
  }
  return { client, sockets, tickets, timers, tick, visible };
}

test('重连前后的增量相互隔离，新连接换票、整表替换首帧，App 回前台优先补快照', async t => {
  t.mock.method(Date, 'now', () => START + 100);
  const { actor, sockets: [a, b], data } = race(2, true, 5);
  const { client, sockets, tickets, timers, tick, visible } = await connectedClient(t);
  const [first] = sockets;
  assert.deepEqual([...first.protocols], ['eh-pk-v1', tickets[0]]);
  assert.ok(!first.url.includes(tickets[0]));
  await actor.broadcastState(data.get('room'));
  first.receive({ type: 'state', state: { ...snapshot(a), oldField: true } });
  await send(actor, b, answer(0));
  const [missed] = a.drain();
  first.receive({ ...missed, seq: 3 });
  assert.equal(client.awaitingResync, true);
  first.end();
  await tick(500);
  const second = sockets[1];
  assert.notEqual(tickets[1], tickets[0]);
  assert.deepEqual([...second.protocols], ['eh-pk-v1', tickets[1]]);
  assert.equal(client.awaitingResync, false);
  assert.equal(client.roomState.seq, undefined);
  second.receive(missed);
  assert.equal(client.roomState.players.find(p => p.id === b.meta.playerId).answered, 0);
  await send(actor, a, { type: 'resync' });
  const full = snapshot(a);
  second.receive({ type: 'state', state: full });
  assert.deepEqual(structuredClone(client.roomState), full);
  assert.equal(client.awaitingResync, false);
  await send(actor, b, answer(1));
  const [next] = a.drain();
  first.receive(next);
  second.receive(missed);
  assert.equal(client.roomState.seq, 1, '旧连接迟到帧和重复帧都忽略');
  second.receive(next);
  assert.equal(client.roomState.seq, 2);
  visible();
  assert.equal(client.requests.at(-1).type, 'resync');
  assert.equal(client.awaitingResync, true);
  await send(actor, b, answer(2));
  second.receive(a.drain()[0]);
  assert.equal(client.roomState.seq, 2);
  await send(actor, a, { type: 'resync' });
  second.receive({ type: 'state', state: snapshot(a) });
  assert.equal(client.roomState.seq, 3);
  assert.equal(timers.size, 0);
  visible();
  await tick(2_000);
  assert.equal(sockets.length, 3, '旧连接未响应，重新换票入房');
  sockets[2].end();
  visible();
  await flush();
  assert.equal(sockets.length, 4, '回到前台跳过待执行的退避');
  assert.equal(timers.size, 0);
  sockets[3].end(4001);
  visible();
  client.window.dispatchEvent(new Event('online'));
  await flush();
  assert.equal(sockets.length, 4, '终止码后不再自动重连');
});

test('旧服务端无票时不请求子协议，房间指数退避 8 次后保留手动重试', async t => {
  const { client, sockets, timers, tick } = await connectedClient(t, false);
  for (const delay of [500, 1000, 2000, 4000, 8000, 8000, 8000, 8000]) {
    assert.equal(sockets.at(-1).protocols, undefined);
    sockets.at(-1).end();
    await tick(delay);
  }
  sockets.at(-1).end();
  assert.equal(timers.size, 0);
  assert.equal(client.connStatus, 'error');
  assert.match(client.connError, /点击重连/);
});

test('App 断线换票时仍离线，延续退避，online 立即重新取票', async t => {
  const { client, sockets, timers, tick } = await connectedClient(t);
  sockets[0].end();
  const getMeta = client.fetchPkRoomMeta;
  client.fetchPkRoomMeta = async () => { throw new TypeError('offline'); };
  await tick(500);
  await tick(1000);
  client.fetchPkRoomMeta = getMeta;
  client.window.dispatchEvent(new Event('online'));
  await flush();
  assert.equal(sockets.length, 2);
  assert.equal(timers.size, 0);
});

test('竞速漏帧请求一次 resync，补齐后继续，重连快照恢复本人作答', async (t) => {
  t.mock.method(Date, 'now', () => START + 1000);
  const f = race(2, true, 5);
  const [a, b] = f.sockets;
  await f.actor.broadcastState(f.data.get('room'));
  const client = roomClient(snapshot(a));
  b.drain();
  await send(f.actor, b, answer(0));
  a.drain();
  client.submittingQuestion = 0;
  await send(f.actor, a, answer(0));
  await send(f.actor, b, answer(1));
  for (const msg of a.drain()) client.handleIncomingMessage(msg);
  assert.equal(client.roomState.seq, 0);
  assert.deepEqual(client.requests, [{ type: 'resync' }]);
  b.drain();
  const writes = f.io.puts;
  await send(f.wake(), a, client.requests[0]);
  assert.equal(f.io.puts, writes);
  assert.equal(b.frames.length, 0);
  const restored = snapshot(a);
  client.handleIncomingMessage({ type: 'state', state: restored });
  assert.equal(client.roomState.seq, 3);
  assert.equal(client.roomState.myAnswers.length, 1);
  assert.equal(client.submittingQuestion, null);
  assert.equal(client.sounds.length, 1, '补回丢失的个人回执');
  assert.equal(client.lastResult.questionIndex, 0);
  client.advanceTimer();
  assert.equal(client.activeIndex, 1);
  client.submittingQuestion = 1;
  await send(f.wake(), a, answer(1));
  const [ack] = a.drain();
  client.handleIncomingMessage(ack);
  client.handleIncomingMessage(ack);
  assert.equal(client.roomState.seq, 4);
  assert.equal(client.sounds.length, 2, '重复帧不重播音效');
  assert.equal(client.roomState.myAnswers.length, 2);
  const first = await connect(f, a.meta.playerId);
  const [session, rejoined] = first.drain();
  assert.equal(session.type, 'session');
  assert.deepEqual(rejoined.state, client.roomState);
  const second = await connect(f, a.meta.playerId, 'delta', session.token);
  assert.deepEqual(snapshot(second), client.roomState);
  const legacy = await connect(f, a.meta.playerId, '', session.token);
  assert.equal(snapshot(legacy).seq, undefined);
  await send(f.wake(), b, answer(2));
  assert.equal(snapshot(legacy).myAnswers.length, 2);
});

test('竞速新旧协议都只为本人回执反馈一次，终局保留答题音、胜利音和原始键复盘', async (t) => {
  t.mock.method(Date, 'now', () => START + 100);
  for (const delta of [false, true]) {
    const f = race(2, delta, 1);
    const [a, b] = f.sockets;
    await f.actor.broadcastState(f.data.get('room'));
    const left = roomClient(snapshot(a)), right = roomClient(snapshot(b));
    const key = (client, text) => client.roomState.questions[0].options.find((o) => o.text[0] === text).key;
    left.submittingQuestion = right.submittingQuestion = 0;
    await send(f.actor, b, answer(0, key(right, '乙')));
    a.drain().forEach(left.handleIncomingMessage);
    b.drain().forEach(right.handleIncomingMessage);
    assert.deepEqual(right.sounds, ['wrong']);
    assert.deepEqual(left.sounds, []);
    assert.equal(left.submittingQuestion, 0, '对方作答不能解锁本人的在途提交');
    await send(f.actor, a, answer(0, key(left, '甲')));
    const end = a.drain();
    assert.deepEqual(end.map((m) => m.type), ['result', 'state']);
    end.forEach(left.handleIncomingMessage);
    b.drain().forEach(right.handleIncomingMessage);
    left.handleIncomingMessage(end[1]);
    assert.deepEqual(left.sounds, ['hit', 'win']);
    assert.deepEqual(right.sounds, ['wrong']);
    assert.deepEqual(left.roomState.myAnswers[0].choice, ['A']);
    assert.deepEqual(right.roomState.myAnswers[0].choice, ['B']);
    assert.equal(left.roomState.reviewQuestions[0].correctAnswer, 'A');
    assert.equal(left.requests.length + right.requests.length, 0);
  }
});

test('漏掉本人增量后直接结算，先补反馈再播胜利，重连不回放', async (t) => {
  t.mock.method(Date, 'now', () => START + 100);
  const f = race(2, true, 1);
  const [a, b] = f.sockets;
  await f.actor.broadcastState(f.data.get('room'));
  const left = roomClient(snapshot(a));
  const right = snapshot(b);
  left.submittingQuestion = 0;
  await send(f.actor, a, answer(0, left.roomState.questions[0].options.find((o) => o.text[0] === '甲').key));
  const [lost] = a.drain();
  assert.equal(lost.type, 'race_delta');
  await send(f.actor, b, answer(0, right.questions[0].options.find((o) => o.text[0] === '乙').key));
  const [end] = a.drain();
  left.handleIncomingMessage(end);
  assert.deepEqual(left.sounds, ['hit', 'win']);
  assert.equal(left.submittingQuestion, null);
  const reopened = roomClient(null);
  reopened.handleIncomingMessage(end);
  assert.deepEqual(reopened.sounds, []);
});

test('离线宽限不被答题推迟，到期结算后重赛从全量和序号 0 开始', async (t) => {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const f = race(3, true, 1);
  const [host, a, b] = f.sockets;
  await f.actor.webSocketClose(host, 1006, '');
  assert.equal(f.alarmAt(), START + 120000);
  const scheduled = f.io.alarms;
  for (const s of [a, b]) {
    now += 100;
    await send(f.wake(), s, answer(0));
  }
  assert.equal(f.io.alarms, scheduled);
  assert.equal(f.alarmAt(), START + 120000);
  now = f.alarmAt();
  await f.wake().alarm();
  assert.equal(f.alarmAt(), START + 86400000);
  for (const s of [a, b]) {
    const frames = s.drain();
    assert.deepEqual(frames.map((m) => m.type), ['state', 'race_delta', 'race_delta', 'state']);
    assert.equal(frames.at(-1).state.status, 'finished');
    assert.equal(frames.at(-1).state.myAnswers.length, 1);
  }
  await send(f.wake(), a, { type: 'rematch_request' });
  await send(f.wake(), b, { type: 'rematch_accept' });
  for (const s of [a, b]) {
    const [invite, restart] = s.drain();
    assert.equal(invite.state.rematchRequestedBy, a.meta.playerId);
    assert.equal(restart.state.seq, 0);
    assert.equal(restart.state.startedAt, now);
    assert.deepEqual(restart.state.myAnswers, []);
  }
  await send(f.wake(), a, answer(0));
  assert.equal(b.drain()[0].seq, 1);
  await send(f.wake(), a, { type: 'finish' });
  assert.equal(snapshot(b).status, 'finished');
});

test('带 cap=delta 的双人决斗沿用 answer_ack，揭晓前本人和对手均看不到判分', async (t) => {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const f = race(2, true, 5);
  const [a, b] = f.sockets;
  Object.assign(f.data.get('room'), { mode: 'duel', status: 'lobby', startedAt: null });
  await send(f.actor, a, { type: 'start' });
  for (const s of [a, b]) assert.equal(snapshot(s).status, 'countdown');
  now = f.alarmAt();
  await f.wake().alarm();
  for (const s of [a, b]) assert.equal(snapshot(s).status, 'round');
  await send(f.wake(), a, answer(0));
  const [ack, personal] = a.drain();
  assert.deepEqual(ack, { type: 'answer_ack', questionIndex: 0 });
  for (const state of [personal.state, snapshot(b)]) {
    assert.equal(state.seq, undefined);
    assert.equal(state.duel.lastResult, null);
    assert.deepEqual(state.myAnswers, []);
    assert.equal(state.duel.players[0].answeredThisRound, true);
  }
  await send(f.wake(), b, answer(0));
  assert.equal(snapshot(a).status, 'reveal');
  assert.deepEqual(b.drain().map((m) => m.type), ['answer_ack', 'state']);
});

test('大厅混跑，首包、隐身、申请撤回、切房、同一玩家换连接、离开后唤醒', async (t) => {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(PkLobby);
  const old = await connect(f, 'legacy', '');
  assert.equal(old.drain()[0].seq, undefined);
  const watcher = await connect(f, 'viewer');
  const [initial] = watcher.drain();
  assert.equal(initial.type, 'lobby_state');
  assert.equal(initial.youId, 'viewer');
  assert.deepEqual(initial.entries.map((e) => e.playerId), ['legacy']);
  let { entries, seq } = initial;
  const verify = (op) => {
    const [d, ...others] = watcher.drain();
    assert.deepEqual(others, []);
    assert.equal(d.type, 'lobby_delta');
    assert.equal(d.seq, ++seq);
    assert.equal(d.op, op);
    assert.doesNotMatch(JSON.stringify(d), /ROOM0|roomCode|pending|requestId/);
    entries = mergeLobbyDelta(entries, d);
    assert.deepEqual(mergeLobbyDelta(entries, d), entries);
    const [legacy, ...extra] = old.drain();
    assert.deepEqual(extra, []);
    assert.equal(legacy.type, 'lobby_state');
    assert.equal(legacy.youId, 'legacy');
    assert.deepEqual(legacy.entries, entries);
  };
  await send(f.wake(), watcher, idle);
  verify('join');
  const host = await connect(f, 'host');
  const firstState = host.drain()[0];
  assert.deepEqual(firstState.entries, entries);
  const { lobbyToken } = firstState;
  assert.ok(lobbyToken);
  await send(f.wake(), host, { ...idle, hidden: true });
  assert.equal(watcher.frames.length, 0, '隐身者没有短暂上线');
  await send(f.wake(), host, waiting);
  verify('join');
  assert.equal(entries[0].room.waitingSince, START);
  now += 1000;
  await send(f.wake(), host, { ...waiting, name: '  同学  ' });
  assert.equal(watcher.frames.length, 0);
  await send(f.wake(), host, { ...waiting, name: '新名字' });
  verify('update');
  assert.equal(entries[0].room.waitingSince, START);
  await send(f.wake(), host, { ...waiting, hidden: true });
  verify('leave');
  assert.ok(!entries.some((e) => e.playerId === 'host'));
  await send(f.wake(), host, waiting);
  verify('join');
  host.drain();
  const applicant = await connect(f, 'guest');
  applicant.drain();
  await send(f.wake(), applicant, idle);
  verify('join');
  const request = { type: 'join_request', targetId: 'host' };
  const cancel = { type: 'join_cancel', targetId: 'host' };
  await send(f.wake(), applicant, request);
  const req = host.drain().at(-1);
  assert.equal(req.type, 'join_request');
  await send(f.wake(), applicant, cancel);
  assert.equal(host.drain()[0].requestId, req.requestId);
  assert.equal(applicant.drain().at(-1).type, 'join_cancelled');
  now += 5000;
  await send(f.wake(), applicant, request);
  await send(f.wake(), host, { ...waiting, roomCode: 'ROOM02' });
  verify('update');
  assert.equal(applicant.drain()[0].type, 'join_cancelled');
  const replacement = await connect(f, 'host', 'delta', '', lobbyToken);
  verify('leave');
  assert.deepEqual(replacement.drain()[0].entries, entries);
  await send(f.wake(), replacement, waiting);
  verify('join');
  now += 5000;
  await send(f.wake(), applicant, request);
  const pending = replacement.drain().at(-1);
  await f.wake().webSocketClose(host, 4001, '');
  assert.equal(watcher.frames.length, 0, '旧连接迟到关闭不删除新席位');
  await send(f.wake(), replacement, { type: 'join_response', requestId: pending.requestId, toId: 'guest', approved: true });
  const approval = applicant.drain().at(-1);
  assert.equal(approval.type, 'join_approved');
  assert.equal(approval.roomCode, waiting.roomCode);
  await f.wake().webSocketClose(replacement, 1000, '');
  verify('leave');
  await send(f.wake(), applicant, { ...idle, status: 'playing' });
  verify('update');
  assert.equal(entries.at(-1).playerId, 'guest');
  await f.wake().webSocketError(applicant);
  verify('leave');
  await f.wake().webSocketClose(applicant, 1006, '');
  await f.wake().webSocketClose(host, 4001, '');
  assert.equal(watcher.frames.length, 0, '错误后的 close 及已被顶替的旧连接不能再次产生 leave');
  await send(f.wake(), watcher, { type: 'resync' });
  assert.deepEqual(watcher.drain(), [{ type: 'lobby_state', entries, youId: 'viewer', seq }]);
  assert.equal(old.frames.length, 0);
  // 四个首次认领各持久化一次。换连接、心跳和公开状态变化都不应再落盘。
  assert.equal(f.io.puts, 4);
  assert.deepEqual([...f.data.keys()].sort(), ['lobbytok:guest', 'lobbytok:host', 'lobbytok:legacy', 'lobbytok:viewer']);
  assert.notEqual(f.data.get('lobbytok:host'), lobbyToken);
});

test('大厅持有最新序号的连接正在关闭时被隐身连接替代，公开席位只收回一次', async () => {
  const f = fixture(PkLobby);
  const watcher = await connect(f, 'viewer');
  const old = await connect(f, 'host');
  const { lobbyToken } = old.drain()[0];
  assert.ok(lobbyToken);
  await send(f.wake(), old, waiting);
  const { seq } = watcher.drain().at(-1);
  old.readyState = WebSocket.CLOSING;
  await send(f.wake(), watcher, idle);
  assert.equal(watcher.drain()[0].seq, seq + 1);
  const replacement = await connect(f, 'host', 'delta', '', lobbyToken);
  await send(f.wake(), replacement, { ...idle, hidden: true });
  await f.wake().webSocketClose(old, 1000, '');
  assert.deepEqual(watcher.drain(), [{ type: 'lobby_delta', op: 'leave', playerId: 'host', seq: seq + 2 }]);
  assert.deepEqual(replacement.drain()[0].entries.map((e) => e.playerId), ['viewer']);
});

test('真实 Svelte 大厅 store 合并、漏帧补发与重新连接，全量旧协议仍可用', async (t) => {
  const { createServer } = await import('vite');
  const { svelte } = await import('@sveltejs/vite-plugin-svelte');
  const server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-pk',
    configFile: false, logLevel: 'error', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    plugins: [svelte({ compilerOptions: { generate: 'client' } })],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['browser', 'module', 'import', 'default'] } },
  });
  t.after(() => server.close());
  const { pkLobbyStore: store } = await server.ssrLoadModule('/src/client/lib/pk-lobby.svelte.ts');
  const original = globalThis.WebSocket;
  let browser;
  globalThis.WebSocket = class extends Socket {
    static OPEN = original.OPEN;
    static CLOSED = original.CLOSED;
    constructor(url) { super(); this.url = new URL(url); browser = this; }
  };
  globalThis.window = { location: { protocol: 'https:', host: 'example.test' } };
  t.after(() => {
    store.disconnect();
    globalThis.WebSocket = original;
    delete globalThis.window;
    delete globalThis.document;
  });
  assert.equal(openPkRoomSocket('ROOM01', '同学', 'viewer').url.searchParams.get('cap'), 'delta');
  store.connect('同学');
  assert.equal(browser.url.searchParams.get('cap'), 'delta');
  assert.equal(browser.url.href, 'wss://example.test/api/pk/lobby/ws?playerId=' +
    browser.url.searchParams.get('playerId') + '&name=%E5%90%8C%E5%AD%A6&cap=delta');
  const f = fixture(PkLobby);
  const peer = await connect(f, 'peer');
  await send(f.actor, peer, idle);
  const self = await connect(f, browser.url.searchParams.get('playerId'));
  const receive = (msg) => browser.onmessage({ data: JSON.stringify(msg) });
  browser.onopen();
  await send(f.actor, self, browser.drain()[0]);
  self.drain().forEach(receive);
  assert.equal(store.youId, self.meta.playerId);
  assert.equal(store.entries.length, 2);
  await send(f.wake(), peer, waiting);
  const [update] = self.drain();
  receive(update);
  receive(update);
  assert.deepEqual(browser.drain(), [], '重复帧不触发 resync');
  assert.equal(store.entries[0].playerId, 'peer');
  assert.equal(store.entries[0].status, 'waiting');
  await send(f.wake(), peer, { ...idle, hidden: true });
  self.drain(); // 故意漏掉 leave
  await send(f.wake(), peer, { ...idle, name: '重现' });
  await send(f.wake(), peer, { ...idle, name: '最新' });
  self.drain().forEach(receive);
  assert.equal(store.entries[0].status, 'waiting');
  const requests = browser.drain();
  assert.deepEqual(requests, [{ type: 'resync' }]);
  peer.drain();
  await send(f.wake(), self, requests[0]);
  assert.equal(peer.frames.length, 0);
  self.drain().forEach(receive);
  assert.equal(store.entries.find((e) => e.playerId === 'peer').name, '最新');
  await f.wake().webSocketClose(peer, 1000, '');
  self.drain().forEach(receive);
  assert.deepEqual(store.entries.map((e) => e.playerId), [store.youId]);
  store.disconnect();
  store.connect();
  receive({ type: 'lobby_state', entries: [], youId: 'old-server' });
  assert.equal(store.entries.length, 0);
  assert.equal(store.youId, 'old-server');

  // 大厅在等待重连时收到房间的开赛快照，下一次 presence 不能带旧房间码。
  store.setPresence(waiting);
  browser.onclose({ code: 1006 });
  assert.equal(store.connStatus, 'closed');
  const room = roomClient(null);
  room.pkLobbyStore = store;
  const game = race(2, true, 5);
  await game.actor.broadcastState(game.data.get('room'));
  const start = game.sockets[0].drain()[0];
  room.handleIncomingMessage(start);
  store.connect();
  browser.onopen();
  assert.deepEqual(browser.drain(), [{ ...idle, status: 'playing', room: null }]);
  store.disconnect();
  const previousBrowser = browser;
  const direct = roomClient(null);
  direct.pkLobbyStore = store;
  direct.handleIncomingMessage(start);
  assert.equal(store.connStatus, 'idle');
  assert.equal(store.myStatus, 'idle');
  assert.equal(browser, previousBrowser);

  window.__TAURI_INTERNALS__ = {};
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const resume = () => document.dispatchEvent(new Event('visibilitychange'));
  store.connect();
  assert.equal(browser.url.origin, 'wss://exam.zhoushoutong.us.ci');
  browser.onopen();
  browser.drain();
  resume();
  assert.deepEqual(browser.drain(), [{ type: 'resync' }]);
  receive({ type: 'lobby_state', entries: [], youId: 'resumed', seq: 8 });
  assert.equal(store.youId, 'resumed');
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms) => ({ fn, ms }));
  for (const delay of [500, 1000, 2000, 4000, 8000]) {
    browser.onclose({ code: 1006 });
    const { result } = timer.mock.calls.at(-1);
    assert.equal(result.ms, delay);
    result.fn();
  }
  browser.onclose({ code: 1006 });
  assert.equal(timer.mock.callCount(), 5);
  store.connect();
  browser.onopen();
  const replaced = browser;
  browser.onclose({ code: 4001 });
  resume();
  assert.equal(browser, replaced);
  assert.equal(timer.mock.callCount(), 5, '被新窗口顶掉后不再重连');
  store.connect();
  browser.onopen();
  const frozen = browser;
  resume();
  const timeout = timer.mock.calls.at(-1).result;
  assert.equal(timeout.ms, 2000);
  timeout.fn();
  assert.notEqual(browser, frozen, '假在线连接未能补齐名单时重连');
  assert.equal(frozen.readyState, WebSocket.CLOSED);
  timer.mock.restore();
});
