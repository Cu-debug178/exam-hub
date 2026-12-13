import { isEinkActive, isMotionSuppressed } from './eink';

/**
 * Exam Hub · Modern Web Platform & Apple-style interaction layer (zero external CDN).
 * Ported 1:1 from `_legacy/assets/modern-ui.js` with TypeScript safety and Svelte 5 lifecycle cleanup.
 */

let supportsDisplayTransition: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (
    typeof window === 'undefined' ||
    !window.CSS ||
    typeof CSS.supports !== 'function' ||
    !CSS.supports('transition-behavior', 'allow-discrete') ||
    !document.body
  ) {
    return false;
  }
  // Probe computed `display` after toggling to `none`: Firefox 129+ reports support via
  // CSS.supports without actually holding `display` visible during discrete transitions.
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit(): boolean {
  return Boolean(
    typeof window !== 'undefined' &&
      window.CSS &&
      typeof CSS.supports === 'function' &&
      CSS.supports('overlay', 'auto') &&
      canTransitionDisplay()
  );
}

export const hasNativeClosedBy =
  typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
export const hasNativePopover =
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
export const hasNativeSwitch =
  typeof HTMLInputElement !== 'undefined' && 'switch' in HTMLInputElement.prototype;

const wiredDialogs = new WeakSet<HTMLDialogElement>();

function pointerOutsideRect(e: PointerEvent, dialog: HTMLDialogElement): boolean {
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

export function wireDialog(dialog: HTMLDialogElement | null): HTMLDialogElement | null {
  if (!dialog || wiredDialogs.has(dialog)) return dialog;
  wiredDialogs.add(dialog);

  // Reset `returnValue` after close so Esc/backdrop dismissals never leak a previous value.
  dialog.addEventListener('close', () => {
    dialog.removeAttribute('data-closing');
    queueMicrotask(() => {
      if (!dialog.open) dialog.returnValue = '';
    });
    flushDeferredToast();
  });

  // Intercept `cancel` (Esc / closedby) to play discrete exit animation when native overlay exit is absent.
  dialog.addEventListener('cancel', (event) => {
    if (dialog.getAttribute('closedby') === 'none') return;
    if (!supportsTopLayerExit() && !isMotionSuppressed() && event.cancelable) {
      event.preventDefault();
      void closeDialog(dialog);
    }
  });

  // Safari/older browser light-dismiss fallback: require both pointerdown & pointerup outside
  // the dialog box so text-selection drags that end on the backdrop do not dismiss accidentally.
  if (!hasNativeClosedBy && dialog.getAttribute('closedby') === 'any') {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = e.target === dialog && pointerOutsideRect(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && e.target === dialog && pointerOutsideRect(e, dialog)) {
        pressedOutside = false;
        void closeDialog(dialog);
      } else {
        pressedOutside = false;
      }
    });
  }

  return dialog;
}

export function openDialog(dialog: HTMLDialogElement | null): void {
  if (!dialog) return;
  wireDialog(dialog);
  dialog.removeAttribute('data-closing');
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
  requestAnimationFrame(() => refreshSegmentedControls(dialog));
}

export async function closeDialog(
  dialog: HTMLDialogElement | null,
  returnValue?: string
): Promise<void> {
  if (!dialog || !dialog.open) return;
  if (!supportsTopLayerExit() && !isMotionSuppressed()) {
    dialog.setAttribute('data-closing', '');
    const anims =
      typeof dialog.getAnimations === 'function' ? dialog.getAnimations({ subtree: true }) : [];
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 320)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  if (typeof dialog.close === 'function') {
    if (returnValue !== undefined) dialog.close(returnValue);
    else dialog.close();
  } else {
    dialog.removeAttribute('open');
  }
}

export async function closePopoverAnimated(el: HTMLElement | null): Promise<void> {
  if (!el || !hasNativePopover) return;
  try {
    if (!el.matches(':popover-open')) return;
  } catch {
    return;
  }
  if (!supportsTopLayerExit() && !isMotionSuppressed()) {
    el.setAttribute('data-closing', '');
    const anims = typeof el.getAnimations === 'function' ? el.getAnimations({ subtree: true }) : [];
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 260)),
      ]);
    }
    if (!el.hasAttribute('data-closing')) return;
    el.removeAttribute('data-closing');
  }
  try {
    if (el.matches(':popover-open')) {
      el.hidePopover();
    }
  } catch {
    // Ignore if already dismissed.
  }
}

