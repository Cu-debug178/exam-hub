import { checkpointSummary, isQuizCheckpoint } from '../../shared/checkpoints';
import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint } from '../../shared/types';
import { apiFetch } from './platform-adapter';
import { localStudyKey } from './local-study-owner';

const LOCAL_KEY = 'exam_hub_checkpoints_v2';
export type SlotMap = Partial<Record<CheckpointSlot, QuizCheckpoint>>;

export function readLocalSlots(ownerId: number): SlotMap {
  try {
    const raw = JSON.parse(localStorage.getItem(localStudyKey(LOCAL_KEY, ownerId)) ?? '{}') as Record<string, unknown>;
    const out: SlotMap = {};
    for (const slot of [1, 2, 3] as const) if (isQuizCheckpoint(raw[slot])) out[slot] = raw[slot];
    return out;
  } catch { return {}; }
}
export function writeLocalSlots(ownerId: number, slots: SlotMap): void {
  localStorage.setItem(localStudyKey(LOCAL_KEY, ownerId), JSON.stringify(slots));
}
export function localSummaries(slots: SlotMap): CheckpointSummary[] {
  return ([1, 2, 3] as const).flatMap((s) => slots[s] ? [checkpointSummary(s, slots[s])] : []);
}

async function api(userId: number, path: string, init: RequestInit = {}): Promise<Response> {
  return apiFetch(`/api/checkpoints${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-Checkpoint-User': String(userId), ...(init.headers ?? {}) },
  });
}
async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({})) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `请求失败（${res.status}）`);
  return data as T;
}
export async function fetchRemoteSummaries(userId: number): Promise<CheckpointSummary[]> {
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
