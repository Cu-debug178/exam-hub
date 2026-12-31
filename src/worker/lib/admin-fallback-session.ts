import type {
  AutoDrainStatus,
  CheckpointSlot,
  CheckpointSummary,
  QuizCheckpoint,
} from '../../shared/types';
import type { PublicUser, WorkerBindings } from '../types';
import { logWorkerError } from './error-log';

/**
 * 超级管理员与备用通道特权用户的 DO 备用会话、设备令牌、登录镜像与存档节点客户端封装。
 * 统一落在 `BACKUP_COORDINATOR` 的 `admin-fallback-v1` 单例中：
 * - 普通用户不走此路，仍走 KV+Altare 暂存或明确提示 503。
 * - 只存 token 的 SHA-256 摘要及密码的 PBKDF2 盐+哈希，绝不存任何明文凭证或权限列表。
 */
export interface AdminFallbackSession {
  user: PublicUser;
  expiresAt: number;
}

export interface AdminFallbackDevice extends AdminFallbackSession {
  device: { id: number; label: string; expiresAt: number };
}

export interface FallbackUserSnapshot {
  id: number;
  username: string;
  displayName: string;
  passwordHash: string;
  passwordSalt: string;
  fallbackEnabled: true;
  updatedAt: number;
}

export interface CheckpointFallbackMeta {
  userId: number;
  slot: CheckpointSlot;
  op: 'put' | 'delete';
  savedAt: number;
  expected: number;
  summary?: CheckpointSummary;
  chunks: number;
  rev: number;
  updatedAt: number;
}

export interface FallbackStatusSnapshot {
  pendingSyncUsers: number;
  pendingSyncChanges: number;
  pendingCheckpoints: number;
  activeSessions: number;
  activeDevices: number;
  mirrorUsers: number;
  drain: AutoDrainStatus;
}

/** 备用设备 ID 段：与 D1 device_tokens 自增 ID 不重叠，吊销时据此分流。 */
export const ADMIN_FALLBACK_DEVICE_ID_MIN = 900_000_000;

function stub(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('admin-fallback-v1'));
}

async function createFallback(
  env: WorkerBindings, path: string, tokenHash: string, record: AdminFallbackSession,
): Promise<boolean> {
  const target = stub(env);
  if (!target) return false;
  try {
    const res = await target.fetch(`https://backup/${path}`, {
      method: 'POST', body: JSON.stringify({ tokenHash, ...record }),
    });
    return res.ok;
  } catch (err) {
    logWorkerError('backup-stash', err);
    return false;
  }
}

async function getFallback<T extends AdminFallbackSession>(
  env: WorkerBindings, path: string, tokenHash: string,
): Promise<T | null> {
  const target = stub(env);
  if (!target) return null;
  try {
    const res = await target.fetch(`https://backup/${path}?hash=${tokenHash}`);
    if (!res.ok) return null;
    const record = await res.json() as T;
    return record.expiresAt > Date.now() ? record : null;
  } catch {
    return null;
  }
}

async function deleteFallback(env: WorkerBindings, path: string, tokenHash: string): Promise<boolean> {
  const target = stub(env);
  if (!target) return false;
  try {
    const res = await target.fetch(`https://backup/${path}?hash=${tokenHash}`, { method: 'DELETE' });
    return res.ok;
  } catch (err) {
    logWorkerError('backup-stash', err);
    return false;
  }
}

export function createAdminFallbackSession(
  env: WorkerBindings, tokenHash: string, session: AdminFallbackSession,
): Promise<boolean> {
  return createFallback(env, 'admin-session', tokenHash, session);
}

export function getAdminFallbackSession(
  env: WorkerBindings, tokenHash: string,
): Promise<AdminFallbackSession | null> {
  return getFallback(env, 'admin-session', tokenHash);
}

export async function deleteAdminFallbackSession(env: WorkerBindings, tokenHash: string): Promise<void> {
  await deleteFallback(env, 'admin-session', tokenHash);
}

export function createAdminFallbackDevice(
  env: WorkerBindings, tokenHash: string, device: AdminFallbackDevice,
): Promise<boolean> {
  return createFallback(env, 'admin-device', tokenHash, device);
}

export function getAdminFallbackDevice(
  env: WorkerBindings, tokenHash: string,
): Promise<AdminFallbackDevice | null> {
  return getFallback(env, 'admin-device', tokenHash);
}

export function deleteAdminFallbackDevice(env: WorkerBindings, tokenHash: string): Promise<boolean> {
  return deleteFallback(env, 'admin-device', tokenHash);
}

// ---------------------------------------------------------------------------
// DO Auth Snapshot Mirror (for D1-read-outage login of super_admin & privilege users)
// ---------------------------------------------------------------------------

export async function upsertFallbackUserSnapshot(
  env: WorkerBindings,
  snapshot: FallbackUserSnapshot,
): Promise<boolean> {
  const target = stub(env);
  if (!target) return false;
  try {
    const res = await target.fetch('https://backup/fallback-user', {
      method: 'PUT',
      body: JSON.stringify(snapshot),
    });
    return res.ok;
  } catch (err) {
    logWorkerError('backup-stash', err);
    return false;
  }
}

