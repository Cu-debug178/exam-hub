<script lang="ts">
  import { isEinkActive, isMotionSuppressed } from '../lib/eink';

  interface Props {
    id?: string;
    checked: boolean;
    disabled?: boolean;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    onChange: (checked: boolean) => void;
  }

  let {
    id,
    checked,
    disabled = false,
    ariaLabel,
    ariaLabelledBy,
    onChange,
  }: Props = $props();

  // Geometry constants matching `.eh-switch` in `src/client/app.css`:
  // 56px track - 3px left inset - 3px right inset - 30px resting pill thumb = 20px travel.
  const MAX_TRAVEL = 20;
  const DRAG_THRESHOLD_PX = 4;
  const GLASS_PULSE_CLICK_MS = 340;
  const GLASS_PULSE_DRAG_MS = 220;

  let inputEl = $state<HTMLInputElement | null>(null);
  let isPressed = $state(false);
  let isDragging = $state(false);
  let dragX = $state<number | null>(null);
  let glassPulse = $state(false);

  let activePointerId: number | null = null;
  let startClientX = 0;
  let startThumbX = 0;
  let suppressNextClick = false;
  let suppressResetTimer: ReturnType<typeof setTimeout> | null = null;
  let glassTimer: ReturnType<typeof setTimeout> | null = null;
  let samples: Array<{ x: number; t: number }> = [];

  $effect(() => {
    return () => {
      if (glassTimer !== null) clearTimeout(glassTimer);
      if (suppressResetTimer !== null) clearTimeout(suppressResetTimer);
    };
  });

  // Apple Designing Fluid Interfaces rubber-band resistance past track bounds.
  function rubberband(overshoot: number, dimension: number, constant = 0.45): number {
    return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
  }

  // Apple exponential-decay momentum projection (snappy short-throw deceleration).
  function projectVelocity(velocityPxPerSec: number, decelerationRate = 0.985): number {
    return (velocityPxPerSec / 1000) * (decelerationRate / (1 - decelerationRate));
  }

  function computeVelocity(): number {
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
  }

  function triggerGlassPulse(durationMs: number): void {
    if (disabled || isEinkActive() || isMotionSuppressed()) return;
    glassPulse = true;
    if (glassTimer !== null) clearTimeout(glassTimer);
    glassTimer = setTimeout(() => {
      glassTimer = null;
      glassPulse = false;
    }, durationMs);
  }

  function armSuppressNextClick(): void {
    suppressNextClick = true;
    if (suppressResetTimer !== null) clearTimeout(suppressResetTimer);
    // Clear automatically if the pointer was released outside the input and no synthetic click fires.
    suppressResetTimer = setTimeout(() => {
      suppressResetTimer = null;
      suppressNextClick = false;
    }, 120);
  }

  function handlePointerDown(e: PointerEvent): void {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    activePointerId = e.pointerId;
    startClientX = e.clientX;
    startThumbX = checked ? MAX_TRAVEL : 0;
    isPressed = true;
    isDragging = false;
    dragX = null;
    samples = [{ x: e.clientX, t: performance.now() }];

    try {
      inputEl?.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic or non-capturable pointers fall back cleanly to standard click handling.
    }
  }

  function handlePointerMove(e: PointerEvent): void {
    if (activePointerId !== e.pointerId || disabled) return;
    const dx = e.clientX - startClientX;

    if (!isDragging && Math.abs(dx) >= DRAG_THRESHOLD_PX) {
      isDragging = true;
    }
    if (!isDragging) return;

    const now = performance.now();
    samples.push({ x: e.clientX, t: now });
    if (samples.length > 6) samples.shift();

    const raw = startThumbX + dx;
    if (raw < 0) {
      dragX = -rubberband(-raw, 10);
    } else if (raw > MAX_TRAVEL) {
      dragX = MAX_TRAVEL + rubberband(raw - MAX_TRAVEL, 10);
    } else {
      dragX = raw;
    }
  }

  function releasePointer(e: PointerEvent, commit: boolean): void {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;

    try {
      if (inputEl?.hasPointerCapture(e.pointerId)) {
        inputEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore already-released capture.
    }

    const wasDragging = isDragging;
    const lastDragX = dragX;
    isPressed = false;
    isDragging = false;
    dragX = null;

    if (!wasDragging) {
      return;
    }

    armSuppressNextClick();

    if (commit && !disabled && lastDragX !== null) {
      const clampedCurrent = Math.max(0, Math.min(MAX_TRAVEL, lastDragX));
      const velocity = computeVelocity();
      const projected = clampedCurrent + projectVelocity(velocity);
      const nextChecked = projected >= MAX_TRAVEL / 2;
      triggerGlassPulse(GLASS_PULSE_DRAG_MS);
      if (nextChecked !== checked) {
        if (inputEl) inputEl.checked = nextChecked;
        onChange(nextChecked);
      }
    }
  }

  function handleClick(e: MouseEvent): void {
    if (suppressNextClick) {
      suppressNextClick = false;
      if (suppressResetTimer !== null) {
        clearTimeout(suppressResetTimer);
        suppressResetTimer = null;
      }
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function handleChange(e: Event): void {
    if (disabled) return;
    const next = (e.currentTarget as HTMLInputElement).checked;
    triggerGlassPulse(GLASS_PULSE_CLICK_MS);
    onChange(next);
  }

  // Live visual state follows the thumb across the midpoint while dragging.
  let visualChecked = $derived(
    isDragging && dragX !== null ? dragX >= MAX_TRAVEL / 2 : checked
  );
  let thumbX = $derived(
    isDragging && dragX !== null ? dragX : checked ? MAX_TRAVEL : 0
  );
  let isGlassActive = $derived(!disabled && (isPressed || glassPulse));
</script>

<span
  class="eh-switch"
  class:is-checked={visualChecked}
  class:is-glass={isGlassActive}
  class:is-dragging={isDragging}
  class:is-disabled={disabled}
  style={`--thumb-x: ${thumbX.toFixed(2)}px;`}
>
  <input
    bind:this={inputEl}
    {id}
    type="checkbox"
    role="switch"
    class="eh-switch-input"
    {checked}
    {disabled}
    aria-checked={checked}
    aria-label={ariaLabel}
    aria-labelledby={ariaLabelledBy}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={(e) => releasePointer(e, true)}
    onpointercancel={(e) => releasePointer(e, false)}
    onclick={handleClick}
    onchange={handleChange}
  />
  <span class="eh-switch-track" aria-hidden="true"></span>
  <span class="eh-switch-thumb" aria-hidden="true">
    <span class="eh-switch-thumb-solid"></span>
    <span class="eh-switch-thumb-glass"></span>
  </span>
</span>
