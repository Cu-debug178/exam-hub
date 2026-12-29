import { mount } from 'svelte';
import '../app.css';
import { applyCursorGlowToDom, applyThemeToDom, detectEinkDevice, type AppTheme } from '../lib/eink';
import { ACTIVE_USER_KEY, LEGACY_SYNC_KEY, PREVIEW_PREFIX } from '../lib/sync-storage';
import Gallery from './Gallery.svelte';

// 仅读取主站预览里的外观偏好，不初始化账号、离线队列或答题状态。
let theme: AppTheme = detectEinkDevice() ? 'eink' : 'light';
let glow = true;
try {
  const owner = localStorage.getItem(ACTIVE_USER_KEY);
  const raw = localStorage.getItem(PREVIEW_PREFIX + (owner || '0')) ||
    (owner === null && localStorage.getItem(LEGACY_SYNC_KEY));
  const prefs = raw && JSON.parse(raw)?.settings;
  if (prefs?.updatedAt > 0 && ['light', 'dark', 'eink'].includes(prefs.theme)) theme = prefs.theme;
  glow = prefs?.filter?.cursorGlow !== false;
} catch { /* 无存储权限也能试读。 */ }
applyThemeToDom(theme);
applyCursorGlowToDom(glow, theme === 'eink');
const target = document.getElementById('gallery')!;
target.replaceChildren();
mount(Gallery, { target, props: { initialTheme: theme } });