/* ==================== Top-Layer Popover Toast + Screen Reader Announcement ==================== */
let toastEl: HTMLElement | null = null;
let liveAnnouncer: HTMLElement | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let deferredToastMsg = '';

function ensureToastInfra(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (!toastEl) {
    toastEl = document.getElementById('ehToast');
  }
  if (!toastEl) {
    let region = document.querySelector('.eh-toast-region');
    if (!region) {
      region = document.createElement('div');
      region.className = 'eh-toast-region';
      region.setAttribute('role', 'region');
      region.setAttribute('aria-label', '状态提示');
      document.body.appendChild(region);
    }
    toastEl = document.createElement('div');
    toastEl.id = 'ehToast';
    toastEl.className = 'eh-toast';
    toastEl.setAttribute('popover', 'manual');
    region.appendChild(toastEl);
  }
  if (!liveAnnouncer) {
    liveAnnouncer = document.createElement('div');
    liveAnnouncer.className = 'visually-hidden';
    liveAnnouncer.setAttribute('aria-live', 'polite');
    liveAnnouncer.setAttribute('aria-atomic', 'true');
    document.body.appendChild(liveAnnouncer);
  }
  return toastEl;
}

function announcePolite(msg: string): void {
  const docWithNotify = document as Document & {
    ariaNotify?: (text: string, opts?: { priority?: 'normal' | 'high' }) => void;
  };
  if (typeof docWithNotify.ariaNotify === 'function') {
    try {
      docWithNotify.ariaNotify(msg, { priority: 'normal' });
      return;
    } catch {
      // Fall back to aria-live region.
    }
  }
  if (liveAnnouncer) {
    liveAnnouncer.textContent = '';
    requestAnimationFrame(() => {
      if (liveAnnouncer) liveAnnouncer.textContent = msg;
    });
  }
}

async function hideToastNow(): Promise<void> {
  if (!toastEl) return;
  if (hasNativePopover) {
    if (!toastEl.matches(':popover-open')) return;
    if (!supportsTopLayerExit() && !isMotionSuppressed()) {
      toastEl.setAttribute('data-closing', '');
      const anims = typeof toastEl.getAnimations === 'function' ? toastEl.getAnimations() : [];
      if (anims.length > 0) {
        await Promise.race([
          Promise.allSettled(anims.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 260)),
        ]);
      }
      if (!toastEl.hasAttribute('data-closing')) return;
      toastEl.removeAttribute('data-closing');
    }
    try {
      toastEl.hidePopover();
    } catch {
      // Ignore if already dismissed.
    }
  } else {
    toastEl.classList.remove(':popover-open', 'show');
  }
}

export function showToast(msg: string, durationMs = 2000): void {
  if (!msg || typeof document === 'undefined') return;
  // Never surface background toasts while a modal dialog makes the rest of the page inert.
  if (document.querySelector('dialog[open]')) {
    deferredToastMsg = msg;
    announcePolite(msg);
    return;
  }

  const el = ensureToastInfra();
  if (!el) return;
  el.removeAttribute('data-closing');
  el.textContent = msg;

  if (hasNativePopover) {
    try {
      if (!el.matches(':popover-open')) el.showPopover();
    } catch {
      el.classList.add(':popover-open');
    }
  } else {
    el.classList.add(':popover-open', 'show');
  }

  announcePolite(msg);
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (el.matches(':focus-within') || el.matches(':hover')) {
      toastTimer = setTimeout(() => void hideToastNow(), 1200);
    } else {
      void hideToastNow();
    }
  }, durationMs);
}

function flushDeferredToast(): void {
  if (!deferredToastMsg || document.querySelector('dialog[open]')) return;
  const msg = deferredToastMsg;
  deferredToastMsg = '';
  setTimeout(() => showToast(msg), 60);
}

