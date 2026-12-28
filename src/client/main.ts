import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { fetchPublicAsset, isAppShell } from './lib/platform-adapter';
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
  // 壳的入口和分块随安装包更新，线上入口换版无需刷新本地页面。
  if (isAppShell()) return;
  // 不吞掉 import 的拒绝，页面和弹窗可原地重试。只有入口已换版才自动刷新，
  // 避免擂台分块偶发断网就连带中断正在进行的答题和房间连接。
  try {
    const response = await fetchPublicAsset('/', { cache: 'no-store' });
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
  if (isAppShell()) return;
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
const app = syncStore.ready.then(() => {
  const instance = mount(App, { target });
  if (isAppShell()) {
    setTimeout(() => {
      void import('./lib/app-bank-updates').then((m) => m.checkForBankUpdates()).catch(() => {});
    }, 2000);
  }
  return instance;
});

export default app;
