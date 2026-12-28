import { isApplePlatform, isCoarsePointerDevice } from '../platform-adapter';
import type { QuestionType } from '../../../shared/types';
import { showToast } from '../modern-ui';
import type { ExportFormat, ExportScope } from './types';

export const EXPORT_DISCOVERY_STORAGE_KEY = 'exam_hub_v2_export_tip_shown';

export interface ExportOpenOverrides {
  initialFormat?: ExportFormat;
  initialScope?: ExportScope;
  initialTypes?: QuestionType[];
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

// 触控横屏、背题和模考都能从设置导出，不能假定底栏「更多」存在。
export function exportDiscoveryMessage(trigger: 'mock-submit' | 'mistakes-threshold', coarse: boolean): string {
  if (trigger === 'mock-submit') {
    return coarse
      ? '可在设置「数据与帮助」中导出本套模考卷 PDF / Word'
      : '提示：按 Shift + E 可导出本套模考卷与复盘 PDF / Word';
  }
  return coarse
    ? '错题已达 5 道 · 可在「设置 → 数据与帮助 → 导出试题」中导出错题'
    : '错题已达 5 道 · 按 Shift + E 可一键导出错题 PDF / Word / Anki';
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
    showToast(exportDiscoveryMessage(trigger, isCoarsePointerDevice()), 3800);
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
