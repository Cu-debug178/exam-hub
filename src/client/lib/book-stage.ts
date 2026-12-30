/**
 * Pure 3D bookshelf stage math, gesture resolution, and deterministic emblem mapping.
 *
 * Kept framework- and DOM-free so every slot, drag, wheel-inertia, and list-reconciliation
 * invariant can be verified directly in Node unit tests.
 */

export interface StageSlot {
  key: number;
  offset: number;
  index: number;
}

export interface SlotTransform {
  xPct: number;
  yPct: number;
  scale: number;
  yawDeg: number;
  opacity: number;
  zIndex: number;
}

export type SubjectEmblemVariant =
  | 'sqt'
  | 'coa'
  | 'javaee'
  | 'maogai'
  | 'cloud'
  | 'geo-rings'
  | 'geo-lattice'
  | 'geo-prism';

export interface WheelStepper {
  feed(dx: number, dy: number, deltaMode: number, nowMs: number): -1 | 0 | 1;
  reset(): void;
}

const VISIBLE_OFFSETS = [-2, -1, 0, 1, 2] as const;

// 5-slot carousel needs at least 5 items so [-2, -1, 0, 1, 2] never renders the same subject twice.
const LOOPING_MIN_COUNT = 5;

// Piecewise-linear anchor table for effective slot positions [-3, -2, -1, 0, 1, 2, 3].
// Center holds yawDeg = -5 to reveal the 3D spine/page volume; outer ±3 anchors fade off-stage during continuous drag.
const SLOT_ANCHORS: readonly SlotTransform[] = [
  { xPct: -252, yPct: 12, scale: 0.58, yawDeg: 34, opacity: 0, zIndex: 1 },
  { xPct: -184, yPct: 8, scale: 0.7, yawDeg: 26, opacity: 0.56, zIndex: 3 },
  { xPct: -102, yPct: 4, scale: 0.84, yawDeg: 14, opacity: 0.86, zIndex: 4 },
  { xPct: 0, yPct: 0, scale: 1, yawDeg: -5, opacity: 1, zIndex: 5 },
  { xPct: 102, yPct: 4, scale: 0.84, yawDeg: -22, opacity: 0.86, zIndex: 4 },
  { xPct: 184, yPct: 8, scale: 0.7, yawDeg: -32, opacity: 0.56, zIndex: 3 },
  { xPct: 252, yPct: 12, scale: 0.58, yawDeg: -40, opacity: 0, zIndex: 1 },
];

const ANCHOR_MIN_POS = -3;
const ANCHOR_MAX_POS = 3;

const MIN_FLICK_DISTANCE_PX = 12;
const FLICK_VELOCITY_PX_PER_MS = 0.35;
const DRAG_DISTANCE_RATIO = 0.25;
const MIN_DRAG_DISTANCE_PX = 36;
const MAX_DRAG_DISTANCE_PX = 96;
const DEFAULT_STEP_PX = 220;

const WHEEL_LINE_PX = 16;
const WHEEL_PAGE_PX = 240;
// Match codex's crisp 28px wheel threshold while preserving crest/inertia-tail suppression.
const WHEEL_STEP_THRESHOLD_PX = 28;
const WHEEL_SILENCE_RESET_MS = 160;
const WHEEL_CREST_WINDOW_MS = 80;
const WHEEL_DISCRETE_GAP_MS = 70;
const WHEEL_REARM_SPIKE_RATIO = 1.35;
const WHEEL_MIN_REARM_DELTA_PX = 24;

const KNOWN_EMBLEMS: Readonly<Record<string, SubjectEmblemVariant>> = {
  sqt: 'sqt',
  coa: 'coa',
  javaee: 'javaee',
  maogai: 'maogai',
  cloud: 'cloud',
};

const FALLBACK_EMBLEMS: readonly SubjectEmblemVariant[] = [
  'geo-rings',
  'geo-lattice',
  'geo-prism',
];

function sanitizeCount(count: number): number {
  if (!Number.isFinite(count)) return 0;
  const n = Math.floor(count);
  return n > 0 ? n : 0;
}

function sanitizeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const n = Math.trunc(value);
  return n === 0 ? 0 : n;
}

function zeroSafe(value: number): number {
  return value === 0 ? 0 : value;
}

function lerp(a: number, b: number, t: number): number {
  return zeroSafe(a + (b - a) * t);
}

export function isLoopingStage(count: number): boolean {
  return sanitizeCount(count) >= LOOPING_MIN_COUNT;
}

