import { AdminStoreError, resolvePublicCatalog, resolveStaticBankRequest } from './lib/bank-store';
import { routePath } from 'hono/route';
import { logWorkerError } from './lib/error-log';
import { Hono } from 'hono';
import { scheduled } from './backup-coordinator';
import { HTTPException } from 'hono/http-exception';
import { KeyRateLimitError, SubjectKeyStoreUnavailableError } from './lib/key-store';
import { adminRoutes } from './routes/admin';
import { aiRoutes } from './routes/ai';
import { authRoutes } from './routes/auth';
import { getD1BudgetState, isBudgetCacheCold } from './lib/d1-budget';
import { recordApiMetric } from './lib/ops-metrics';
import { PRIVATE_STATIC_PATHS } from './lib/private-banks';
import { checkpointRoutes } from './routes/checkpoints';
import { studyLabelRoutes } from './routes/study-labels';
import { checkAccessGate } from './lib/access-gate';
import { contentRoutes } from './routes/content';
import { editsRoutes } from './routes/edits';
import { feedbackNotifyRoutes, feedbackRoutes } from './routes/feedback';
import { pkRoutes } from './routes/pk';
import { sharedBankRoutes } from './routes/shared-banks';
import { syncRoutes } from './routes/sync';
import { telemetryRoutes } from './routes/telemetry';
import { timetableRoutes } from './routes/timetable';
import type { WorkerAppEnv } from './types';

/**
 * Exam Hub v2 Cloudflare Worker entrypoint.
 * Handles `/api/*` routes via Hono; static client assets in `dist/client`
 * are served directly by Cloudflare Workers Static Assets (`ASSETS`).
 * Binding types (`Env`: `DB`, `ASSETS`) come from `worker-configuration.d.ts`
 * generated via `npm run cf-typegen` (`wrangler types`).
 */
