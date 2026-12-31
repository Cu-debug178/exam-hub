import type { WorkerBindings } from '../types';

/**
 * Arms the `admin-fallback-v1` Durable Object auto-drain alarm after writing
 * fallback sync/checkpoint entries or KV sync stash entries.
 * Stubbed here for Module 3C (`be-auth`) to implement.
 */
export async function armAutoDrain(_env: WorkerBindings): Promise<void> {
  // Implemented by be-auth (Module 3C).
}

/**
 * Resets backoff and triggers an immediate auto-drain pass on `admin-fallback-v1`
 * (used by hourly cron safety net and `POST /api/admin/ops/drain`).
 * Stubbed here for Module 3C (`be-auth`) to implement.
 */
export async function kickAutoDrain(_env: WorkerBindings): Promise<void> {
  // Implemented by be-auth (Module 3C).
}