/* ==================== Apple Liquid Glass Sliding Segmented Controls ==================== */
interface SegmentState {
  x: number;
  w: number;
  r: string;
  activeEl: HTMLElement | null;
  glassTimer: ReturnType<typeof setTimeout> | null;
  isPressed: boolean;
  isDragging: boolean;
  suppressNextClick: boolean;
  suppressClickTimer: ReturnType<typeof setTimeout> | null;
}

const wiredSegments = new WeakSet<HTMLElement>();
const segmentStates = new WeakMap<HTMLElement, SegmentState>();
const SEG_SELECTOR = '.mode-switch, .eh-tabs, .eh-auth-tabs, .eh-seg-pill';
const SEG_ACTIVE_SELECTOR =
  ":scope > .active, :scope > [aria-selected='true'], :scope > [aria-pressed='true']";
const SEG_ITEM_SELECTOR = ':scope > button, :scope > [role="tab"]';
const SEG_ITEM_CLOSEST_SELECTOR = 'button, [role="tab"]';
const SEG_DRAG_THRESHOLD_PX = 6;
const SEG_GLASS_GLIDE_MS = 340;
const SEG_GLASS_TAP_MS = 240;

function getOrCreateSegmentState(container: HTMLElement): SegmentState {
  let state = segmentStates.get(container);
  if (!state) {
    state = {
      x: 0,
      w: 0,
      r: '999px',
      activeEl: null,
      glassTimer: null,
      isPressed: false,
      isDragging: false,
      suppressNextClick: false,
      suppressClickTimer: null,
    };
    segmentStates.set(container, state);
  }
  return state;
}

function rubberbandOffset(overshoot: number, dimension: number, constant = 0.45): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

function projectSegmentVelocity(velocityPxPerSec: number, decelerationRate = 0.985): number {
  return (velocityPxPerSec / 1000) * (decelerationRate / (1 - decelerationRate));
}

function refreshSegmentGlass(container: HTMLElement, state: SegmentState): void {
  const active =
    !isEinkActive() &&
    !isMotionSuppressed() &&
    (state.isPressed || state.isDragging || state.glassTimer !== null);
  container.classList.toggle('is-glass', active);
}

function triggerSegmentGlass(
  container: HTMLElement,
  state: SegmentState,
  durationMs = SEG_GLASS_GLIDE_MS
): void {
  if (isEinkActive() || isMotionSuppressed()) return;
  if (state.glassTimer !== null) clearTimeout(state.glassTimer);
  state.glassTimer = setTimeout(() => {
    state.glassTimer = null;
    refreshSegmentGlass(container, state);
  }, durationMs);
  refreshSegmentGlass(container, state);
}

export function updateSegmentThumb(container: HTMLElement | null): void {
  if (!container || !container.isConnected) return;
  const state = getOrCreateSegmentState(container);
  if (isEinkActive()) {
    if (state.glassTimer !== null) {
      clearTimeout(state.glassTimer);
      state.glassTimer = null;
    }
    state.isPressed = false;
    state.isDragging = false;
    container.classList.remove('is-ready', 'is-glass', 'is-dragging');
    return;
  }
  if (state.isDragging) return;

  const active = container.querySelector<HTMLElement>(SEG_ACTIVE_SELECTOR);
  const thumb = container.querySelector<HTMLElement>(':scope > .eh-seg-thumb');
  if (!active || !thumb) return;

  // Batch layout reads before style writes and skip redundant mutations when metrics are unchanged.
  const width = active.offsetWidth;
  if (!width) return;
  const left = active.offsetLeft;
  const radius = getComputedStyle(active).borderRadius || '999px';

  const wasReady = container.classList.contains('is-ready');
  const switchedOption = wasReady && state.activeEl !== null && state.activeEl !== active;

  if (state.x !== left || state.w !== width || state.r !== radius || state.activeEl !== active) {
    state.x = left;
    state.w = width;
    state.r = radius;
    state.activeEl = active;
    // Write shared CSS vars on container so both `.eh-seg-thumb` and `.eh-seg-glass` move in lockstep.
    container.style.setProperty('--seg-x', `${left}px`);
    container.style.setProperty('--seg-w', `${width}px`);
    container.style.setProperty('--seg-r', radius);
  }

  if (switchedOption) {
    triggerSegmentGlass(container, state, SEG_GLASS_GLIDE_MS);
  }

  if (!wasReady) {
    requestAnimationFrame(() => {
      if (!isEinkActive()) {
        container.classList.add('is-ready');
      }
    });
  }
}

