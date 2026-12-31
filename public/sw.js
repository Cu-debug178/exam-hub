/*
 * Exam Hub Service Worker（离线壳 + 静态题库）。
 *
 * 构建时 vite.config.ts 把 __EXAM_HUB_CACHE_VERSION__ 替换为 index.html 内容
 * 哈希，产物 dist/client/sw.js 因此随每次发版自动换版；public/ 里的模板
 * 只在生产构建注册（main.ts 以 import.meta.env.PROD 守卫），开发环境不注册。
 *
 * 策略：
 * - 导航：network-first，成功时刷新缓存的 '/' 壳，离线回退缓存壳。
 *   index.html 绝不 cache-first，发版后在线用户必拿新壳。
 * - /assets/*（哈希文件名）、/images/*：cache-first，缺失时回源并入缓存。
 * - /banks/*.json（静态题库 + catalog）：network-first，
 *   确保后台隐藏科目/题库/题目立即生效；遇到 404 或 Cache-Control: no-store
 *   时立刻清除旧缓存副本且不写入缓存，离线才回退上次缓存。
 * - /api/*（鉴权/同步/PK/AI）与密钥隐藏库 /banks/dip-exam.json、/banks/javaee-ai-exam.json：
 *   绝不拦截、绝不缓存，直接走网络。
 * - 非 GET、跨源、视频（Range 请求）一律不拦截。
 */
const CACHE_VERSION = '__EXAM_HUB_CACHE_VERSION__';
const SHELL_CACHE = `exam-hub-shell-${CACHE_VERSION}`;
const BANK_CACHE = `exam-hub-banks-${CACHE_VERSION}`;
const KNOWN_CACHES = [SHELL_CACHE, BANK_CACHE];
// 隐藏题库经 Worker 鉴权下发（wrangler run_worker_first），与 /api 同级禁缓存。
const NEVER_CACHE_PATHS = new Set(['/banks/dip-exam.json', '/banks/javaee-ai-exam.json']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      // 逐个预缓存、失败不连坐：壳拿不到时仍可靠运行时缓存兜底。
      await Promise.allSettled([shell.add('/'), shell.add('/download.html')]);
      const banks = await caches.open(BANK_CACHE);
      await Promise.allSettled([banks.add('/banks/catalog.json')]);
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith('exam-hub-') && !KNOWN_CACHES.includes(name))
          .map((name) => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

function isCacheableResponse(response) {
  return response && response.ok && response.type === 'basic';
}

async function navigationNetworkFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (isCacheableResponse(response)) {
      // SPA 各路由都回同一份 index.html，统一存为 '/' 壳供离线回退。
      await cache.put('/', response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = (await cache.match('/')) || (await cache.match('/index.html'));
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheableResponse(response)) {
    await cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

function hasNoStoreCacheControl(response) {
  const cc = response.headers.get('Cache-Control') || '';
  return /\bno-store\b/i.test(cc);
}

async function bankNetworkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (!response.ok || hasNoStoreCacheControl(response)) {
      // 404 / no-store 表示题库已隐藏、受限或由后端过滤：立即清除同路径旧缓存，防止越权残留。
      await cache.delete(request, { ignoreSearch: true }).catch(() => {});
      return response;
    }
    if (isCacheableResponse(response)) {
      await cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  // 鉴权/同步/PK/AI 与隐藏题库：不拦截、不缓存，浏览器直连网络。
  if (url.pathname.startsWith('/api/') || NEVER_CACHE_PATHS.has(url.pathname)) return;
  // 视频走 Range 请求，缓存会破坏分段加载；离线看不了指南视频可接受。
  if (url.pathname.endsWith('.mp4') || url.pathname.endsWith('.webm')) return;

  if (request.mode === 'navigate') {
    event.respondWith(navigationNetworkFirst(request));
    return;
  }
  if (url.pathname.startsWith('/banks/') && url.pathname.endsWith('.json')) {
    event.respondWith(bankNetworkFirst(request, BANK_CACHE));
    return;
  }
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/images/') ||
    url.pathname.startsWith('/videos/')
  ) {
    event.respondWith(cacheFirst(request, SHELL_CACHE));
  }
  // 其余同源 GET（未知路径）不拦截，保持默认网络行为。
});
