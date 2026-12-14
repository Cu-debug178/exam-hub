import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';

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
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  reloadOnceForStaleChunk();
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

const app = mount(App, { target });

export default app;
