import type {
  PkLobbyEntry,
  PkLobbyRoomInfo,
  PkLobbyServerMessage,
  PkLobbyStatus,
} from '../../shared/types';
import { mergeLobbyDelta } from '../../shared/pk-delta';
import { showToast } from './modern-ui';
import { getOrCreatePkPlayerId, getPkLobbyToken, getSavedPkName, rotatePkPlayerId, savePkLobbyToken, savePkName } from './pk';

/**
 * PK 大厅客户端单例：连接跨页面存活（大厅 → 房间），这样房主在房间里
 * 等人时仍能收到申请、看台也能看到「对战中」。离开 PK 相关页面时由
 * App 调用 disconnect，避免全站常驻一条无用连接。
 */

export interface PkLobbyIncomingRequest {
  requestId: string;
  fromId: string;
  fromName: string;
}

type ConnStatus = 'idle' | 'connecting' | 'connected' | 'closed';

let connStatus = $state<ConnStatus>('idle');
let entries = $state<PkLobbyEntry[]>([]);
let youId = $state('');
let incomingRequests = $state<PkLobbyIncomingRequest[]>([]);
let pendingTargetId = $state<string | null>(null);
let approvedRoomCode = $state<string | null>(null);
let myStatus = $state<PkLobbyStatus>('idle');
let myRoomCode = $state<string | null>(null);
let myBankTitle = $state<string | null>(null);
let myRoom = $state<RoomBrief | null>(null);
let hidden = $state(false);
let name = $state('');

let ws: WebSocket | null = null;
let lobbySeq: number | undefined;
let awaitingResync = false;
let intentionalClose = false;
let reconnectCount = 0;
let handshakeFailures = 0;
let identityRotated = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

const MAX_RECONNECT = 5;
/** 房主 60s 内不处理，服务端会让申请过期；客户端提前一点收起「等待房主同意」。 */
const REQUEST_TIMEOUT_MS = 55_000;

type RoomBrief = Omit<PkLobbyRoomInfo, 'waitingSince'>;

function sendPresence(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      type: 'presence',
      name: name || '同学',
      status: myStatus,
      bankTitle: myBankTitle,
      roomCode: myRoomCode,
      hidden,
      room: myStatus === 'waiting' ? myRoom : null,
    })
  );
}

function clearPending(): void {
  pendingTargetId = null;
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

function handleMessage(msg: PkLobbyServerMessage): void {
  switch (msg.type) {
    case 'lobby_state':
      if (msg.lobbyToken) savePkLobbyToken(msg.youId, msg.lobbyToken);
      entries = msg.entries;
      youId = msg.youId;
      lobbySeq = msg.seq;
      awaitingResync = false;
      break;
    case 'lobby_delta':
      if (awaitingResync || (lobbySeq !== undefined && msg.seq <= lobbySeq)) break;
      if (lobbySeq === undefined || msg.seq !== lobbySeq + 1) {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resync' }));
          awaitingResync = true;
        }
        break;
      }
      entries = mergeLobbyDelta(entries, msg);
      lobbySeq = msg.seq;
      break;
    case 'join_request':
      if (!incomingRequests.some((r) => r.requestId === msg.requestId)) {
        incomingRequests = [
          ...incomingRequests,
          { requestId: msg.requestId, fromId: msg.fromId, fromName: msg.fromName },
        ];
      }
      break;
    case 'join_cancelled':
      // 同一条消息发给双方：房主据此收起横幅；申请人（fromId 是自己）据此
      // 结束「等待房主同意」——自己点取消后立刻生效，不必等服务端确认。
      if (msg.fromId === youId) {
        clearPending();
      } else {
        incomingRequests = incomingRequests.filter((r) => r.requestId !== msg.requestId);
      }
      break;
    case 'join_approved':
      if (!pendingTargetId) return;
      clearPending();
      approvedRoomCode = msg.roomCode;
      showToast(`${msg.hostName} 同意了，正在进入房间`);
      break;
    case 'join_rejected':
      clearPending();
      showToast(`${msg.hostName} 拒绝了申请`);
      break;
    case 'error':
      clearPending();
      showToast(msg.message);
      break;
  }
}