export function normalizeStageIndex(cursor: number, count: number): number {
  const n = sanitizeCount(count);
  if (n === 0) return 0;
  const c = sanitizeInt(cursor);
  if (n < LOOPING_MIN_COUNT) {
    return zeroSafe(Math.max(0, Math.min(n - 1, c)));
  }
  const mod = c % n;
  return zeroSafe(mod < 0 ? mod + n : mod);
}

export function computeStageSlots(cursor: number, count: number): StageSlot[] {
  const n = sanitizeCount(count);
  if (n === 0) return [];

  if (n < LOOPING_MIN_COUNT) {
    const center = normalizeStageIndex(cursor, n);
    const slots: StageSlot[] = [];
    for (const offset of VISIBLE_OFFSETS) {
      const index = center + offset;
      if (index >= 0 && index < n) {
        slots.push({ key: zeroSafe(index), offset, index: zeroSafe(index) });
      }
    }
    return slots;
  }

  const baseCursor = sanitizeInt(cursor);
  return VISIBLE_OFFSETS.map((offset) => {
    const key = zeroSafe(baseCursor + offset);
    return {
      key,
      offset,
      index: normalizeStageIndex(key, n),
    };
  });
}

export function clampOrStepCursor(cursor: number, delta: number, count: number): number {
  const n = sanitizeCount(count);
  if (n === 0) return 0;
  const next = sanitizeInt(cursor) + sanitizeInt(delta);
  if (n < LOOPING_MIN_COUNT) {
    return zeroSafe(Math.max(0, Math.min(n - 1, next)));
  }
  return zeroSafe(next);
}

export function computeStepDelta(currentIndex: number, targetIndex: number, count: number): number {
  const n = sanitizeCount(count);
  if (n <= 1) return 0;

  const from = normalizeStageIndex(currentIndex, n);
  const to = normalizeStageIndex(targetIndex, n);
  if (from === to) return 0;

  if (n < LOOPING_MIN_COUNT) {
    return zeroSafe(to - from);
  }

  const forward = (to - from + n) % n;
  const backward = forward - n;
  return zeroSafe(forward <= n - forward ? forward : backward);
}

export function reconcileActiveSubjectCursor(
  orderedIds: readonly string[],
  activeSubjectId: string | null,
  currentCursor: number
): { cursor: number; activeId: string | null } {
  const n = orderedIds.length;
  if (n === 0) {
    return { cursor: 0, activeId: null };
  }

  if (activeSubjectId !== null) {
    const foundIndex = orderedIds.indexOf(activeSubjectId);
    if (foundIndex >= 0) {
      if (!isLoopingStage(n)) {
        return { cursor: foundIndex, activeId: orderedIds[foundIndex] };
      }
      const baseCursor = sanitizeInt(currentCursor);
      const currentIndex = normalizeStageIndex(baseCursor, n);
      const delta = computeStepDelta(currentIndex, foundIndex, n);
      return {
        cursor: zeroSafe(baseCursor + delta),
        activeId: orderedIds[foundIndex],
      };
    }
  }

  return { cursor: 0, activeId: orderedIds[0] };
}

export function interpolateSlotTransform(offset: number, dragProgress: number): SlotTransform {
  const safeOffset = Number.isFinite(offset) ? offset : 0;
  const safeDrag = Number.isFinite(dragProgress) ? dragProgress : 0;
  const pos = Math.max(ANCHOR_MIN_POS, Math.min(ANCHOR_MAX_POS, safeOffset + safeDrag));

  const lo = Math.floor(pos);
  const hi = Math.min(ANCHOR_MAX_POS, lo + 1);
  const t = pos - lo;

  const a = SLOT_ANCHORS[lo - ANCHOR_MIN_POS];
  const b = SLOT_ANCHORS[hi - ANCHOR_MIN_POS];

  return {
    xPct: lerp(a.xPct, b.xPct, t),
    yPct: lerp(a.yPct, b.yPct, t),
    scale: lerp(a.scale, b.scale, t),
    yawDeg: lerp(a.yawDeg, b.yawDeg, t),
    opacity: lerp(a.opacity, b.opacity, t),
    zIndex: Math.max(1, Math.round(lerp(a.zIndex, b.zIndex, t))),
  };
}

