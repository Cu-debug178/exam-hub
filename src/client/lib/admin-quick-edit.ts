/**
 * Universal Admin Shift+Click quick-edit target resolver & global delegation.
 *
 * Design invariants:
 * - Completely inert when `isAdmin()` is false: never prevents default clicks,
 *   never stops propagation, and never touches `documentElement.dataset.adminShift`.
 * - Visual edit outlines appear ONLY while an admin holds the `Shift` key outside
 *   editable controls, and clear immediately on `keyup`, `blur`, `visibilitychange`,
 *   triggering an edit, or cleanup so outlines can never get stuck.
 * - Ignores editable form inputs (`input`/`textarea`/`select`/`contentEditable`) and
 *   generic open modal `<dialog open>` surfaces, while allowing explicitly opted-in
 *   announcement dialogs (`data-admin-allow-shift-edit="true"`) so admins can also
 *   Shift+Click active announcement modals and Notice Center cards.
 */

export type AdminQuickEditQuestionField = 'stem' | 'option' | 'answer' | 'analysis' | 'meta';

export type AdminQuickEditTarget =
  | { kind: 'subject'; subjectId: string; currentName?: string }
  | { kind: 'bank'; bankId: string; currentTitle?: string }
  | {
      kind: 'question';
      bankId: string;
      qid: string;
      focusField?: AdminQuickEditQuestionField;
      optionKey?: string;
    }
  | { kind: 'announcement'; announcementId: number };

export interface AdminShiftDocTarget {
  documentElement?: { dataset?: Record<string, string | undefined> } | null;
  visibilityState?: string;
  activeElement?: unknown;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
}

export interface AdminShiftWinTarget {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
}

export interface AttachAdminShiftClickOptions {
  isAdmin: () => boolean;
  onSelect: (target: AdminQuickEditTarget) => void;
  /** Optional DOM targets for unit testing (defaults to global `document` / `window`). */
  doc?: AdminShiftDocTarget | null;
  win?: AdminShiftWinTarget | null;
}

const VALID_QUESTION_FIELDS: ReadonlySet<string> = new Set<AdminQuickEditQuestionField>([
  'stem',
  'option',
  'answer',
  'analysis',
  'meta',
]);

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

function asElementLike(node: unknown): Element | null {
  if (!node || typeof node !== 'object') return null;
  const candidate = node as Partial<Element> & { parentElement?: unknown };
  if (typeof candidate.closest === 'function' && typeof candidate.getAttribute === 'function') {
    return candidate as Element;
  }
  const parent = candidate.parentElement;
  if (
    parent &&
    typeof parent === 'object' &&
    typeof (parent as Partial<Element>).closest === 'function' &&
    typeof (parent as Partial<Element>).getAttribute === 'function'
  ) {
    return parent as Element;
  }
  return null;
}

function isEditableElement(el: Element): boolean {
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((el as HTMLElement).isContentEditable === true) return true;
  const ce = el.getAttribute('contenteditable');
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  return Boolean(el.closest(EDITABLE_SELECTOR));
}

/**
 * Resolves the nearest `[data-admin-edit]` ancestor (including `el` itself) into a
 * typed `AdminQuickEditTarget`, returning `null` if missing or malformed.
 */
