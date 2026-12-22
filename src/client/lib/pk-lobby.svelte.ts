import type {
  PkLobbyEntry,
  PkLobbyServerMessage,
  PkLobbyStatus,
} from '../../shared/types';
import { showToast } from './modern-ui';
import { getOrCreatePkPlayerId, getSavedPkName, savePkName } from './pk';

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
let hidden = $state(false);
let name = $state('');

let ws: WebSocket | null = null;
let intentionalClose = false;
let reconnectCount = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

const MAX_RECONNECT = 5;
const REQUEST_TIMEOUT_MS = 30_000;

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
      entries = msg.entries;
      youId = msg.youId;
      break;
    case 'join_request':
      if (!incomingRequests.some((r) => r.requestId === msg.requestId)) {
        incomingRequests = [
          ...incomingRequests,
          { requestId: msg.requestId, fromId: msg.fromId, fromName: msg.fromName },
        ];
        showToast(`${msg.fromName} 申请加入你的房间`);
      }
      break;
    case 'join_approved':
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
  const params = new URLSearchParams({
    playerId: getOrCreatePkPlayerId(),
    name: name || '同学',
  });
  connStatus = 'connecting';
  ws = new WebSocket(`${proto}//${window.location.host}/api/pk/lobby/ws?${params}`);

  ws.onopen = () => {
    connStatus = 'connected';
    reconnectCount = 0;
    sendPresence();
  };
  ws.onmessage = (event) => {
    try {
      handleMessage(JSON.parse(String(event.data)) as PkLobbyServerMessage);
    } catch {
      // 非 JSON 消息忽略，不让坏包打断大厅
    }
  };
  ws.onclose = (event) => {
    ws = null;
    if (intentionalClose) {
      connStatus = 'idle';
      return;
    }
    connStatus = 'closed';
    // 4001 = 被新标签页顶掉，再重连会和新页互相踢，直接停
    if (event.code === 4001 || reconnectCount >= MAX_RECONNECT) return;
    reconnectCount += 1;
    reconnectTimer = setTimeout(openSocket, 2000);
  };
  ws.onerror = () => {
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
    openSocket();
  },

  disconnect(): void {
    intentionalClose = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearPending();
    ws?.close();
    ws = null;
    connStatus = 'idle';
    entries = [];
    incomingRequests = [];
    myStatus = 'idle';
    myRoomCode = null;
    myBankTitle = null;
  },

  setPresence(patch: {
    status?: PkLobbyStatus;
    bankTitle?: string | null;
    roomCode?: string | null;
    hidden?: boolean;
    name?: string;
  }): void {
    if (patch.status !== undefined) myStatus = patch.status;
    if (patch.bankTitle !== undefined) myBankTitle = patch.bankTitle;
    if (patch.roomCode !== undefined) myRoomCode = patch.roomCode;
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
      clearPending();
      showToast('申请超时，房主可能不在');
    }, REQUEST_TIMEOUT_MS);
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
