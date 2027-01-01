import { DrizzleError, DrizzleQueryError } from 'drizzle-orm';

type WorkerErrorEvent =
  | 'worker-error' | 'telemetry-write' | 'd1-budget-read' | 'feature-flags-read'
  | 'sync-write' | 'backup-stash' | 'backup-meta' | 'backup-replay' | 'backup-provider' | 'full-backup'
  | 'admin-config-read' | 'admin-banks-read' | 'admin-bank-read' | 'catalog-fallback' | 'bank-fallback'
  | 'feedback-state-read' | 'feedback-state-write' | 'feedback-mail-missing' | 'feedback-mail' | 'feedback-notify'
  | 'ai-completion' | 'ai-stream' | 'subject-key-store'
  | 'd1-graphql-fetch' | 'sync-storage-mode-read';

// Drizzle 异常的 message 含 SQL 和绑定值。仅记录固定类别和注册路由模板，禁止透传异常对象或请求。
export function logWorkerError(event: WorkerErrorEvent, err?: unknown, route?: string, status?: number): void {
  const category = err instanceof DrizzleQueryError || err instanceof DrizzleError ? 'database'
    : err instanceof TypeError ? 'type'
    : err instanceof SyntaxError ? 'syntax'
    : err instanceof RangeError ? 'range'
    : 'other';
  console.error(JSON.stringify({ event, route, status, category }));
}