export function resolveAdminQuickEditTarget(el: Element | null): AdminQuickEditTarget | null {
  const start = asElementLike(el);
  if (!start) return null;

  const host = start.closest('[data-admin-edit]');
  if (!host) return null;

  const kind = host.getAttribute('data-admin-edit')?.trim();
  if (!kind) return null;

  if (kind === 'subject') {
    const subjectId = host.getAttribute('data-admin-subject')?.trim() ?? '';
    if (!subjectId) return null;
    const currentName =
      host.getAttribute('data-admin-name')?.trim() ||
      host.textContent?.trim() ||
      undefined;
    return currentName
      ? { kind: 'subject', subjectId, currentName }
      : { kind: 'subject', subjectId };
  }

  if (kind === 'bank') {
    const bankId = host.getAttribute('data-admin-bank')?.trim() ?? '';
    if (!bankId) return null;
    const currentTitle = host.getAttribute('data-admin-title')?.trim() || undefined;
    return currentTitle
      ? { kind: 'bank', bankId, currentTitle }
      : { kind: 'bank', bankId };
  }

  if (kind === 'question') {
    const bankId = host.getAttribute('data-admin-bank')?.trim() ?? '';
    const qid = host.getAttribute('data-admin-qid')?.trim() ?? '';
    if (!bankId || !qid) return null;
    const rawField = host.getAttribute('data-admin-field')?.trim() ?? '';
    const focusField = VALID_QUESTION_FIELDS.has(rawField)
      ? (rawField as AdminQuickEditQuestionField)
      : undefined;
    const optionKey = host.getAttribute('data-admin-opt-key')?.trim() || undefined;
    return {
      kind: 'question',
      bankId,
      qid,
      ...(focusField ? { focusField } : {}),
      ...(optionKey ? { optionKey } : {}),
    };
  }

  if (kind === 'announcement') {
    const rawId = host.getAttribute('data-admin-ann-id')?.trim() ?? '';
    if (!/^\d+$/.test(rawId)) return null;
    const announcementId = Number(rawId);
    if (!Number.isSafeInteger(announcementId) || announcementId <= 0) return null;
    return { kind: 'announcement', announcementId };
  }

  return null;
}

/**
 * Attaches capture-phase Shift+Click delegation and Shift-held visual cue toggling.
 * Returns a cleanup callback that removes all listeners and clears `data-admin-shift`.
 */
export function attachAdminShiftClick(options: AttachAdminShiftClickOptions): () => void {
  const doc: AdminShiftDocTarget | null =
    options.doc !== undefined ? options.doc : typeof document !== 'undefined' ? document : null;
  const win: AdminShiftWinTarget | null =
    options.win !== undefined ? options.win : typeof window !== 'undefined' ? window : null;

  if (!doc) return () => {};

  const setShiftCue = (active: boolean) => {
    const dataset = doc.documentElement?.dataset;
    if (!dataset) return;
    if (active && options.isAdmin()) {
      dataset.adminShift = 'on';
    } else if (dataset.adminShift !== undefined) {
      delete dataset.adminShift;
    }
  };

  const onKeyDown = (event: Event) => {
    const e = event as KeyboardEvent;
    if (!options.isAdmin()) {
      setShiftCue(false);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) {
      setShiftCue(false);
      return;
    }
    if (e.key === 'Shift') {
      const activeEl = asElementLike(doc.activeElement);
      if (activeEl && isEditableElement(activeEl)) {
        setShiftCue(false);
        return;
      }
      setShiftCue(true);
    }
  };

  const onKeyUp = (event: Event) => {
    const e = event as KeyboardEvent;
    if (e.key === 'Shift' || !e.shiftKey) {
      setShiftCue(false);
    }
  };

  const onWindowBlur = () => {
    setShiftCue(false);
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState !== 'visible') {
      setShiftCue(false);
    }
  };

  const onClickCapture = (event: Event) => {
    const e = event as MouseEvent;
    if (!options.isAdmin()) {
      setShiftCue(false);
      return;
    }
    if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (typeof e.button === 'number' && e.button !== 0) return;

    const targetEl = asElementLike(e.target);
    if (!targetEl) return;
    if (isEditableElement(targetEl)) return;

    const openDialog = targetEl.closest('dialog[open]');
    if (openDialog && openDialog.getAttribute('data-admin-allow-shift-edit') !== 'true') {
      return;
    }

    const resolved = resolveAdminQuickEditTarget(targetEl);
    if (!resolved) return;

    e.preventDefault();
    e.stopPropagation();
    setShiftCue(false);
    options.onSelect(resolved);
  };

  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('keyup', onKeyUp);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.addEventListener('click', onClickCapture, true);
  win?.addEventListener('blur', onWindowBlur);

  return () => {
    doc.removeEventListener('keydown', onKeyDown);
    doc.removeEventListener('keyup', onKeyUp);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    doc.removeEventListener('click', onClickCapture, true);
    win?.removeEventListener('blur', onWindowBlur);
    setShiftCue(false);
  };
}
