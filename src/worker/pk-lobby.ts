import { DurableObject } from 'cloudflare:workers';
import type { WorkerBindings } from './types';
import type {
  PkLobbyEntry,
  PkLobbyRoomInfo,
  PkLobbyServerMessage,
  PkLobbyStatus,
  PkQuestionType,
} from '../shared/types';
import { nicknameBlockError, sanitizeNickname } from '../shared/nickname';

interface LobbyAttachment {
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

const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const STATUSES: PkLobbyStatus[] = ['idle', 'waiting', 'playing'];
const QUESTION_TYPES: PkQuestionType[] = ['single', 'multi', 'judge'];
const MAX_NAME = 80;
const STATUS_ORDER: Record<PkLobbyStatus, number> = {
  waiting: 0,
  idle: 1,
  playing: 2,
};
const REQUEST_INTERVAL = 5_000;
const REQUEST_TTL = 60_000;

function json(data: PkLobbyServerMessage, status = 200): Response {
  return Response.json(data, { status });
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return '同学';
  const cleaned = sanitizeNickname(value.replace(/\s+/g, ' ').trim()).slice(0, 20);
  if (!cleaned || nicknameBlockError(cleaned)) return '同学';
  return cleaned;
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
    value.questionCount <= 200 &&
    Array.isArray(value.types) &&
    value.types.length > 0 &&
    value.types.every((item) => QUESTION_TYPES.includes(item as PkQuestionType))
  );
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
      return json({ type: 'error', message: 'playerId 无效' }, 400);
    }
    const name = cleanName(url.searchParams.get('name'));

    // 同一身份只保留最新连接，避免旧页面继续接收大厅消息。
    for (const socket of this.ctx.getWebSockets(playerId)) {
      try {
        socket.close(4001, '同一玩家已建立新连接');
      } catch {
        // 已关闭的连接无需处理。
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const attachment: LobbyAttachment = {
      playerId,
      name,
      status: 'idle',
      bankTitle: null,
      roomCode: null,
      room: null,
      waitingSince: null,
      hidden: false,
      lastRequestAt: 0,
    };

    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment(attachment);
    this.broadcastState();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(
    webSocket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    // 二进制消息不属于大厅协议，直接忽略。
    if (typeof message !== 'string') return;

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

    const attachment = this.attachmentOf(webSocket);
    if (!attachment) return;
    this.cancelRequests((pending) => pending.expiresAt <= Date.now());
    // 清理过期申请可能刷新了本连接的 attachment。
    if (attachment.pending && attachment.pending.expiresAt <= Date.now()) delete attachment.pending;

    switch (parsed.type) {
      case 'presence':
        this.handlePresence(webSocket, attachment, parsed);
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
    this.dropRequestsOfGonePlayers(webSocket);
    this.broadcastState();
  }

  async webSocketError(webSocket: WebSocket): Promise<void> {
    try {
      webSocket.close(1011, 'WebSocket 错误');
    } catch {
      // 连接已失效时无需重复关闭。
    }
    this.dropRequestsOfGonePlayers(webSocket);
    this.broadcastState();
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

  private send(socket: WebSocket, message: PkLobbyServerMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // 发送失败将由 close/error 生命周期清理。
    }
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter(
      (socket) => socket.readyState === WebSocket.OPEN,
    );
  }

  private buildEntries(): PkLobbyEntry[] {
    const latest = new Map<string, LobbyAttachment>();

    // 后遍历到的连接视为更新连接，用于同 playerId 去重。
    for (const socket of this.openSockets()) {
      const attachment = this.attachmentOf(socket);
      if (attachment) latest.set(attachment.playerId, attachment);
    }

    return [...latest.values()]
      .filter((item) => !item.hidden)
      .map((item) => ({
        playerId: item.playerId,
        name: item.name,
        status: item.status,
        bankTitle: item.bankTitle,
        room:
          item.status === 'waiting' && item.room
            ? { ...item.room, waitingSince: item.waitingSince ?? Date.now() }
            : null,
        // entry 不下发房间码，防绕过申请直接进房；同意后单独发给申请者。
      }))
      .sort(
        (a, b) =>
          STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
          a.name.localeCompare(b.name, 'zh-CN'),
      );
  }

  private broadcastState(): void {
    const entries = this.buildEntries();
    for (const socket of this.openSockets()) {
      const attachment = this.attachmentOf(socket);
      if (!attachment) continue;
      this.send(socket, {
        type: 'lobby_state',
        entries,
        youId: attachment.playerId,
      });
    }
  }

  private handlePresence(
    socket: WebSocket,
    attachment: LobbyAttachment,
    message: Record<string, unknown>,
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

    // 房主不再等待（取消或离开原房间）后，指向旧房间的申请一并作废。
    if (message.hidden || !waiting || attachment.roomCode !== roomCode) {
      this.cancelRequests((pending) => pending.hostId === attachment.playerId);
    }

    socket.serializeAttachment({
      ...attachment,
      name: cleanName(message.name),
      status: waiting ? 'waiting' : message.status,
      bankTitle:
        typeof message.bankTitle === 'string'
          ? message.bankTitle.slice(0, MAX_NAME)
          : null,
      roomCode,
      room: waiting && isRoomInfo(message.room) ? message.room : null,
      waitingSince,
      hidden: message.hidden,
    } satisfies LobbyAttachment);
    this.broadcastState();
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

    const targetSockets = this.openSockets().filter(
      (item) => this.attachmentOf(item)?.playerId === targetId,
    );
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
  private cancelRequests(where: (pending: PendingRequest) => boolean): void {
    for (const socket of this.openSockets()) {
      const state = this.attachmentOf(socket);
      if (!state?.pending || !where(state.pending)) continue;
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
    return this.openSockets().filter(
      (item) => this.attachmentOf(item)?.playerId === playerId,
    );
  }

  private dropRequestsOfGonePlayers(socket: WebSocket): void {
    const gone = this.attachmentOf(socket);
    if (!gone) return;
    if (gone.pending) this.notifyCancellation(gone.pending);
    this.cancelRequests((pending) => pending.hostId === gone.playerId);
  }
}