const app = new Hono<WorkerAppEnv>();
const appOrigins = new Set(['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost']);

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
    const startedAt = Date.now();
    c.header('Cache-Control', 'no-store');
    // 与 public/_headers 同口径：静态资源走 _headers，/api/* 走 Worker 在此补齐。
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    const origin = c.req.header('Origin');
    // CSRF：cookie 是环境凭证，SameSite=Lax/Strict 只挡跨站、不挡同站子域
    // （如其它 *.zhoushoutong.us.ci 页面发 POST 时两个 cookie 都会带上），
    // Chrome 对新设的 Lax cookie 还有约 2 分钟跨站 POST 放行窗口；简单表单
    // text/plain 可拼出 JSON 体（c.req.json 不验 Content-Type），无体 POST
    // （撤销全部激活、停用旧凭证、吊销会话等）更可直接打。带本站 cookie 的
    // 写请求若 Origin 既非本站也非 App 来源，一律拒绝。无 Origin 的
    // curl/原生 Bearer 请求不带环境凭证，不受影响。
    if (origin && !appOrigins.has(origin) && origin !== new URL(c.req.url).origin &&
        !/^(GET|HEAD|OPTIONS)$/.test(c.req.method) &&
        /(?:^|;\s*)(?:exam_sid|eh_admin_sid)=/.test(c.req.header('Cookie') ?? '')) {
      return c.json({ error: '跨站请求已被拒绝' }, 403);
    }
    const skipCors = !origin || !appOrigins.has(origin) || /^\/api\/admin(?:\/|$)/.test(c.req.path) ||
      /^\/api\/pk\/[^/]+\/answer-key\/?$/.test(c.req.path);
    const waitUntil = (p: Promise<unknown>) => {
      try { c.executionCtx.waitUntil(p); } catch { void p; }
    };
    if (c.req.path !== '/api/health' && isBudgetCacheCold(c.env)) {
      await getD1BudgetState(c.env).catch(() => {});
    }
    const trackMetric = () => {
      if (c.req.method !== 'OPTIONS' && c.req.path !== '/api/telemetry/beacon' && c.res.status !== 101) {
        recordApiMetric(c.env, c.req.path, c.res.status, Date.now() - startedAt, waitUntil);
      }
    };
    if (skipCors) {
      await next();
      trackMetric();
      return;
    }

    // App 只用 Bearer，不放行跨源 cookie。预检必须在所有路由鉴权之前结束。
    const preflight = c.req.method === 'OPTIONS' && c.req.header('Access-Control-Request-Method');
    if (!preflight) {
      await next();
      // Hono 在修改响应头时会重建 Response，升级后的 WebSocket 必须原样返回。
      if (c.res.status === 101) return;
      trackMetric();
    }
    c.header('Access-Control-Allow-Origin', origin);
    if (c.req.path === '/api/banks-manifest') c.header('Access-Control-Expose-Headers', 'ETag');
    // 题库接口已有 Vary: X-Subject-Activations，保留原有缓存分区。
    c.header('Vary', 'Origin', { append: true });
    if (preflight) {
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Subject-Activations, X-Checkpoint-User, X-Study-Label-User, If-None-Match');
      c.header('Access-Control-Max-Age', '86400');
      return c.body(null, 204);
    }
  })
  // 大厅和房间都要主动校验握手来源，WebSocket 不受浏览器 CORS 约束。
  .use('/pk/:room/ws', async (c, next) => {
    const origin = c.req.header('Origin');
    if (origin !== undefined && !appOrigins.has(origin) && origin !== new URL(c.req.url).origin) {
      return c.json({ error: '仅允许本站连接' }, 403);
    }
    return next();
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
  .route('/study-labels', studyLabelRoutes)
  .route('/telemetry', telemetryRoutes)
  .route('/timetable', timetableRoutes)
  .route('/ai', aiRoutes)
  .route('/shared-banks', sharedBankRoutes)
  .route('/edits', editsRoutes)
  .route('/feedback', feedbackRoutes)
  .route('/feedback-notify', feedbackNotifyRoutes)
  .route('/pk', pkRoutes)
  .route('/admin', adminRoutes);

app.all('/api/*', (c) =>
  c.json({ ok: false, error: '接口不存在' }, 404, { 'Cache-Control': 'no-store' })
);

// 密钥隐藏题库的旧静态直链恒 404（wrangler run_worker_first 同步登记），
// 不落 SPA fallback，也不给已缓存的 immutable 副本留续命入口。
for (const path of PRIVATE_STATIC_PATHS) {
  app.all(path, (c) => c.json({ error: '题库不存在或已隐藏' }, 404, { 'Cache-Control': 'no-store' }));
}

// 静态目录直链恒经 Worker 返回严格匿名过滤后的公开目录，绝不直出未过滤静态 catalog.json。
app.get('/banks/catalog.json', async (c) => {
  const gate = await checkAccessGate(c.req.raw, c.env);
  if (!gate.allowed) {
    return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401, {
      'Cache-Control': 'no-store',
    });
  }
  const catalog = await resolvePublicCatalog(c.req.raw, c.env, {
    ignoreAdminBypass: true,
    ignoreActivations: true,
  });
  return c.json(
    {
      version: catalog.version,
      subjects: catalog.subjects,
      ...(catalog.defaultMockSources ? { defaultMockSources: catalog.defaultMockSources } : {}),
      ...(catalog.preloadBankId ? { preloadBankId: catalog.preloadBankId } : {}),
    },
    200,
    { 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }
  );
});

// 全量拦截 /banks/* 静态直链（wrangler run_worker_first: ["/api/*", "/banks/*"]）：
// 隐藏库/私有库/整科密钥库恒 404；受单题/章节隐藏或覆盖影响的库返回严格匿名过滤副本 (no-store)；
// 纯公开未改动的库代理 ASSETS，用 max-age=300（带 ?v=）或 no-cache 替代 1 年 immutable。
app.get('/banks/*', async (c) => {
  const pathname = new URL(c.req.url).pathname;
  if (!pathname.endsWith('.json')) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  const gate = await checkAccessGate(c.req.raw, c.env);
  if (!gate.allowed) {
    return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401, {
      'Cache-Control': 'no-store',
    });
  }
  return resolveStaticBankRequest(c.req.raw, c.env, pathname);
});

// Fallback non-API requests to static assets when invoked directly on the Worker.
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export { PkRoom } from './pk-room';
export { PkLobby } from './pk-lobby';
export { BackupCoordinator } from './backup-coordinator';
export type AppType = typeof api;
export default Object.assign(app, { scheduled });
