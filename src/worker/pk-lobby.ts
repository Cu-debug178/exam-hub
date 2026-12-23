import { DurableObject } from 'cloudflare:workers';
import type { WorkerBindings } from './types';
import type {
  PkLobbyEntry,
  PkLobbyServerMessage,
  PkLobbyStatus,
} from '../shared/types';
import { isImpersonatingOwner, sanitizeNickname } from '../shared/nickname';

interface LobbyAttachment {
  playerId: string;
  name: string;
  status: PkLobbyStatus;
  bankTitle: string | null;
  roomCode: string | null;
  hidden: boolean;
  lastRequestAt: number;
}

interface PendingRequest {
  fromId: string;
  hostId: string;
  roomCode: string;
  expiresAt: number;
}

const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const STATUSES: PkLobbyStatus[] = ['idle', 'waiting', 'playing'];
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
  if (!cleaned || isImpersonatingOwner(cleaned)) return '同学';
  return cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStatus(value: unknown): value is PkLobbyStatus {
  return typeof value === 'string' && STATUSES.includes(value as PkLobbyStatus);
}

export class PkLobby extends DurableObject<WorkerBindings> {
  // 仅保存短期申请；DO 休眠后丢失是可接受的，房间码仍由房间连接确认。
  private readonly pendingRequests = new Map<string, PendingRequest>();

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
    this.removeExpiredRequests();

    switch (parsed.type) {
      case 'presence':
        this.handlePresence(webSocket, attachment, parsed);
        break;
      case 'join_request':
        this.handleJoinRequest(webSocket, attachment, parsed);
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
    this.broadcastState();
  }

  async webSocketError(webSocket: WebSocket): Promise<void> {
    try {
      webSocket.close(1011, 'WebSocket 错误');
    } catch {
      // 连接已失效时无需重复关闭。
    }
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

    const roomCode =
      typeof message.roomCode === 'string' && ROOM_CODE_RE.test(message.roomCode)
        ? message.roomCode
        : null;

    socket.serializeAttachment({
      ...attachment,
      name: cleanName(message.name),
      status: message.status,
      bankTitle:
        typeof message.bankTitle === 'string'
          ? message.bankTitle.slice(0, 80)
          : null,
      roomCode,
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
      target.status !== 'waiting' ||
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

    socket.serializeAttachment({ ...attachment, lastRequestAt: now });
    const requestId = crypto.randomUUID();
    this.pendingRequests.set(requestId, {
      fromId: attachment.playerId,
      hostId: targetId,
      roomCode: target.roomCode,
      expiresAt: now + REQUEST_TTL,
    });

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

    const pending = this.pendingRequests.get(requestId);
    if (!pending || pending.expiresAt <= Date.now()) {
      this.pendingRequests.delete(requestId);
      this.send(socket, { type: 'error', message: '申请已失效' });
      return;
    }
    if (pending.hostId !== attachment.playerId || pending.fromId !== toId) {
      this.send(socket, { type: 'error', message: '无权处理该申请' });
      return;
    }

    this.pendingRequests.delete(requestId);
    const accepted = approved && ROOM_CODE_RE.test(pending.roomCode);

    // 房间码取申请时记录的值，客户端响应中的值只用于确认格式。
    for (const applicant of this.openSockets()) {
      if (this.attachmentOf(applicant)?.playerId !== pending.fromId) continue;
      this.send(
        applicant,
        accepted
          ? {
              type: 'join_approved',
              roomCode: pending.roomCode,
              hostName: attachment.name,
            }
          : { type: 'join_rejected', hostName: attachment.name },
      );
    }
  }

  private removeExpiredRequests(): void {
    const now = Date.now();
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.expiresAt <= now) this.pendingRequests.delete(requestId);
    }
  }
}
