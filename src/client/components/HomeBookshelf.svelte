<script lang="ts" module>
  import type { SubjectResumeAnchor } from '../lib/book-editions';

  export type ShelfDisplayMode = 'carousel' | 'spines' | 'stack';
  export type { SubjectResumeAnchor };
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    cancelSubjectIntentPrefetch,
    getSubjectPrimaryBankId,
    prefetchSubjectOnIntent,
    type CatalogSubject,
    type ProgressStats,
  } from '../lib/banks';
  import {
    computeSpineDimensions,
    editionStyleVars,
    getBookEdition,
  } from '../lib/book-editions';
  import {
    clampOrStepCursor,
    computeStageSlots,
    computeStepDelta,
    createWheelStepper,
    isLoopingStage,
    normalizeStageIndex,
    reconcileActiveSubjectCursor,
    resolveDragStep,
  } from '../lib/book-stage';
  import { isMotionSuppressed } from '../lib/eink';
  import type { FilterQuestionType, StudyMode } from '../../shared/types';
  import BookCover from './BookCover.svelte';
  import BookPlate from './BookPlate.svelte';
  import BookSpread from './BookSpread.svelte';
  import './bookshelf.css';

  interface Props {
    viewMode: ShelfDisplayMode;
    subjects: CatalogSubject[];
    getStats: (subject: CatalogSubject) => ProgressStats;
    getResumeAnchor?: (subject: CatalogSubject) => SubjectResumeAnchor | null;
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
    onStartPractice: (bankId: string, mode?: StudyMode, startQid?: string | null) => void;
    onStartTypePractice: (bankId: string, type: FilterQuestionType) => void;
    onStartRename: (subject: CatalogSubject) => void;
    onEditingNameChange: (name: string) => void;
    onCommitRename: (subject: CatalogSubject) => void;
    onCancelRename: () => void;
    onContextMenu: (e: MouseEvent, subject: CatalogSubject, mistakes: number) => void;
    onMoveSubject: (subjectId: string, delta: -1 | 1) => void;
    onTogglePin: (subjectId: string) => void;
  }

  let {
    viewMode,
    subjects,
    getStats,
    getResumeAnchor,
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
    onStartPractice,
    onStartTypePractice,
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
  let openSubjectId = $state<string | null>(null);
  let hoveredSpineId = $state<string | null>(null);

  let shelfRootEl = $state<HTMLDivElement | null>(null);
  let displayEl = $state<HTMLDivElement | null>(null);
  let lastTriggerEl: HTMLElement | null = null;
  let lastTriggerSubjectId: string | null = null;

  // Single-variable GPU rail drag state (zero per-book JS transform churn).
  let dragPx = $state(0);
  let isDragging = $state(false);
  let bookStepPx = $state(240);

  let activePointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragAxis: 'none' | 'x' | 'y' = 'none';
  let dragSamples: Array<{ x: number; t: number }> = [];
  let suppressNextClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;
  const wheelStepper = createWheelStepper();

  const DRAG_ACTIVATE_PX = 8;
  const DRAG_DAMPING = 0.65;
  const DRAG_MAX_PX = 140;
  const RUBBER_BAND_FACTOR = 0.28;
  const VELOCITY_WINDOW_MS = 100;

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

  // Close the spread if its subject disappears or admin enters order/rename mode.
  $effect(() => {
    const currentOpen = openSubjectId;
    if (!currentOpen) return;
    if (editingOrder || editingSubjectId !== null || !orderedIds.includes(currentOpen)) {
      openSubjectId = null;
    }
  });

  const activeIndex = $derived(normalizeStageIndex(cursor, count));
  const activeSubject = $derived(count > 0 ? (subjects[activeIndex] ?? null) : null);
  const activeStats = $derived(activeSubject ? getStats(activeSubject) : null);
  const activePrimaryBankId = $derived(
    activeSubject ? getSubjectPrimaryBankId(activeSubject) : null
  );
  const activeResumeAnchor = $derived(
    activeSubject && getResumeAnchor ? getResumeAnchor(activeSubject) : null
  );
  const slots = $derived(computeStageSlots(cursor, count));

  const openSubjectIndex = $derived(
    openSubjectId ? subjects.findIndex((s) => s.id === openSubjectId) : -1
  );
  const openSubject = $derived(
    openSubjectIndex >= 0 ? (subjects[openSubjectIndex] ?? null) : null
  );

  // Spine shelf readout follows hovered spine first, then focused/active volume.
  const spineReadoutSubject = $derived.by(() => {
    if (hoveredSpineId) {
      const hovered = subjects.find((s) => s.id === hoveredSpineId);
      if (hovered) return hovered;
    }
    return activeSubject ?? subjects[0] ?? null;
  });
  const spineReadoutStats = $derived(
    spineReadoutSubject ? getStats(spineReadoutSubject) : null
  );
  const spineRenamingSubject = $derived(
    editingSubjectId ? (subjects.find((s) => s.id === editingSubjectId) ?? null) : null
  );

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
    if (delta !== 0) {
      stepBy(delta);
    } else {
      const targetId = subjects[targetIndex]?.id ?? null;
      if (targetId && targetId !== activeId) activeId = targetId;
    }
  }

  function openSpreadFor(subject: CatalogSubject, triggerEl?: HTMLElement | null) {
    const idx = subjects.findIndex((s) => s.id === subject.id);
    if (idx >= 0) jumpToIndex(idx);
    if (editingOrder || editingSubjectId !== null) return;
    lastTriggerEl = triggerEl ?? null;
    lastTriggerSubjectId = subject.id;
    openSubjectId = subject.id;
  }

  async function closeSpread() {
    openSubjectId = null;
    await tick();
    if (lastTriggerEl && lastTriggerEl.isConnected) {
      lastTriggerEl.focus({ preventScroll: true });
      return;
    }
    if (lastTriggerSubjectId && shelfRootEl) {
      const escaped = lastTriggerSubjectId.replace(/["\\]/g, '\\$&');
      const fallback = shelfRootEl.querySelector<HTMLElement>(`[data-book-id="${escaped}"]`);
      fallback?.focus({ preventScroll: true });
    }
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

  $effect(() => {
    if ((editingSubjectId !== null || openSubjectId !== null) && (isDragging || activePointerId !== null)) {
      cancelActiveDrag();
    }
  });

  $effect(() => {
    return () => {
      clearSuppressFlag();
    };
  });

  // Scoped wheel/trackpad handler attached strictly to `.bk-display` with `passive: false`
  // so scroll never gets trapped outside the stage or at bounded ends.
  $effect(() => {
    const el = displayEl;
    if (!el || viewMode !== 'carousel' || openSubjectId !== null) return;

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
    el.addEventListener('click', handleDisplayClick);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('click', handleDisplayClick);
      wheelStepper.reset();
    };
  });

  function handlePointerDown(e: PointerEvent) {
    clearSuppressFlag();
    if (count <= 1 || editingSubjectId !== null || openSubjectId !== null) return;
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isEditableElement(e.target)) return;

    const centerVol = displayEl?.querySelector<HTMLElement>('.bk-volume[data-slot="0"]');
    const measuredWidth = centerVol?.offsetWidth ?? 0;
    if (measuredWidth > 0) {
      bookStepPx = Math.round(measuredWidth * 1.04);
    }

    activePointerId = e.pointerId;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragAxis = 'none';
    dragSamples = [{ x: e.clientX, t: performance.now() }];
  }

  function handlePointerMove(e: PointerEvent) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    if (editingSubjectId !== null || openSubjectId !== null) {
      cancelActiveDrag();
      return;
    }

    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;

    if (dragAxis === 'none') {
      if (Math.abs(dx) < DRAG_ACTIVATE_PX && Math.abs(dy) < DRAG_ACTIVATE_PX) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.15) {
        dragAxis = 'y';
        activePointerId = null;
        return;
      }
      dragAxis = 'x';
      isDragging = true;
      try {
        displayEl?.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure on synthetic or detached pointers.
      }
    }

    if (dragAxis !== 'x') return;

    const now = performance.now();
    dragSamples.push({ x: e.clientX, t: now });
    while (dragSamples.length > 2 && now - dragSamples[0].t > VELOCITY_WINDOW_MS) {
      dragSamples.shift();
    }

    if (isMotionSuppressed()) {
      dragPx = 0;
      return;
    }

    let factor = DRAG_DAMPING;
    if (!looping) {
      const pullingPastStart = activeIndex === 0 && dx > 0;
      const pullingPastEnd = activeIndex === count - 1 && dx < 0;
      if (pullingPastStart || pullingPastEnd) {
        factor = RUBBER_BAND_FACTOR;
      }
    }
    dragPx = Math.max(-DRAG_MAX_PX, Math.min(DRAG_MAX_PX, Math.round(dx * factor)));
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

    cancelActiveDrag();

    try {
      if (displayEl?.hasPointerCapture(pointerId)) {
        displayEl.releasePointerCapture(pointerId);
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

  function handleDisplayClick(e: MouseEvent) {
    if (!suppressNextClick) return;
    clearSuppressFlag();
    e.preventDefault();
    e.stopPropagation();
  }

  function handleCarouselBookClick(e: MouseEvent, subject: CatalogSubject, offset: number) {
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

    openSpreadFor(subject, e.currentTarget as HTMLElement);
  }

  function handleSpineClick(e: MouseEvent, subject: CatalogSubject, idx: number) {
    if (e.shiftKey && isAdmin) {
      e.preventDefault();
      onStartRename(subject);
      return;
    }
    if (editingOrder) {
      jumpToIndex(idx);
      return;
    }
    openSpreadFor(subject, e.currentTarget as HTMLElement);
  }

  function handleStackClick(e: MouseEvent, subject: CatalogSubject) {
    if (e.shiftKey && isAdmin) {
      e.preventDefault();
      onStartRename(subject);
      return;
    }
    openSpreadFor(subject, e.currentTarget as HTMLElement);
  }

  function handleQuickStart() {
    if (activeResumeAnchor) {
      onStartPractice(
        activeResumeAnchor.examId,
        activeResumeAnchor.mode,
        activeResumeAnchor.qid
      );
      return;
    }
    if (activePrimaryBankId) {
      onStartPractice(activePrimaryBankId, 'practice', null);
    }
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    clearSuppressFlag();
    if (count === 0 || editingSubjectId !== null || openSubjectId !== null) return;
    if (viewMode !== 'carousel') return;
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
    } else if (e.key === 'Enter' && !editingOrder && displayEl && document.activeElement === displayEl) {
      if (!activeSubject) return;
      e.preventDefault();
      openSpreadFor(activeSubject, displayEl);
    }
  }

  function spineTitleClass(name: string): string {
    const len = Array.from(name.trim()).length;
    if (len >= 12) return 'is-long';
    if (len >= 8) return 'is-medium';
    return '';
  }

  // Deterministic gentle organic tilt for desk stack volumes.
  function stackCardAngle(idx: number): number {
    const pattern = [-1.4, 1.1, -0.8, 1.3, -1.1, 0.7];
    return pattern[idx % pattern.length];
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#snippet arrowIcon(reverse = false)}
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d={reverse ? 'M19 12H5m6-6-6 6 6 6' : 'M5 12h14m-6-6 6 6-6 6'} />
  </svg>
{/snippet}

{#if count > 0}
  <div class="bk-shelf" data-view={viewMode} bind:this={shelfRootEl}>
    {#if openSubject}
      {@const spreadEdition = getBookEdition(openSubject.id, openSubjectIndex)}
      {@const spreadStats = getStats(openSubject)}
      {@const spreadAnchor = getResumeAnchor ? getResumeAnchor(openSubject) : null}
      <BookSpread
        subject={openSubject}
        edition={spreadEdition}
        stats={spreadStats}
        resumeAnchor={spreadAnchor}
        pinned={pinnedIds.includes(openSubject.id)}
        onClose={() => void closeSpread()}
        {onOpenSubject}
        {onStartPractice}
        {onStartTypePractice}
      />
    {:else if viewMode === 'carousel'}
      <div class="bk-carousel" class:is-single={count === 1} class:is-dragging={isDragging}>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div
          class="bk-display"
          bind:this={displayEl}
          role="region"
          aria-roledescription="3D 书架"
          aria-label="考试科目 3D 展台"
          tabindex="0"
          onpointerdown={handlePointerDown}
          onpointermove={handlePointerMove}
          onpointerup={(e) => finishPointerDrag(e, false)}
          onpointercancel={(e) => finishPointerDrag(e, true)}
          onlostpointercapture={(e) => finishPointerDrag(e, true)}
        >
          <div class="bk-rail" class:is-dragging={isDragging} style:--drag={dragPx + 'px'}>
            {#each slots as slot (slot.key)}
              {@const subject = subjects[slot.index]}
              {#if subject}
                {@const stats = getStats(subject)}
                {@const edition = getBookEdition(subject.id, slot.index)}
                {@const isCenter = slot.offset === 0}
                {@const isPinned = pinnedIds.includes(subject.id)}
                {@const isRenaming = editingSubjectId === subject.id}
                {#if isRenaming}
                  <div
                    class="bk-volume is-renaming"
                    data-slot={slot.offset}
                    data-book-id={subject.id}
                    style={editionStyleVars(edition)}
                  >
                    <span class="bk-hardback">
                      <span class="bk-pages" aria-hidden="true"></span>
                      <span class="bk-spine" aria-hidden="true"></span>
                      <BookCover
                        title={subject.name}
                        total={stats.total}
                        {edition}
                        pinned={isPinned}
                        isRenaming={true}
                        {editingName}
                        {renameSaving}
                        {renameError}
                        {onEditingNameChange}
                        onCommitRename={() => onCommitRename(subject)}
                        {onCancelRename}
                      />
                    </span>
                  </div>
                {:else}
                  <button
                    type="button"
                    class="bk-volume"
                    data-slot={slot.offset}
                    data-book-id={subject.id}
                    data-admin-edit="subject"
                    data-admin-subject={subject.id}
                    data-admin-name={subject.name}
                    style={editionStyleVars(edition)}
                    aria-label={isCenter
                      ? `${subject.name}，共 ${stats.total} 题，已做 ${stats.pct}%，打开概览`
                      : `切换到 ${subject.name}`}
                    aria-current={isCenter ? 'true' : undefined}
                    onpointerenter={(e) => {
                      if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
                    }}
                    onpointerleave={() => cancelSubjectIntentPrefetch(subject)}
                    onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
                    onfocus={() => prefetchSubjectOnIntent(subject, 'hover')}
                    onblur={() => cancelSubjectIntentPrefetch(subject)}
                    onclick={(e) => handleCarouselBookClick(e, subject, slot.offset)}
                    oncontextmenu={(e) => onContextMenu(e, subject, stats.mistakes)}
                  >
                    <span class="bk-hardback">
                      <span class="bk-pages" aria-hidden="true"></span>
                      <span class="bk-spine" aria-hidden="true"></span>
                      <BookCover
                        title={subject.name}
                        total={stats.total}
                        {edition}
                        pinned={isPinned}
                      />
                    </span>
                  </button>
                {/if}
              {/if}
            {/each}
          </div>
        </div>

        <div class="bk-carousel-bar">
          <div class="bk-carousel-controls">
            {#if count > 1}
              <button
                type="button"
                class="bk-nav-btn"
                aria-label="上一本"
                disabled={!looping && activeIndex === 0}
                onclick={() => stepBy(-1)}
              >
                {@render arrowIcon(true)}
              </button>
            {/if}

            {#if activeSubject && activeStats}
              <div
                class="bk-carousel-prog"
                title={`已做 ${activeStats.answered}/${activeStats.total}（${activeStats.pct}%）`}
              >
                <progress
                  class="eh-progress"
                  max="100"
                  value={activeStats.pct}
                  aria-label={`${activeSubject.name} 学习进度 ${activeStats.pct}%`}
                ></progress>
                <span class="bk-carousel-prog-meta">
                  {activeStats.pct}% · {activeStats.answered}/{activeStats.total} 题
                </span>
              </div>

              {#if activeResumeAnchor || activePrimaryBankId}
                <button
                  type="button"
                  class="btn btn-primary btn-sm bk-quick-start"
                  onpointerenter={(e) => {
                    if (e.pointerType === 'mouse') prefetchSubjectOnIntent(activeSubject, 'hover');
                  }}
                  onpointerdown={() => prefetchSubjectOnIntent(activeSubject, 'press')}
                  onclick={handleQuickStart}
                >
                  {activeResumeAnchor ? '继续刷题' : '开始刷题'}
                </button>
              {/if}
            {/if}

            {#if count > 1}
              <button
                type="button"
                class="bk-nav-btn"
                aria-label="下一本"
                disabled={!looping && activeIndex === count - 1}
                onclick={() => stepBy(1)}
              >
                {@render arrowIcon(false)}
              </button>
            {/if}
          </div>

          {#if editingOrder && activeSubject}
            {@const isActivePinned = pinnedIds.includes(activeSubject.id)}
            <div class="shelf-edit-row bk-edit-row">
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
            <nav class="bk-index-nav" aria-label="科目快速切换">
              {#each subjects as subject, idx (subject.id)}
                {@const isActive = idx === activeIndex}
                <button
                  type="button"
                  class="bk-index-pill"
                  class:is-active={isActive}
                  aria-current={isActive ? 'true' : undefined}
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
            </nav>
          {/if}
        </div>
      </div>
    {:else if viewMode === 'spines'}
      <div class="bk-spines-view">
        <div class="bk-spines-stage" role="list" aria-label="考试科目书脊书架">
          <div class="bk-spines-row">
            {#each subjects as subject, idx (subject.id)}
              {@const stats = getStats(subject)}
              {@const edition = getBookEdition(subject.id, idx)}
              {@const dims = computeSpineDimensions(stats.total, idx)}
              {@const isPinned = pinnedIds.includes(subject.id)}
              {@const isSelected = activeSubject?.id === subject.id}
              <div class="bk-spine-slot" role="listitem">
                <button
                  type="button"
                  class="bk-spine-book eh-glow-surface"
                  class:is-selected={editingOrder && isSelected}
                  data-book-id={subject.id}
                  data-admin-edit="subject"
                  data-admin-subject={subject.id}
                  data-admin-name={subject.name}
                  style={`${editionStyleVars(edition)};--spine-w:${dims.widthPx}px;--spine-h:${dims.heightPx}px;--spine-pct:${stats.pct}%`}
                  aria-label={`${subject.name}，共 ${stats.total} 题，已做 ${stats.pct}%`}
                  aria-pressed={editingOrder ? isSelected : undefined}
                  onpointerenter={(e) => {
                    hoveredSpineId = subject.id;
                    if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
                  }}
                  onpointerleave={() => {
                    if (hoveredSpineId === subject.id) hoveredSpineId = null;
                    cancelSubjectIntentPrefetch(subject);
                  }}
                  onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
                  onfocus={() => {
                    hoveredSpineId = subject.id;
                    jumpToIndex(idx);
                    prefetchSubjectOnIntent(subject, 'hover');
                  }}
                  onblur={() => {
                    if (hoveredSpineId === subject.id) hoveredSpineId = null;
                    cancelSubjectIntentPrefetch(subject);
                  }}
                  onclick={(e) => handleSpineClick(e, subject, idx)}
                  oncontextmenu={(e) => onContextMenu(e, subject, stats.mistakes)}
                >
                  <span class="bk-spine-band is-head" aria-hidden="true"></span>
                  {#if isPinned}
                    <span class="bk-spine-pin-dot" title="已置顶" aria-label="已置顶"></span>
                  {/if}
                  <span class={`bk-spine-title ${spineTitleClass(subject.name)}`}>
                    {subject.name}
                  </span>
                  <span class="bk-spine-gauge" aria-hidden="true">
                    <span class="bk-spine-gauge-fill"></span>
                  </span>
                  <span class="bk-spine-band is-tail" aria-hidden="true"></span>
                </button>
              </div>
            {/each}
          </div>
        </div>

        {#if spineRenamingSubject}
          <div class="bk-spine-rename-bar">
            <label class="bk-spine-rename-label" for="bk-spine-rename-input">重命名</label>
            <!-- svelte-ignore a11y_autofocus -->
            <input
              id="bk-spine-rename-input"
              class="bk-spine-rename-input"
              type="text"
              value={editingName}
              maxlength="60"
              autofocus
              disabled={renameSaving}
              oninput={(e) => onEditingNameChange((e.currentTarget as HTMLInputElement).value)}
              onkeydown={(e) => {
                if (e.key === 'Enter') onCommitRename(spineRenamingSubject);
                if (e.key === 'Escape') onCancelRename();
              }}
              onblur={() => onCommitRename(spineRenamingSubject)}
            />
            {#if renameError}
              <span class="bk-spine-rename-err">{renameError}</span>
            {/if}
          </div>
        {:else if spineReadoutSubject && spineReadoutStats}
          <div class="bk-spine-readout" aria-live="polite" aria-atomic="true">
            <strong
              class="bk-spine-readout-name"
              data-admin-edit="subject"
              data-admin-subject={spineReadoutSubject.id}
              data-admin-name={spineReadoutSubject.name}
            >
              {spineReadoutSubject.name}
            </strong>
            <span class="bk-spine-readout-sep" aria-hidden="true">·</span>
            <span>{spineReadoutStats.pct}%</span>
            <span class="bk-spine-readout-sep" aria-hidden="true">·</span>
            <span>已做 {spineReadoutStats.answered}/{spineReadoutStats.total} 题</span>
            <span class="bk-spine-readout-sep" aria-hidden="true">·</span>
            <span class:is-alert={spineReadoutStats.mistakes > 0}>
              {spineReadoutStats.mistakes > 0 ? `错题 ${spineReadoutStats.mistakes}` : '无错题'}
            </span>
          </div>
        {/if}

        {#if editingOrder && activeSubject}
          {@const isActivePinned = pinnedIds.includes(activeSubject.id)}
          <div class="shelf-edit-row bk-edit-row">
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
      </div>
    {:else}
      <div class="bk-stack-view" role="list" aria-label="考试科目桌案叠放">
        <div class="bk-stack-deck">
          {#each subjects as subject, idx (subject.id)}
            {@const stats = getStats(subject)}
            {@const edition = getBookEdition(subject.id, idx)}
            {@const isPinned = pinnedIds.includes(subject.id)}
            {@const isRenaming = editingSubjectId === subject.id}
            <div
              class="bk-stack-item"
              role="listitem"
              style={`--stack-z:${idx + 1};--stack-rot:${stackCardAngle(idx)}deg;--stack-pct:${stats.pct}%`}
            >
              {#if isRenaming}
                <div
                  class="bk-stack-card eh-glow-surface is-renaming"
                  data-book-id={subject.id}
                  style={editionStyleVars(edition)}
                >
                  <span class="bk-stack-trim" aria-hidden="true"></span>
                  <div class="bk-stack-body">
                    <div class="bk-stack-top">
                      <!-- svelte-ignore a11y_autofocus -->
                      <input
                        class="bk-cover-rename"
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
                        <span class="bk-cover-error">{renameError}</span>
                      {/if}
                    </div>
                    <div class="bk-stack-meta">
                      <span>{stats.total} 题</span>
                      <span class="bk-stack-pct">{stats.pct}%</span>
                    </div>
                    <span class="bk-stack-gauge" aria-hidden="true">
                      <span class="bk-stack-gauge-fill"></span>
                    </span>
                  </div>
                  <span class="bk-stack-plate" aria-hidden="true">
                    <BookPlate plate={edition.plate} />
                  </span>
                </div>
              {:else}
                <button
                  type="button"
                  class="bk-stack-card eh-glow-surface"
                  data-book-id={subject.id}
                  data-admin-edit="subject"
                  data-admin-subject={subject.id}
                  data-admin-name={subject.name}
                  style={editionStyleVars(edition)}
                  aria-label={`${subject.name}，共 ${stats.total} 题，已做 ${stats.pct}%`}
                  onpointerenter={(e) => {
                    if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
                  }}
                  onpointerleave={() => cancelSubjectIntentPrefetch(subject)}
                  onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
                  onfocus={() => {
                    jumpToIndex(idx);
                    prefetchSubjectOnIntent(subject, 'hover');
                  }}
                  onblur={() => cancelSubjectIntentPrefetch(subject)}
                  onclick={(e) => handleStackClick(e, subject)}
                  oncontextmenu={(e) => onContextMenu(e, subject, stats.mistakes)}
                >
                  <span class="bk-stack-trim" aria-hidden="true"></span>
                  <span class="bk-stack-body">
                    <span class="bk-stack-top">
                      <span class="bk-stack-title">{subject.name}</span>
                      {#if isPinned}
                        <span class="bk-stack-pin" aria-label="已置顶">置顶</span>
                      {/if}
                    </span>
                    <span class="bk-stack-meta">
                      <span>{stats.total} 题</span>
                      <span class="bk-stack-pct">已做 {stats.pct}%</span>
                    </span>
                    <span class="bk-stack-gauge" aria-hidden="true">
                      <span class="bk-stack-gauge-fill"></span>
                    </span>
                  </span>
                  <span class="bk-stack-plate" aria-hidden="true">
                    <BookPlate plate={edition.plate} />
                  </span>
                </button>
              {/if}

              {#if editingOrder}
                <div class="shelf-edit-row bk-stack-edit-row">
                  <button
                    type="button"
                    aria-label={`${subject.name} 前移`}
                    disabled={idx === 0}
                    onclick={() => onMoveSubject(subject.id, -1)}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    aria-label={`${subject.name} ${isPinned ? '取消置顶' : '置顶'}`}
                    aria-pressed={isPinned}
                    onclick={() => onTogglePin(subject.id)}
                  >
                    {isPinned ? '已置顶' : '置顶'}
                  </button>
                  <button
                    type="button"
                    aria-label={`${subject.name} 后移`}
                    disabled={idx === count - 1}
                    onclick={() => onMoveSubject(subject.id, 1)}
                  >
                    →
                  </button>
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>
{/if}
