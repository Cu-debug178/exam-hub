import { fetchWithTimeout } from './fetch-timeout';
import { activationHeaders } from './subject-activation';
import type {
  PkCreateRoomRequest,
  PkCreateRoomResponse,
  PkQuestionType,
  PkRoomMetaResponse,
} from '../../shared/types';
import type { BankCatalog, CatalogBankEntry } from './banks';
import { nicknameBlockError, normalizePkName } from '../../shared/nickname';

const PLAYER_ID_KEY = 'examhub_pk_player_id';
const LOBBY_TOKEN_KEY = 'examhub_pk_lobby_token';
const PLAYER_NAME_KEY = 'examhub_pk_name';
const SESSION_TOKEN_PREFIX = 'examhub_pk_token_';
const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/;

export const PK_ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
export const PK_COUNT_OPTIONS = [5, 10, 20] as const;

export const PK_TYPE_LABELS: Record<PkQuestionType, string> = {
  single: '单选',
  multi: '多选',
  judge: '判断',
};

/** 固定展示顺序：单选 → 多选 → 判断 */
export const PK_TYPE_ORDER: readonly PkQuestionType[] = ['single', 'multi', 'judge'];

/** 所选题型的客观题总数；types 为空数组时按全部客观题计 */
export function countPkQuestions(
  bank: Pick<CatalogBankEntry, 'typeCounts'>,
  types?: readonly PkQuestionType[]
): number {
  const tc = bank.typeCounts;
  if (!tc) return 0;
  const picked = types && types.length > 0 ? types : PK_TYPE_ORDER;
  let total = 0;
  for (const type of picked) {
    total += tc[type] ?? 0;
  }
  return total;
}

/**
 * 列表里显示的短标签。题库标题很长（如「软件质量测试 · 全题型精选题库（489题）」），
 * 下拉里放不下；这里优先取「·」前的科目名，再退化到标题本身。
 */
export function pkBankLabel(bank: Pick<CatalogBankEntry, 'title'>): string {
  const head = bank.title.split('·')[0].trim();
  return (head || bank.title).replace(/（\d+\s*题\s*）$/, '');
}

// 隐私模式或存储已满时，仍要让当前页面从大厅到房间、再到重连沿用同一身份。
const ephemeral = new Map<string, string>();