export function resolveDragStep(
  distancePx: number,
  velocityPxPerMs: number,
  stepPx: number
): -1 | 0 | 1 {
  if (!Number.isFinite(distancePx) || !Number.isFinite(velocityPxPerMs)) {
    return 0;
  }

  const safeStep = Number.isFinite(stepPx) && stepPx > 0 ? stepPx : DEFAULT_STEP_PX;
  const absDist = Math.abs(distancePx);
  const absVel = Math.abs(velocityPxPerMs);
  const distThreshold = Math.max(
    MIN_DRAG_DISTANCE_PX,
    Math.min(MAX_DRAG_DISTANCE_PX, safeStep * DRAG_DISTANCE_RATIO)
  );

  // Dragging left (negative dx) pulls the right neighbor (+1) into center.
  if (absDist >= distThreshold) {
    return distancePx < 0 ? 1 : -1;
  }

  // Require matching direction so a reverse-flick cancellation snaps back cleanly.
  if (
    absDist >= MIN_FLICK_DISTANCE_PX &&
    absVel >= FLICK_VELOCITY_PX_PER_MS &&
    Math.sign(distancePx) === Math.sign(velocityPxPerMs)
  ) {
    return distancePx < 0 ? 1 : -1;
  }

  return 0;
}

export function createWheelStepper(): WheelStepper {
  let accum = 0;
  let lastDir: -1 | 0 | 1 = 0;
  let lastEventMs = -Infinity;
  let lastStepMs = -Infinity;
  let suppressingTail = false;
  let peakDecay = 0;
  let hasDecayed = false;

  function reset(): void {
    accum = 0;
    lastDir = 0;
    lastEventMs = -Infinity;
    lastStepMs = -Infinity;
    suppressingTail = false;
    peakDecay = 0;
    hasDecayed = false;
  }

  function feed(dx: number, dy: number, deltaMode: number, nowMs: number): -1 | 0 | 1 {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(nowMs)) {
      return 0;
    }

    const scale = deltaMode === 1 ? WHEEL_LINE_PX : deltaMode === 2 ? WHEEL_PAGE_PX : 1;
    const sx = dx * scale;
    const sy = dy * scale;
    const raw = Math.abs(sx) > Math.abs(sy) ? sx : sy;
    if (raw === 0) return 0;

    const dir: -1 | 1 = raw > 0 ? 1 : -1;
    const absDelta = Math.abs(raw);
    const dt = nowMs - lastEventMs;

    // A pause longer than the trackpad frame gap or an opposite swipe always starts a fresh gesture.
    if (dt < 0 || dt > WHEEL_SILENCE_RESET_MS || (lastDir !== 0 && dir !== lastDir)) {
      accum = 0;
      suppressingTail = false;
      peakDecay = 0;
      hasDecayed = false;
    }

    lastEventMs = nowMs;
    lastDir = dir;

    if (suppressingTail) {
      const sinceStep = nowMs - lastStepMs;
      const isStrongImpulse =
        absDelta > peakDecay * WHEEL_REARM_SPIKE_RATIO && absDelta >= WHEEL_MIN_REARM_DELTA_PX;
      const isDiscreteNotch =
        sinceStep > WHEEL_CREST_WINDOW_MS &&
        absDelta >= WHEEL_STEP_THRESHOLD_PX &&
        ((!hasDecayed && absDelta >= peakDecay) ||
          (dt >= WHEEL_DISCRETE_GAP_MS && absDelta >= peakDecay * 0.9));

      if ((hasDecayed && isStrongImpulse) || isDiscreteNotch) {
        // Fresh second swipe after decay or discrete notched mouse-wheel click after the crest window.
        suppressingTail = false;
        accum = 0;
      } else if (!hasDecayed && sinceStep <= WHEEL_CREST_WINDOW_MS && absDelta >= peakDecay) {
        // Single trackpad flick can fire mid-acceleration before hitting its crest; absorb the crest.
        peakDecay = absDelta;
        return 0;
      } else if (absDelta < peakDecay) {
        hasDecayed = true;
        peakDecay = absDelta;
        return 0;
      } else if (sinceStep > WHEEL_CREST_WINDOW_MS && isStrongImpulse) {
        suppressingTail = false;
        accum = 0;
      } else {
        return 0;
      }
    }

    accum += raw;
    if (Math.abs(accum) >= WHEEL_STEP_THRESHOLD_PX) {
      const step: -1 | 1 = accum > 0 ? 1 : -1;
      accum = 0;
      suppressingTail = true;
      peakDecay = absDelta;
      hasDecayed = false;
      lastStepMs = nowMs;
      return step;
    }

    return 0;
  }

  return { feed, reset };
}

export function pickSubjectEmblemVariant(subjectId: string): SubjectEmblemVariant {
  const normalized = subjectId.trim().toLowerCase();
  const known = KNOWN_EMBLEMS[normalized];
  if (known) return known;

  // Deterministic FNV-1a 32-bit hash maps arbitrary future/key-activated subject IDs across 3 geometric emblems.
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return FALLBACK_EMBLEMS[(hash >>> 0) % FALLBACK_EMBLEMS.length];
}
