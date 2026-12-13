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

/* ==================== Apple Two-Edge Spring Segmented Controls ==================== */
// Two independent springs drive the thumb's left and right edges:
// - Leading edge (response ≈ 0.26s, damping 1.0): arrives first with zero overshoot so the
//   front boundary stays pinned to the target slot without crossing track bounds.
// - Trailing edge (response ≈ 0.37s, damping ≈ 0.72): lags behind in flight (stretching the
//   pill & subtly thinning scaleY) then overshoots ~3% of travel for trailing-side landing
//   compression (1-slot ≈ 0.95x, 2-slot ≈ 0.89x, 4-slot ≈ 0.79x), settling in <0.4s.
// Semi-implicit Euler with clamped sub-steps preserves velocity seamlessly across rapid
// clicks / mid-flight reversals and drives compositor-only `transform` in a single shared rAF loop.
interface SegmentSpringState {
  container: HTMLElement;
  thumb: HTMLElement;
  activeEl: HTMLElement | null;
  left: number;
  right: number;
  vLeft: number;
  vRight: number;
  targetLeft: number;
  targetRight: number;
  baseW: number;
  radius: string;
  dir: 1 | -1;
  initialized: boolean;
}

const SEG_LEAD_OMEGA = (2 * Math.PI) / 0.26;
const SEG_LEAD_K = SEG_LEAD_OMEGA * SEG_LEAD_OMEGA;
const SEG_LEAD_C = 2 * 1.0 * SEG_LEAD_OMEGA;

const SEG_TRAIL_OMEGA = (2 * Math.PI) / 0.37;
const SEG_TRAIL_K = SEG_TRAIL_OMEGA * SEG_TRAIL_OMEGA;
const SEG_TRAIL_C = 2 * 0.72 * SEG_TRAIL_OMEGA;

const SEG_MAX_DT = 1 / 30;
const SEG_MAX_SUBSTEP = 1 / 120;
const SEG_POS_EPS = 0.15;
const SEG_VEL_EPS = 1.5;

const wiredSegments = new WeakSet<HTMLElement>();
const segmentStates = new WeakMap<HTMLElement, SegmentSpringState>();
const activeSegAnimations = new Set<SegmentSpringState>();
let segRafId = 0;
let segLastFrameMs = 0;

const SEG_SELECTOR = '.mode-switch, .eh-tabs, .eh-auth-tabs, .eh-seg-pill, .eh-exp-seg';
const SEG_ACTIVE_SELECTOR =
  ":scope > .active, :scope > .is-active, :scope > [aria-selected='true'], :scope > [aria-pressed='true']";

function applyThumbTransform(state: SegmentSpringState, settled: boolean): void {
  const baseW = state.baseW;
  if (baseW <= 0) return;

  if (settled) {
    state.thumb.style.transform = `translate3d(${state.targetLeft.toFixed(2)}px, 0, 0)`;
    state.thumb.style.willChange = '';
    return;
  }

  const rawW = state.right - state.left;
  const minW = Math.max(8, baseW * 0.55);
  const clampedW = Math.max(minW, rawW);
  // Keep leading edge pinned if width ever clamps near extreme jumps.
  const drawLeft = state.dir > 0 ? state.right - clampedW : state.left;
  const widthRatio = clampedW / baseW;
  const scaleY = widthRatio > 1 ? Math.max(0.94, 1 - 0.35 * (widthRatio - 1)) : 1;

  state.thumb.style.transform = `translate3d(${drawLeft.toFixed(2)}px, 0, 0) scale(${widthRatio.toFixed(4)}, ${scaleY.toFixed(4)})`;
}

function stepSegmentSpring(state: SegmentSpringState, dt: number): boolean {
  const steps = Math.max(1, Math.ceil(dt / SEG_MAX_SUBSTEP));
  const h = dt / steps;

  // Moving right (+1): right edge leads, left edge trails.
  // Moving left (-1): left edge leads, right edge trails.
  const kL = state.dir < 0 ? SEG_LEAD_K : SEG_TRAIL_K;
  const cL = state.dir < 0 ? SEG_LEAD_C : SEG_TRAIL_C;
  const kR = state.dir > 0 ? SEG_LEAD_K : SEG_TRAIL_K;
  const cR = state.dir > 0 ? SEG_LEAD_C : SEG_TRAIL_C;

  let l = state.left;
  let vl = state.vLeft;
  let r = state.right;
  let vr = state.vRight;
  const tl = state.targetLeft;
  const tr = state.targetRight;

  for (let i = 0; i < steps; i++) {
    const aL = -kL * (l - tl) - cL * vl;
    vl += aL * h;
    l += vl * h;

    const aR = -kR * (r - tr) - cR * vr;
    vr += aR * h;
    r += vr * h;
  }

  state.left = l;
  state.vLeft = vl;
  state.right = r;
  state.vRight = vr;

  const settled =
    Math.abs(l - tl) <= SEG_POS_EPS &&
    Math.abs(r - tr) <= SEG_POS_EPS &&
    Math.abs(vl) <= SEG_VEL_EPS &&
    Math.abs(vr) <= SEG_VEL_EPS;

  if (settled) {
    state.left = tl;
    state.right = tr;
    state.vLeft = 0;
    state.vRight = 0;
    applyThumbTransform(state, true);
    return true;
  }

  applyThumbTransform(state, false);
  return false;
}

