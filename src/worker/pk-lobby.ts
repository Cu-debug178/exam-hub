import { DurableObject } from 'cloudflare:workers';
import type { WorkerBindings } from './types';
import type {
  PkLobbyDelta,
  PkLobbyEntry,
  PkLobbyRoomInfo,
  PkLobbyServerMessage,
  PkLobbyStatus,
  PkQuestionType,
} from '../shared/types';
import { normalizePkName } from '../shared/nickname';
import { compareLobbyEntries } from '../shared/pk-delta';
import { randomHex } from './lib/crypto';
import { sha256 } from './lib/key-store';

interface LobbyAttachment {
  delta?: boolean;
  seq?: number;
  playerId: string;
  name: string;
  status: PkLobbyStatus;
  bankTitle: string | null;
  roomCode: string | null;
  /** 等待房间时客户端上报的房间描述（科目 / 题数 / 题型），不含房间码 */
  room: Omit<PkLobbyRoomInfo, 'waitingSince'> | null;
  /** 进入等待状态的时刻，由服务端在状态切到 waiting 时写入，客户端不可伪造 */
  waitingSince: number | null;
  hidden: boolean;
  lastRequestAt: number;
  /** presence/resync 限频窗口（随附件休眠恢复，重连不重置 join 限频同理）。 */
  presenceTimes?: number[];
  resyncTimes?: number[];
  /** 随申请者的 socket 一起休眠恢复，不依赖常驻内存。 */
  pending?: PendingRequest;
}

interface PendingRequest {
  requestId: string;
  fromId: string;
  hostId: string;
  roomCode: string;
  expiresAt: number;
}

interface LobbyConnections {
  clients: Map<WebSocket, LobbyAttachment>;
  seq: number;
}

const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const STATUSES: PkLobbyStatus[] = ['idle', 'waiting', 'playing'];
const QUESTION_TYPES: PkQuestionType[] = ['single', 'multi', 'judge'];
const MAX_NAME = 80;
const REQUEST_INTERVAL = 5_000;
const REQUEST_TTL = 60_000;
// 大厅身份凭证：playerId 首次连接时认领，DO 只存 token 哈希；之后同 ID
// 连接必须出示 token，否则拒绝且不踢在线连接——报出公开 playerId 不再能冒充。
const LOBBY_TOKEN_PREFIX = 'lobbytok:';
const LOBBY_TOKEN_RE = /^[a-f0-9]{64}$/;
// 凭证行带最近连接时间（hash:seenAtMs），alarm 周期清理长期未见的行：
// 此前每个新 playerId 都永久落一行，轮换 ID 的脚本可让 DO 存储无界增长。
// 过期行删除后该 playerId 下次连接按首连重新认领并下发新 token（与凭证丢失轮换同口径）。
const LOBBY_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const LOBBY_TOKEN_REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
const LOBBY_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const LOBBY_SWEEP_PAGE = 500;

function parseLobbyTokenRow(raw: string | undefined): { hash: string; seenAt: number } | null {
  if (!raw) return null;
  const [hash, seen] = raw.split(':');
  if (!LOBBY_TOKEN_RE.test(hash)) return null;
  const seenAt = Number(seen);
  // 旧格式只有哈希、无时间：seenAt=0，验证通过后在连接时补戳，不误删存量身份。
  return { hash, seenAt: Number.isFinite(seenAt) && seenAt > 0 ? seenAt : 0 };
}
// presence 广播全员、resync 回全量快照，都是放大面：每连接滑动窗口限频。
const PRESENCE_LIMIT = 30;
const RESYNC_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

