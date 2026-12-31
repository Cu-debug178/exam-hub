import type { EditLevel, EditPermissionMode, EditTargetType, UserEditCapabilities } from '../../shared/types';
import { hashCopyText } from './site-copy.svelte';

export interface InlineEditRequest {
  level: EditLevel;
  targetType: EditTargetType;
  targetKey: string;
  field: string;
  label: string;
  defaultText: string;
  currentValue: string;
  mode: EditPermissionMode;
}

class InlineEditController {
  activeRequest = $state<InlineEditRequest | null>(null);
  shiftHeld = $state(false);
  #caps: UserEditCapabilities = { enabled: false, trustMode: 'default', L1: 'off', L2: 'off', L3: 'off' };
  #isSuperAdmin = false;
  #currentView = 'home';
  #attached = false;

  configure(caps: UserEditCapabilities | undefined, isSuperAdmin: boolean, view: string) {
    this.#isSuperAdmin = isSuperAdmin;
    this.#currentView = view;
    this.#caps = isSuperAdmin
      ? { enabled: true, trustMode: 'trusted_direct', L1: 'direct', L2: 'direct', L3: 'direct' }
      : caps ?? { enabled: false, trustMode: 'default', L1: 'off', L2: 'off', L3: 'off' };
    this.#syncShiftClass();
  }

  #syncShiftClass() {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.toggle('eh-shift-edit-active', this.shiftHeld && this.#caps.enabled);
  }

  #modeFor(level: EditLevel): EditPermissionMode {
    if (this.#isSuperAdmin) return 'direct';
    return this.#caps[level];
  }

  open(req: InlineEditRequest) {
    this.activeRequest = req;
  }

  close() {
    this.activeRequest = null;
  }

  #handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Shift') {
      this.shiftHeld = true;
      this.#syncShiftClass();
    }
  };

  #handleKeyUp = (e: KeyboardEvent) => {
    if (e.key === 'Shift') {
      this.shiftHeld = false;
      this.#syncShiftClass();
    }
  };

  #handleBlur = () => {
    this.shiftHeld = false;
    this.#syncShiftClass();
  };

  #handleClick = (e: MouseEvent) => {
    if (!e.shiftKey || e.button !== 0 || !this.#caps.enabled) return;
    // Respect active text selection (never break Shift+click range selection or「问 AI」pill).
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) return;

    const rawTarget = e.target as HTMLElement | null;
    if (!rawTarget) return;
    if (rawTarget.closest('[data-eh-edit="locked"]') || rawTarget.closest('input, textarea, select')) return;

    // 1. Prefer explicitly tagged L1 / L2 / L3 targets.
    const tagged = rawTarget.closest<HTMLElement>('[data-eh-edit]');
    if (tagged) {
      const level = tagged.dataset.ehEdit as EditLevel;
      const mode = this.#modeFor(level);
      if (mode === 'off') return;
      const targetType = tagged.dataset.ehTargetType as EditTargetType | undefined;
      const targetKey = tagged.dataset.ehTargetKey ?? '';
      const field = tagged.dataset.ehField ?? '';
      if (!targetType || !targetKey || !field) return;
      const defaultText = tagged.dataset.ehDefault ?? tagged.textContent?.trim() ?? '';
      e.preventDefault();
      e.stopPropagation();
      this.open({
        level,
        targetType,
        targetKey,
        field,
        label: tagged.dataset.ehLabel || `${level} · ${field}`,
        defaultText,
        currentValue: defaultText,
        mode,
      });
      return;
    }

    // 2. Super-admin L3 fallback for arbitrary unwrapped static UI text nodes.
    const l3Mode = this.#modeFor('L3');
    if (l3Mode === 'off') return;
    const textEl = rawTarget.closest<HTMLElement>('h1, h2, h3, h4, p, span, button, a, label, th, li');
    if (!textEl || textEl.closest('.quiz-question-content') || textEl.closest('.eh-dialog') || textEl.closest('.adm-root')) return;
    const text = textEl.textContent?.trim() ?? '';
    if (!text || text.length > 200 || /^\d+([%分题/]|\/\d+)?$/.test(text)) return;
    if (textEl.children.length > 1) return;

    const copyKey = textEl.dataset.ehDomKey || hashCopyText(this.#currentView, textEl.tagName.toLowerCase(), text);
    textEl.dataset.ehDomKey = copyKey;
    e.preventDefault();
    e.stopPropagation();
    this.open({
      level: 'L3',
      targetType: 'site_copy',
      targetKey: copyKey,
      field: 'text',
      label: `界面文案 · ${text.slice(0, 18)}`,
      defaultText: text,
      currentValue: text,
      mode: l3Mode,
    });
  };

  attach() {
    if (this.#attached || typeof window === 'undefined') return;
    this.#attached = true;
    window.addEventListener('keydown', this.#handleKeyDown, true);
    window.addEventListener('keyup', this.#handleKeyUp, true);
    window.addEventListener('blur', this.#handleBlur);
    document.addEventListener('click', this.#handleClick, true);
  }

  detach() {
    if (!this.#attached || typeof window === 'undefined') return;
    this.#attached = false;
    window.removeEventListener('keydown', this.#handleKeyDown, true);
    window.removeEventListener('keyup', this.#handleKeyUp, true);
    window.removeEventListener('blur', this.#handleBlur);
    document.removeEventListener('click', this.#handleClick, true);
    this.shiftHeld = false;
    this.#syncShiftClass();
  }
}

export const inlineEditController = new InlineEditController();
