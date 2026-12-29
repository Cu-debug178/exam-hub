// Node 24 离线跑真实房间消息处理器。时钟、连接、存储和题目数据均为合成夹具。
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

const { PkClockEstimator, samplePkClock } = await import('../src/shared/pk-clock.ts');
const { PkRoom } = await import('../src/worker/pk-room.ts');

const START = 1_800_000_000_000;
function stamps(t0, offset, outbound, inbound, processing = 0) {
  const t1 = t0 + offset + outbound;
  return [t0, t1, t1 + processing, t0 + outbound + processing + inbound];
}

test('对称时延的偏移精确，服务端处理耗时不计入 RTT', () => {
  assert.deepEqual(samplePkClock(...stamps(START, 240, 35, 35, 20)), {
    rttMs: 70, offsetMs: 240, uncertaintyMs: 35,
  });
});

test('非对称时延下偏移误差在 RTT/2 内', () => {
  for (const [outbound, inbound] of [[0, 230], [160, 15], [1, 100], [100, 0]]) {
    const sample = samplePkClock(...stamps(START, -465, outbound, inbound, 150));
    assert.equal(sample.rttMs, outbound + inbound);
    assert.ok(Math.abs(sample.offsetMs - (-465)) <= sample.uncertaintyMs);
  }
});

test('拒绝非有限、倒序服务端、负 RTT 或超时样本', () => {
  const valid = stamps(START, 240, 35, 35, 20);
  for (let i = 0; i < 4; i++) {
    for (const invalid of [NaN, Infinity, -Infinity]) {
      const times = valid.slice();
      times[i] = invalid;
      assert.equal(samplePkClock(...times), null);
    }
  }
  assert.equal(samplePkClock(START, START + 5, START + 4, START + 10), null);
  assert.equal(samplePkClock(START, START + 5, START + 25, START + 10), null);
  assert.equal(samplePkClock(...stamps(START, 0, 10_001, 0)), null);
  const clock = new PkClockEstimator();
  assert.equal(clock.addSample(...stamps(START, 0, 10_001, 0)), false);
  assert.equal(clock.hasSync, false);
});

test('低 RTT 样本抑制排队离群值，窗口有数量和时效上限', () => {
  const clock = new PkClockEstimator();
  for (let i = 0; i < 25; i++) {
    const [outbound, inbound] = i % 2 ? [35, 34] : [1250, 30];
    assert.equal(clock.addSample(...stamps(START + i * 2000, 230, outbound, inbound)), true);
  }
  assert.equal(clock.sampleCount, 12);
  assert.equal(clock.rttMs, 69);
  assert.equal(clock.uncertaintyMs, 34.5);
  assert.ok(Math.abs(clock.offsetMs - 230) <= 1);

  clock.addSample(...stamps(START + 100_000, 610, 50, 50));
  assert.equal(clock.sampleCount, 1);
  assert.equal(clock.offsetMs, 610);
});

test('正负偏移修正都限速，预测时钟不会倒退或跳步', () => {
  const clock = new PkClockEstimator();
  clock.seed(START + 50, START);
  assert.equal(clock.serverNow(START), START + 50);
  clock.addSample(...stamps(START, 1050, 50, 50));
  assert.equal(clock.serverNow(START + 100), START + 150);
  const ahead = clock.serverNow(START + 200);
  assert.equal(ahead, START + 275, '向前校正也只改变走速');
  assert.equal(clock.serverNow(START + 190), ahead, '旧时间输入不导致倒退');

  clock.addSample(...stamps(START + 200, -1000, 10, 10));
  const prev = clock.serverNow(START + 220);
  assert.equal(clock.offsetMs, -1000);
  assert.equal(clock.serverNow(START + 220), prev, '收到样本时没有瞬间跳变');
  assert.equal(clock.serverNow(START + 320) - prev, 75);
  assert.equal(clock.serverNow(START + 10_000), START + 9000);
});

test('广播只作一次兜底，不覆盖真实样本，换房可重置', () => {
  const clock = new PkClockEstimator();
  clock.seed(START + 40, START + 100);
  clock.seed(START + 500, START + 200);
  assert.equal(clock.hasSync, false);
  assert.equal(clock.serverNow(START + 200), START + 140);
  clock.addSample(...stamps(START + 300, 40, 10, 10));
  clock.seed(START + 10, START + 400);
  assert.equal(clock.hasSync, true);
  assert.equal(clock.offsetMs, 40);
  assert.equal(clock.serverNow(START + 1000), START + 1040);
  clock.reset();
  assert.equal(clock.hasSync, false);
  assert.equal(clock.rttMs, null);
  assert.equal(clock.uncertaintyMs, null);
  assert.equal(clock.serverNow(START), START);
});

