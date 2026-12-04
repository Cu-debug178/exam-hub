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

export function isMotionSuppressed(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  if (root.getAttribute('data-eink') === 'on' || root.getAttribute('data-motion') === 'reduce') {
    return true;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Applies `light` / `dark` / `eink` onto `document.documentElement` so CSS cascade
 * layers (`tokens` vs `overrides`) take effect immediately.
 */
export function applyThemeToDom(theme: AppTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;

  if (theme === 'eink') {
    root.setAttribute('data-eink', 'on');
    root.removeAttribute('data-theme');
    return;
  }

  root.removeAttribute('data-eink');
  if (theme === 'dark') {
    root.setAttribute('data-theme', 'dark');
  } else {
    root.removeAttribute('data-theme');
  }
}

/**
 * Syncs the cursor-glow preference onto `document.documentElement`.
 * E-ink mode unconditionally forces cursor glow off regardless of user toggle.
 */
export function applyCursorGlowToDom(enabled: boolean, isEink: boolean): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (isEink || !enabled) {
    root.setAttribute('data-cursor-glow', 'off');
  } else {
    root.removeAttribute('data-cursor-glow');
  }
}
