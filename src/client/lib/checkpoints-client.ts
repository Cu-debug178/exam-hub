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

async function api(userId: number, path: string, init: RequestInit = {}): Promise<Response> {
  // 快照最大 512 KiB，弱网下给足 60s；挂死则报错而不是面板无限转圈。
  return fetchWithTimeout(`/api/checkpoints${path}`, {
    ...init, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Checkpoint-User': String(userId), ...(init.headers ?? {}) },
  }, 60_000);
}
async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({})) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `请求失败（${res.status}）`);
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
export async function putRemoteSlot(userId: number, slot: CheckpointSlot, expected: number, snapshot: QuizCheckpoint): Promise<CheckpointSummary> {
  return (await json<{ summary: CheckpointSummary }>(
    await api(userId, `/${slot}?expected=${expected}`, { method: 'PUT', body: JSON.stringify(snapshot) }))).summary;
}
export async function deleteRemoteSlot(userId: number, slot: CheckpointSlot, expected: number): Promise<void> {
  await json(await api(userId, `/${slot}?expected=${expected}`, { method: 'DELETE' }));
}
/** 本地槽比云端新或云端为空时需要提示同步；绝不静默覆盖。 */
export function syncCandidates(local: SlotMap, remote: CheckpointSummary[]): CheckpointSlot[] {
  return ([1, 2, 3] as const).filter((slot) => {
    const l = local[slot]; if (!l) return false;
    const r = remote.find((s) => s.slot === slot);
    return !r || l.savedAt > r.savedAt;
  });
}
