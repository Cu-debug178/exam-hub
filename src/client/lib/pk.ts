import { activationHeaders } from './subject-activation';
import type {
  PkCreateRoomRequest,
  PkCreateRoomResponse,
  PkQuestionType,
  PkRoomMetaResponse,
} from '../../shared/types';
import type { BankCatalog, CatalogBankEntry } from './banks';
import { nicknameBlockError, sanitizeNickname } from '../../shared/nickname';

const PLAYER_ID_KEY = 'examhub_pk_player_id';
const PLAYER_NAME_KEY = 'examhub_pk_name';
const SESSION_TOKEN_PREFIX = 'examhub_pk_token_';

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

function generateFallbackPlayerId(): string {
  const randomPart = Math.random().toString(36).slice(2, 12);
  const timePart = Date.now().toString(36);
  return `p_${timePart}${randomPart}`.slice(0, 24);
}

export function getOrCreatePkPlayerId(): string {
  if (typeof window === 'undefined') return generateFallbackPlayerId();
  try {
    const existing = window.localStorage.getItem(PLAYER_ID_KEY)?.trim() ?? '';
    if (/^[a-zA-Z0-9_-]{4,64}$/.test(existing)) {
      return existing;
    }
    const created =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `p_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
        : generateFallbackPlayerId();
    window.localStorage.setItem(PLAYER_ID_KEY, created);
    return created;
  } catch {
    return generateFallbackPlayerId();
  }
}

export function getSavedPkName(): string {
  if (typeof window === 'undefined') return '';
  try {
    return sanitizeNickname((window.localStorage.getItem(PLAYER_NAME_KEY) ?? '').trim()).slice(0, 20);
  } catch {
    return '';
  }
}

export function savePkName(name: string): string {
  const cleaned = sanitizeNickname(name.replace(/\s+/g, ' ').trim()).slice(0, 20);
  if (typeof window !== 'undefined' && cleaned) {
    try {
      window.localStorage.setItem(PLAYER_NAME_KEY, cleaned);
    } catch {
      // Ignore storage quota / privacy mode errors.
    }
  }
  return cleaned;
}

export function normalizeRoomCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

/** 按房间码隔离会话凭证，避免同浏览器多房间切换互相覆盖重连 token。 */
export function savePkSessionToken(roomCode: string, token: string): void {
  const code = normalizeRoomCode(roomCode);
  const cleaned = token.trim();
  if (typeof window === 'undefined' || !code || !cleaned) return;
  try {
    window.localStorage.setItem(`${SESSION_TOKEN_PREFIX}${code}`, cleaned);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function getPkSessionToken(roomCode: string): string | null {
  const code = normalizeRoomCode(roomCode);
  if (typeof window === 'undefined' || !code) return null;
  try {
    const token = window.localStorage.getItem(`${SESSION_TOKEN_PREFIX}${code}`)?.trim() ?? '';
    return token || null;
  } catch {
    return null;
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
  const res = await fetch('/api/pk/create', {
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
  if (typeof data.sessionToken === 'string' && data.sessionToken.trim()) {
    savePkSessionToken(data.roomCode, data.sessionToken);
  }
  return data as PkCreateRoomResponse;
}

export async function fetchPkRoomMeta(roomCode: string, connect = false): Promise<PkRoomMetaResponse> {
  const code = normalizeRoomCode(roomCode);
  const res = await fetch(`/api/pk/${encodeURIComponent(code)}/meta` + (connect ? '?connect=1' : ''), {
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
    name: sanitizeNickname(name.trim()).slice(0, 20) || '同学',
    playerId,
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
