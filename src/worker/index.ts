import { Hono } from 'hono';

/**
 * Exam Hub v2 Cloudflare Worker entrypoint.
 * Handles `/api/*` routes via Hono; static client assets in `dist/client`
 * are served directly by Cloudflare Workers Static Assets (`ASSETS`).
 * Binding types (`Env`: `DB`, `ASSETS`) come from `worker-configuration.d.ts`
 * generated via `npm run cf-typegen` (`wrangler types`).
 */
const app = new Hono<{ Bindings: Env }>();

const api = app
  .basePath('/api')
  .get('/health', async (c) => {
    let dbStatus: 'ok' | 'unavailable' = 'unavailable';
    try {
      if (c.env.DB) {
        await c.env.DB.prepare('SELECT 1').first();
        dbStatus = 'ok';
      }
    } catch {
      dbStatus = 'unavailable';
    }

    return c.json({
      ok: true,
      service: 'exam-hub',
      version: 2,
      db: dbStatus,
      serverTime: Date.now(),
    });
  })
  .all('*', (c) => c.json({ ok: false, error: 'Not Found' }, 404));

// Fallback non-API requests to static assets when invoked directly on the Worker.
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export type AppType = typeof api;
export default app;