export function wireSegmentControl(container: HTMLElement): () => void {
  if (wiredSegments.has(container)) {
    updateSegmentThumb(container);
    return () => {};
  }
  wiredSegments.add(container);
  container.classList.add('eh-seg-sliding');
  const state = getOrCreateSegmentState(container);

  let thumb = container.querySelector<HTMLElement>(':scope > .eh-seg-thumb');
  if (!thumb) {
    thumb = document.createElement('span');
    thumb.className = 'eh-seg-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    container.prepend(thumb);
  }

  let glass = container.querySelector<HTMLElement>(':scope > .eh-seg-glass');
  if (!glass) {
    glass = document.createElement('span');
    glass.className = 'eh-seg-glass';
    glass.setAttribute('aria-hidden', 'true');
    container.append(glass);
  }

  let rafPending = false;
  const sync = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      updateSegmentThumb(container);
    });
  };

  // Interactive press & 1:1 horizontal drag across options with Liquid Glass lens feedback.
  let activePointerId: number | null = null;
  let startClientX = 0;
  let startThumbX = 0;
  let grabbedActive = false;
  let containerRect: DOMRect | null = null;
  let itemMetrics: Array<{ el: HTMLElement; left: number; width: number; center: number }> = [];
  let minX = 0;
  let maxRight = 0;
  let currentDragX = 0;
  let currentDragW = 0;
  let samples: Array<{ x: number; t: number }> = [];
  let programmaticClick = false;

  const computeDragVelocity = (): number => {
    if (samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    let first = samples[0];
    for (let i = samples.length - 2; i >= 0; i--) {
      if (last.t - samples[i].t <= 80) {
        first = samples[i];
      } else {
        break;
      }
    }
    const dt = last.t - first.t;
    if (dt < 4) return 0;
    return ((last.x - first.x) / dt) * 1000;
  };

  const findNearestItem = (centerX: number) => {
    let best = itemMetrics[0] ?? null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const item of itemMetrics) {
      const d = Math.abs(centerX - item.center);
      if (d < bestDist) {
        bestDist = d;
        best = item;
      }
    }
    return best;
  };

  const armSuppressNextClick = () => {
    state.suppressNextClick = true;
    if (state.suppressClickTimer !== null) clearTimeout(state.suppressClickTimer);
    state.suppressClickTimer = setTimeout(() => {
      state.suppressClickTimer = null;
      state.suppressNextClick = false;
    }, 140);
  };

  const detachWindowPointerListeners = () => {
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
  };

  const onWindowPointerMove = (e: PointerEvent) => {
    if (activePointerId !== e.pointerId || !containerRect) return;
    const dx = e.clientX - startClientX;

    if (!state.isDragging) {
      if (Math.abs(dx) < SEG_DRAG_THRESHOLD_PX || itemMetrics.length < 2) return;
      state.isDragging = true;
      container.classList.add('is-dragging');
    }

    const now = performance.now();
    samples.push({ x: e.clientX, t: now });
    if (samples.length > 6) samples.shift();

    const rawCenter = grabbedActive
      ? startThumbX + dx + currentDragW / 2
      : e.clientX - containerRect.left;
    const targetItem = findNearestItem(rawCenter);
    const nextW = targetItem ? targetItem.width : currentDragW;

    const rawLeft = grabbedActive
      ? startThumbX + dx
      : e.clientX - containerRect.left - nextW / 2;
    const maxLeft = Math.max(minX, maxRight - nextW);

    let clampedLeft = rawLeft;
    if (rawLeft < minX) {
      clampedLeft = minX - rubberbandOffset(minX - rawLeft, 18);
    } else if (rawLeft > maxLeft) {
      clampedLeft = maxLeft + rubberbandOffset(rawLeft - maxLeft, 18);
    }

    currentDragX = clampedLeft;
    currentDragW = nextW;
    container.style.setProperty('--seg-x', `${clampedLeft.toFixed(2)}px`);
    container.style.setProperty('--seg-w', `${nextW}px`);
  };

  const finishPointer = (e: PointerEvent, commit: boolean) => {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    detachWindowPointerListeners();

    const wasDragging = state.isDragging;
    state.isPressed = false;
    state.isDragging = false;
    container.classList.remove('is-dragging');

    if (!wasDragging) {
      if (commit && !isEinkActive() && !isMotionSuppressed()) {
        // Keep a brief glass tail even when clicking the already-active option so presses feel alive.
        triggerSegmentGlass(container, state, SEG_GLASS_TAP_MS);
      } else {
        refreshSegmentGlass(container, state);
      }
      return;
    }

    armSuppressNextClick();

    if (commit && itemMetrics.length > 0) {
      const currentCenter = currentDragX + currentDragW / 2;
      const projectedCenter = currentCenter + projectSegmentVelocity(computeDragVelocity());
      const targetItem = findNearestItem(projectedCenter);
      triggerSegmentGlass(container, state, SEG_GLASS_GLIDE_MS);

      if (targetItem && targetItem.el !== state.activeEl && !targetItem.el.hasAttribute('disabled')) {
        programmaticClick = true;
        try {
          targetItem.el.click();
        } finally {
          programmaticClick = false;
        }
        // Sync immediately in case the consumer didn't mutate synchronously.
        sync();
        return;
      }
    }

    // Snap back cleanly to the active option.
    container.style.setProperty('--seg-x', `${state.x}px`);
    container.style.setProperty('--seg-w', `${state.w}px`);
    refreshSegmentGlass(container, state);
  };

  const onWindowPointerUp = (e: PointerEvent) => finishPointer(e, true);
  const onWindowPointerCancel = (e: PointerEvent) => finishPointer(e, false);

  const onPointerDown = (e: PointerEvent) => {
    if (isEinkActive() || isMotionSuppressed()) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!container.classList.contains('is-ready')) return;

    const rawTarget = e.target;
    if (!(rawTarget instanceof Element)) return;
    const pressedBtn = rawTarget.closest<HTMLElement>(SEG_ITEM_CLOSEST_SELECTOR);
    if (!pressedBtn || pressedBtn.parentElement !== container || pressedBtn.hasAttribute('disabled')) {
      return;
    }

    activePointerId = e.pointerId;
    startClientX = e.clientX;
    startThumbX = state.x;
    currentDragX = state.x;
    currentDragW = state.w || pressedBtn.offsetWidth;
    grabbedActive = pressedBtn === state.activeEl;
    containerRect = container.getBoundingClientRect();
    samples = [{ x: e.clientX, t: performance.now() }];

    itemMetrics = Array.from(container.querySelectorAll<HTMLElement>(SEG_ITEM_SELECTOR))
      .filter((el) => el.offsetWidth > 0)
      .map((el) => ({
        el,
        left: el.offsetLeft,
        width: el.offsetWidth,
        center: el.offsetLeft + el.offsetWidth / 2,
      }));
    if (itemMetrics.length > 0) {
      minX = itemMetrics[0].left;
      const last = itemMetrics[itemMetrics.length - 1];
      maxRight = last.left + last.width;
    }

    state.isPressed = true;
    refreshSegmentGlass(container, state);

    window.addEventListener('pointermove', onWindowPointerMove, { passive: true });
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
  };

  const onClickCapture = (e: MouseEvent) => {
    if (programmaticClick) return;
    if (state.suppressNextClick) {
      state.suppressNextClick = false;
      if (state.suppressClickTimer !== null) {
        clearTimeout(state.suppressClickTimer);
        state.suppressClickTimer = null;
      }
      e.preventDefault();
      e.stopPropagation();
    }
  };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('click', onClickCapture, true);

  let mo: MutationObserver | null = null;
  if (typeof MutationObserver === 'function') {
    mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.target !== container) {
          sync();
          break;
        }
      }
    });
    mo.observe(container, {
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'aria-selected', 'aria-pressed'],
    });
  }

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(sync);
    ro.observe(container);
  }

  sync();

  return () => {
    wiredSegments.delete(container);
    detachWindowPointerListeners();
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('click', onClickCapture, true);
    if (state.glassTimer !== null) {
      clearTimeout(state.glassTimer);
      state.glassTimer = null;
    }
    if (state.suppressClickTimer !== null) {
      clearTimeout(state.suppressClickTimer);
      state.suppressClickTimer = null;
    }
    mo?.disconnect();
    ro?.disconnect();
  };
}

