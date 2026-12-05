import type { UserSettingsRecord } from '../../shared/types';

export type AppTheme = UserSettingsRecord['theme'];

/**
 * Detects dedicated e-ink readers (Boox, Onyx, Kindle, Hanvon, Remarkable, etc.)
 * or monochrome/slow-refresh displays without falsely triggering on normal Android phones.
 */
export function detectEinkDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;

  const ua = navigator.userAgent || '';
  if (
    /eink|e-ink|e_ink|hanvon|boox|onyx|hisense|bigme|dasung|remarkable|supernote|kobo|pocketbook/i.test(
      ua
    )
  ) {
    return true;
  }

  try {
    if (window.matchMedia('(monochrome)').matches) return true;
    if (
      window.matchMedia('(update: slow)').matches ||
      window.matchMedia('(update: none)').matches
    ) {
      return true;
    }
  } catch {
    // Ignore unsupported media query errors in older WebViews.
  }

  const viaOnAndroid = /android/i.test(ua) && /via\//i.test(ua);
  if (!viaOnAndroid) return false;
  try {
    return window.matchMedia('(min-width: 600px) and (min-height: 600px)').matches;
  } catch {
    return false;
  }
}

export function isEinkActive(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.getAttribute('data-eink') === 'on';
}

let reducedMotionMql: MediaQueryList | null | undefined;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  if (reducedMotionMql === undefined) {
    try {
      reducedMotionMql = window.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      reducedMotionMql = null;
    }
  }
  return Boolean(reducedMotionMql?.matches);
}

export function isMotionSuppressed(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  if (root.getAttribute('data-eink') === 'on' || root.getAttribute('data-motion') === 'reduce') {
    return true;
  }
  return prefersReducedMotion();
}

/**
 * Updates browser status-bar `theme-color` meta tag to match the active top surface
 * across light, dark, and e-ink modes (`mobile-native` status bar parity).
 */
function syncThemeColorMeta(theme: AppTheme): void {
  if (typeof document === 'undefined') return;
  const color = theme === 'dark' ? '#0d0d0f' : theme === 'eink' ? '#ffffff' : '#f5f5f7';
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][data-dynamic-theme]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.setAttribute('data-dynamic-theme', '1');
    meta.content = color;
    document.head.appendChild(meta);
    return;
  }
  if (meta.content !== color) {
    meta.content = color;
  }
}

/**
 * Applies `light` / `dark` / `eink` onto `document.documentElement` idempotently so
 * unrelated settings updates never trigger spurious root-level style recalculations.
 */
export function applyThemeToDom(theme: AppTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;

  if (theme === 'eink') {
    if (root.getAttribute('data-eink') !== 'on') root.setAttribute('data-eink', 'on');
    if (root.hasAttribute('data-theme')) root.removeAttribute('data-theme');
    syncThemeColorMeta('eink');
    return;
  }

  if (root.hasAttribute('data-eink')) root.removeAttribute('data-eink');
  if (theme === 'dark') {
    if (root.getAttribute('data-theme') !== 'dark') root.setAttribute('data-theme', 'dark');
  } else if (root.hasAttribute('data-theme')) {
    root.removeAttribute('data-theme');
  }
  syncThemeColorMeta(theme);
}

/**
 * Syncs the cursor-glow preference onto `document.documentElement` idempotently.
 * E-ink mode unconditionally forces cursor glow off regardless of user toggle.
 */
export function applyCursorGlowToDom(enabled: boolean, isEink: boolean): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (isEink || !enabled) {
    if (root.getAttribute('data-cursor-glow') !== 'off') {
      root.setAttribute('data-cursor-glow', 'off');
    }
  } else if (root.hasAttribute('data-cursor-glow')) {
    root.removeAttribute('data-cursor-glow');
  }
}
