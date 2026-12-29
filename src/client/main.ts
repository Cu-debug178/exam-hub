import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { syncStore } from './stores/sync.svelte';

// Stale-tab guard: after a deploy, an old tab's lazy chunks (hashed file
// names) no longer exist, so dynamic imports reject and the page looks
// frozen until manually reopened. Reload once to pick up the new build.
const RELOAD_GUARD_KEY = 'exam-hub:chunk-reload-at';
function reloadOnceForStaleChunk(): void {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
    if (Date.now() - last < 30_000) return;
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    // sessionStorage unavailable: still reload, loop risk is minimal.
  }
  window.location.reload();
}
window.addEventListener('vite:preloadError', async () => {
  // 不吞掉 import 的拒绝，页面和弹窗可原地重试。只有入口已换版才自动刷新，
  // 避免擂台分块偶发断网就连带中断正在进行的答题和房间连接。
  try {
    const response = await fetch('/', { cache: 'no-store' });
    if (!response.ok) return;
    const html = await response.text();
    if (html.includes('<script type="module"') && !html.includes(new URL(import.meta.url).pathname)) {
      reloadOnceForStaleChunk();
    }
  } catch {
    // 离线时保留当前页面和重试入口。
  }
});
window.addEventListener('unhandledrejection', (event) => {
  const msg = String((event.reason as Error)?.message || event.reason || '');
  if (/dynamically imported module|Importing a module script failed|Failed to fetch.*\.js/i.test(msg)) {
    reloadOnceForStaleChunk();
  }
});

const target = document.getElementById('app');
if (!target) {
  throw new Error('Mount target #app not found');
}

// 深链首次定位和登录合并必须先看到本机离线队列，不等网络。
const app = syncStore.ready.then(() => mount(App, { target }));

// 离线壳 Service Worker：仅生产构建注册，失败静默降级为普通在线站点。
// /api/* 与隐藏题库在 sw.js 内明确不拦截；导航 network-first 保证发版即更新。
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // 注册失败（旧浏览器/策略禁用）不影响刷题，离线能力只是缺席。
    });
  });
}

export default app;
