import type { WorkerBindings } from '../types';
import { logWorkerError } from './error-log';

function fallbackCoordinator(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('admin-fallback-v1'));
}

/**
 * Arms the `admin-fallback-v1` Durable Object auto-drain alarm after writing
 * fallback sync/checkpoint entries or KV sync stash entries.
 * Idempotent: if an alarm is already pending in the future, does not push it back.
 */
export async function armAutoDrain(env: WorkerBindings): Promise<void> {
  const stub = fallbackCoordinator(env);
  if (!stub) return;
  try {
    await stub.fetch('https://backup/drain/arm', { method: 'POST' });
  } catch (err) {
    logWorkerError('backup-stash', err);
  }
}

/**
 * Resets backoff and triggers an immediate auto-drain pass on `admin-fallback-v1`
 * when pending DO fallback or KV stash work exists (hourly cron safety net).
 * Exits with 0 storage writes when nothing is pending.
 */
export async function kickAutoDrain(env: WorkerBindings): Promise<void> {
  await triggerManualDrain(env, true);
}

/**
 * Resets backoff and schedules an immediate auto-drain pass on `admin-fallback-v1`
 * (`POST /api/admin/ops/drain` and hourly cron safety net).
 * Returns true if a drain alarm was scheduled, false if coordinator unbound or nothing pending.
 */
export async function triggerManualDrain(env: WorkerBindings, auto = false): Promise<boolean> {
  const stub = fallbackCoordinator(env);
  if (!stub) return false;
  try {
    const res = await stub.fetch(`https://backup/drain/kick${auto ? '?auto=1' : ''}`, { method: 'POST' });
    if (!res.ok) return false;
    const data = (await res.json()) as { scheduled?: boolean };
    return Boolean(data.scheduled);
  } catch (err) {
    logWorkerError('backup-replay', err);
    return false;
  }
}