export function refreshSegmentedControls(root?: ParentNode): void {
  if (typeof document === 'undefined') return;
  const scope = root ?? document;
  if (scope instanceof HTMLElement && scope.matches(SEG_SELECTOR)) {
    wireSegmentControl(scope);
  }
  scope.querySelectorAll<HTMLElement>(SEG_SELECTOR).forEach((el) => {
    wireSegmentControl(el);
  });
}

/* ==================== Native Switch Tagging ==================== */
export function markNativeSwitches(root?: ParentNode): void {
  if (!hasNativeSwitch || typeof document === 'undefined') return;
  (root ?? document)
    .querySelectorAll<HTMLInputElement>('input.eh-native-switch[type="checkbox"][switch]')
    .forEach((el) => {
      el.classList.add('eh-has-native-switch');
    });
}

/* ==================== Cursor Glow / Specular Sheen Tracking ==================== */
/**
 * Tracks fine pointer movement over `.book-cover` and `.eh-glow-surface` cards,
 * driving `--mx` / `--my` radial-gradient highlights in `light` & `dark` themes
 * while automatically stopping in `data-eink="on"` and `prefers-reduced-motion`.
 */
export function attachCursorGlow(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  try {
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return () => {};
  } catch {
    return () => {};
  }

  let rafId = 0;
  let pendingTarget: HTMLElement | null = null;
  let pendingX = 0;
  let pendingY = 0;

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    if (isMotionSuppressed() || document.documentElement.getAttribute('data-cursor-glow') === 'off') {
      return;
    }
    const rawTarget = e.target;
    if (!(rawTarget instanceof Element)) return;
    const surface = rawTarget.closest<HTMLElement>('.book-cover, .eh-glow-surface');
    if (!surface) return;

    pendingTarget = surface;
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (rafId) return;

    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (
        !pendingTarget ||
        !pendingTarget.isConnected ||
        isMotionSuppressed() ||
        document.documentElement.getAttribute('data-cursor-glow') === 'off'
      ) {
        return;
      }
      const r = pendingTarget.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const px = Math.max(0, Math.min(100, ((pendingX - r.left) / r.width) * 100));
      const py = Math.max(0, Math.min(100, ((pendingY - r.top) / r.height) * 100));
      pendingTarget.style.setProperty('--mx', `${px.toFixed(1)}%`);
      pendingTarget.style.setProperty('--my', `${py.toFixed(1)}%`);
    });
  };

  document.addEventListener('pointermove', onPointerMove, { passive: true });
  return () => {
    document.removeEventListener('pointermove', onPointerMove);
    if (rafId) cancelAnimationFrame(rafId);
  };
}

