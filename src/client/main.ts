import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { isForceRefreshInProgress, tryAcquireRefreshLock } from './lib/force-refresh';
import { syncStore } from './stores/sync.svelte';

// Stale-tab guard: after a deploy, an old tab's lazy chunks (hashed file
// names) no longer exist, so dynamic imports reject and the page looks
// frozen until manually reopened. Reload once to pick up the new build.
const RELOAD_GUARD_KEY = 'exam-hub:chunk-reload-at';
function reloadOnceForStaleChunk(): void {
  if (isForceRefreshInProgress()) return;
  try {
    const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
    if (Date.now() - last < 30_000) return;
    if (!tryAcquireRefreshLock()) return;
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    // sessionStorage unavailable: still reload, loop risk is minimal.
    if (!tryAcquireRefreshLock()) return;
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
//
// 全员强制刷新（Cu 2026-12-30）：发版后所有在线用户自动刷新一次，不靠手动强刷。
// sw.js 构建时注入 index.html 哈希、install 即 skipWaiting、activate 即 claim，
// 因此新版 SW 一接管就触发 controllerchange——此时 reload 一次即全员换新版。
// 主动 registration.update() 轮询（60s + 页面回到前台）让已打开的标签页
// 也能在一分钟内发现新版，而不是等下次导航。作答状态走 local-first 队列 +
// resume anchor，刷新不丢进度。
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // 首次安装也会 claim 并触发 controllerchange，但那时页面本就是最新版，
  // 只有「已有旧 SW 控制、被新 SW 顶替」才需要强制刷新。
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading || isForceRefreshInProgress()) return;
    // 防刷新循环：15 秒内只因换版刷新一次（连续发版时下一次 controllerchange 再刷）。
    // 与 ops:refresh 共享互斥锁，避免管理员强刷保存/重载期间被 SW 二次打断。
    try {
      const last = Number(sessionStorage.getItem('exam-hub:sw-reload-at') || 0);
      if (Date.now() - last < 15_000) return;
      if (!tryAcquireRefreshLock()) return;
      swReloading = true;
      sessionStorage.setItem('exam-hub:sw-reload-at', String(Date.now()));
    } catch {
      // sessionStorage 不可用时仍刷新，controllerchange 本身每个新版只触发一次。
      if (!tryAcquireRefreshLock()) return;
      swReloading = true;
    }
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        const checkForUpdate = () => {
          registration.update().catch(() => {
            // 离线/网络抖动时静默，下个周期再查。
          });
        };
        checkForUpdate();
        window.setInterval(checkForUpdate, 60_000);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkForUpdate();
        });
      })
      .catch(() => {
        // 注册失败（旧浏览器/策略禁用）不影响刷题，离线能力只是缺席。
      });
  });
}

export default app;
