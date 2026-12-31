import { checkpointSummary, isQuizCheckpoint } from '../../shared/checkpoints';
import { fetchWithTimeout } from './fetch-timeout';
import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint } from '../../shared/types';

const LOCAL_KEY = 'exam_hub_checkpoints_v2';
export type SlotMap = Partial<Record<CheckpointSlot, QuizCheckpoint>>;

// 本机节点按账号隔离（0=游客）：共用浏览器换账号时，上一账号的节点不能
// 被下一账号看到、恢复或同步进自己的云端。旧版无后缀键归游客，
// 登录账号的云端副本仍在，不做跨账号认领。
function localKey(userId: number): string {
  return `${LOCAL_KEY}:${Number.isSafeInteger(userId) && userId > 0 ? userId : 0}`;
}

export function readLocalSlots(userId = 0): SlotMap {
  try {
    const scoped = localStorage.getItem(localKey(userId));
    const rawText = scoped ?? (userId === 0 ? localStorage.getItem(LOCAL_KEY) : null);
    const raw = JSON.parse(rawText ?? '{}') as Record<string, unknown>;
    const out: SlotMap = {};
    for (const slot of [1, 2, 3] as const) if (isQuizCheckpoint(raw[slot])) out[slot] = raw[slot];
    return out;
  } catch { return {}; }
}
/** 本机存储满/被禁时返回 false，调用方据此如实提示云端与本机的保存结果。 */
export function writeLocalSlots(slots: SlotMap, userId = 0): boolean {
  try {
    localStorage.setItem(localKey(userId), JSON.stringify(slots));
    return true;
  } catch {
    return false;
  }
}
export function localSummaries(slots: SlotMap): CheckpointSummary[] {
  return ([1, 2, 3] as const).flatMap((s) => slots[s] ? [checkpointSummary(s, slots[s])] : []);
}

export class CheckpointApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfter?: number;

  constructor(message: string, status: number, code?: string, retryAfter?: number) {
    super(message);
    this.name = 'CheckpointApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function isD1UnavailableError(err: unknown): boolean {
  return (
    err instanceof CheckpointApiError &&
    (err.code === 'd1_unavailable' || err.status === 503)
  );
}

export interface PutRemoteSlotResult {
  summary: CheckpointSummary;
  fallback?: boolean;
}

export interface DeleteRemoteSlotResult {
  ok: true;
  fallback?: boolean;
}

async function api(userId: number, path: string, init: RequestInit = {}): Promise<Response> {
  // 快照最大 512 KiB，弱网下给足 60s；挂死则报错而不是面板无限转圈。
  return fetchWithTimeout(`/api/checkpoints${path}`, {
    ...init, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Checkpoint-User': String(userId), ...(init.headers ?? {}) },
  }, 60_000);
}
async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({})) as {
    error?: string;
    code?: string;
    retryAfter?: number;
  };
  if (!res.ok) {
    const headerRetry = Number(res.headers.get('Retry-After') || 0);
    const retryAfter =
      typeof data.retryAfter === 'number' && Number.isFinite(data.retryAfter)
        ? data.retryAfter
        : Number.isFinite(headerRetry) && headerRetry > 0
          ? headerRetry
          : undefined;
    const code =
      typeof data.code === 'string' && data.code.trim()
        ? data.code.trim()
        : res.status === 503
          ? 'd1_unavailable'
          : undefined;
    throw new CheckpointApiError(
      data.error ?? `请求失败（${res.status}）`,
      res.status,
      code,
      retryAfter
    );
  }
  return data as T;
}
export async function fetchRemoteSummaries(userId: number): Promise<CheckpointSummary[]> {
  // 不能传 '/'：/api/checkpoints/ 带尾斜杠不匹配 worker 的 GET / 路由，会落到 404。
  return (await json<{ slots: CheckpointSummary[] }>(await api(userId, ''))).slots;
}
export async function fetchRemoteSlot(userId: number, slot: CheckpointSlot): Promise<QuizCheckpoint> {
  const { snapshot } = await json<{ snapshot: unknown }>(await api(userId, `/${slot}`));
  if (!isQuizCheckpoint(snapshot)) throw new Error('云端节点格式无效。');
  return snapshot;
}
export async function putRemoteSlot(
  userId: number,
  slot: CheckpointSlot,
  expected: number,
  snapshot: QuizCheckpoint
): Promise<PutRemoteSlotResult> {
  const data = await json<{ summary: CheckpointSummary; fallback?: boolean }>(
    await api(userId, `/${slot}?expected=${expected}`, { method: 'PUT', body: JSON.stringify(snapshot) })
  );
  return {
    summary: data.summary,
    ...(data.fallback === true ? { fallback: true } : {}),
  };
}
export async function deleteRemoteSlot(
  userId: number,
  slot: CheckpointSlot,
  expected: number
): Promise<DeleteRemoteSlotResult> {
  const data = await json<{ ok?: boolean; fallback?: boolean }>(
    await api(userId, `/${slot}?expected=${expected}`, { method: 'DELETE' })
  );
  return {
    ok: true,
    ...(data.fallback === true ? { fallback: true } : {}),
  };
}
/** 本地槽比云端新或云端为空时需要提示同步；绝不静默覆盖。 */
export function syncCandidates(local: SlotMap, remote: CheckpointSummary[]): CheckpointSlot[] {
  return ([1, 2, 3] as const).filter((slot) => {
    const l = local[slot]; if (!l) return false;
    const r = remote.find((s) => s.slot === slot);
    return !r || l.savedAt > r.savedAt;
  });
}
