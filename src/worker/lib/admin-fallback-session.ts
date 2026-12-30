import type { PublicUser, WorkerBindings } from '../types';
import { logWorkerError } from './error-log';

/**
 * 管理员备用登录会话/设备令牌（Cu 2026-12-30：备用只让管理员使用，含登录；
 * 2026-12-31 凌晨 D1 读额度也用完，手机管理员登不进去后扩展到 App 设备令牌）。
 * D1 读写额度用完时 sessions/device_tokens 读不出来也写不进去，管理员登录
 * 会直接失败；此时把凭据摘要存进与备用同步同一 DO 实例
 * （admin-fallback-v1），鉴权查不到/查不了 D1 时回查这里。
 * 普通用户不走此路，仍等额度恢复。
 * 只存 token 的 SHA-256 摘要，与 D1 同口径，DO 副本不能当凭据用。
 */
export interface AdminFallbackSession {
  user: PublicUser;
  expiresAt: number;
}

export interface AdminFallbackDevice extends AdminFallbackSession {
  device: { id: number; label: string; expiresAt: number };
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
