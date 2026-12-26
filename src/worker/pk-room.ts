import { DurableObject } from 'cloudflare:workers';
import type {
  AnswerFormats,
  PkAnswerKey,
  PkAnswerRecord,
  PkClientMessage,
  PkDuelPlayerState,
  PkDuelState,
  PkMode,
  PkPlayer,
  PkPublicQuestion,
  PkQuestionType,
  PkReviewQuestion,
  PkRoomMetaResponse,
  PkRoomStatePayload,
  PkRoundPlayerResult,
  PkRoundResult,
  PkServerMessage,
  PkStatus,
} from '../shared/types';
import type { WorkerBindings } from './types';
import { listSubjectKeys, resolveSubjectActivations, type SubjectKeyRecord } from './lib/subject-keys';
import { resolveRawBankForAdmin } from './lib/bank-store';
import { randomHex } from './lib/crypto';
import { sha256, withKeyStore } from './lib/key-store';
import { nicknameBlockError, sanitizeNickname } from '../shared/nickname';

export interface PkStoredQuestion {
  index: number;
  id: string;
  type: PkQuestionType;
  topic: string;
  stem: string;
  options: { key: string; text: string }[];
  correctAnswer: string | string[];
  answerFormats: AnswerFormats;
}

/**
 * 决斗内部状态。比公开的 PkDuelState 多两项：
 * - roundStartedAt：用时以服务端开题时刻为准，客户端时钟不可信；
 * - decided：winnerId=null 既可能是「未定」也可能是「平局」，必须单独标记。
 */
interface PkStoredDuel {
  roundIndex: number;
  phaseEndsAt: number;
  roundStartedAt: number;
  limitMs: number;
  maxHp: number;
  players: PkDuelPlayerState[];
  lastResult: PkRoundResult | null;
  winnerId: string | null;
  ko: boolean;
  decided: boolean;
}

interface PkStoredRoom {
  roomCode: string;
  hostId: string;
  bankId: string;
  subjectId: string;
  bankTitle: string;
  mode: PkMode;
  status: PkStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  players: PkPlayer[];
  questions: PkStoredQuestion[];
  duel: PkStoredDuel | null;
  /** 只标记本局已获取答案的席位，保留局内计分，不进入公开玩家对象。 */
  assistedPlayers?: string[];
  rematchRequestedBy: string | null;
}

export interface PkInitPayload {
  roomCode: string;
  bankId: string;
  subjectId: string;
  bankTitle: string;
  hostId: string;
  hostName: string;
  questions: PkStoredQuestion[];
  mode: PkMode;
  /** 房主 sessionToken 的 sha256；明文只在建房响应里回给房主 */
  hostTokenHash: string;
}

interface RoomPass {
  subjectId: string;
  epoch: number;
  activationId?: number;
}

interface WsAttachment {
  playerId: string;
  pass?: RoomPass;
}

/** 每个玩家看到的题面：洗牌后的选项 + 双向 key 映射 */
interface OptionView {
  options: { key: string; text: string }[];
  toOriginal: Map<string, string>;
  toDisplay: Map<string, string>;
}

const ROOM_STORAGE_KEY = 'room';
const ANSWERS_KEY_PREFIX = 'ans:';
const TOKEN_KEY_PREFIX = 'tok:';
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PLAYERS = 12;
const SPEED_BONUS_WINDOW_MS = 20_000;
const MAX_SPEED_BONUS = 50;
const BASE_CORRECT_SCORE = 100;

const DUEL_COUNTDOWN_MS = 3200;
const DUEL_REVEAL_MS = 2200;
const DUEL_ROUND_LIMIT_MS: Record<PkQuestionType, number> = {
  judge: 12_000,
  single: 20_000,
  multi: 30_000,
};
const DUEL_COMBO_STREAK = 3;
const DUEL_COMBO_MULTIPLIER = 1.2;
const DUEL_FORFEIT_MISSED_ROUNDS = 2;
/** 网络往返让「截止前一瞬」的提交晚到几百毫秒；宽限内仍收，用时按时限封顶 */
const DUEL_SUBMIT_GRACE_MS = 300;
/** alarm 偶有提前几十毫秒触发；容差内视为到点，避免空转一次再排程 */
const ALARM_EARLY_TOLERANCE_MS = 50;
const OPTION_LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/**
 * 「以上都对 / 上述均错」这类选项的语义依赖位置，洗牌会让题目变错；
 * 题目只要含这类选项就整题不洗，宁可少一点防抄也不能出错题。
 */
const POSITION_DEPENDENT_OPTION_RE = /以上|上述|前述|前面|均(?:正确|错误|不正确|对|不对)|都(?:正确|错误|不正确|对|不对)|全部(?:正确|错误)|all of the above|none of the above/i;

/** 终端关闭码：客户端收到后停止自动重连，避免无限重试 */
export const PK_WS_CLOSE_REPLACED = 4001;
export const PK_WS_CLOSE_NOT_FOUND = 4004;
export const PK_WS_CLOSE_LOCKED = 4009;