/* ==================== Directional Same-Document View Transitions ==================== */
/**
 * Progressive enhancement wrapper around `document.startViewTransition({ update, types })`
 * so drill-down (`forward`) and back (`backward`) navigations reinforce spatial hierarchy.
 * Skips animation cleanly in unsupported browsers, `prefers-reduced-motion: reduce`, and e-ink mode.
 */
export async function runDirectionalViewTransition(
  direction: 'forward' | 'backward',
  update: () => Promise<void> | void
): Promise<void> {
  if (typeof document === 'undefined' || isMotionSuppressed() || isEinkActive()) {
    await update();
    return;
  }

  const doc = document as Document & {
    startViewTransition?: (
      arg:
        | (() => Promise<void> | void)
        | { update: () => Promise<void> | void; types?: string[] }
    ) => { finished: Promise<void> };
  };

  if (typeof doc.startViewTransition !== 'function') {
    await update();
    return;
  }

  try {
    const transition = doc.startViewTransition({
      update: async () => {
        await update();
      },
      types: [direction],
    });
    await transition.finished.catch(() => {});
  } catch {
    // Fallback for browsers supporting `startViewTransition(cb)` without options-object `types`.
    await update();
  }
}

let stageTransitionSeq = 0;

function playStageFallbackEnter(
  targetEl: HTMLElement | null,
  direction: 'forward' | 'backward'
): void {
  if (!targetEl || !targetEl.isConnected || isMotionSuppressed() || isEinkActive()) return;
  const cls = direction === 'forward' ? 'eh-stage-enter-forward' : 'eh-stage-enter-backward';
  targetEl.classList.remove('eh-stage-enter-forward', 'eh-stage-enter-backward');
  // Force reflow so rapid consecutive advances restart the enter transition cleanly.
  void targetEl.offsetWidth;
  targetEl.classList.add(cls);
  const cleanup = () => {
    targetEl.classList.remove(cls);
  };
  targetEl.addEventListener('animationend', cleanup, { once: true });
  setTimeout(cleanup, 320);
}