function stepAllSegments(now: number): void {
  segRafId = 0;
  const rawDt = segLastFrameMs > 0 ? (now - segLastFrameMs) / 1000 : 1 / 60;
  segLastFrameMs = now;
  const dt = Math.max(1 / 240, Math.min(SEG_MAX_DT, rawDt));

  for (const state of activeSegAnimations) {
    if (!state.container.isConnected || !state.thumb.isConnected || isEinkActive()) {
      state.thumb.style.willChange = '';
      activeSegAnimations.delete(state);
      continue;
    }
    if (isMotionSuppressed()) {
      state.left = state.targetLeft;
      state.right = state.targetRight;
      state.vLeft = 0;
      state.vRight = 0;
      applyThumbTransform(state, true);
      activeSegAnimations.delete(state);
      continue;
    }
    if (stepSegmentSpring(state, dt)) {
      activeSegAnimations.delete(state);
    }
  }

  if (activeSegAnimations.size > 0) {
    segRafId = requestAnimationFrame(stepAllSegments);
  } else {
    segLastFrameMs = 0;
  }
}

function scheduleSegmentSpring(state: SegmentSpringState): void {
  state.thumb.style.willChange = 'transform';
  activeSegAnimations.add(state);
  if (!segRafId) {
    segLastFrameMs = performance.now();
    segRafId = requestAnimationFrame(stepAllSegments);
  }
}

export function updateSegmentThumb(container: HTMLElement | null): void {
  if (!container || !container.isConnected) return;
  const existingState = segmentStates.get(container);
  if (isEinkActive()) {
    if (existingState) {
      activeSegAnimations.delete(existingState);
      existingState.thumb.style.willChange = '';
    }
    if (container.classList.contains('is-ready')) {
      container.classList.remove('is-ready');
    }
    return;
  }
  const active = container.querySelector<HTMLElement>(SEG_ACTIVE_SELECTOR);
  const thumb = container.querySelector<HTMLElement>(':scope > .eh-seg-thumb');
  if (!active || !thumb) return;

  // Batch layout reads before style writes.
  const width = active.offsetWidth;
  if (!width) return;
  const left = active.offsetLeft;
  const right = left + width;
  const radius = getComputedStyle(active).borderRadius || '999px';

  let state = existingState;
  if (!state) {
    state = {
      container,
      thumb,
      activeEl: active,
      left,
      right,
      vLeft: 0,
      vRight: 0,
      targetLeft: left,
      targetRight: right,
      baseW: width,
      radius,
      dir: 1,
      initialized: false,
    };
    segmentStates.set(container, state);
  }

  if (state.baseW !== width || !state.initialized) {
    state.baseW = width;
    thumb.style.inlineSize = `${width}px`;
  }
  if (state.radius !== radius || !state.initialized) {
    state.radius = radius;
    thumb.style.setProperty('--seg-r', radius);
  }

  const wasReady = container.classList.contains('is-ready');
  const switchedOption = state.initialized && wasReady && state.activeEl !== active;
  const targetChanged = state.targetLeft !== left || state.targetRight !== right;
  state.activeEl = active;

  if (!state.initialized || !wasReady || isMotionSuppressed() || !switchedOption) {
    // Initial mount, reduced motion, or pure container resize: snap without spurious spring bounce.
    if (targetChanged || !state.initialized) {
      activeSegAnimations.delete(state);
      state.left = left;
      state.right = right;
      state.vLeft = 0;
      state.vRight = 0;
      state.targetLeft = left;
      state.targetRight = right;
      state.initialized = true;
      applyThumbTransform(state, true);
    }
  } else if (targetChanged) {
    // Selection changed while ready: preserve live edge positions & velocities for seamless
    // interruptibility across rapid clicks and mid-flight direction reversals.
    const currCenter = (state.left + state.right) * 0.5;
    const nextCenter = (left + right) * 0.5;
    state.dir = nextCenter >= currCenter ? 1 : -1;
    state.targetLeft = left;
    state.targetRight = right;
    applyThumbTransform(state, false);
    scheduleSegmentSpring(state);
  }

  if (!wasReady) {
    requestAnimationFrame(() => {
      if (!isEinkActive() && container.isConnected) {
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

  let thumb = container.querySelector<HTMLElement>(':scope > .eh-seg-thumb');
  if (!thumb) {
    thumb = document.createElement('span');
    thumb.className = 'eh-seg-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    container.prepend(thumb);
  }

  let rafPending = false;
  const syncRaf = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      updateSegmentThumb(container);
    });
  };

  // Coalesce attribute mutations in a microtask so selection clicks launch the spring on
  // the very next paint frame (zero 16ms input lag), while ResizeObserver stays rAF-throttled.
  let microPending = false;
  const syncMicro = () => {
    if (microPending) return;
    microPending = true;
    queueMicrotask(() => {
      microPending = false;
      updateSegmentThumb(container);
    });
  };

  let mo: MutationObserver | null = null;
  if (typeof MutationObserver === 'function') {
    mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.target !== container) {
          syncMicro();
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
    ro = new ResizeObserver(syncRaf);
    ro.observe(container);
  }

  syncRaf();

  return () => {
    mo?.disconnect();
    ro?.disconnect();
    const st = segmentStates.get(container);
    if (st) {
      activeSegAnimations.delete(st);
      st.thumb.style.willChange = '';
    }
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