function readPkValue(key: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return ephemeral.get(key) ?? window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writePkValue(key: string, value: string, storage?: Pick<Storage, 'setItem'> | null): void {
  if (storage === undefined && typeof window === 'undefined') return;
  try {
    const target = storage === undefined ? window.localStorage : storage;
    if (target) {
      target.setItem(key, value);
      ephemeral.delete(key);
      return;
    }
  } catch {
    // SyncStore 拿不到存储或写入失败时，仍让当前页面使用新昵称。
  }
  if (typeof window !== 'undefined') ephemeral.set(key, value);
}

function generatePlayerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `p_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  const timePart = Date.now().toString(36);
  return `p_${timePart}${randomPart}`.slice(0, 24);
}

export function getOrCreatePkPlayerId(): string {
  const existing = readPkValue(PLAYER_ID_KEY).trim();
  if (PLAYER_ID_RE.test(existing)) return existing;
  const created = generatePlayerId();
  writePkValue(PLAYER_ID_KEY, created);
  return created;
}

// 大厅身份凭证与 playerId 成对保存：换了 playerId 旧凭证即失效。
export function getPkLobbyToken(playerId: string): string {
  try {
    const parsed = JSON.parse(readPkValue(LOBBY_TOKEN_KEY)) as { playerId?: unknown; token?: unknown };
    return parsed.playerId === playerId && typeof parsed.token === 'string' ? parsed.token : '';
  } catch { return ''; }
}

export function savePkLobbyToken(playerId: string, token: string): void {
  writePkValue(LOBBY_TOKEN_KEY, JSON.stringify({ playerId, token }));
}

/**
 * 大厅凭证与 playerId 成对认领、服务端只存哈希：凭证丢失（首连快照未达、
 * 本地存储被部分清理）后旧 playerId 永远 403 且无找回路径。轮换新身份
 * 重新认领；房间席位走各自的 room session 成对存储，不受全局 ID 轮换影响。
 */
export function rotatePkPlayerId(): string {
  const created = generatePlayerId();
  writePkValue(PLAYER_ID_KEY, created);
  writePkValue(LOBBY_TOKEN_KEY, '');
  return created;
}

export function getSavedPkName(): string {
  const saved = readPkValue(PLAYER_NAME_KEY);
  if (!saved) return '';
  const cleaned = normalizePkName(saved);
  if (saved !== cleaned) writePkValue(PLAYER_NAME_KEY, cleaned);
  return cleaned;
}

export function savePkName(name: string, storage?: Pick<Storage, 'setItem'> | null): string {
  const cleaned = normalizePkName(name);
  writePkValue(PLAYER_NAME_KEY, cleaned, storage);
  return cleaned;
}

export function normalizeRoomCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

interface PkRoomSession {
  playerId: string;
  token: string | null;
}

// 房间身份成对写入，避免其他标签页更新全局 playerId 后与原房间的凭证错配。
export function savePkRoomSession(roomCode: string, session: PkRoomSession): void {
  const code = normalizeRoomCode(roomCode);
  if (!PK_ROOM_CODE_RE.test(code) || !PLAYER_ID_RE.test(session.playerId)) return;
  writePkValue(SESSION_TOKEN_PREFIX + code, JSON.stringify(session));
}

export function getPkRoomSession(roomCode: string): PkRoomSession {
  const raw = readPkValue(SESSION_TOKEN_PREFIX + normalizeRoomCode(roomCode)).trim();
  if (raw.startsWith('{')) {
    try {
      const { playerId, token } = JSON.parse(raw);
      if (typeof playerId === 'string' && PLAYER_ID_RE.test(playerId)) {
        return { playerId, token: typeof token === 'string' && SESSION_TOKEN_RE.test(token) ? token : null };
      }
    } catch {
      // 旧缓存损坏时仍可按普通访客入场。
    }
  }
  // 旧版本只保存房间 token，仍用原全局 ID 尝试恢复席位。
  return { playerId: getOrCreatePkPlayerId(), token: SESSION_TOKEN_RE.test(raw) ? raw : null };
}

export function resetPkRoomSession(roomCode: string, rejected: PkRoomSession): void {
  // 只替换本次被拒的身份，不覆盖另一个标签页刚拿到的新凭证。
  const current = getPkRoomSession(roomCode);
  if (current.playerId === rejected.playerId && current.token === rejected.token) {
    savePkRoomSession(roomCode, { playerId: generatePlayerId(), token: null });
  }
}

export function getObjectiveCountForBank(bank: CatalogBankEntry): number {
  const tc = bank.typeCounts;
  if (!tc) return 0;
  return (tc.single ?? 0) + (tc.multi ?? 0) + (tc.judge ?? 0);
}

export interface PkBankOption {
  id: string;
  title: string;
  subjectId: string;
  subjectShortName: string;
  objectiveCount: number;
  requiresActivation: boolean;
  /** 各题型客观题数量，题型筛选时按它禁用凑不齐的题数 */
  typeCounts: Record<PkQuestionType, number>;
}

export function listPkBankOptions(catalog: BankCatalog | null): PkBankOption[] {
  if (!catalog) return [];
  const options: PkBankOption[] = [];
  for (const subject of catalog.subjects) {
    for (const bank of subject.banks) {
      const tc = bank.typeCounts;
      const objectiveCount = getObjectiveCountForBank(bank);
      if (objectiveCount < 5) continue;
      options.push({
        id: bank.id,
        title: bank.title,
        subjectId: subject.id,
        subjectShortName: subject.shortName,
        objectiveCount,
        requiresActivation: !!bank.requiresActivation,
        typeCounts: {
          single: tc?.single ?? 0,
          multi: tc?.multi ?? 0,
          judge: tc?.judge ?? 0,
        },
      });
    }
  }
  return options;
}

export async function createPkRoom(
  req: PkCreateRoomRequest
): Promise<PkCreateRoomResponse> {
  const res = await fetchWithTimeout('/api/pk/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...activationHeaders() },
    body: JSON.stringify(req),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<PkCreateRoomResponse> & {
    error?: string;
  };
  if (!res.ok || !data.roomCode) {
    throw new Error(data.error || `创建房间失败（${res.status}）`);
  }
  if (data.playerId && data.sessionToken) {
    savePkRoomSession(data.roomCode, { playerId: data.playerId, token: data.sessionToken });
  }
  return data as PkCreateRoomResponse;
}

export async function fetchPkRoomMeta(roomCode: string, connect = false): Promise<PkRoomMetaResponse> {
  const code = normalizeRoomCode(roomCode);
  // meta 是进房前置门：挂死时重连逻辑等不到失败，页面会永远「连接中」。
  const res = await fetchWithTimeout(`/api/pk/${encodeURIComponent(code)}/meta` + (connect ? '?connect=1' : ''), {
    method: 'GET',
    headers: activationHeaders(),
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as Partial<PkRoomMetaResponse> & {
    error?: string;
  };
  if (!res.ok || !data.roomCode) {
    throw new Error(data.error || '房间不存在或已过期');
  }
  return data as PkRoomMetaResponse;
}

export function buildPkWsUrl(
  roomCode: string,
  name: string,
  playerId: string,
  token?: string | null
): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({
    name: normalizePkName(name),
    playerId,
    cap: 'delta',
  });
  const trimmedToken = token?.trim();
  if (trimmedToken) {
    params.set('token', trimmedToken);
  }
  return `${proto}//${window.location.host}/api/pk/${encodeURIComponent(
    normalizeRoomCode(roomCode)
  )}/ws?${params.toString()}`;
}

export function formatElapsedMs(ms: number): string {
  const safe = Math.max(0, ms);
  const sec = safe / 1000;
  if (sec < 60) {
    return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  }
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${m}m ${String(rem).padStart(2, '0')}s`;
}

export function formatPkAnswerLabel(
  type: PkQuestionType,
  correctAnswer: string | string[]
): string {
  const keys = (Array.isArray(correctAnswer) ? correctAnswer : [correctAnswer])
    .map((k) => String(k).trim().toUpperCase())
    .filter(Boolean);
  if (type === 'judge') {
    const k = keys[0];
    if (k === 'T') return '正确（T）';
    if (k === 'F') return '错误（F）';
  }
  return keys.join('、') || '—';
}

/** 冒充站长的昵称拦截提示；「周之父」不在此列（自动变「周之子」）。 */
export function nicknameError(name: string): string | null {
  return nicknameBlockError(name);
}
