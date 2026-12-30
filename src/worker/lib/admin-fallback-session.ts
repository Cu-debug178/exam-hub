import type { PublicUser, WorkerBindings } from '../types';
import { logWorkerError } from './error-log';

/**
 * 管理员备用登录会话（Cu 2026-12-30：备用只让管理员使用，含登录）。
 * D1 写额度用完时 sessions 表写不进去，管理员登录会直接失败；
 * 此时把会话摘要存进与备用同步同一 DO 实例（admin-fallback-v1），
 * 鉴权查不到 D1 会话时回查这里。普通用户不走此路，仍等额度恢复。
 * 只存 token 的 SHA-256 摘要，与 D1 sessions 同口径，DO 副本不能当 cookie 用。
 */
export interface AdminFallbackSession {
  user: PublicUser;
  expiresAt: number;
}

function stub(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('admin-fallback-v1'));
}

export async function createAdminFallbackSession(
  env: WorkerBindings, tokenHash: string, session: AdminFallbackSession,
): Promise<boolean> {
  const target = stub(env);
  if (!target) return false;
  try {
    const res = await target.fetch('https://backup/admin-session', {
      method: 'POST', body: JSON.stringify({ tokenHash, ...session }),
    });
    return res.ok;
  } catch (err) {
    logWorkerError('backup-stash', err);
    return false;
  }
}

export async function getAdminFallbackSession(
  env: WorkerBindings, tokenHash: string,
): Promise<AdminFallbackSession | null> {
  const target = stub(env);
  if (!target) return null;
  try {
    const res = await target.fetch(`https://backup/admin-session?hash=${tokenHash}`);
    if (!res.ok) return null;
    const session = await res.json() as AdminFallbackSession;
    return session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

export async function deleteAdminFallbackSession(env: WorkerBindings, tokenHash: string): Promise<void> {
  const target = stub(env);
  if (!target) return;
  try {
    await target.fetch(`https://backup/admin-session?hash=${tokenHash}`, { method: 'DELETE' });
  } catch (err) {
    logWorkerError('backup-stash', err);
  }
}
