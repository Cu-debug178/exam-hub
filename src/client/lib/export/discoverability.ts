import type { FilterQuestionType } from '../../../shared/types';
import { showToast } from '../modern-ui';
import type { ExportFormat, ExportScope } from './types';

export const EXPORT_DISCOVERY_STORAGE_KEY = 'exam_hub_v2_export_tip_shown';

export interface ExportOpenOverrides {
  initialFormat?: ExportFormat;
  initialScope?: ExportScope;
  initialTypes?: FilterQuestionType[];
  initialMockPaperId?: string | null;
  initialBankId?: string | null;
  triggeredByPrintShortcut?: boolean;
}

export interface ExportContextMenuRequest {
  x: number;
  y: number;
  label: string;
  overrides: ExportOpenOverrides;
  mistakeCount?: number;
}

let pendingDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;

/** 检测是否为 Apple 桌面/平板平台，用于展示 ⌘ 或 Ctrl 快捷键徽章 */
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const plat = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  return /mac|iphone|ipad|ipod/.test(plat);
}

/** 检测主指针是否为粗粒度触控（手机/平板触屏），用于调整可发现性提示文案 */
export function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

export function getModKeyLabel(): string {
  return isApplePlatform() ? '⌘' : 'Ctrl';
}

export function hasExportBeenDiscovered(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(EXPORT_DISCOVERY_STORAGE_KEY) === '1';
  } catch {
    return true;
  }
}

/** 用户一旦主动打开导出弹窗或看过一次性引导 Toast，即永久静默不再重复提示 */
export function markExportDiscovered(): void {
  if (pendingDiscoveryTimer !== null) {
    clearTimeout(pendingDiscoveryTimer);
    pendingDiscoveryTimer = null;
  }
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(EXPORT_DISCOVERY_STORAGE_KEY, '1');
  } catch {
    // 忽略隐私模式或配额限制
  }
}

/**
 * 高意图时刻（交卷 / 错题本 ≥ 5）一次性轻量 Toast 提示：
 * - 全站仅展示一次，写 localStorage 后永久静默；
 * - 若用户此前已自行用过导出功能，直接跳过不打扰。
 */
export function maybeShowExportDiscoveryToast(
  trigger: 'mock-submit' | 'mistakes-threshold',
  delayMs = 0
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (hasExportBeenDiscovered()) return;

  const fire = () => {
    pendingDiscoveryTimer = null;
    if (hasExportBeenDiscovered()) return;
    if (document.querySelector('dialog[open]')) return;

    markExportDiscovered();
    const coarse = isCoarsePointerDevice();
    if (trigger === 'mock-submit') {
      showToast(
        coarse
          ? '可在设置「数据与帮助」中导出本套模考卷 PDF / Word'
          : '提示：按 Shift + E 可导出本套模考卷与复盘 PDF / Word',
        3800
      );
    } else {
      showToast(
        coarse
          ? '错题已达 5 道 · 点底栏「更多」可一键导出错题 PDF / Word / Anki'
          : '错题已达 5 道 · 按 Shift + E 可一键导出错题 PDF / Word / Anki',
        3800
      );
    }
  };

  if (pendingDiscoveryTimer !== null) {
    clearTimeout(pendingDiscoveryTimer);
    pendingDiscoveryTimer = null;
  }

  if (delayMs > 0) {
    pendingDiscoveryTimer = setTimeout(fire, delayMs);
  } else {
    fire();
  }
}

/**
 * 判断右键事件是否应交还浏览器原生菜单：
 * 选中文本、输入框、链接、图片或弹窗内不劫持，保障原生「复制 / 另存图片 / 检查」不受影响。
 */
export function shouldIgnoreCustomContextMenu(e: MouseEvent): boolean {
  if (typeof window !== 'undefined') {
    const sel = window.getSelection()?.toString().trim();
    if (sel && sel.length > 0) return true;
  }
  const target = e.target as HTMLElement | null;
  if (!target) return true;
  if (target.closest('input, textarea, select, [contenteditable="true"], a[href], img, dialog')) {
    return true;
  }
  return false;
}