const playerId = 'player1';
function fixture() {
  const room = { roomCode: 'ROOM01', hostId: playerId, bankId: 'synthetic', bankTitle: '测试',
    mode: 'duel', status: 'lobby', createdAt: START, startedAt: null, finishedAt: null,
    players: [{ id: playerId, name: '测试', score: 0, answered: 0, correct: 0, totalTimeMs: 0, hp: 0, streak: 0 }],
    questions: [], rematchRequestedBy: null, duel: null };
  const io = { reads: 0, writes: 0, lookups: 0 };
  const socket = (id = playerId) => ({
    readyState: WebSocket.OPEN,
    frames: [],
    deserializeAttachment: () => ({ playerId: id }),
    send(raw) { this.frames.push(JSON.parse(raw)); },
  });
  const sockets = [socket(), socket('player2')];
  const ctx = {
    getWebSockets: () => { io.lookups++; return sockets; },
    storage: new Proxy({}, { get(_target, method) {
      return (key) => {
        if (method === 'get' || method === 'list' || method === 'getAlarm') {
          io.reads++;
          if (key === 'room') return structuredClone(room);
        } else io.writes++;
      };
    } }),
  };
  const actor = Object.assign(new PkRoom(), { ctx });
  const send = (message, ws = sockets[0]) => actor.webSocketMessage(ws,
    typeof message === 'string' ? message : JSON.stringify(message));
  return { io, sockets, socket, send };
}

test('pong 只回原连接，保留时间戳和回显字段，零存储读写', async (t) => {
  let now = START;
  t.mock.method(Date, 'now', () => now++);
  const { send, sockets: [self, peer], io } = fixture();
  const ping = { type: 'clock_ping', id: 42, t0: START - 33 };
  await send(ping);
  assert.deepEqual(self.frames, [{ ...ping, type: 'clock_pong', t1: START, t2: START + 1 }]);
  assert.deepEqual(peer.frames, []);
  assert.deepEqual(io, { reads: 0, writes: 0, lookups: 0 });
});

test('非法 ping 不回 pong 或 error，不消耗限频额度', async (t) => {
  t.mock.method(Date, 'now', () => START);
  const { send, sockets: [self], socket, io } = fixture();
  for (const id of [-1, 0.5, '2', null, undefined]) {
    await send({ type: 'clock_ping', id, t0: START });
  }
  for (const t0 of [undefined, null, '0']) await send({ type: 'clock_ping', id: 0, t0 });
  await send('{"type":"clock_ping","id":0,"t0":1e1000}');
  const unauthenticated = socket(null);
  await send({ type: 'clock_ping', id: 0, t0: START }, unauthenticated);
  assert.deepEqual(unauthenticated.frames, []);
  assert.deepEqual(self.frames, []);
  await send({ type: 'clock_ping', id: 0, t0: START });
  assert.deepEqual(self.frames.map(({ type }) => type), ['clock_pong']);
  assert.deepEqual(io, { reads: 0, writes: 0, lookups: 0 });
});

test('探针按连接限频，未到 100ms 时静默丢弃', async (t) => {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const { send, sockets: [self, peer], io } = fixture();
  const ping = (id) => ({ type: 'clock_ping', id, t0: START });
  await send(ping(0));
  await send(ping(1), peer);
  now += 99;
  await send(ping(2));
  now++;
  await send(ping(3));
  assert.deepEqual(self.frames.map(({ id }) => id), [0, 3]);
  assert.deepEqual(peer.frames.map(({ id }) => id), [1]);
  assert.deepEqual(io, { reads: 0, writes: 0, lookups: 0 });
});

test('大厅 state 已声明能力，决斗无需等到开赛才测量', async (t) => {
  t.mock.method(Date, 'now', () => START);
  const { send, sockets: [self, peer], io } = fixture();
  await send({ type: 'resync' });
  assert.equal(self.frames[0]?.type, 'state');
  assert.equal(self.frames[0].state.status, 'lobby');
  assert.equal(self.frames[0].state.clockSync, true);
  assert.deepEqual(peer.frames, []);
  assert.ok(io.reads > 0, '夹具能观察到正常 state 路径的存储读取');
});

const page = readFileSync(new URL('../src/client/pages/PkRoom.svelte', import.meta.url), 'utf8');
const pageSlice = (from, to) => page.slice(page.indexOf(from), page.indexOf(to, page.indexOf(from)));
const runPageCode = (source, context) => runInNewContext(stripTypeScriptTypes(source), context);