function normalizeKey(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizeChoiceList(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const norm = normalizeKey(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function evaluateAnswer(question: PkStoredQuestion, choice: string[]): boolean {
  if (choice.length === 0) return false;

  if (question.type === 'multi') {
    const expected = normalizeChoiceList(question.correctAnswer);
    if (expected.length === 0 || choice.length !== expected.length) return false;
    const expectedSet = new Set(expected);
    return choice.every((k) => expectedSet.has(k));
  }

  // single & judge: compare single normalized key
  const expectedKey = Array.isArray(question.correctAnswer)
    ? normalizeKey(String(question.correctAnswer[0] ?? ''))
    : normalizeKey(String(question.correctAnswer ?? ''));
  return Boolean(expectedKey) && choice.length === 1 && choice[0] === expectedKey;
}

/** FNV-1a → mulberry32：同一 (玩家, 题) 永远同一顺序，刷新/重连题面不跳。 */
function seededPermutation(seed: string, n: number): number[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/**
 * 选项按 (playerId + questionId) 洗牌并重标 A/B/C…，两人同题字母不同，抄字母无效。
 * judge 不洗（对/错两项洗了只会添乱）；位置相关选项整题不洗（见上方正则）。
 */
function buildOptionView(q: PkStoredQuestion, playerId: string): OptionView {
  const identity = (): OptionView => {
    const toOriginal = new Map<string, string>();
    for (const o of q.options) toOriginal.set(normalizeKey(o.key), normalizeKey(o.key));
    return { options: q.options, toOriginal, toDisplay: new Map(toOriginal) };
  };
  if (
    q.type === 'judge' ||
    q.options.length > OPTION_LABELS.length ||
    q.options.some((o) => POSITION_DEPENDENT_OPTION_RE.test(o.text))
  ) {
    return identity();
  }
  const order = seededPermutation(`${playerId}:${q.id}`, q.options.length);
  const toOriginal = new Map<string, string>();
  const toDisplay = new Map<string, string>();
  const options = order.map((srcIdx, displayIdx) => {
    const src = q.options[srcIdx];
    const label = OPTION_LABELS[displayIdx];
    toOriginal.set(label, normalizeKey(src.key));
    toDisplay.set(normalizeKey(src.key), label);
    return { key: label, text: src.text };
  });
  return { options, toOriginal, toDisplay };
}

/** 展示 key → 原始 key；含未知 key 时返回 null（拒收，而不是静默丢弃导致误判）。 */
function mapChoiceToOriginal(view: OptionView, choice: string[]): string[] | null {
  const out: string[] = [];
  for (const k of choice) {
    const orig = view.toOriginal.get(k);
    if (!orig) return null;
    out.push(orig);
  }
  return out;
}

function mapChoiceToDisplay(view: OptionView, choice: string[]): string[] {
  return choice.map((k) => view.toDisplay.get(normalizeKey(k)) ?? k);
}

function toPublicQuestion(q: PkStoredQuestion): PkPublicQuestion {
  return {
    index: q.index,
    id: q.id,
    type: q.type,
    topic: q.topic,
    stem: q.stem,
    options: q.options,
  };
}

function toViewerQuestion(q: PkStoredQuestion, playerId: string): PkPublicQuestion {
  return { ...toPublicQuestion(q), options: buildOptionView(q, playerId).options };
}

function toReviewQuestion(q: PkStoredQuestion): PkReviewQuestion {
  return {
    ...toPublicQuestion(q),
    correctAnswer: q.correctAnswer,
    answerFormats: q.answerFormats,
  };
}

function sanitizeName(raw: string | null): string {
  const cleaned = sanitizeNickname((raw ?? '').replace(/\s+/g, ' ').trim()).slice(0, 20);
  if (!cleaned || nicknameBlockError(cleaned)) return '同学';
  return cleaned;
}

function isValidPlayerId(raw: string | null): raw is string {
  return typeof raw === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(raw);
}

function sortPlayersForLeaderboard(players: readonly PkPlayer[], joinOrder: Map<string, number>): PkPlayer[] {
  return [...players].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.correct !== a.correct) return b.correct - a.correct;
    if (a.totalTimeMs !== b.totalTimeMs) return a.totalTimeMs - b.totalTimeMs;
    return (joinOrder.get(a.id) ?? 0) - (joinOrder.get(b.id) ?? 0);
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/** 血量按题数缩放：KO 只在实力悬殊局提前发生，均势局打满题数判胜。 */
function duelMaxHp(questionCount: number): number {
  if (questionCount <= 5) return 600;
  if (questionCount <= 10) return 1000;
  return 1600;
}

function duelLimitFor(q: PkStoredQuestion | undefined): number {
  return q ? DUEL_ROUND_LIMIT_MS[q.type] ?? DUEL_ROUND_LIMIT_MS.single : DUEL_ROUND_LIMIT_MS.single;
}

function isDuelLiveStatus(status: PkStatus): boolean {
  return status === 'countdown' || status === 'round' || status === 'reveal';
}

function resetPlayerStats(p: PkPlayer, hp: number): void {
  p.score = 0;
  p.answered = 0;
  p.correct = 0;
  p.totalTimeMs = 0;
  p.hp = hp;
  p.streak = 0;
}

function cryptoShuffle<T>(input: readonly T[]): T[] {
  const arr = [...input];
  const rand = new Uint32Array(arr.length);
  crypto.getRandomValues(rand);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rand[i] % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function rejectSocket(message: string, code: number, reason: string): Response {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  try {
    server.send(JSON.stringify({ type: 'error', message } satisfies PkServerMessage));
  } catch {
    // ignore
  }
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Cloudflare Durable Object for realtime Exam Hub PK battle rooms.
 * Uses the WebSocket Hibernation API (`ctx.acceptWebSocket`) and stores room
 * state + per-player answers in DO storage so rooms survive hibernation cleanly.
 *
 * Two engines share one room:
 * - race：旧自由竞速，一次下发全部题（洗牌后），finished 才给答案；
 * - duel：2 人同步回合，DO alarm 是 hibernation 下唯一可靠时钟，驱动
 *   countdown → round → reveal → … → finished；题目逐回合下发，reveal 才揭答案。
 * 同一个 alarm 同时承担 24h TTL，排程永远取「阶段截止」与「过期」中较早者。
 */
export class PkRoom extends DurableObject<WorkerBindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/init') {
      return this.handleInit(request);
    }

    if (request.method === 'GET' && url.pathname === '/meta') {
      return this.handleMeta(request, url.searchParams.get('connect') === '1');
    }

    if (request.method === 'POST' && url.pathname === '/answer-key') {
      return this.handleAnswerKey(request);
    }

    if (url.pathname === '/ws') {
      return this.handleWebSocketUpgrade(request, url);
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  }

  private async loadRoom(): Promise<PkStoredRoom | null> {
    const room = await this.ctx.storage.get<PkStoredRoom>(ROOM_STORAGE_KEY);
    if (!room) return null;
    if (Date.now() - room.createdAt > ROOM_TTL_MS) {
      await this.ctx.storage.deleteAll();
      return null;
    }
    // 升级前建的房间没有这些字段：协议只增不改，统一在读入口补默认值。
    room.mode ??= 'race';
    room.duel ??= null;
    room.rematchRequestedBy ??= null;
    for (const p of room.players) {
      p.hp ??= 0;
      p.streak ??= 0;
    }
    return room;
  }

  private async saveRoom(room: PkStoredRoom): Promise<void> {
    await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
  }

  /** 唯一的 alarm 排程入口：阶段截止与 TTL 取较早者（setAlarm 会覆盖旧值）。 */
  private async scheduleAlarm(room: PkStoredRoom): Promise<void> {
    const ttlAt = room.createdAt + ROOM_TTL_MS;
    const phaseAt =
      room.mode === 'duel' && room.duel && isDuelLiveStatus(room.status)
        ? room.duel.phaseEndsAt
        : Number.POSITIVE_INFINITY;
    await this.ctx.storage.setAlarm(Math.min(ttlAt, phaseAt));
  }

  private async loadPlayerAnswers(playerId: string): Promise<Record<string, PkAnswerRecord>> {
    return (
      (await this.ctx.storage.get<Record<string, PkAnswerRecord>>(
        `${ANSWERS_KEY_PREFIX}${playerId}`
      )) ?? {}
    );
  }

  private async savePlayerAnswers(
    playerId: string,
    answers: Record<string, PkAnswerRecord>
  ): Promise<void> {
    await this.ctx.storage.put(`${ANSWERS_KEY_PREFIX}${playerId}`, answers);
  }

  /** 释放席位时连同凭证与作答一起清掉：同一 playerId 之后再进是全新入座。 */
  private async forgetPlayers(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    for (const id of ids) {
      await this.ctx.storage.delete(`${TOKEN_KEY_PREFIX}${id}`);
      await this.ctx.storage.delete(`${ANSWERS_KEY_PREFIX}${id}`);
    }
  }

  private getConnectedPlayerIds(): Set<string> {
    const connected = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const meta = ws.deserializeAttachment() as WsAttachment | null;
        if (meta?.playerId && ws.readyState === WebSocket.OPEN) connected.add(meta.playerId);
      } catch {
        // Ignore sockets without attachment metadata.
      }
    }
    return connected;
  }

  private withLiveConnectionFlags(room: PkStoredRoom): PkPlayer[] {
    const connectedIds = this.getConnectedPlayerIds();
    const joinOrder = new Map<string, number>();
    room.players.forEach((p, idx) => joinOrder.set(p.id, idx));
    const hydrated = room.players.map((p) => ({
      ...p,
      connected: connectedIds.has(p.id),
    }));
    return sortPlayersForLeaderboard(hydrated, joinOrder);
  }

  /** 把一条回合结果的 key 翻译成该玩家看到的题面（finished 时保持原始 key）。 */
  private viewRoundResult(room: PkStoredRoom, result: PkRoundResult, youId: string): PkRoundResult {
    if (room.status === 'finished') return result;
    const q = room.questions[result.questionIndex];
    if (!q) return result;
    const view = buildOptionView(q, youId);
    return {
      ...result,
      correctAnswer: mapChoiceToDisplay(view, result.correctAnswer),
      results: result.results.map((r) => ({ ...r, choice: mapChoiceToDisplay(view, r.choice) })),
    };
  }

  private buildDuelState(room: PkStoredRoom, youId: string): PkDuelState | null {
    const duel = room.duel;
    if (room.mode !== 'duel' || !duel) return null;
    const showQuestion = room.status === 'round' || room.status === 'reveal';
    const q = showQuestion ? room.questions[duel.roundIndex] : undefined;
    return {
      roundIndex: duel.roundIndex,
      phaseEndsAt: duel.phaseEndsAt,
      serverNow: Date.now(),
      limitMs: duel.limitMs,
      maxHp: duel.maxHp,
      currentQuestion: q ? toViewerQuestion(q, youId) : null,
      players: duel.players.map((p) => ({ ...p })),
      lastResult: duel.lastResult ? this.viewRoundResult(room, duel.lastResult, youId) : null,
      winnerId: duel.winnerId,
      ko: duel.ko,
      rematchRequestedBy: room.rematchRequestedBy,
    };
  }

  private buildStatePayload(
    room: PkStoredRoom,
    youId: string,
    myAnswersMap: Record<string, PkAnswerRecord>
  ): PkRoomStatePayload {
    const finished = room.status === 'finished';
    const duelLive = room.mode === 'duel' && isDuelLiveStatus(room.status);
    // 回合内本回合记录带 correct 字段，揭晓前下发等于提前公布对错，必须隐藏。
    const hiddenIndex = duelLive && room.status !== 'reveal' && room.duel ? room.duel.roundIndex : -1;
    const myAnswers = Object.values(myAnswersMap)
      .filter((a) => a.questionIndex !== hiddenIndex)
      .sort((a, b) => a.questionIndex - b.questionIndex)
      .map((a) => {
        const q = room.questions[a.questionIndex];
        if (finished || !q) return a;
        return { ...a, choice: mapChoiceToDisplay(buildOptionView(q, youId), a.choice) };
      });

    let questions: PkPublicQuestion[] = [];
    if (finished) {
      // 与 reviewQuestions 同为原始顺序，myAnswers 此时也是原始 key，三者对得上。
      questions = room.questions.map(toPublicQuestion);
    } else if (room.status === 'playing') {
      questions = room.questions.map((q) => toViewerQuestion(q, youId));
    }

    const payload: PkRoomStatePayload = {
      roomCode: room.roomCode,
      hostId: room.hostId,
      bankId: room.bankId,
      bankTitle: room.bankTitle,
      questionCount: room.questions.length,
      mode: room.mode,
      status: room.status,
      createdAt: room.createdAt,
      startedAt: room.startedAt,
      finishedAt: room.finishedAt,
      players: this.withLiveConnectionFlags(room),
      myAnswers,
      questions,
      youId,
      duel: this.buildDuelState(room, youId),
      rematchRequestedBy: room.rematchRequestedBy,
    };

    // 防作弊：仅在整场结算完成后才下发正确答案与解析（决斗含未打完的题，供复盘）
    if (finished) {
      payload.reviewQuestions = room.questions.map(toReviewQuestion);
    }
    return payload;
  }

  private sendMessage(ws: WebSocket, msg: PkServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Closed socket; hibernation close handler will reconcile state.
    }
  }

  private async broadcastState(room: PkStoredRoom): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;

    const answerCache = new Map<string, Record<string, PkAnswerRecord>>();
    await Promise.all(
      sockets.map(async (ws) => {
        const meta = ws.deserializeAttachment() as WsAttachment | null;
        if (!meta?.playerId) return;
        let myMap = answerCache.get(meta.playerId);
        if (!myMap) {
          myMap = await this.loadPlayerAnswers(meta.playerId);
          answerCache.set(meta.playerId, myMap);
        }
        this.sendMessage(ws, {
          type: 'state',
          state: this.buildStatePayload(room, meta.playerId, myMap),
        });
      })
    );
  }

  private async handleInit(request: Request): Promise<Response> {
    const existing = await this.loadRoom();
    if (existing) {
      return jsonResponse({ error: '房间码冲突' }, 409);
    }

    const body = (await request.json()) as PkInitPayload;
    const now = Date.now();
    const room: PkStoredRoom = {
      roomCode: body.roomCode,
      hostId: body.hostId,
      bankId: body.bankId,
      subjectId: body.subjectId,
      bankTitle: body.bankTitle,
      mode: body.mode === 'duel' ? 'duel' : 'race',
      status: 'lobby',
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      players: [
        {
          id: body.hostId,
          name: sanitizeName(body.hostName),
          score: 0,
          answered: 0,
          correct: 0,
          connected: false,
          totalTimeMs: 0,
          hp: 0,
          streak: 0,
        },
      ],
      questions: body.questions,
      duel: null,
      rematchRequestedBy: null,
    };

    await this.saveRoom(room);
    if (typeof body.hostTokenHash === 'string' && body.hostTokenHash) {
      await this.ctx.storage.put(`${TOKEN_KEY_PREFIX}${body.hostId}`, body.hostTokenHash);
    }
    await this.scheduleAlarm(room);

    return jsonResponse({ ok: true, roomCode: room.roomCode }, 201);
  }

  private async roomProtection(request: Request, room: PkStoredRoom) {
    // 旧版房间没有 subjectId，过渡期内仍按其源题库判断权限。
    const subject = room.subjectId || (await resolveRawBankForAdmin(request, this.env, room.bankId))?.bank.subjectId;
    if (!subject) throw new Error('房间题库不可用');
    return (await listSubjectKeys(this.env)).find((k) => k.subjectId === subject);
  }

  /** 票据只引用内部记录；入场和首次下发题目前都按最新撤销状态复核。 */
  private async passValidator(key: SubjectKeyRecord, passes: (RoomPass | undefined)[]) {
    const ids = passes.flatMap((p) => p?.activationId ? [p.activationId] : []);
    const valid = new Set<number>();
    if (ids.length) {
      const rows = await withKeyStore(this.env, (db) => db.prepare(
        'SELECT id FROM subject_activations WHERE subject_id = ? AND created_at > ? AND id IN (SELECT value FROM json_each(?))'
      ).bind(key.subjectId, key.revokedAt, JSON.stringify(ids)).all<{ id: number }>());
      for (const row of rows.results) valid.add(row.id);
    }
    return (p?: RoomPass) => p?.subjectId === key.subjectId && p.epoch === key.revokedAt &&
      (p.activationId ? valid.has(p.activationId) : !key.legacyRetired);
  }

  private async checkStartAccess(room: PkStoredRoom) {
    const key = await this.roomProtection(new Request('http://pk-room/start'), room);
    if (!key) return true;
    const players = this.ctx.getWebSockets().filter((s) => s.readyState === WebSocket.OPEN)
      .map((s) => ({ socket: s, pass: (s.deserializeAttachment() as WsAttachment | null)?.pass }));
    const valid = await this.passValidator(key, players.map((p) => p.pass));
    let ready = true;
    for (const { socket, pass } of players) {
      if (valid(pass)) continue;
      ready = false;
      this.sendMessage(socket, { type: 'error', message: '科目授权已更新，请重新激活后进房' });
      socket.close(PK_WS_CLOSE_LOCKED, 'Subject access changed');
    }
    return ready;
  }

  /** 外层路由已校验管理员。这里只给持凭证的在线席位返回当前可见题的选项键。 */
  private async handleAnswerKey(request: Request): Promise<Response> {
    const { playerId, tokenHash } = await request.json() as { playerId: string; tokenHash: string };
    const room = await this.loadRoom();
    if (!room) return jsonResponse({ error: '房间不存在或已过期' }, 404);
    if (!tokenHash || !room.players.some((p) => p.id === playerId) ||
        !this.getConnectedPlayerIds().has(playerId) ||
        await this.ctx.storage.get(TOKEN_KEY_PREFIX + playerId) !== tokenHash) {
      return jsonResponse({ error: '房间凭证无效' }, 403);
    }
    const questions = room.status === 'playing' ? room.questions
      : room.status === 'round' && room.duel ? [room.questions[room.duel.roundIndex]] : [];
    if (room.startedAt === null || !questions.length) {
      return jsonResponse({ error: '当前不在答题阶段' }, 409);
    }
    const choices: PkAnswerKey['choices'] = {};
    for (const q of questions) {
      const keys = normalizeChoiceList(q.correctAnswer);
      const view = buildOptionView(q, playerId);
      const display = mapChoiceToDisplay(view, q.type === 'multi' ? keys : keys.slice(0, 1));
      const original = mapChoiceToOriginal(view, display);
      if (original && evaluateAnswer(q, original)) choices[q.index] = display;
    }
    if (!room.assistedPlayers?.includes(playerId)) {
      (room.assistedPlayers ??= []).push(playerId);
      await this.saveRoom(room);
    }
    return jsonResponse({ startedAt: room.startedAt, choices } satisfies PkAnswerKey);
  }

  private async handleMeta(request: Request, connect: boolean): Promise<Response> {
    const room = await this.loadRoom();
    if (!room) {
      return jsonResponse({ error: '房间不存在或已过期' }, 404);
    }
    const key = await this.roomProtection(request, room);
    const auth = key && await resolveSubjectActivations(request, this.env, [key]);
    if (key && !auth?.unlocked.has(key.subjectId)) {
      return jsonResponse({ error: '请先在设置中激活该科目，再加入房间' }, 403);
    }
    const meta: PkRoomMetaResponse = {
      roomCode: room.roomCode,
      bankId: room.bankId,
      bankTitle: room.bankTitle,
      questionCount: room.questions.length,
      mode: room.mode,
      status: room.status,
      playerCount: room.players.length,
    };
    const response = jsonResponse(meta, 200);
    if (key && connect) {
      // 浏览器 WS 无法附加自定义请求头。长期激活凭证不进入 URL、Cookie 或房间存储。
      const ticket = randomHex(32);
      const pass: RoomPass = { subjectId: key.subjectId, epoch: key.revokedAt, activationId: auth?.activationIds.get(key.subjectId) };
      await this.ctx.storage.put('ticket:' + await sha256(ticket), { until: Date.now() + 30_000, pass });
      response.headers.set('X-PK-Ticket', ticket);
    }
    return response;
  }

  private async handleWebSocketUpgrade(request: Request, url: URL): Promise<Response> {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426);
    }

    const playerId = url.searchParams.get('playerId')?.trim() ?? '';
    if (!isValidPlayerId(playerId)) {
      return jsonResponse({ error: '无效的玩家标识' }, 400);
    }
    const name = sanitizeName(url.searchParams.get('name'));

    // 哈希计算是非存储 await，可能让其他事件插队；放在最终 loadRoom 之前，
    // 保证之后「读房间 → 改 → 存」之间只有存储操作（受 input gate 保护）。
    const presentedToken = url.searchParams.get('token')?.trim() ?? '';
    const presentedHash = presentedToken ? await sha256(presentedToken) : '';
    const freshToken = randomHex(32);
    const freshTokenHash = await sha256(freshToken);

    let pass: RoomPass | undefined;
    let room = await this.loadRoom();
    if (room) {
      const key = await this.roomProtection(request, room);
      if (key) {
        const ticket = /(?:^|;\s*)eh_pk=([a-f0-9]{64})(?:;|$)/.exec(request.headers.get('Cookie') ?? '')?.[1];
        const id = ticket && 'ticket:' + await sha256(ticket);
        const entry = id && await this.ctx.storage.get<{ until: number; pass: RoomPass }>(id);
        if (!id || !entry || !await this.ctx.storage.delete(id) || entry.until <= Date.now() ||
          !(await this.passValidator(key, [entry.pass]))(entry.pass)) {
          return jsonResponse({ error: '请重新验证科目激活状态' }, 403);
        }
        pass = entry.pass;
      }
      // D1 等待期间其他玩家可能已加入或开局，切勿用旧快照覆盖房间。
      room = await this.loadRoom();
    }
    if (!room) {
      return rejectSocket('房间不存在或已过期', PK_WS_CLOSE_NOT_FOUND, 'Room not found');
    }

    const tokenKey = `${TOKEN_KEY_PREFIX}${playerId}`;
    let issueToken = false;
    let player = room.players.find((p) => p.id === playerId);
    if (!player) {
      if (room.status !== 'lobby') {
        return rejectSocket('比赛已开始，无法中途加入', PK_WS_CLOSE_LOCKED, 'Match already started');
      }
      if (room.players.length >= MAX_PLAYERS) {
        return rejectSocket(`房间人数已满（最多 ${MAX_PLAYERS} 人）`, PK_WS_CLOSE_LOCKED, 'Room is full');
      }
      player = {
        id: playerId,
        name,
        score: 0,
        answered: 0,
        correct: 0,
        connected: true,
        totalTimeMs: 0,
        hp: 0,
        streak: 0,
      };
      room.players.push(player);
      issueToken = true;
    } else {
      // playerId 是 localStorage 自报的，只有持凭证才能接管席位；
      // 校验放在踢旧连接之前，冒充者连真玩家的连接都踢不掉。
      const storedHash = await this.ctx.storage.get<string>(tokenKey);
      if (storedHash) {
        if (!presentedHash || presentedHash !== storedHash) {
          return rejectSocket('身份校验失败，请在原设备重新进入房间', PK_WS_CLOSE_LOCKED, 'Session token mismatch');
        }
      } else {
        // 升级前就在房内的玩家没有凭证记录：首次重连补发，之后同样强制校验。
        issueToken = true;
      }
      // 允许断线重连后保留分数进度，并更新最新昵称
      player.name = name;
      player.connected = true;
    }
    if (issueToken) {
      await this.ctx.storage.put(tokenKey, freshTokenHash);
    }

    // 同一玩家开新标签页时关闭旧连接，防止双倍回包与状态漂移
    for (const existingWs of this.ctx.getWebSockets(playerId)) {
      try {
        existingWs.close(PK_WS_CLOSE_REPLACED, 'Replaced by newer connection');
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ playerId, pass } satisfies WsAttachment);
    this.ctx.acceptWebSocket(server, [playerId]);

    await this.saveRoom(room);
    if (issueToken) {
      // 先发凭证再发状态：客户端拿到 state 前就已能持久化 token。
      this.sendMessage(server, { type: 'session', token: freshToken });
    }
    await this.broadcastState(room);

    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------------------------------------------------------------------------
  // 决斗状态机
  // ---------------------------------------------------------------------------

  /** 进入 countdown：调用方须已把 room.players 收敛为恰好 2 人（顺序即左右站位）。 */
  private beginDuel(room: PkStoredRoom, now: number): void {
    const maxHp = duelMaxHp(room.questions.length);
    for (const p of room.players) resetPlayerStats(p, maxHp);
    room.status = 'countdown';
    room.startedAt = now;
    room.finishedAt = null;
    room.rematchRequestedBy = null;
    room.duel = {
      roundIndex: 0,
      phaseEndsAt: now + DUEL_COUNTDOWN_MS,
      roundStartedAt: 0,
      limitMs: duelLimitFor(room.questions[0]),
      maxHp,
      players: room.players.map((p) => ({
        id: p.id,
        hp: maxHp,
        streak: 0,
        answeredThisRound: false,
        missedRounds: 0,
      })),
      lastResult: null,
      winnerId: null,
      ko: false,
      decided: false,
    };
  }

  private beginRound(room: PkStoredRoom, index: number, now: number): void {
    const duel = room.duel!;
    if (index >= room.questions.length) {
      // 理论不可达（最后一回合结算必定 decided），兜底防止越界卡死。
      this.finishMatch(room, now);
      return;
    }
    const limit = duelLimitFor(room.questions[index]);
    room.status = 'round';
    duel.roundIndex = index;
    duel.roundStartedAt = now;
    duel.limitMs = limit;
    duel.phaseEndsAt = now + limit;
    for (const p of duel.players) p.answeredThisRound = false;
  }

  private finishMatch(room: PkStoredRoom, now: number): void {
    room.status = 'finished';
    room.finishedAt = now;
  }

  /**
   * 回合结算（双方都答完或截止）。胜负在这里就定下并写入 lastResult/duel.winnerId，
   * 但状态先进 reveal 播 2.2s，reveal 结束才转 finished——决胜动画需要这段舞台，
   * KO 也不例外。
   */
  private async settleDuelRound(room: PkStoredRoom, now: number): Promise<void> {
    const duel = room.duel!;
    const qIndex = duel.roundIndex;
    const question = room.questions[qIndex];
    const limit = duel.limitMs;
    const connected = this.getConnectedPlayerIds();

    const answerMaps = await Promise.all(duel.players.map((dp) => this.loadPlayerAnswers(dp.id)));
    const outcomes = duel.players.map((dp, i) => {
      const rec = answerMaps[i][String(qIndex)];
      if (!rec) {
        return { rec: null, correct: false, timedOut: true, choice: [] as string[], elapsedMs: limit, damage: 0, streak: 0 };
      }
      const elapsedMs = Math.min(Math.max(0, rec.elapsedMs), limit);
      if (!rec.correct) {
        return { rec, correct: false, timedOut: false, choice: rec.choice, elapsedMs, damage: 0, streak: 0 };
      }
      const streak = dp.streak + 1;
      const speedBonus = Math.round(MAX_SPEED_BONUS * Math.max(0, limit - elapsedMs) / limit);
      let damage = BASE_CORRECT_SCORE + speedBonus;
      if (streak >= DUEL_COMBO_STREAK) damage = Math.round(damage * DUEL_COMBO_MULTIPLIER);
      return { rec, correct: true, timedOut: false, choice: rec.choice, elapsedMs, damage, streak };
    });

    // 伤害打在对方身上；先算未截断的血量，双双见底时才能比出谁「更没血」。
    const rawHp = duel.players.map((dp, i) => dp.hp - outcomes[1 - i].damage);

    await Promise.all(
      duel.players.map(async (dp, i) => {
        const o = outcomes[i];
        dp.hp = Math.max(0, rawHp[i]);
        dp.streak = o.streak;
        dp.missedRounds = o.timedOut ? dp.missedRounds + 1 : 0;
        const player = room.players.find((p) => p.id === dp.id);
        if (player) {
          player.hp = dp.hp;
          player.streak = dp.streak;
          player.score += o.damage;
          if (o.correct) player.correct += 1;
          player.totalTimeMs += o.elapsedMs;
          player.answered = Object.keys(answerMaps[i]).length;
        }
        if (o.rec) {
          o.rec.points = o.damage;
          o.rec.elapsedMs = o.elapsedMs;
          await this.savePlayerAnswers(dp.id, answerMaps[i]);
        }
      })
    );

    const [a, b] = duel.players;
    let decided = false;
    let ko = false;
    let winnerId: string | null = null;
    if (rawHp[0] <= 0 || rawHp[1] <= 0) {
      decided = true;
      ko = true;
      if (rawHp[0] <= 0 && rawHp[1] <= 0) {
        winnerId = rawHp[0] === rawHp[1] ? null : rawHp[0] > rawHp[1] ? a.id : b.id;
      } else {
        winnerId = rawHp[0] > 0 ? a.id : b.id;
      }
    } else {
      // 断线且连续 2 回合没答：判负，避免对方对着空气打完整场。
      const forfeit = duel.players.map(
        (dp) => !connected.has(dp.id) && dp.missedRounds >= DUEL_FORFEIT_MISSED_ROUNDS
      );
      if (forfeit[0] || forfeit[1]) {
        decided = true;
        winnerId = forfeit[0] && forfeit[1] ? null : forfeit[0] ? b.id : a.id;
      } else if (qIndex >= room.questions.length - 1) {
        decided = true;
        winnerId = this.pickWinnerOnPoints(room);
      }
    }

    const results: PkRoundPlayerResult[] = duel.players.map((dp, i) => ({
      playerId: dp.id,
      correct: outcomes[i].correct,
      timedOut: outcomes[i].timedOut,
      choice: outcomes[i].choice,
      damage: outcomes[i].damage,
      hpAfter: dp.hp,
      streakAfter: dp.streak,
      elapsedMs: outcomes[i].elapsedMs,
    }));
    duel.lastResult = {
      questionIndex: qIndex,
      correctAnswer: question ? normalizeChoiceList(question.correctAnswer) : [],
      results,
      ko,
      winnerId: decided ? winnerId : null,
    };
    duel.decided = decided;
    duel.winnerId = decided ? winnerId : null;
    duel.ko = ko;
    room.status = 'reveal';
    duel.phaseEndsAt = now + DUEL_REVEAL_MS;
  }

  /** 打满题数：血高者胜 → 正确数多者胜 → 总用时少者胜 → 平局。 */
  private pickWinnerOnPoints(room: PkStoredRoom): string | null {
    const [da, db] = room.duel!.players;
    if (da.hp !== db.hp) return da.hp > db.hp ? da.id : db.id;
    const pa = room.players.find((p) => p.id === da.id);
    const pb = room.players.find((p) => p.id === db.id);
    if (!pa || !pb) return null;
    if (pa.correct !== pb.correct) return pa.correct > pb.correct ? pa.id : pb.id;
    if (pa.totalTimeMs !== pb.totalTimeMs) return pa.totalTimeMs < pb.totalTimeMs ? pa.id : pb.id;
    return null;
  }

  /** alarm 到点推进一个阶段。 */
  private async advanceDuel(room: PkStoredRoom, now: number): Promise<void> {
    const duel = room.duel;
    if (!duel) return;
    if (room.status === 'countdown') {
      this.beginRound(room, 0, now);
    } else if (room.status === 'round') {
      await this.settleDuelRound(room, now);
    } else if (room.status === 'reveal') {
      if (duel.decided) this.finishMatch(room, now);
      else this.beginRound(room, duel.roundIndex + 1, now);
    }
  }

  private async handleDuelAnswer(
    ws: WebSocket,
    room: PkStoredRoom,
    playerId: string,
    rawIndex: unknown,
    rawChoice: unknown
  ): Promise<void> {
    const duel = room.duel;
    if (room.status !== 'round' || !duel) {
      this.sendMessage(ws, { type: 'error', message: '当前不在答题阶段' });
      return;
    }
    const dp = duel.players.find((p) => p.id === playerId);
    const player = room.players.find((p) => p.id === playerId);
    if (!dp || !player) {
      this.sendMessage(ws, { type: 'error', message: '你不在本场对决中' });
      return;
    }
    const questionIndex = Number(rawIndex);
    if (questionIndex !== duel.roundIndex) {
      this.sendMessage(ws, { type: 'error', message: '回合已切换，本次提交无效' });
      return;
    }
    const now = Date.now();
    if (now > duel.phaseEndsAt + DUEL_SUBMIT_GRACE_MS) {
      this.sendMessage(ws, { type: 'error', message: '本回合已超时' });
      return;
    }
    if (dp.answeredThisRound) {
      this.sendMessage(ws, { type: 'error', message: '本回合已作答，不可重复提交' });
      return;
    }
    const question = room.questions[questionIndex];
    const displayChoice = normalizeChoiceList(rawChoice);
    if (!question || displayChoice.length === 0) {
      this.sendMessage(ws, { type: 'error', message: '请先选择答案' });
      return;
    }
    const choice = mapChoiceToOriginal(buildOptionView(question, playerId), displayChoice);
    if (!choice) {
      this.sendMessage(ws, { type: 'error', message: '选项无效' });
      return;
    }

    const myAnswers = await this.loadPlayerAnswers(playerId);
    const qKey = String(questionIndex);
    if (myAnswers[qKey]) {
      this.sendMessage(ws, { type: 'error', message: '本回合已作答，不可重复提交' });
      return;
    }
    const elapsedMs = Math.min(Math.max(0, now - duel.roundStartedAt), duel.limitMs);
    // points 在结算时回填为实际伤害（连对加成要到结算才知道）。
    myAnswers[qKey] = {
      questionIndex,
      choice,
      correct: evaluateAnswer(question, choice),
      points: 0,
      elapsedMs,
      answeredAt: now,
    };
    await this.savePlayerAnswers(playerId, myAnswers);
    dp.answeredThisRound = true;
    player.answered = Object.keys(myAnswers).length;

    // 双方都答完立即结算，不让秒答的人干等满时限。
    if (duel.players.every((p) => p.answeredThisRound)) {
      await this.settleDuelRound(room, now);
    }
    await this.saveRoom(room);
    await this.scheduleAlarm(room);

    this.sendMessage(ws, { type: 'answer_ack', questionIndex });
    await this.broadcastState(room);
  }

  // ---------------------------------------------------------------------------
  // 竞速
  // ---------------------------------------------------------------------------

  private async handleRaceAnswer(
    ws: WebSocket,
    room: PkStoredRoom,
    playerId: string,
    rawIndex: unknown,
    rawChoice: unknown
  ): Promise<void> {
    if (room.status !== 'playing') {
      this.sendMessage(ws, { type: 'error', message: '当前不在答题阶段' });
      return;
    }
    const player = room.players.find((p) => p.id === playerId);
    if (!player) {
      this.sendMessage(ws, { type: 'error', message: '玩家不在房间中' });
      return;
    }

    const questionIndex = Number(rawIndex);
    if (
      !Number.isInteger(questionIndex) ||
      questionIndex < 0 ||
      questionIndex >= room.questions.length
    ) {
      this.sendMessage(ws, { type: 'error', message: '题号无效' });
      return;
    }

    const displayChoice = normalizeChoiceList(rawChoice);
    if (displayChoice.length === 0) {
      this.sendMessage(ws, { type: 'error', message: '请先选择答案' });
      return;
    }
    const question = room.questions[questionIndex];
    const choice = mapChoiceToOriginal(buildOptionView(question, playerId), displayChoice);
    if (!choice) {
      this.sendMessage(ws, { type: 'error', message: '选项无效' });
      return;
    }

    const myAnswers = await this.loadPlayerAnswers(playerId);
    const qKey = String(questionIndex);
    if (myAnswers[qKey]) {
      this.sendMessage(ws, { type: 'error', message: '该题已作答，不可重复提交' });
      return;
    }

    const now = Date.now();
    const prevTimes = Object.values(myAnswers).map((a) => a.answeredAt);
    const lastTimestamp =
      prevTimes.length > 0 ? Math.max(...prevTimes) : (room.startedAt ?? now);
    const elapsedMs = Math.max(0, now - lastTimestamp);

    const correct = evaluateAnswer(question, choice);
    const speedBonus = correct
      ? Math.max(
          0,
          Math.round(
            MAX_SPEED_BONUS * (1 - Math.min(elapsedMs, SPEED_BONUS_WINDOW_MS) / SPEED_BONUS_WINDOW_MS)
          )
        )
      : 0;
    const points = correct ? BASE_CORRECT_SCORE + speedBonus : 0;

    myAnswers[qKey] = {
      questionIndex,
      choice,
      correct,
      points,
      elapsedMs,
      answeredAt: now,
    };
    await this.savePlayerAnswers(playerId, myAnswers);

    player.answered = Object.keys(myAnswers).length;
    if (correct) {
      player.correct += 1;
      player.score += points;
    }
    player.totalTimeMs += elapsedMs;

    // 所有房间内玩家均答完全部题目后自动进入结算阶段
    if (
      room.players.length > 0 &&
      room.players.every((p) => p.answered >= room.questions.length)
    ) {
      this.finishMatch(room, now);
    }

    await this.saveRoom(room);

    this.sendMessage(ws, {
      type: 'result',
      questionIndex,
      // 回显玩家自己题面上的 key（与 myAnswers 进行中的口径一致）
      choice: displayChoice,
      correct,
      points,
      totalScore: player.score,
    });
    await this.broadcastState(room);
  }

  // ---------------------------------------------------------------------------
  // 开局 / 再来一局
  // ---------------------------------------------------------------------------

  /**
   * 只保留在线玩家入座；返回 false 表示人数不足（已给 ws 回错误）。
   * 开局与重赛共用：都是「以当前在线的人重新开一场」。
   */
  private async seatPresentPlayers(ws: WebSocket, room: PkStoredRoom, notEnoughMessage: string): Promise<boolean> {
    const present = this.getConnectedPlayerIds();
    const removed = room.players.filter((p) => !present.has(p.id)).map((p) => p.id);
    const kept = room.players.filter((p) => present.has(p.id));
    if (!present.has(room.hostId) && room.status === 'lobby') {
      this.sendMessage(ws, { type: 'error', message: notEnoughMessage });
      return false;
    }
    if (kept.length < 2) {
      this.sendMessage(ws, { type: 'error', message: notEnoughMessage });
      return false;
    }
    room.players = kept;
    await this.forgetPlayers(removed);
    return true;
  }

  /** 按模式起跑；决斗恰好 2 人，多于 2 人自动降级竞速（决斗引擎只有左右两个站位）。 */
  private launchMatch(room: PkStoredRoom, now: number): void {
    delete room.assistedPlayers;
    if (room.mode === 'duel' && room.players.length > 2) {
      room.mode = 'race';
    }
    if (room.mode === 'duel') {
      this.beginDuel(room, now);
      return;
    }
    for (const p of room.players) resetPlayerStats(p, 0);
    room.duel = null;
    room.status = 'playing';
    room.startedAt = now;
    room.finishedAt = null;
    room.rematchRequestedBy = null;
  }

  private async handleStart(ws: WebSocket, room: PkStoredRoom, playerId: string): Promise<void> {
    if (playerId !== room.hostId) {
      this.sendMessage(ws, { type: 'error', message: '仅房主可以开始对战' });
      return;
    }
    if (room.status !== 'lobby') {
      this.sendMessage(ws, { type: 'error', message: '对战已经开始或已结束' });
      return;
    }
    // 校验的是同一批在线玩家，不能在等待 D1 时接纳尚未复核的新连接。
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (!await this.checkStartAccess(room)) {
          if (ws.readyState === WebSocket.OPEN) this.sendMessage(ws, { type: 'error', message: '有玩家授权已失效，请确认人数后重新开局' });
          return;
        }
      } catch {
        this.sendMessage(ws, { type: 'error', message: '暂时无法验证科目权限，请稍后再试' });
        return;
      }
      if (!await this.seatPresentPlayers(ws, room, '至少需要两名在线玩家才能开局')) return;
      this.launchMatch(room, Date.now());
      await this.saveRoom(room);
      await this.scheduleAlarm(room);
      await this.broadcastState(room);
    });
  }

  private async handleRematch(
    ws: WebSocket,
    room: PkStoredRoom,
    playerId: string,
    action: 'rematch_request' | 'rematch_accept' | 'rematch_decline'
  ): Promise<void> {
    if (room.status !== 'finished') {
      this.sendMessage(ws, { type: 'error', message: '结算后才能发起再来一局' });
      return;
    }
    if (!room.players.some((p) => p.id === playerId)) {
      this.sendMessage(ws, { type: 'error', message: '玩家不在房间中' });
      return;
    }

    if (action === 'rematch_decline') {
      // 被邀请方拒绝或发起方撤回，都只是清掉邀请。
      if (!room.rematchRequestedBy) return;
      room.rematchRequestedBy = null;
      await this.saveRoom(room);
      await this.broadcastState(room);
      return;
    }

    const requester = room.rematchRequestedBy;
    // 对方已发起时，accept 开局；双方几乎同时点「再来一局」时后到的 request 也视同 accept，免得互等。
    const shouldStart = requester !== null && requester !== playerId;
    if (!shouldStart) {
      // 自己 accept 自己的邀请无效；重复 request 幂等。
      if (action === 'rematch_request' && requester === null) {
        room.rematchRequestedBy = playerId;
        await this.saveRoom(room);
        await this.broadcastState(room);
      }
      return;
    }

    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (!await this.checkStartAccess(room)) {
          if (ws.readyState === WebSocket.OPEN) this.sendMessage(ws, { type: 'error', message: '有玩家授权已失效，无法再来一局' });
          return;
        }
      } catch {
        this.sendMessage(ws, { type: 'error', message: '暂时无法验证科目权限，请稍后再试' });
        return;
      }
      if (!await this.seatPresentPlayers(ws, room, '对手已离开房间，无法再来一局')) return;

      for (const p of room.players) {
        await this.ctx.storage.delete(`${ANSWERS_KEY_PREFIX}${p.id}`);
      }

      // 同一批题换顺序：省去重新抽题（无需再读题库），又不至于完全照搬上一局。
      room.questions = cryptoShuffle(room.questions).map((q, index) => ({ ...q, index }));
      if (room.mode === 'duel' && room.players.length === 2) {
        // 左右换边，房主身份不变。
        room.players = [room.players[1], room.players[0]];
      }
      room.duel = null;
      this.launchMatch(room, Date.now());
      await this.saveRoom(room);
      await this.scheduleAlarm(room);
      await this.broadcastState(room);
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') {
      this.sendMessage(ws, { type: 'error', message: '仅支持 JSON 文本消息' });
      return;
    }

    const meta = ws.deserializeAttachment() as WsAttachment | null;
    if (!meta?.playerId) {
      this.sendMessage(ws, { type: 'error', message: '连接会话无效' });
      return;
    }

    let parsed: PkClientMessage;
    try {
      parsed = JSON.parse(message) as PkClientMessage;
    } catch {
      this.sendMessage(ws, { type: 'error', message: '消息格式错误' });
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      this.sendMessage(ws, { type: 'error', message: '消息格式错误' });
      return;
    }

    const room = await this.loadRoom();
    if (!room) {
      this.sendMessage(ws, { type: 'error', message: '房间不存在或已过期' });
      ws.close(PK_WS_CLOSE_NOT_FOUND, 'Room not found');
      return;
    }

    switch (parsed.type) {
      case 'start':
        await this.handleStart(ws, room, meta.playerId);
        return;
      case 'finish':
        if (meta.playerId !== room.hostId) {
          this.sendMessage(ws, { type: 'error', message: '仅房主可以提前结束结算' });
          return;
        }
        // 只对竞速生效：决斗由回合引擎自己收尾，房主不能中途掐断对手。
        if (room.status !== 'playing') return;
        this.finishMatch(room, Date.now());
        await this.saveRoom(room);
        await this.broadcastState(room);
        return;
      case 'answer':
        if (room.mode === 'duel') {
          await this.handleDuelAnswer(ws, room, meta.playerId, parsed.questionIndex, parsed.choice);
        } else {
          await this.handleRaceAnswer(ws, room, meta.playerId, parsed.questionIndex, parsed.choice);
        }
        return;
      case 'rematch_request':
      case 'rematch_accept':
      case 'rematch_decline':
        await this.handleRematch(ws, room, meta.playerId, parsed.type);
        return;
      default:
        this.sendMessage(ws, { type: 'error', message: '未知消息类型' });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    await this.reconcileConnections();
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // Already closed.
    }
    await this.reconcileConnections();
  }

  private async reconcileConnections(): Promise<void> {
    const room = await this.loadRoom();
    if (!room) return;
    const connectedIds = this.getConnectedPlayerIds();
    let changed = false;
    if (room.status === 'lobby') {
      // 开局前退出应释放席位；比赛中掉线则保留分数和恢复资格。
      const kept = room.players.filter((p) => p.id === room.hostId || connectedIds.has(p.id));
      const removed = room.players.filter((p) => !kept.includes(p)).map((p) => p.id);
      if (removed.length > 0) {
        changed = true;
        room.players = kept;
        await this.forgetPlayers(removed);
      }
    }
    // 邀请人已离开时撤掉悬空的重赛邀请，免得对方点了接受却开不了局。
    if (room.rematchRequestedBy && !connectedIds.has(room.rematchRequestedBy)) {
      room.rematchRequestedBy = null;
      changed = true;
    }
    for (const p of room.players) {
      const next = connectedIds.has(p.id);
      if (p.connected !== next) {
        p.connected = next;
        changed = true;
      }
    }
    if (changed) {
      await this.saveRoom(room);
      await this.broadcastState(room);
    }
  }

  async alarm(): Promise<void> {
    // loadRoom 自带 TTL 判定：过期即 deleteAll 并返回 null。
    const room = await this.loadRoom();
    if (!room) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (
      room.mode === 'duel' &&
      room.duel &&
      isDuelLiveStatus(room.status) &&
      Date.now() + ALARM_EARLY_TOLERANCE_MS >= room.duel.phaseEndsAt
    ) {
      await this.advanceDuel(room, Date.now());
      await this.saveRoom(room);
      await this.broadcastState(room);
    }
    await this.scheduleAlarm(room);
  }
}
