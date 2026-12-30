<script lang="ts">
  import { untrack } from 'svelte';
  import {
    cancelSubjectIntentPrefetch,
    pickBookColor,
    prefetchSubjectOnIntent,
    type CatalogSubject,
    type ProgressStats,
  } from '../lib/banks';
  import {
    clampOrStepCursor,
    computeStageSlots,
    computeStepDelta,
    createWheelStepper,
    interpolateSlotTransform,
    isLoopingStage,
    normalizeStageIndex,
    reconcileActiveSubjectCursor,
    resolveDragStep,
  } from '../lib/book-stage';
  import SubjectBookArt from './SubjectBookArt.svelte';

  interface Props {
    subjects: CatalogSubject[];
    getStats: (subject: CatalogSubject) => ProgressStats;
    pinnedIds: readonly string[];
    editingOrder: boolean;
    isAdmin: boolean;
    editingSubjectId: string | null;
    editingName: string;
    renameSaving: boolean;
    renameError: string;
    initialFocusedId?: string | null;
    onFocusedIdChange?: (subjectId: string | null) => void;
    onOpenSubject: (subjectId: string) => void;
    onStartRename: (subject: CatalogSubject) => void;
    onEditingNameChange: (name: string) => void;
    onCommitRename: (subject: CatalogSubject) => void;
    onCancelRename: () => void;
    onContextMenu: (e: MouseEvent, subject: CatalogSubject, mistakes: number) => void;
    onMoveSubject: (subjectId: string, delta: -1 | 1) => void;
    onTogglePin: (subjectId: string) => void;
  }

  let {
    subjects,
    getStats,
    pinnedIds,
    editingOrder,
    isAdmin,
    editingSubjectId,
    editingName,
    renameSaving,
    renameError,
    initialFocusedId = null,
    onFocusedIdChange,
    onOpenSubject,
    onStartRename,
    onEditingNameChange,
    onCommitRename,
    onCancelRename,
    onContextMenu,
    onMoveSubject,
    onTogglePin,
  }: Props = $props();

  const orderedIds = $derived(subjects.map((s) => s.id));
  const count = $derived(subjects.length);
  const looping = $derived(isLoopingStage(count));

  // Resolve initial focus synchronously so SSR and first paint center the right book without jump.
  const initialFocus = untrack(() =>
    reconcileActiveSubjectCursor(
      subjects.map((s) => s.id),
      initialFocusedId ?? null,
      0
    )
  );
  let cursor = $state(initialFocus.cursor);
  let activeId = $state<string | null>(initialFocus.activeId);

  // Reconcile active focus whenever subjects reorder, hide, or activate.
  $effect(() => {
    const ids = orderedIds;
    const prevActive = untrack(() => activeId);
    const prevCursor = untrack(() => cursor);
    const fallbackId = untrack(() => initialFocusedId ?? null);
    const next = reconcileActiveSubjectCursor(ids, prevActive ?? fallbackId, prevCursor);
    if (next.cursor !== prevCursor) cursor = next.cursor;
    if (next.activeId !== prevActive) activeId = next.activeId;
  });

  $effect(() => {
    onFocusedIdChange?.(activeId);
  });

  const activeIndex = $derived(normalizeStageIndex(cursor, count));
  const activeSubject = $derived(count > 0 ? (subjects[activeIndex] ?? null) : null);
  const activeStats = $derived(activeSubject ? getStats(activeSubject) : null);
  const slots = $derived(computeStageSlots(cursor, count));

  let viewportEl = $state<HTMLDivElement | null>(null);
  let dragPx = $state(0);
  let isDragging = $state(false);
  let bookStepPx = $state(220);

  // Local pointer & wheel tracking (zero global window click-capture listeners).
  let activePointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragAxis: 'none' | 'x' | 'y' = 'none';
  let dragSamples: Array<{ x: number; t: number }> = [];
  let suppressNextClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;
  const wheelStepper = createWheelStepper();

  const DRAG_ACTIVATE_PX = 8;
  const VELOCITY_WINDOW_MS = 100;
  const RUBBER_BAND_FACTOR = 0.28;

  const dragProgress = $derived.by(() => {
    if (!isDragging || dragPx === 0) return 0;
    const step = bookStepPx > 0 ? bookStepPx : 220;
    let effectivePx = dragPx;
    if (!looping) {
      const pullingPastStart = activeIndex === 0 && dragPx > 0;
      const pullingPastEnd = activeIndex === count - 1 && dragPx < 0;
      if (pullingPastStart || pullingPastEnd) {
        effectivePx = dragPx * RUBBER_BAND_FACTOR;
      }
    }
    return Math.max(-1.25, Math.min(1.25, effectivePx / step));
  });

  function titleSizeClass(name: string): string {
    const len = Array.from(name.trim()).length;
    if (len >= 13) return 'is-long';
    if (len >= 8) return 'is-medium';
    return '';
  }

  function isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (target.closest('input, textarea, select, [contenteditable]')) return true;
    return target instanceof HTMLElement && target.isContentEditable;
  }

  function hasBlockingOverlay(): boolean {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('dialog[open]')) return true;
    try {
      if (document.querySelector('.eh-popover-panel:is(:popover-open, .eh-popover-open)')) {
        return true;
      }
    } catch {
      if (document.querySelector('.eh-popover-panel.eh-popover-open')) return true;
    }
    return false;
  }

  function setCursor(nextCursor: number) {
    if (count === 0) return;
    const next = looping ? nextCursor : normalizeStageIndex(nextCursor, count);
    cursor = next;
    const idx = normalizeStageIndex(next, count);
    const nextId = subjects[idx]?.id ?? null;
    if (nextId !== activeId) {
      activeId = nextId;
    }
  }

  function stepBy(delta: number) {
    if (count <= 1 || delta === 0) return;
    const next = clampOrStepCursor(cursor, delta, count);
    if (next !== cursor) setCursor(next);
  }

  function jumpToIndex(targetIndex: number) {
    if (count <= 1) return;
    const delta = computeStepDelta(activeIndex, targetIndex, count);
    if (delta !== 0) stepBy(delta);
  }

  function clearSuppressFlag() {
    suppressNextClick = false;
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  }

  function armLocalClickSuppression() {
    clearSuppressFlag();
    suppressNextClick = true;
    suppressTimer = setTimeout(() => {
      suppressNextClick = false;
      suppressTimer = null;
    }, 320);
  }

  function cancelActiveDrag() {
    activePointerId = null;
    dragAxis = 'none';
    dragSamples = [];
    isDragging = false;
    dragPx = 0;
  }

  // Abort any in-flight drag immediately if inline rename opens.
  $effect(() => {
    if (editingSubjectId !== null && (isDragging || activePointerId !== null)) {
      cancelActiveDrag();
    }
  });

  // Clean up local click-suppression timer on unmount.
  $effect(() => {
    return () => {
      clearSuppressFlag();
    };
  });

  // Scoped wheel/trackpad handler attached strictly to `.book-stage-viewport` with `passive: false`
  // so preventDefault only fires when the stage actually owns the scroll direction.
  $effect(() => {
    const el = viewportEl;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (count <= 1 || editingSubjectId !== null || isDragging) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const absX = Math.abs(e.deltaX);
      const absY = Math.abs(e.deltaY);
      if (absX === 0 && absY === 0) return;

      const isHorizontal = absX > absY;
      const dominant = isHorizontal ? e.deltaX : e.deltaY;
      const dir: -1 | 1 = dominant > 0 ? 1 : -1;

      const atStart = activeIndex === 0;
      const atEnd = activeIndex === count - 1;
      const canStepInDir = looping || (dir > 0 ? !atEnd : !atStart);

      if (!isHorizontal && !canStepInDir) {
        wheelStepper.reset();
        return;
      }

      if (e.cancelable) e.preventDefault();

      const step = wheelStepper.feed(e.deltaX, e.deltaY, e.deltaMode, performance.now());
      if (step !== 0) {
        stepBy(step);
      }
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('click', handleViewportClick);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('click', handleViewportClick);
      wheelStepper.reset();
    };
  });

  function handlePointerDown(e: PointerEvent) {
    clearSuppressFlag();
    if (count <= 1 || editingSubjectId !== null) return;
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isEditableElement(e.target)) return;

    const centerSlot = viewportEl?.querySelector<HTMLElement>('.book-stage-slot[data-offset="0"]');
    const measuredWidth = centerSlot?.offsetWidth ?? 0;
    if (measuredWidth > 0) {
      bookStepPx = Math.round(measuredWidth * 1.02);
    }

    activePointerId = e.pointerId;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragAxis = 'none';
    dragSamples = [{ x: e.clientX, t: performance.now() }];
  }

  function handlePointerMove(e: PointerEvent) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    if (editingSubjectId !== null) {
      cancelActiveDrag();
      return;
    }

    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;

    if (dragAxis === 'none') {
      if (Math.abs(dx) < DRAG_ACTIVATE_PX && Math.abs(dy) < DRAG_ACTIVATE_PX) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.15) {
        // Vertical gesture on touch: yield to native page scroll.
        dragAxis = 'y';
        activePointerId = null;
        return;
      }
      dragAxis = 'x';
      isDragging = true;
      try {
        viewportEl?.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure on synthetic or detached pointers.
      }
    }

    if (dragAxis !== 'x') return;

    const now = performance.now();
    dragPx = dx;
    dragSamples.push({ x: e.clientX, t: now });
    while (dragSamples.length > 2 && now - dragSamples[0].t > VELOCITY_WINDOW_MS) {
      dragSamples.shift();
    }
  }

  function finishPointerDrag(e: PointerEvent, cancelled: boolean) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    const pointerId = activePointerId;
    const wasDragging = isDragging;
    const rawDx = e.clientX - dragStartX;

    let velocity = 0;
    if (!cancelled && wasDragging && dragSamples.length >= 2) {
      const first = dragSamples[0];
      const last = dragSamples[dragSamples.length - 1];
      const dt = last.t - first.t;
      if (dt > 4) velocity = (last.x - first.x) / dt;
    }

    // Clear activePointerId before releasing capture so synchronous lostpointercapture cannot re-enter.
    cancelActiveDrag();

    try {
      if (viewportEl?.hasPointerCapture(pointerId)) {
        viewportEl.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore release errors when pointer was already lost.
    }

    if (!wasDragging) return;

    armLocalClickSuppression();

    if (!cancelled) {
      const step = resolveDragStep(rawDx, velocity, bookStepPx);
      if (step !== 0) {
        stepBy(step);
      }
    }
  }

  function handleViewportClick(e: MouseEvent) {
    if (!suppressNextClick) return;
    clearSuppressFlag();
    e.preventDefault();
    e.stopPropagation();
  }

  function handleBookClick(e: MouseEvent, subject: CatalogSubject, offset: number) {
    if (suppressNextClick) {
      clearSuppressFlag();
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (offset !== 0) {
      stepBy(offset);
      return;
    }

    if (e.shiftKey && isAdmin) {
      e.preventDefault();
      onStartRename(subject);
      return;
    }

    onOpenSubject(subject.id);
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    clearSuppressFlag();
    if (count === 0 || editingSubjectId !== null) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (isEditableElement(e.target) || hasBlockingOverlay()) return;

    if (e.key === 'ArrowLeft') {
      if (count <= 1) return;
      e.preventDefault();
      stepBy(-1);
    } else if (e.key === 'ArrowRight') {
      if (count <= 1) return;
      e.preventDefault();
      stepBy(1);
    } else if (e.key === 'Home') {
      if (count <= 1) return;
      e.preventDefault();
      jumpToIndex(0);
    } else if (e.key === 'End') {
      if (count <= 1) return;
      e.preventDefault();
      jumpToIndex(count - 1);
    } else if (e.key === 'Enter' && viewportEl && document.activeElement === viewportEl) {
      if (!activeSubject) return;
      e.preventDefault();
      onOpenSubject(activeSubject.id);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#if count > 0}
  <div class="book-stage" class:is-single={count === 1}>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="book-stage-viewport"
      class:is-dragging={isDragging}
      bind:this={viewportEl}
      role="region"
      aria-roledescription="3D 书架"
      aria-label="考试科目 3D 书架"
      tabindex="0"
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={(e) => finishPointerDrag(e, false)}
      onpointercancel={(e) => finishPointerDrag(e, true)}
      onlostpointercapture={(e) => finishPointerDrag(e, true)}
    >
      {#each slots as slot (slot.key)}
        {@const subject = subjects[slot.index]}
        {#if subject}
          {@const stats = getStats(subject)}
          {@const colorName = pickBookColor(slot.index)}
          {@const tf = interpolateSlotTransform(slot.offset, dragProgress)}
          {@const isCenter = slot.offset === 0}
          {@const isPinned = pinnedIds.includes(subject.id)}
          {@const isRenaming = editingSubjectId === subject.id}
          <div
            class={`book-stage-slot book-c-${colorName}`}
            class:is-center={isCenter}
            data-subject-id={subject.id}
            data-offset={slot.offset}
            style={`--slot-x: ${tf.xPct.toFixed(2)}; --slot-y: ${tf.yPct.toFixed(2)}; --slot-scale: ${tf.scale.toFixed(4)}; --slot-yaw: ${tf.yawDeg.toFixed(2)}; --slot-opacity: ${tf.opacity.toFixed(3)}; --slot-z: ${tf.zIndex};`}
          >
            <div class="book-stage-shadow" aria-hidden="true"></div>
            <div class="book-stage-hardback">
              <div class="book-stage-spine" aria-hidden="true"></div>
              <div class="book-stage-pages" aria-hidden="true"></div>

              {#if isRenaming}
                <div class={`book-stage-face eh-glow-surface book-c-${colorName}`}>
                  {#if isPinned}
                    <span class="book-ribbon" aria-label="已置顶">置顶</span>
                  {/if}
                  <span class="book-cover-rule" aria-hidden="true"></span>
                  <!-- svelte-ignore a11y_autofocus -->
                  <input
                    class="book-cover-rename"
                    type="text"
                    value={editingName}
                    maxlength="60"
                    autofocus
                    disabled={renameSaving}
                    oninput={(e) => onEditingNameChange((e.currentTarget as HTMLInputElement).value)}
                    onpointerdown={(e) => e.stopPropagation()}
                    onclick={(e) => e.stopPropagation()}
                    onkeydown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') onCommitRename(subject);
                      if (e.key === 'Escape') onCancelRename();
                    }}
                    onblur={() => onCommitRename(subject)}
                    aria-label="科目显示名"
                  />
                  {#if renameError}
                    <span class="book-stage-meta">{renameError}</span>
                  {/if}
                  <div class="book-stage-art">
                    <SubjectBookArt subjectId={subject.id} />
                  </div>
                  <span class="book-stage-meta">{stats.total} 题</span>
                </div>
              {:else}
                <button
                  type="button"
                  class={`book-stage-face eh-glow-surface book-c-${colorName}`}
                  aria-current={isCenter ? 'true' : undefined}
                  onpointerenter={(e) => {
                    if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
                  }}
                  onpointerleave={() => cancelSubjectIntentPrefetch(subject)}
                  onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
                  onfocus={() => prefetchSubjectOnIntent(subject, 'hover')}
                  onblur={() => cancelSubjectIntentPrefetch(subject)}
                  onclick={(e) => handleBookClick(e, subject, slot.offset)}
                  oncontextmenu={(e) => onContextMenu(e, subject, stats.mistakes)}
                >
                  {#if isPinned}
                    <span class="book-ribbon" aria-label="已置顶">置顶</span>
                  {/if}
                  <span class="book-cover-rule" aria-hidden="true"></span>
                  <span class={`book-stage-title ${titleSizeClass(subject.name)}`}>
                    {subject.name}
                  </span>
                  <div class="book-stage-art">
                    <SubjectBookArt subjectId={subject.id} />
                  </div>
                  <span class="book-stage-meta">{stats.total} 题</span>
                  <span class="visually-hidden">，学习进度 {stats.pct}%</span>
                </button>
              {/if}
            </div>
          </div>
        {/if}
      {/each}
    </div>

    <div class="book-stage-bar">
      <div class="book-stage-controls">
        {#if count > 1}
          <button
            type="button"
            class="book-stage-nav-btn"
            aria-label="上一本"
            disabled={!looping && activeIndex === 0}
            onclick={() => stepBy(-1)}
          >
            <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12.5 4.5L7 10l5.5 5.5" />
            </svg>
          </button>
        {/if}

        {#if activeSubject && activeStats}
          <div
            class={`book-stage-prog book-c-${pickBookColor(activeIndex)}`}
            title={`已做 ${activeStats.answered}/${activeStats.total}（${activeStats.pct}%）`}
          >
            <progress
              class="eh-progress"
              max="100"
              value={activeStats.pct}
              aria-label={`${activeSubject.name} 学习进度 ${activeStats.pct}%`}
            ></progress>
            <span class="book-stage-prog-meta">
              {activeStats.pct}% · {activeStats.answered}/{activeStats.total} 题
            </span>
          </div>
        {/if}

        {#if count > 1}
          <button
            type="button"
            class="book-stage-nav-btn"
            aria-label="下一本"
            disabled={!looping && activeIndex === count - 1}
            onclick={() => stepBy(1)}
          >
            <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M7.5 4.5L13 10l-5.5 5.5" />
            </svg>
          </button>
        {/if}
      </div>

      {#if editingOrder && activeSubject}
        {@const isActivePinned = pinnedIds.includes(activeSubject.id)}
        <div class="shelf-edit-row book-stage-edit-row">
          <button
            type="button"
            aria-label={`${activeSubject.name} 前移`}
            disabled={activeIndex === 0}
            onclick={() => onMoveSubject(activeSubject.id, -1)}
          >
            ← 前移
          </button>
          <button
            type="button"
            aria-label={`${activeSubject.name} ${isActivePinned ? '取消置顶' : '置顶'}`}
            aria-pressed={isActivePinned}
            onclick={() => onTogglePin(activeSubject.id)}
          >
            {isActivePinned ? '已置顶' : '置顶'}
          </button>
          <button
            type="button"
            aria-label={`${activeSubject.name} 后移`}
            disabled={activeIndex === count - 1}
            onclick={() => onMoveSubject(activeSubject.id, 1)}
          >
            后移 →
          </button>
        </div>
      {/if}

      {#if count > 1}
        <div class="book-stage-index" role="group" aria-label="科目快速切换">
          {#each subjects as subject, idx (subject.id)}
            {@const isActive = idx === activeIndex}
            <button
              type="button"
              class="book-stage-pill"
              class:is-active={isActive}
              aria-pressed={isActive}
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
              }}
              onpointerleave={() => cancelSubjectIntentPrefetch(subject)}
              onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
              onfocus={() => prefetchSubjectOnIntent(subject, 'hover')}
              onblur={() => cancelSubjectIntentPrefetch(subject)}
              onclick={() => jumpToIndex(idx)}
            >
              {subject.shortName || subject.name}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}