function rateExceeded(times: number[] | undefined, limit: number, now: number): number[] | null {
  const kept = (times ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (kept.length >= limit) return null;
  kept.push(now);
  return kept;
}

function json(data: PkLobbyServerMessage, status = 200): Response {
  return Response.json(data, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStatus(value: unknown): value is PkLobbyStatus {
  return typeof value === 'string' && STATUSES.includes(value as PkLobbyStatus);
}

function isRoomInfo(value: unknown): value is Omit<PkLobbyRoomInfo, 'waitingSince'> {
  if (!isRecord(value)) return false;
  return (
    typeof value.subject === 'string' &&
    typeof value.questionCount === 'number' &&
    Number.isInteger(value.questionCount) &&
    value.questionCount > 0 &&
    value.questionCount <= 20 &&
    value.subject.length <= 40 &&
    Array.isArray(value.types) &&
    value.types.length > 0 && value.types.length <= 3 && new Set(value.types).size === value.types.length &&
    value.types.every((item) => QUESTION_TYPES.includes(item as PkQuestionType))
  );
}

/** 快照与增量共用白名单，不能展开客户端传入的 room 或把申请、房间码带上看台。 */
function publicEntry(meta: LobbyAttachment | null): PkLobbyEntry | null {
  if (!meta || meta.hidden) return null;
  const { playerId, name, status, bankTitle, room, waitingSince } = meta;
  return {
    playerId, name, status, bankTitle,
    room: status === 'waiting' && room ? {
      subject: room.subject, questionCount: room.questionCount, types: room.types,
      waitingSince: waitingSince ?? Date.now(),
    } : null,
  };
}

export class PkLobby extends DurableObject<WorkerBindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/ws') {
      return json({ type: 'error', message: 'Not Found' }, 404);
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return json({ type: 'error', message: 'Upgrade Required' }, 426);
    }

    const playerId = url.searchParams.get('playerId') ?? '';
    if (!PLAYER_ID_RE.test(playerId)) {
      return json({ type: 'error', message: '连接信息无效，请刷新后重试' }, 400);
    }
    const name = normalizePkName(url.searchParams.get('name'));
    const presented = url.searchParams.get('lt') ?? '';
    // 认领检查与写入必须串行，否则两个首连可同时认领同一 playerId。
    return this.ctx.blockConcurrencyWhile(async () => {
    const claimed = parseLobbyTokenRow(await this.ctx.storage.get<string>(LOBBY_TOKEN_PREFIX + playerId));
    let issuedToken: string | undefined;
    const now = Date.now();
    if (claimed) {
      if (!LOBBY_TOKEN_RE.test(presented) || (await sha256(presented)) !== claimed.hash) {
        return json({ type: 'error', message: '大厅身份凭证无效，请刷新后重试' }, 403);
      }
      // 旧格式补戳 / 长期未刷新才写，避免每次连接都落盘。
      if (now - claimed.seenAt > LOBBY_TOKEN_REFRESH_MS) {
        await this.ctx.storage.put(LOBBY_TOKEN_PREFIX + playerId, `${claimed.hash}:${now}`);
      }
    } else {
      issuedToken = randomHex(32);
      await this.ctx.storage.put(LOBBY_TOKEN_PREFIX + playerId, `${await sha256(issuedToken)}:${now}`);
    }
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(now + LOBBY_SWEEP_INTERVAL_MS);
    }

    // 同一身份只保留最新连接，避免旧页面继续接收大厅消息（凭证已验，确为本人）。
    let previous: LobbyAttachment | null = null;
    for (const socket of this.ctx.getWebSockets(playerId)) {
      // 旧连接可能已在关闭中，仍需收回上次公开的席位，尤其是新标签页选择隐身时。
      const old = this.detach(socket);
      if (old) {
        previous = old;
        this.cancelPlayerRequests(old);
      }
      try {
        socket.close(4001, '同一玩家已建立新连接');
      } catch {
        // 已关闭的连接无需处理。
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const delta = url.searchParams.get('cap') === 'delta';
    const attachment: LobbyAttachment = {
      delta,
      playerId,
      name,
      status: 'idle',
      bankTitle: null,
      roomCode: null,
      room: null,
      waitingSince: null,
      // 新客户端打开后立即发 presence，收到前不短暂公布隐身用户或错误的 idle。
      hidden: delta,
      // join_request 限频随身份延续，重连不能绕过 5s 间隔。
      lastRequestAt: previous?.lastRequestAt ?? 0,
      presenceTimes: previous?.presenceTimes,
      resyncTimes: previous?.resyncTimes,
    };

    this.ctx.acceptWebSocket(server, [playerId]);
    this.publish(server, previous, attachment, true, undefined, issuedToken);

    return new Response(null, { status: 101, webSocket: client });
    });
  }

  /** 周期清理 180 天未连接的凭证行；一页扫不完时短间隔续扫。 */
  async alarm(): Promise<void> {
    const now = Date.now();
    const rows = await this.ctx.storage.list<string>({
      prefix: LOBBY_TOKEN_PREFIX,
      limit: LOBBY_SWEEP_PAGE,
    });
    const expired: string[] = [];
    for (const [key, raw] of rows) {
      const row = parseLobbyTokenRow(raw);
      // 无时间戳的旧格式行不在此删：等本人下次连接补戳后再按 TTL 计。
      if (row && row.seenAt > 0 && now - row.seenAt > LOBBY_TOKEN_TTL_MS) expired.push(key);
    }
    if (expired.length) await this.ctx.storage.delete(expired);
    await this.ctx.storage.setAlarm(
      now + (rows.size >= LOBBY_SWEEP_PAGE ? 60_000 : LOBBY_SWEEP_INTERVAL_MS),
    );
  }

  async webSocketMessage(
    webSocket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    // 二进制消息不属于大厅协议，直接忽略。合法消息只有 presence/申请，
    // 超长帧在 JSON 解析前丢弃，避免单连接用大帧白耗 DO CPU。
    if (typeof message !== 'string' || message.length > 16_384 || webSocket.readyState !== WebSocket.OPEN) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.send(webSocket, { type: 'error', message: '消息不是有效 JSON' });
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      this.send(webSocket, { type: 'error', message: '消息格式无效' });
      return;
    }

    // 同一消息的申请清理、序号和名单共用一次附件读取，resync 只回复请求方。
    const online = this.connections();
    const attachment = online.clients.get(webSocket);
    if (!attachment) return;
    if (parsed.type === 'resync') {
      const times = rateExceeded(attachment.resyncTimes, RESYNC_LIMIT, Date.now());
      if (!times) return; // 超限静默丢弃，避免错误帧本身成为放大面
      attachment.resyncTimes = times;
      webSocket.serializeAttachment(attachment);
      this.sendSnapshot(webSocket, attachment, this.buildEntries(online.clients), online.seq);
      return;
    }
    const now = Date.now();
    this.cancelRequests((pending) => pending.expiresAt <= now, online.clients);

    switch (parsed.type) {
      case 'presence':
        this.handlePresence(webSocket, attachment, parsed, online);
        break;
      case 'join_request':
        this.handleJoinRequest(webSocket, attachment, parsed);
        break;
      case 'join_cancel':
        this.handleJoinCancel(webSocket, attachment, parsed);
        break;
      case 'join_response':
        this.handleJoinResponse(webSocket, attachment, parsed);
        break;
      default:
        this.send(webSocket, { type: 'error', message: '未知消息类型' });
    }
  }

  async webSocketClose(
    webSocket: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    try {
      webSocket.close(code, reason);
    } catch {
      // Hibernation API 可能已关闭该 socket。
    }
    this.handleDeparture(webSocket);
  }

  async webSocketError(webSocket: WebSocket): Promise<void> {
    try {
      webSocket.close(1011, 'WebSocket 错误');
    } catch {
      // 连接已失效时无需重复关闭。
    }
    this.handleDeparture(webSocket);
  }

  private attachmentOf(socket: WebSocket): LobbyAttachment | null {
    try {
      const value = socket.deserializeAttachment();
      return isRecord(value) && typeof value.playerId === 'string'
        ? (value as unknown as LobbyAttachment)
        : null;
    } catch {
      return null;
    }
  }

  private detach(socket: WebSocket): LobbyAttachment | null {
    const meta = this.attachmentOf(socket);
    if (meta) {
      try {
        // 顶号、error、close 可能先后到达。已处理的连接不能再发一次 leave 或撤回后来的申请。
        socket.serializeAttachment(null);
      } catch {
        // 运行时可能已经移除了关闭连接的附件。
      }
    }
    return meta;
  }

  private send(socket: WebSocket, message: PkLobbyServerMessage | string): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(typeof message === 'string' ? message : JSON.stringify(message));
    } catch {
      // 发送失败将由 close/error 生命周期清理。
    }
  }

  private connections(): LobbyConnections {
    const clients = new Map<WebSocket, LobbyAttachment>();
    let seq = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const meta = this.attachmentOf(socket);
      if (!meta) continue;
      // 等待 close 回调的连接仍可能持有最新序号，但不再是收件人。
      seq = Math.max(seq, meta.seq ?? 0);
      if (socket.readyState === WebSocket.OPEN) clients.set(socket, meta);
    }
    return { clients, seq };
  }

  private buildEntries(clients: Map<WebSocket, LobbyAttachment>): PkLobbyEntry[] {
    const latest = new Map<string, LobbyAttachment>();
    for (const meta of clients.values()) latest.set(meta.playerId, meta);
    return [...latest.values()].map(publicEntry).filter((e) => e !== null).sort(compareLobbyEntries);
  }

  private sendSnapshot(socket: WebSocket, meta: LobbyAttachment, entries: PkLobbyEntry[], seq: number, lobbyToken?: string): void {
    // lobbyToken 只在认领首连的快照里下发一次，之后靠客户端本地保存出示。
    this.send(socket, { type: 'lobby_state', entries, youId: meta.playerId, seq: meta.delta ? seq : undefined, ...(lobbyToken ? { lobbyToken } : {}) });
  }

  private publish(
    socket: WebSocket,
    before: LobbyAttachment | null,
    after: LobbyAttachment | null,
    initial = false,
    { clients, seq: activeSeq } = this.connections(),
    issuedToken?: string,
  ): void {
    const prev = publicEntry(before);
    const entry = publicEntry(after);
    const changed = JSON.stringify(prev) !== JSON.stringify(entry);
    const seq = Math.max(activeSeq, before?.seq ?? 0) + Number(changed);

    // 只在变化者已有的附件中带上最新序号。离线时由一个仍在场的连接接续，休眠无需写 DO 存储。
    if (after) {
      after.seq = seq;
      socket.serializeAttachment(after);
      clients.set(socket, after);
    } else if (seq > activeSeq) {
      const survivor = clients.entries().next().value;
      if (survivor) survivor[0].serializeAttachment({ ...survivor[1], seq });
    }

    let delta: PkLobbyDelta | undefined;
    if (changed && entry) delta = { type: 'lobby_delta', seq, op: prev ? 'update' : 'join', entry };
    else if (changed && prev) delta = { type: 'lobby_delta', seq, op: 'leave', playerId: prev.playerId };
    const frame = delta && JSON.stringify(delta);
    let entries: PkLobbyEntry[] | undefined;
    for (const [target, meta] of clients) {
      if ((initial && target === socket) || (frame && !meta.delta)) {
        entries ??= this.buildEntries(clients);
        this.sendSnapshot(target, meta, entries, seq, initial && target === socket ? issuedToken : undefined);
      } else if (frame) {
        this.send(target, frame);
      }
    }
  }

  private handlePresence(
    socket: WebSocket,
    attachment: LobbyAttachment,
    message: Record<string, unknown>,
    online: LobbyConnections,
  ): void {
    if (
      !isStatus(message.status) ||
      typeof message.hidden !== 'boolean' ||
      (message.bankTitle !== null && typeof message.bankTitle !== 'string') ||
      (message.roomCode !== null && typeof message.roomCode !== 'string')
    ) {
      this.send(socket, { type: 'error', message: 'presence 参数无效' });
      return;
    }

    // room 为可选字段：旧客户端不传，看台上就只显示昵称。
    if (message.room !== undefined && message.room !== null && !isRoomInfo(message.room)) {
      this.send(socket, { type: 'error', message: 'presence 参数无效' });
      return;
    }

    const roomCode =
      typeof message.roomCode === 'string' && ROOM_CODE_RE.test(message.roomCode)
        ? message.roomCode
        : null;
    const waiting = message.status === 'waiting' && roomCode !== null;
    // 只有「重新开始等待」才重置计时：同一房间的重复上报保持原等待时长。
    const waitingSince =
      waiting && attachment.waitingSince !== null && attachment.roomCode === roomCode
        ? attachment.waitingSince
        : waiting
          ? Date.now()
          : null;

    const presenceTimes = rateExceeded(attachment.presenceTimes, PRESENCE_LIMIT, Date.now());
    if (!presenceTimes) return;
    const next: LobbyAttachment = {
      ...attachment,
      presenceTimes,
      name: normalizePkName(message.name),
      status: waiting ? 'waiting' : message.status,
      bankTitle:
        typeof message.bankTitle === 'string'
          ? message.bankTitle.slice(0, MAX_NAME)
          : null,
      roomCode,
      room: waiting && isRoomInfo(message.room) ? {
        subject: message.room.subject, questionCount: message.room.questionCount, types: message.room.types,
      } : null,
      waitingSince,
      hidden: message.hidden,
    };
    if (JSON.stringify({ ...attachment, presenceTimes: undefined }) ===
        JSON.stringify({ ...next, presenceTimes: undefined })) {
      // 内容没变不广播，但限频计数要落附件。
      socket.serializeAttachment(next);
      return;
    }

    // 切房即使看台文案没变，也要撤销旧房间的申请。
    if (attachment.status === 'waiting' && (message.hidden || !waiting || attachment.roomCode !== roomCode)) {
      this.cancelRequests((pending) => pending.hostId === attachment.playerId, online.clients);
    }
    this.publish(socket, attachment, next, false, online);
  }

  private handleJoinRequest(
    socket: WebSocket,
    attachment: LobbyAttachment,
    message: Record<string, unknown>,
  ): void {
    const targetId = message.targetId;
    if (typeof targetId !== 'string' || targetId === attachment.playerId) {
      this.send(socket, { type: 'error', message: '申请目标无效' });
      return;
    }

    const targetSockets = this.socketsOf(targetId);
    const target = targetSockets
      .map((item) => this.attachmentOf(item))
      .find((item): item is LobbyAttachment => item !== null);

    if (
      !target ||
      target.hidden || attachment.status !== 'idle' || target.status !== 'waiting' ||
      !target.roomCode ||
      !ROOM_CODE_RE.test(target.roomCode)
    ) {
      this.send(socket, { type: 'error', message: '目标当前不可加入' });
      return;
    }

    const now = Date.now();
    if (now - attachment.lastRequestAt < REQUEST_INTERVAL) {
      this.send(socket, { type: 'error', message: '申请过于频繁，请稍后再试' });
      return;
    }

    const requestId = crypto.randomUUID();
    if (attachment.pending) this.notifyCancellation(attachment.pending);
    socket.serializeAttachment({
      ...attachment,
      lastRequestAt: now,
      pending: {
        requestId, fromId: attachment.playerId, hostId: targetId,
        roomCode: target.roomCode, expiresAt: now + REQUEST_TTL,
      },
    } satisfies LobbyAttachment);

    for (const targetSocket of targetSockets) {
      this.send(targetSocket, {
        type: 'join_request',
        requestId,
        fromId: attachment.playerId,
        fromName: attachment.name,
      });
    }
  }

  private handleJoinResponse(
    socket: WebSocket,
    attachment: LobbyAttachment,
    message: Record<string, unknown>,
  ): void {
    const { requestId, toId, approved } = message;
    if (
      typeof requestId !== 'string' ||
      typeof toId !== 'string' ||
      typeof approved !== 'boolean'
    ) {
      this.send(socket, { type: 'error', message: 'join_response 参数无效' });
      return;
    }

    const applicant = this.socketsOf(toId).find((s) => this.attachmentOf(s)?.pending?.requestId === requestId);
    const state = applicant && this.attachmentOf(applicant);
    const pending = state?.pending;
    if (!applicant || !state || !pending || pending.expiresAt <= Date.now() ||
        pending.hostId !== attachment.playerId || pending.roomCode !== attachment.roomCode ||
        attachment.hidden || attachment.status !== 'waiting') {
      this.send(socket, { type: 'error', message: '申请已失效' });
      return;
    }
    delete state.pending;
    applicant.serializeAttachment(state);
    this.send(applicant, approved
      ? { type: 'join_approved', roomCode: pending.roomCode, hostName: attachment.name }
      : { type: 'join_rejected', hostName: attachment.name });
  }

  private handleJoinCancel(
    socket: WebSocket,
    attachment: LobbyAttachment,
    message: Record<string, unknown>,
  ): void {
    const targetId = message.targetId;
    if (typeof targetId !== 'string') {
      this.send(socket, { type: 'error', message: 'join_cancel 参数无效' });
      return;
    }
    this.cancelRequests(
      (pending) => pending.fromId === attachment.playerId && pending.hostId === targetId,
    );
  }

  /**
   * 撤回申请并同时通知双方：房主收起横幅，申请人结束「等待房主同意」。
   * 申请人已断线时其通知自然发不出去。
   */
  private cancelRequests(where: (pending: PendingRequest) => boolean, clients = this.connections().clients): void {
    for (const [socket, state] of clients) {
      if (!state.pending || !where(state.pending)) continue;
      const { pending } = state;
      delete state.pending;
      socket.serializeAttachment(state);
      this.notifyCancellation(pending);
    }
  }

  private notifyCancellation({ hostId, fromId, requestId }: PendingRequest): void {
    for (const socket of [...this.socketsOf(hostId), ...this.socketsOf(fromId)]) {
      this.send(socket, { type: 'join_cancelled', requestId, fromId });
    }
  }

  private socketsOf(playerId: string): WebSocket[] {
    if (!PLAYER_ID_RE.test(playerId)) return [];
    return this.ctx.getWebSockets(playerId).filter((s) => s.readyState === WebSocket.OPEN);
  }

  private cancelPlayerRequests(gone: LobbyAttachment): void {
    if (gone.pending) this.notifyCancellation(gone.pending);
    this.cancelRequests((pending) => pending.hostId === gone.playerId);
  }

  private handleDeparture(socket: WebSocket): void {
    const gone = this.detach(socket);
    // 旧标签页迟到的 close 不能让新连接下线或撤走新申请。
    if (!gone || this.socketsOf(gone.playerId).length) return;
    this.cancelPlayerRequests(gone);
    this.publish(socket, gone, null);
  }
}