/**
 * Runs a directional transition scoped strictly to a question stage container (`targetEl`)
 * so sticky topbar and bottom bar remain stationary during practice auto-advance.
 * Reuses the existing `eh-vt-*` directional keyframes and degrades to an instant hard cut
 * under `prefers-reduced-motion: reduce` or `data-eink="on"`.
 */
export async function runScopedDirectionalTransition(
  targetEl: HTMLElement | null,
  direction: 'forward' | 'backward',
  update: () => Promise<void> | void
): Promise<void> {
  if (typeof document === 'undefined' || isMotionSuppressed() || isEinkActive()) {
    await update();
    return;
  }

  const doc = document as Document & {
    startViewTransition?: (
      arg:
        | (() => Promise<void> | void)
        | { update: () => Promise<void> | void; types?: string[] }
    ) => { finished: Promise<void> };
  };

  if (!targetEl || typeof doc.startViewTransition !== 'function') {
    await update();
    playStageFallbackEnter(targetEl, direction);
    return;
  }

  const seq = ++stageTransitionSeq;
  const vtType = direction === 'forward' ? 'stage-forward' : 'stage-backward';
  targetEl.style.viewTransitionName = 'eh-stage';

  let updated = false;
  try {
    const transition = doc.startViewTransition({
      update: async () => {
        updated = true;
        await update();
      },
      types: [vtType],
    });
    await transition.finished.catch(() => {});
  } catch {
    if (!updated) {
      await update();
    }
    playStageFallbackEnter(targetEl, direction);
  } finally {
    // Only the latest transition clears `viewTransitionName` so rapid interrupts never race.
    if (stageTransitionSeq === seq && targetEl.isConnected) {
      targetEl.style.viewTransitionName = '';
    }
  }
}

/* ==================== Sticky Topbar Observer ==================== */
export function attachStickyTopbar(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};

  let rafId = 0;
  let cachedTopbar: HTMLElement | null = null;
  let lastStuck: boolean | null = null;

  // Throttle via rAF and only touch the DOM when `.is-stuck` state actually transitions,
  // avoiding forced layout reads (`scrollHeight`) and full-body ResizeObserver churn on scroll.
  const apply = () => {
    rafId = 0;
    if (!cachedTopbar || !cachedTopbar.isConnected) {
      cachedTopbar = document.querySelector<HTMLElement>('header.topbar');
      lastStuck = null;
    }
    if (!cachedTopbar) return;
    const nextStuck = !isEinkActive() && window.scrollY > 4;
    if (nextStuck !== lastStuck) {
      cachedTopbar.classList.toggle('is-stuck', nextStuck);
      lastStuck = nextStuck;
    }
  };

  const onScroll = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(apply);
  };

  window.addEventListener('scroll', onScroll, { passive: true });
  apply();

  return () => {
    window.removeEventListener('scroll', onScroll);
    if (rafId) cancelAnimationFrame(rafId);
  };
}
