import { AdminStoreError } from './lib/bank-store';
import { routePath } from 'hono/route';
import { logWorkerError } from './lib/error-log';
import { Hono } from 'hono';
import { scheduled } from './backup-coordinator';
import { HTTPException } from 'hono/http-exception';
import { KeyRateLimitError, SubjectKeyStoreUnavailableError } from './lib/key-store';
import { adminRoutes } from './routes/admin';
import { aiRoutes } from './routes/ai';
import { authRoutes } from './routes/auth';
import { getD1BudgetState } from './lib/d1-budget';
import { checkpointRoutes } from './routes/checkpoints';
import { contentRoutes } from './routes/content';
import { feedbackNotifyRoutes, feedbackRoutes } from './routes/feedback';
import { pkRoutes } from './routes/pk';
import { syncRoutes } from './routes/sync';
import { telemetryRoutes } from './routes/telemetry';
import type { WorkerAppEnv } from './types';

/**
 * Exam Hub v2 Cloudflare Worker entrypoint.
 * Handles `/api/*` routes via Hono; static client assets in `dist/client`
 * are served directly by Cloudflare Workers Static Assets (`ASSETS`).
 * Binding types (`Env`: `DB`, `ASSETS`) come from `worker-configuration.d.ts`
 * generated via `npm run cf-typegen` (`wrangler types`).
 */
const app = new Hono<WorkerAppEnv>();

app.onError((err, c) => {
  if (err instanceof AdminStoreError) {
    return c.json({ error: err.message, code: err.code }, err.code === 'admin_read_failed' ? 503 : 409,
      { 'Cache-Control': 'no-store' });
  }
  if (err instanceof KeyRateLimitError || err instanceof SubjectKeyStoreUnavailableError) {
    const limited = err instanceof KeyRateLimitError;
    return c.json({ error: limited ? err.message : '服务暂时不可用，请稍后重试' }, limited ? 429 : 503, {
      'Cache-Control': 'no-store', 'Retry-After': limited ? String(err.retryAfter) : '30',
    });
  }
  if (err instanceof HTTPException) {
    const message = err.status === 400 ? '请求格式错误' : err.message;
    return c.json({ error: message }, err.status, { 'Cache-Control': 'no-store' });
  }

  logWorkerError('worker-error', err, routePath(c), 500);
  return c.json({ error: '服务器内部错误' }, 500, { 'Cache-Control': 'no-store' });
});

// Chain all typed API routes on `api` before mounting fallback handlers so Hono RPC
// (`hc<AppType>`) preserves exact input/output types without wildcard pollution.
const api = app
  .basePath('/api')
  .use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .get('/health', async (c) => {
    // D1 额度分级状态只读 KV（模块缓存 60s），不打 D1；等级>=2 时跳过 DB 探活省行读取。
    const d1Budget = await getD1BudgetState(c.env);
    let dbStatus: 'ok' | 'unavailable' | 'skipped' = 'skipped';
    if (d1Budget.level < 2) {
      dbStatus = 'unavailable';
      try {
        if (c.env.DB) {
          await c.env.DB.prepare('SELECT 1').first();
          dbStatus = 'ok';
        }
      } catch {
        dbStatus = 'unavailable';
      }
    }

    return c.json({
      ok: true,
      service: 'exam-hub',
      version: 2,
      db: dbStatus,
      d1Budget,
      serverTime: Date.now(),
    });
  })
  .route('/', contentRoutes)
  .route('/auth', authRoutes)
  .route('/sync', syncRoutes)
  .route('/checkpoints', checkpointRoutes)
  .route('/telemetry', telemetryRoutes)
  .route('/ai', aiRoutes)
  .route('/feedback', feedbackRoutes)
  .route('/feedback-notify', feedbackNotifyRoutes)
  .route('/pk', pkRoutes)
  .route('/admin', adminRoutes);

app.all('/api/*', (c) =>
  c.json({ ok: false, error: 'Not Found' }, 404, { 'Cache-Control': 'no-store' })
);

// Fallback non-API requests to static assets when invoked directly on the Worker.
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export { PkRoom } from './pk-room';
export { PkLobby } from './pk-lobby';
export { BackupCoordinator } from './backup-coordinator';
export type AppType = typeof api;
export default Object.assign(app, { scheduled });