test('大厅从能力协商开始突发探测，使用单调耗时，清理旧连接未完成的探针', () => {
  let monoMs = 0;
  const timers = new Map();
  const pendingClockPings = new Map();
  const clock = new PkClockEstimator();
  const client = {
    $effect(fn) { client.sync = fn; },
    wsRef: null, clockSyncSocket: null, pendingClockPings, clock, clockPingId: 0, duelState: null,
    performance: { timeOrigin: START, now: () => monoMs }, WebSocket,
    setTimeout(fn, ms) { const id = Symbol(); timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  runPageCode(pageSlice('const CLOCK_BURST_COUNT', 'let normalizedCode') +
    pageSlice('function handleClockPong', 'function findFirstUnansweredIndex') +
    pageSlice('// 先等当前连接首个支持校时的快照', '// 只在计时阶段刷新展示'), client);

  const frames = [];
  const socket = () => ({ readyState: WebSocket.OPEN, send: (raw) => frames.push(JSON.parse(raw)) });
  const advance = (expected) => {
    assert.equal(timers.size, 1);
    const [id, { fn, ms }] = timers.entries().next().value;
    timers.delete(id);
    assert.equal(ms, expected);
    monoMs += ms;
    fn();
  };
  client.wsRef = socket();
  assert.equal(client.sync(), undefined, '旧服务端无能力标志时不发送探针');
  assert.deepEqual(frames, []);

  client.clockSyncSocket = client.wsRef;
  const cleanup = client.sync();
  const [ping] = frames;
  assert.deepEqual(ping, { type: 'clock_ping', id: 0, t0: START });
  const pong = { type: 'clock_pong', id: 0, t0: START, t1: START + 270, t2: START + 275 };
  monoMs = 45;
  client.handleClockPong({ ...pong, id: 999 });
  client.handleClockPong({ ...pong, t0: START - 1 });
  assert.equal(clock.hasSync, false);
  client.handleClockPong(pong);
  client.handleClockPong(pong);
  assert.equal(clock.sampleCount, 1);
  assert.equal(clock.offsetMs, 250);

  for (let i = 0; i < 4; i++) advance(200);
  assert.equal(frames.length, 5);
  const lastBurst = frames.at(-1);
  advance(10_000);
  monoMs++;
  client.handleClockPong({ ...pong, id: lastBurst.id, t0: lastBurst.t0 });
  assert.equal(clock.sampleCount, 1);
  assert.equal(frames.length, 6);
  cleanup();
  assert.equal(timers.size, 0);
  assert.equal(pendingClockPings.size, 0);

  client.wsRef = socket();
  client.clockSyncSocket = null;
  assert.equal(client.sync(), undefined, '重连后须重新看到能力标志');
  client.clockSyncSocket = client.wsRef;
  const cleanupAgain = client.sync();
  assert.equal(frames.length, 7);
  advance(200);
  cleanupAgain();
});

test('归零立即守卫全部决斗作答路径，只由服务端快照解锁或揭晓', () => {
  let monoMs = 0;
  const messages = [];
  const clock = new PkClockEstimator();
  const client = {
    clock, performance: { timeOrigin: START, now: () => monoMs },
    roomState: null, duelNowMs: 0, submittingQuestion: null, advanceTimer: null,
    localDisplayChoices: {}, multiDraft: { 0: ['A'] }, isDuel: true,
    get duelState() { return client.roomState?.duel ?? null; },
    get duelQuestion() { return client.duelState?.currentQuestion ?? null; },
    get duelAnswerLocked() {
      return client.roomState?.status !== 'round' || !client.duelQuestion ||
        client.submittingQuestion !== null || client.duelNowMs >= client.duelState.phaseEndsAt;
    },
    pkLobbyStore: { connStatus: 'idle' }, normKey: value => value,
    unlockPkSfx() {}, triggerSfx() {},
    sendWs(msg) { messages.push(structuredClone(msg)); return true; },
  };
  runPageCode(pageSlice('function localClockNow', 'function findFirstUnansweredIndex') +
    pageSlice('function findFirstUnansweredIndex', '// 同一房间重连时保留走时') +
    pageSlice('function submitChoices', 'function jumpToQuestion'), client);

  const state = (status, endsAt) => ({ mode: 'duel', status, startedAt: START, youId: playerId, myAnswers: [],
    duel: { roundIndex: 0, phaseEndsAt: endsAt, serverNow: START, players: [],
      currentQuestion: { index: 0 }, lastResult: null } });
  const receive = next => client.handleIncomingMessage({ type: 'state', state: next });
  receive(state('round', START + 5000));
  monoMs = 5000;
  assert.equal(client.duelAnswerLocked, false, '界面上一次刷新时仍未到期');
  client.handleDuelToggleMulti('C');
  client.handleDuelSubmitMulti();
  client.handleDuelSelectSingleOrJudge('B');
  assert.equal(client.submitChoices(0, ['B']), false);
  assert.deepEqual(client.multiDraft, { 0: ['A'] });
  assert.deepEqual(messages, []);
  assert.equal(client.duelAnswerLocked, true);
  assert.equal(client.roomState.status, 'round');
  assert.equal(client.duelState.lastResult, null);

  receive(state('round', START + 5100));
  assert.equal(client.duelAnswerLocked, false);
  client.handleDuelSubmitMulti();
  assert.deepEqual(messages, [{ type: 'answer', questionIndex: 0, choice: ['A'] }]);
  receive(state('reveal', START + 5200));
  assert.equal(client.duelAnswerLocked, true);
  assert.equal(client.roomState.status, 'reveal');
});