export async function getFallbackUserSnapshot(
  env: WorkerBindings,
  username: string,
): Promise<FallbackUserSnapshot | null> {
  const target = stub(env);
  if (!target) return null;
  const clean = username.trim().toLowerCase();
  if (!clean) return null;
  try {
    const res = await target.fetch(`https://backup/fallback-user?username=${encodeURIComponent(clean)}`);
    if (!res.ok) return null;
    return (await res.json()) as FallbackUserSnapshot;
  } catch {
    return null;
  }
}

/**
 * Purges a user's DO auth snapshot mirror AND immediately revokes all DO fallback
 * sessions and devices belonging to that `userId` (used on privilege revocation).
 */
export async function purgeFallbackUser(
  env: WorkerBindings,
  userId: number,
  options?: { keepMirror?: boolean },
): Promise<boolean> {
  const target = stub(env);
  if (!target) return false;
  try {
    const qs = options?.keepMirror
      ? `userId=${userId}&sessionsOnly=1`
      : `userId=${userId}`;
    const res = await target.fetch(`https://backup/fallback-user?${qs}`, { method: 'DELETE' });
    return res.ok;
  } catch (err) {
    logWorkerError('backup-stash', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// DO Chunked Checkpoint Fallback & User Data Cleanup
// ---------------------------------------------------------------------------

export async function checkpointFallbackList(
  env: WorkerBindings,
  userId: number,
): Promise<CheckpointFallbackMeta[] | null> {
  const target = stub(env);
  if (!target) return null;
  try {
    const res = await target.fetch(`https://backup/checkpoint-fallback?userId=${userId}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { items?: CheckpointFallbackMeta[] };
    return Array.isArray(data.items) ? data.items : [];
  } catch {
    return null;
  }
}

export async function checkpointFallbackGet(
  env: WorkerBindings,
  userId: number,
  slot: CheckpointSlot,
): Promise<{ meta: CheckpointFallbackMeta; snapshotJson: string | null } | null | undefined> {
  const target = stub(env);
  if (!target) return undefined;
  try {
    const res = await target.fetch(`https://backup/checkpoint-fallback?userId=${userId}&slot=${slot}`);
    if (res.status === 404) return null;
    if (!res.ok) return undefined;
    return (await res.json()) as { meta: CheckpointFallbackMeta; snapshotJson: string | null };
  } catch {
    return undefined;
  }
}

export async function checkpointFallbackPut(
  env: WorkerBindings,
  userId: number,
  slot: CheckpointSlot,
  expected: number,
  snapshot: QuizCheckpoint,
  summary: CheckpointSummary,
): Promise<{ ok: true; summary: CheckpointSummary; meta: CheckpointFallbackMeta } | { ok: false; status: number }> {
  const target = stub(env);
  if (!target) return { ok: false, status: 503 };
  try {
    const res = await target.fetch('https://backup/checkpoint-fallback', {
      method: 'POST',
      body: JSON.stringify({ userId, slot, op: 'put', expected, snapshot, summary }),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = (await res.json()) as { summary: CheckpointSummary; meta: CheckpointFallbackMeta };
    return { ok: true, summary: data.summary, meta: data.meta };
  } catch (err) {
    logWorkerError('backup-stash', err);
    return { ok: false, status: 503 };
  }
}

export async function checkpointFallbackDelete(
  env: WorkerBindings,
  userId: number,
  slot: CheckpointSlot,
  expected?: number,
): Promise<{ ok: true } | { ok: false; status: number }> {
  const target = stub(env);
  if (!target) return { ok: false, status: 503 };
  try {
    // When `expected` is provided (>0), writes a delete tombstone during D1 outage;
    // when omitted, clears a stale DO fallback slot after D1 succeeds directly.
    if (expected !== undefined) {
      const res = await target.fetch('https://backup/checkpoint-fallback', {
        method: 'POST',
        body: JSON.stringify({ userId, slot, op: 'delete', expected }),
      });
      return res.ok ? { ok: true } : { ok: false, status: res.status };
    }
    const res = await target.fetch(`https://backup/checkpoint-fallback?userId=${userId}&slot=${slot}`, {
      method: 'DELETE',
    });
    return res.ok ? { ok: true } : { ok: false, status: res.status };
  } catch (err) {
    logWorkerError('backup-stash', err);
    return { ok: false, status: 503 };
  }
}

export async function clearUserFallbackData(env: WorkerBindings, userId: number): Promise<void> {
  const target = stub(env);
  if (!target) return;
  try {
    await target.fetch(`https://backup/fallback-user-data?userId=${userId}`, { method: 'DELETE' });
  } catch (err) {
    logWorkerError('backup-stash', err);
  }
}

export async function getFallbackStatus(env: WorkerBindings): Promise<FallbackStatusSnapshot | null> {
  const target = stub(env);
  if (!target) return null;
  try {
    const res = await target.fetch('https://backup/fallback-status');
    if (!res.ok) return null;
    return (await res.json()) as FallbackStatusSnapshot;
  } catch {
    return null;
  }
}