function openSocket(): void {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const playerId = getOrCreatePkPlayerId();
  const params = new URLSearchParams({
    playerId,
    name: name || '同学',
    cap: 'delta',
  });
  const lobbyToken = getPkLobbyToken(playerId);
  if (lobbyToken) params.set('lt', lobbyToken);
  lobbySeq = undefined;
  awaitingResync = false;
  connStatus = 'connecting';
  const socket = new WebSocket(`${proto}//${window.location.host}/api/pk/lobby/ws?${params}`);

  ws = socket;
  let opened = false;
  let handshakeTimedOut = false;
  // 握手挂起时主动关闭并重连；超时不代表凭证被拒，不能据此轮换身份。
  const handshakeTimer = setTimeout(() => {
    if (ws === socket && socket.readyState === WebSocket.CONNECTING) {
      handshakeTimedOut = true;
      socket.close();
    }
  }, 15_000);
  socket.onopen = () => {
    clearTimeout(handshakeTimer);
    if (ws !== socket) return;
    opened = true;
    handshakeFailures = 0;
    connStatus = 'connected';
    reconnectCount = 0;
    sendPresence();
  };
  socket.onmessage = (event) => {
    if (ws !== socket) return;
    try {
      handleMessage(JSON.parse(String(event.data)) as PkLobbyServerMessage);
    } catch {
      // 非 JSON 消息忽略，不让坏包打断大厅
    }
  };
  socket.onclose = (event) => {
    clearTimeout(handshakeTimer);
    if (ws !== socket) return;
    ws = null;
    clearPending();
    incomingRequests = [];
    entries = [];
    if (intentionalClose) {
      connStatus = 'idle';
      return;
    }
    connStatus = 'closed';
    // 4001 = 被新标签页顶掉，再重连会和新页互相踢，直接停
    if (event.code === 4001) return;
    // 握手阶段就被拒（JS 看不到 HTTP 状态）且连败两次：多半是本机
    // playerId 已被认领但凭证丢失，旧身份永远进不去。轮换新身份重试
    // 一次；服务端真故障时新身份同样连不上，随后走正常重连上限停下。
    if (!opened && !handshakeTimedOut && ++handshakeFailures >= 2 && !identityRotated) {
      identityRotated = true;
      handshakeFailures = 0;
      reconnectCount = 0;
      rotatePkPlayerId();
      reconnectTimer = setTimeout(openSocket, 500);
      return;
    }
    if (reconnectCount >= MAX_RECONNECT) return;
    reconnectCount += 1;
    reconnectTimer = setTimeout(openSocket, 2000);
  };
  socket.onerror = () => {
    // close 事件随后处理重连
  };
}

export const pkLobbyStore = {
  get connStatus(): ConnStatus {
    return connStatus;
  },
  get entries(): PkLobbyEntry[] {
    return entries;
  },
  get youId(): string {
    return youId;
  },
  get incomingRequests(): PkLobbyIncomingRequest[] {
    return incomingRequests;
  },
  get pendingTargetId(): string | null {
    return pendingTargetId;
  },
  get approvedRoomCode(): string | null {
    return approvedRoomCode;
  },
  get myStatus(): PkLobbyStatus {
    return myStatus;
  },
  get myRoomCode(): string | null {
    return myRoomCode;
  },
  get myBankTitle(): string | null {
    return myBankTitle;
  },
  get myRoom(): RoomBrief | null {
    return myRoom;
  },
  get myWaitingSince(): number | null {
    return entries.find((item) => item.playerId === youId)?.room?.waitingSince ?? null;
  },
  get hidden(): boolean {
    return hidden;
  },
  get name(): string {
    return name;
  },
  get connected(): boolean {
    return connStatus === 'connected' || connStatus === 'connecting';
  },

  connect(nextName?: string): void {
    if (nextName?.trim()) {
      name = savePkName(nextName);
    } else if (!name) {
      name = getSavedPkName();
    }
    intentionalClose = false;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      sendPresence();
      return;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectCount = 0;
    handshakeFailures = 0;
    identityRotated = false;
    openSocket();
  },

  disconnect(): void {
    intentionalClose = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearPending();
    approvedRoomCode = null;
    youId = '';
    ws?.close();
    ws = null;
    connStatus = 'idle';
    entries = [];
    incomingRequests = [];
    myStatus = 'idle';
    myRoomCode = null;
    myBankTitle = null;
    myRoom = null;
  },

  setPresence(patch: {
    status?: PkLobbyStatus;
    bankTitle?: string | null;
    roomCode?: string | null;
    room?: RoomBrief | null;
    hidden?: boolean;
    name?: string;
  }): void {
    if (patch.status && patch.status !== 'waiting') incomingRequests = [];
    if (patch.status !== undefined) myStatus = patch.status;
    if (patch.bankTitle !== undefined) myBankTitle = patch.bankTitle;
    if (patch.roomCode !== undefined) myRoomCode = patch.roomCode;
    if (patch.room !== undefined) myRoom = patch.room;
    if (patch.hidden !== undefined) hidden = patch.hidden;
    if (patch.name !== undefined && patch.name.trim()) name = savePkName(patch.name);
    sendPresence();
  },

  requestJoin(targetId: string): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showToast('大厅未连接，请稍后再试');
      return;
    }
    clearPending();
    pendingTargetId = targetId;
    ws.send(JSON.stringify({ type: 'join_request', targetId }));
    pendingTimer = setTimeout(() => {
      pkLobbyStore.cancelJoin();
      showToast('申请超时，房主可能不在');
    }, REQUEST_TIMEOUT_MS);
  },

  /** 撤回自己尚未被处理的申请；之后仍需保持 idle 状态才对其他人可见。 */
  cancelJoin(): void {
    const targetId = pendingTargetId;
    clearPending();
    if (
      targetId &&
      ws &&
      ws.readyState === WebSocket.OPEN
    ) {
      ws.send(JSON.stringify({ type: 'join_cancel', targetId }));
    }
  },

  respondJoin(requestId: string, approved: boolean): void {
    const req = incomingRequests.find((r) => r.requestId === requestId);
    incomingRequests = incomingRequests.filter((r) => r.requestId !== requestId);
    if (!req || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'join_response',
        requestId,
        toId: req.fromId,
        approved,
        roomCode: myRoomCode,
      })
    );
  },

  consumeApprovedRoom(): string | null {
    const code = approvedRoomCode;
    approvedRoomCode = null;
    return code;
  },
};
