import { DurableObject } from 'cloudflare:workers';
import type {
  AnswerFormats,
  PkAnswerRecord,
  PkClientMessage,
  PkPlayer,
  PkPublicQuestion,
  PkQuestionType,
  PkReviewQuestion,
  PkRoomMetaResponse,
  PkRoomStatePayload,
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

interface PkStoredRoom {
  roomCode: string;
  hostId: string;
  bankId: string;
  subjectId: string;
  bankTitle: string;
  status: PkStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  players: PkPlayer[];
  questions: PkStoredQuestion[];
}

interface PkInitPayload {
  roomCode: string;
  bankId: string;
  subjectId: string;
  bankTitle: string;
  hostId: string;
  hostName: string;
  questions: PkStoredQuestion[];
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

const ROOM_STORAGE_KEY = 'room';
const ANSWERS_KEY_PREFIX = 'ans:';
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PLAYERS = 12;
const SPEED_BONUS_WINDOW_MS = 20_000;
const MAX_SPEED_BONUS = 50;
const BASE_CORRECT_SCORE = 100;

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

/**
 * Cloudflare Durable Object for realtime Exam Hub PK battle rooms.
 * Uses the WebSocket Hibernation API (`ctx.acceptWebSocket`) and stores room
 * state + per-player answers in DO storage so rooms survive hibernation cleanly.
 * Correct answers & analysis never leave DO storage until `status === 'finished'`.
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
    return room;
  }

  private async saveRoom(room: PkStoredRoom): Promise<void> {
    await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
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

  private buildStatePayload(
    room: PkStoredRoom,
    youId: string,
    myAnswersMap: Record<string, PkAnswerRecord>
  ): PkRoomStatePayload {
    const myAnswers = Object.values(myAnswersMap).sort((a, b) => a.questionIndex - b.questionIndex);
    const publicQuestions =
      room.status === 'lobby' ? [] : room.questions.map(toPublicQuestion);
    const payload: PkRoomStatePayload = {
      roomCode: room.roomCode,
      hostId: room.hostId,
      bankId: room.bankId,
      bankTitle: room.bankTitle,
      questionCount: room.questions.length,
      status: room.status,
      createdAt: room.createdAt,
      startedAt: room.startedAt,
      finishedAt: room.finishedAt,
      players: this.withLiveConnectionFlags(room),
      myAnswers,
      questions: publicQuestions,
      youId,
    };

    // 防作弊：仅在整场结算完成后才下发正确答案与解析
    if (room.status === 'finished') {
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
        },
      ],
      questions: body.questions,
    };

    await this.saveRoom(room);
    await this.ctx.storage.setAlarm(now + ROOM_TTL_MS);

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
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.sendMessage(server, { type: 'error', message: '房间不存在或已过期' });
      server.close(PK_WS_CLOSE_NOT_FOUND, 'Room not found');
      return new Response(null, { status: 101, webSocket: client });
    }

    let player = room.players.find((p) => p.id === playerId);
    if (!player) {
      if (room.status !== 'lobby') {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();
        this.sendMessage(server, { type: 'error', message: '比赛已开始，无法中途加入' });
        server.close(PK_WS_CLOSE_LOCKED, 'Match already started');
        return new Response(null, { status: 101, webSocket: client });
      }
      if (room.players.length >= MAX_PLAYERS) {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();
        this.sendMessage(server, { type: 'error', message: `房间人数已满（最多 ${MAX_PLAYERS} 人）` });
        server.close(PK_WS_CLOSE_LOCKED, 'Room is full');
        return new Response(null, { status: 101, webSocket: client });
      }
      player = {
        id: playerId,
        name,
        score: 0,
        answered: 0,
        correct: 0,
        connected: true,
        totalTimeMs: 0,
      };
      room.players.push(player);
    } else {
      // 允许断线重连后保留分数进度，并更新最新昵称
      player.name = name;
      player.connected = true;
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
    await this.broadcastState(room);

    return new Response(null, { status: 101, webSocket: client });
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

    const room = await this.loadRoom();
    if (!room) {
      this.sendMessage(ws, { type: 'error', message: '房间不存在或已过期' });
      ws.close(PK_WS_CLOSE_NOT_FOUND, 'Room not found');
      return;
    }

    if (parsed.type === 'start') {
      if (meta.playerId !== room.hostId) {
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
        const present = this.getConnectedPlayerIds();
        room.players = room.players.filter((p) => present.has(p.id));
        if (!present.has(room.hostId) || room.players.length < 2) {
          this.sendMessage(ws, { type: 'error', message: '至少需要两名在线玩家才能开局' });
          return;
        }
        room.status = 'playing';
        room.startedAt = Date.now();
        await this.saveRoom(room);
        await this.broadcastState(room);
      });
      return;
    }

    if (parsed.type === 'finish') {
      if (meta.playerId !== room.hostId) {
        this.sendMessage(ws, { type: 'error', message: '仅房主可以提前结束结算' });
        return;
      }
      if (room.status !== 'playing') return;
      room.status = 'finished';
      room.finishedAt = Date.now();
      await this.saveRoom(room);
      await this.broadcastState(room);
      return;
    }

    if (parsed.type === 'answer') {
      if (room.status !== 'playing') {
        this.sendMessage(ws, { type: 'error', message: '当前不在答题阶段' });
        return;
      }
      const player = room.players.find((p) => p.id === meta.playerId);
      if (!player) {
        this.sendMessage(ws, { type: 'error', message: '玩家不在房间中' });
        return;
      }

      const questionIndex = Number(parsed.questionIndex);
      if (
        !Number.isInteger(questionIndex) ||
        questionIndex < 0 ||
        questionIndex >= room.questions.length
      ) {
        this.sendMessage(ws, { type: 'error', message: '题号无效' });
        return;
      }

      const choice = normalizeChoiceList(parsed.choice);
      if (choice.length === 0) {
        this.sendMessage(ws, { type: 'error', message: '请先选择答案' });
        return;
      }

      const myAnswers = await this.loadPlayerAnswers(meta.playerId);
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

      const question = room.questions[questionIndex];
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
      await this.savePlayerAnswers(meta.playerId, myAnswers);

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
        room.status = 'finished';
        room.finishedAt = now;
      }

      await this.saveRoom(room);

      this.sendMessage(ws, {
        type: 'result',
        questionIndex,
        choice,
        correct,
        points,
        totalScore: player.score,
      });
      await this.broadcastState(room);
      return;
    }

    this.sendMessage(ws, { type: 'error', message: '未知消息类型' });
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
      changed = kept.length !== room.players.length;
      room.players = kept;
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
    await this.ctx.storage.deleteAll();
  }
}
