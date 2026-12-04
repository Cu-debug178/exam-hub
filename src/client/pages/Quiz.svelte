<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import type { Question, StudyMode } from '../../shared/types';
  import AnswerBox from '../components/AnswerBox.svelte';
  import AnswerSheetPopover from '../components/AnswerSheetPopover.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import KeyboardHelpModal from '../components/KeyboardHelpModal.svelte';
  import MockReviewView from '../components/MockReviewView.svelte';
  import RichText from '../components/RichText.svelte';
  import SearchModal from '../components/SearchModal.svelte';
  import type { SettingsSection } from '../components/SettingsModal.svelte';
  import { QUESTION_TYPE_FULL_LABELS, STUDY_MODE_LABELS } from '../lib/banks';
  import { isMotionSuppressed } from '../lib/eink';
  import { hasNativePopover, refreshSegmentedControls, showToast } from '../lib/modern-ui';
  import {
    formatShortcutKey,
    normalizeKeyEvent,
    OPTION_SHORTCUT_ACTIONS,
  } from '../lib/shortcuts';
  import {
    getExpectedBlanks,
    isSubjectiveType,
    normalizeQuestionType,
    quizStore,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    loading: boolean;
    loadError: string | null;
    backLabel?: string;
    onBackHome: () => void;
    onRetryLoad: () => void;
    onOpenSettings: (section?: SettingsSection) => void;
    onModeSync?: (mode: StudyMode) => void;
    resumeBanner?: Snippet;
  }

  let {
    loading,
    loadError,
    backLabel = '书架',
    onBackHome,
    onRetryLoad,
    onOpenSettings,
    onModeSync,
    resumeBanner,
  }: Props = $props();

  let searchOpen = $state(false);
  let kbdOpen = $state(false);
  let flashQid = $state<string | null>(null);
  let stageEl = $state<HTMLElement | null>(null);
  let modeSwitchEl = $state<HTMLElement | null>(null);

  // Native top-layer popover refs + open flags so heavy popover subtrees (e.g. 406 sheet buttons)
  // mount lazily on open instead of blocking mode switches.
  let filterPopoverEl = $state<HTMLElement | null>(null);
  let sheetPopoverEl = $state<HTMLElement | null>(null);
  let filterPopoverOpen = $state(false);
  let sheetPopoverOpen = $state(false);
  let fallbackOpenPanel = $state<'filter' | 'sheet' | null>(null);

  // Progressive rendering in Recite mode: mount 15 items initially and expand on scroll via
  // IntersectionObserver instead of dumping all 406 cards into the DOM at once.
  const RECITE_PAGE_SIZE = 15;
  let reciteLimit = $state(RECITE_PAGE_SIZE);
  let reciteSentinelEl = $state<HTMLElement | null>(null);

  let reciteVisibleItems = $derived(
    quizStore.mode === 'recite' ? quizStore.currentSet.slice(0, reciteLimit) : []
  );
  let reciteRemainingCount = $derived(
    quizStore.mode === 'recite' ? Math.max(0, quizStore.currentSet.length - reciteLimit) : 0
  );

  // Reset progressive render window whenever bank, mode, or filtered question set changes.
  $effect(() => {
    const _bankId = quizStore.bank?.id;
    const _mode = quizStore.mode;
    const _set = quizStore.currentSetIds;
    reciteLimit = RECITE_PAGE_SIZE;
    void _bankId;
    void _mode;
    void _set;
  });

  // Auto-append next recite chunk smoothly as user nears the bottom of rendered cards.
  $effect(() => {
    if (quizStore.mode !== 'recite' || reciteRemainingCount <= 0 || !reciteSentinelEl) return;
    if (typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          reciteLimit = Math.min(quizStore.currentSet.length, reciteLimit + RECITE_PAGE_SIZE);
        }
      },
      { rootMargin: '500px 0px' }
    );
    observer.observe(reciteSentinelEl);
    return () => observer.disconnect();
  });

  let modeTabs = $derived.by<Array<{ id: StudyMode; label: string }>>(() => {
    const base: Array<{ id: StudyMode; label: string }> = [
      { id: 'practice', label: '刷题' },
      { id: 'recite', label: '背题' },
      { id: 'wrong', label: '错题' },
    ];
    if (quizStore.hasExamBlueprint) {
      base.push({ id: 'mock', label: '期末模拟卷' });
    }
    return base;
  });

  let shortcuts = $derived(syncStore.shortcuts);

  $effect(() => {
    const _mode = quizStore.mode;
    const _len = modeTabs.length;
    if (modeSwitchEl) {
      queueMicrotask(() => refreshSegmentedControls(modeSwitchEl ?? undefined));
    }
    void _mode;
    void _len;
  });

  // Scroll drill/mock stage back to top on question switch.
  $effect(() => {
    const _qid = quizStore.currentQuestion?.id;
    if (quizStore.mode !== 'recite' && stageEl) {
      stageEl.scrollTop = 0;
    }
    void _qid;
  });

  // Fallback click-outside & Esc dismiss when native Popover API is missing.
  $effect(() => {
    if (hasNativePopover || fallbackOpenPanel === null) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (filterPopoverEl?.contains(target) || sheetPopoverEl?.contains(target)) return;
      if ((target as HTMLElement).closest?.('[data-popover-trigger]')) return;
      fallbackOpenPanel = null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') fallbackOpenPanel = null;
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  });

  function hidePopover(el: HTMLElement | null) {
    if (hasNativePopover && el) {
      try {
        if (el.matches(':popover-open')) {
          el.hidePopover();
        }
      } catch {
        // Ignore if already hidden.
      }
    }
    fallbackOpenPanel = null;
  }

  function handleFallbackToggle(panel: 'filter' | 'sheet') {
    if (hasNativePopover) return;
    fallbackOpenPanel = fallbackOpenPanel === panel ? null : panel;
  }

  function notifyGradeOutcome(res?: {
    autoMastered?: boolean;
    notifyAutoClearedMistake?: boolean;
  } | null) {
    if (!res) return;
    const n = quizStore.masteryThreshold;
    if (res.notifyAutoClearedMistake) {
      showToast(`已连对 ${n} 次自动移出错题集，可在设置中调整`, 3200);
      return;
    }
    if (res.autoMastered) {
      showToast(n > 1 ? `连对 ${n} 次，已自动掌握` : '已自动掌握');
    }
  }

  function handleModeSwitch(nextMode: StudyMode) {
    hidePopover(filterPopoverEl);
    hidePopover(sheetPopoverEl);
    if (quizStore.isNextLocked && nextMode !== quizStore.mode) {
      showToast('已记入错题并切换模式');
    }
    quizStore.setMode(nextMode);
    onModeSync?.(quizStore.mode);
  }

  function handleModeKeydown(e: KeyboardEvent, currentIdx: number) {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % modeTabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + modeTabs.length) % modeTabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = modeTabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      handleModeSwitch(modeTabs[nextIdx].id);
      const btns = modeSwitchEl?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      btns?.[nextIdx]?.focus();
    }
  }

  function scrollAndFlashElement(elementId: string, qid: string) {
    flashQid = qid;
    requestAnimationFrame(() => {
      const target = document.getElementById(elementId);
      if (target && typeof window !== 'undefined') {
        const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - 72);
        window.scrollTo({ top, behavior: isMotionSuppressed() ? 'auto' : 'smooth' });
      }
    });
    setTimeout(() => {
      if (flashQid === qid) flashQid = null;
    }, 1200);
  }

  async function jumpToQuestionFromSearch(qid: string) {
    if (quizStore.mode === 'mock') {
      const idx = quizStore.mockPaper.findIndex((item) => item.qid === qid);
      if (idx >= 0) {
        if (quizStore.mockSubmitted) {
          scrollAndFlashElement(`mock-q-${qid}`, qid);
        } else {
          quizStore.goToIndex(idx);
        }
        return;
      }
      // Question not in current mock paper: switch cleanly to practice mode to inspect it.
      quizStore.setMode('practice');
      onModeSync?.('practice');
    }

    quizStore.goToQuestion(qid);
    if (quizStore.mode === 'recite') {
      const targetIdx = quizStore.currentSetIds.indexOf(qid);
      if (targetIdx >= reciteLimit) {
        reciteLimit = Math.min(quizStore.currentSet.length, targetIdx + 12);
        await tick();
      }
      scrollAndFlashElement(`q-${qid}`, qid);
    }
  }

  async function handleSheetJump(idx: number, qid: string) {
    if (quizStore.mode === 'recite') {
      if (idx >= reciteLimit) {
        reciteLimit = Math.min(quizStore.currentSet.length, idx + 12);
        await tick();
      }
      scrollAndFlashElement(`q-${qid}`, qid);
      return;
    }
    if (quizStore.mode === 'mock' && quizStore.mockSubmitted) {
      scrollAndFlashElement(`mock-q-${qid}`, qid);
      return;
    }
  }

  function handleRedrawMock() {
    const created = quizStore.createSavedMockPaper(quizStore.bank?.subjectId);
    if (created) {
      onModeSync?.('mock');
      showToast(`已生成「${created.title}」并保存到科目书架`);
    } else {
      quizStore.drawMockPaper();
      showToast('已随机抽取一套期末模拟卷');
    }
  }

  function handleSubmitMock() {
    const res = quizStore.submitMockExam();
    if (res.notifyAutoClearedMistake) {
      const n = quizStore.masteryThreshold;
      showToast(`已交卷 · 连对 ${n} 次自动移出错题集，可在设置中调整`, 3400);
    } else {
      showToast(
        `已交卷 · 客观题 ${res.summary.objectiveScore}/${res.summary.objectiveMax} 分，请对主观题自评`,
        2800
      );
    }
  }

  function optionCssClass(
    question: Question,
    optKey: string,
    isReadonly = false,
    answerShown = false
  ): string {
    const qType = normalizeQuestionType(question.type);
    const normKey = optKey.trim().toUpperCase();
    const expectedList = Array.isArray(question.correctAnswer)
      ? question.correctAnswer.map((k) => String(k).trim().toUpperCase())
      : [String(question.correctAnswer ?? '').trim().toUpperCase()];
    const isCorrectOpt = expectedList.includes(normKey);

    if (isReadonly) {
      if (!answerShown) return 'opt-item is-readonly';
      return isCorrectOpt ? 'opt-item is-readonly opt-correct' : 'opt-item is-readonly opt-dim';
    }

    const isSelected = quizStore.selectedOptions.includes(normKey);
    const revealColors =
      quizStore.mode !== 'mock' && (quizStore.hasAnswered || quizStore.isAnswerVisible);
    if (!revealColors) {
      return isSelected ? 'opt-item selected' : 'opt-item';
    }

    if (qType === 'multi') {
      if (isCorrectOpt && isSelected) return 'opt-item opt-correct';
      if (isCorrectOpt && !isSelected) return 'opt-item opt-missed';
      if (!isCorrectOpt && isSelected) return 'opt-item opt-wrong';
      return 'opt-item';
    }

    if (isCorrectOpt) return 'opt-item opt-correct';
    if (isSelected && !isCorrectOpt) return 'opt-item opt-wrong';
    return 'opt-item';
  }

  function handleOptionClick(optKey: string) {
    const res = quizStore.selectOption(optKey);
    notifyGradeOutcome(res);
  }

  function handleSubmitMulti() {
    const res = quizStore.submitMultiAnswer();
    notifyGradeOutcome(res);
  }

  function handleSubmitBlank() {
    const res = quizStore.submitBlankAnswer();
    if (!res.ok) {
      showToast('存在错误空位，已记入错题并锁定下一题');
    } else if (quizStore.blankFailedOnce) {
      showToast('订正通过，已解锁下一题');
    } else {
      notifyGradeOutcome(res);
    }
  }

  function handleNextAction() {
    if (quizStore.mode === 'mock') {
      if (quizStore.canGoNext) {
        quizStore.nextQuestion();
      } else {
        handleSubmitMock();
      }
      return;
    }

    if (quizStore.isNextLocked) {
      showToast('请先订正全部错误填空后再继续');
      return;
    }
    if (quizStore.canGoNext) {
      quizStore.nextQuestion();
    } else {
      const res = quizStore.nextSet();
      if (res.notice) showToast(res.notice, 2600);
    }
  }

  function handlePrevAction() {
    quizStore.prevQuestion();
  }

  function handleToggleMistake(qid?: string) {
    const next = quizStore.toggleMistake(qid);
    showToast(next ? '已加入错题' : '已移出错题');
  }

  function handleToggleMastered(qid?: string) {
    const next = quizStore.toggleMastered(qid);
    showToast(next ? '已标为掌握' : '已取消掌握');
  }

  function handleBlankKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (quizStore.mode === 'mock') {
        handleNextAction();
        return;
      }
      if (
        quizStore.hasAnswered &&
        quizStore.lastSubmissionCorrect === true &&
        !quizStore.isNextLocked
      ) {
        handleNextAction();
      } else {
        handleSubmitBlank();
      }
    }
  }

  function resolveOptionByShortcut(q: Question, normKey: string): string | null {
    const opts = q.options ?? [];
    if (!opts.length) return null;

    // 1. Check active custom/default option bindings (default A / S / D / F / G / H).
    for (let i = 0; i < OPTION_SHORTCUT_ACTIONS.length; i++) {
      const action = OPTION_SHORTCUT_ACTIONS[i];
      if (shortcuts[action] === normKey) {
        return opts[i]?.key ?? null;
      }
    }

    // 2. Built-in numeric fallback 1-6 (unless the user explicitly bound that digit to another action).
    if (/^[1-6]$/.test(normKey)) {
      const boundElsewhere = Object.values(shortcuts).includes(normKey);
      if (!boundElsewhere) {
        return opts[Number(normKey) - 1]?.key ?? null;
      }
    }

    return null;
  }

  function optionShortcutHint(idx: number): string {
    const action = OPTION_SHORTCUT_ACTIONS[idx];
    if (!action) return '';
    return formatShortcutKey(shortcuts[action]);
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;

    const target = e.target as HTMLElement | null;
    const isTyping =
      target !== null && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
    const openDialog = document.querySelector('dialog[open]');

    // Ctrl/Cmd + K opens search from anywhere when no other modal is open.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      if (!openDialog && quizStore.bank) {
        e.preventDefault();
        searchOpen = true;
      }
      return;
    }

    const normKey = normalizeKeyEvent(e);
    if (!normKey) return;

    if (normKey === shortcuts.help) {
      if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;
      if (openDialog && !kbdOpen) return;
      e.preventDefault();
      kbdOpen = !kbdOpen;
      return;
    }

    if (openDialog) return;
    if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

    // Avoid firing quiz shortcuts while a topbar popover is open.
    const hasOpenPopover = hasNativePopover
      ? Boolean(
          filterPopoverEl?.matches(':popover-open') || sheetPopoverEl?.matches(':popover-open')
        )
      : fallbackOpenPanel !== null;
    if (hasOpenPopover) return;

    if (normKey === shortcuts.search) {
      if (quizStore.bank) {
        e.preventDefault();
        searchOpen = true;
      }
      return;
    }

    if (quizStore.mode === 'recite') return;
    if (quizStore.mode === 'mock' && quizStore.mockSubmitted) return;

    const q = quizStore.currentQuestion;
    if (!q) return;

    const qType = normalizeQuestionType(q.type);
    const canSelectOptions =
      (qType === 'single' || qType === 'multi' || qType === 'judge') &&
      (quizStore.mode === 'mock' || (!quizStore.hasAnswered && !quizStore.isAnswerVisible));

    if (canSelectOptions) {
      const optKey = resolveOptionByShortcut(q, normKey);
      if (optKey) {
        e.preventDefault();
        handleOptionClick(optKey);
        return;
      }
    }

    if (normKey === shortcuts.submitOrNext) {
      e.preventDefault();
      if (quizStore.mode === 'mock') {
        handleNextAction();
        return;
      }
      if (qType === 'multi' && !quizStore.hasAnswered) {
        if (quizStore.selectedOptions.length > 0) {
          handleSubmitMulti();
        } else {
          showToast('请至少选择一个选项');
        }
        return;
      }
      if (qType === 'blank' && (!quizStore.hasAnswered || quizStore.isNextLocked)) {
        handleSubmitBlank();
        return;
      }
      if (isSubjectiveType(qType) && !quizStore.isAnswerVisible && !quizStore.hasAnswered) {
        quizStore.showAnswer();
        return;
      }
      handleNextAction();
      return;
    }

    if (normKey === shortcuts.next) {
      e.preventDefault();
      handleNextAction();
      return;
    }

    if (normKey === shortcuts.prev) {
      e.preventDefault();
      handlePrevAction();
      return;
    }

    // Remaining actions only apply outside spoiler-free mock answering.
    if (quizStore.mode === 'mock') return;

    if (normKey === shortcuts.toggleAnswer) {
      e.preventDefault();
      quizStore.toggleAnswerVisibility();
      return;
    }

    if (normKey === shortcuts.toggleMistake) {
      e.preventDefault();
      handleToggleMistake();
      return;
    }

    if (normKey === shortcuts.toggleMastered) {
      e.preventDefault();
      handleToggleMastered();
      return;
    }

    if (normKey === shortcuts.selfCorrect) {
      e.preventDefault();
      const res = quizStore.gradeCurrentResult(true);
      if (res) {
        if (res.notifyAutoClearedMistake || res.autoMastered) {
          notifyGradeOutcome(res);
        } else {
          showToast('已判对');
        }
      }
      return;
    }

    if (normKey === shortcuts.selfWrong) {
      e.preventDefault();
      const res = quizStore.gradeCurrentResult(false);
      if (res) {
        showToast('已记入错题');
      }
    }
  }

  let progressValue = $derived(
    quizStore.currentSet.length > 0 ? quizStore.currentIndex + 1 : 0
  );
  let progressMax = $derived(Math.max(1, quizStore.currentSet.length));
  let summary = $derived(quizStore.setProgressSummary);
  let mockSummary = $derived(quizStore.mockScoreSummary);

  let sheetProgressText = $derived.by(() => {
    if (quizStore.mode === 'mock') {
      if (quizStore.mockSubmitted) {
        return `${mockSummary.totalScore}/${mockSummary.totalMax}`;
      }
      return `${mockSummary.answeredCount}/${mockSummary.totalQuestions}`;
    }
    if (quizStore.mode === 'recite') {
      return `${quizStore.currentSet.length}`;
    }
    return `${summary.answered}/${summary.total}`;
  });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<!-- 极简单行顶部栏：模式切换 + 筛选 / 答题卡 / 搜索 / 设置（不放独立快捷键按钮） -->
<header class="topbar quiz-topbar">
  <div class="topbar-inner quiz-topbar-inner">
    <div class="quiz-topbar-left">
      <button type="button" class="btn btn-sm quiz-back-btn" onclick={onBackHome}>
        ← <span class="truncate">{backLabel}</span>
      </button>
    </div>

    <div
      bind:this={modeSwitchEl}
      class="mode-switch"
      role="tablist"
      aria-label="学习模式"
    >
      {#each modeTabs as tab, idx (tab.id)}
        <button
          type="button"
          class="mode-btn"
          class:active={quizStore.mode === tab.id}
          role="tab"
          aria-selected={quizStore.mode === tab.id}
          tabindex={quizStore.mode === tab.id ? 0 : -1}
          onclick={() => handleModeSwitch(tab.id)}
          onkeydown={(e) => handleModeKeydown(e, idx)}
        >
          {tab.label}
        </button>
      {/each}
    </div>

    <div class="quiz-topbar-right">
      {#if quizStore.mode !== 'mock'}
        <button
          type="button"
          class="btn btn-sm quiz-tool-btn eh-anchor-filter"
          class:is-filtered={quizStore.activeFilterCount > 0}
          popovertarget="ehFilterPopover"
          data-popover-trigger="filter"
          disabled={!quizStore.bank}
          onclick={() => handleFallbackToggle('filter')}
        >
          <span>筛选</span>
          {#if quizStore.activeFilterCount > 0}
            <span class="tool-badge">{quizStore.activeFilterCount}</span>
          {/if}
        </button>
      {/if}

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn eh-anchor-sheet"
        popovertarget="ehSheetPopover"
        data-popover-trigger="sheet"
        disabled={!quizStore.bank}
        onclick={() => handleFallbackToggle('sheet')}
      >
        <span>答题卡</span>
        {#if quizStore.bank && quizStore.currentSet.length > 0}
          <span class="tool-progress">{sheetProgressText}</span>
        {/if}
      </button>

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn"
        title={`搜索 (${formatShortcutKey(shortcuts.search)})`}
        disabled={!quizStore.bank}
        onclick={() => (searchOpen = true)}
      >
        搜索
      </button>

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn"
        onclick={() => onOpenSettings('practice')}
      >
        设置
      </button>
    </div>
  </div>
</header>

{#if resumeBanner}
  {@render resumeBanner()}
{/if}

<!-- 顶部按钮触发的原生 Top-Layer Popover 浮层（懒挂载内部节点，点击外部或 Esc 自动收起） -->
<div
  bind:this={filterPopoverEl}
  id="ehFilterPopover"
  popover="auto"
  class="eh-popover-panel eh-popover-filter"
  class:eh-popover-open={!hasNativePopover && fallbackOpenPanel === 'filter'}
  ontoggle={(e) => (filterPopoverOpen = e.newState === 'open')}
>
  {#if quizStore.bank && (filterPopoverOpen || (!hasNativePopover && fallbackOpenPanel === 'filter'))}
    <FilterBar onClose={() => hidePopover(filterPopoverEl)} />
  {/if}
</div>

<div
  bind:this={sheetPopoverEl}
  id="ehSheetPopover"
  popover="auto"
  class="eh-popover-panel eh-popover-sheet"
  class:eh-popover-open={!hasNativePopover && fallbackOpenPanel === 'sheet'}
  ontoggle={(e) => (sheetPopoverOpen = e.newState === 'open')}
>
  {#if quizStore.bank && (sheetPopoverOpen || (!hasNativePopover && fallbackOpenPanel === 'sheet'))}
    <AnswerSheetPopover
      onClose={() => hidePopover(sheetPopoverEl)}
      onJumpQuestion={(idx, qid) => void handleSheetJump(idx, qid)}
      onSubmitMock={handleSubmitMock}
      onRedrawMock={handleRedrawMock}
    />
  {/if}
</div>

<main class="quiz-shell" id="main-content">
  <h1 class="visually-hidden">
    {quizStore.activeMockPaperTitle
      ? `${quizStore.activeMockPaperTitle} · ${quizStore.bank?.title ?? '学习空间'}`
      : (quizStore.bank?.title ?? '刷题空间')}
  </h1>
  {#if loading}
    <div class="flex flex-1 items-center justify-center p-12 text-sm" style="color: var(--text-3);">
      正在加载题库…
    </div>
  {:else if loadError}
    <div class="empty-state">
      <p style="color: var(--red);">{loadError}</p>
      <div class="flex justify-center gap-2">
        <button type="button" class="btn" onclick={onBackHome}>返回书架</button>
        <button type="button" class="btn btn-primary" onclick={onRetryLoad}>重试</button>
      </div>
    </div>
  {:else if quizStore.bank}
    {#if quizStore.mode === 'recite'}
      <!-- ==================== 背题模式：无答题框，单题与全局眼睛显隐 ==================== -->
      <section class="recite-container" aria-label="背题列表">
        <div class="recite-toolbar">
          <div class="text-sm font-semibold" style="color: var(--text-2);">
            {quizStore.bank.title} · 共 {quizStore.currentSet.length} 题
          </div>

          <button
            type="button"
            class="btn btn-sm"
            class:btn-primary={quizStore.reciteAllRevealed}
            aria-pressed={quizStore.reciteAllRevealed}
            onclick={() => quizStore.toggleReciteAllRevealed()}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path
                d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              />
              <circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="2" />
              {#if !quizStore.reciteAllRevealed}
                <path
                  d="M4 20L20 4"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              {/if}
            </svg>
            <span>{quizStore.reciteAllRevealed ? '隐藏全部' : '显示全部'}</span>
          </button>
        </div>

        {#if quizStore.currentSet.length === 0}
          <div class="empty-state">
            <p class="mb-4 text-sm">当前筛选下暂无题目</p>
            <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>
              重置筛选
            </button>
          </div>
        {:else}
          {#each reciteVisibleItems as q, idx (q.id)}
            {@const qType = normalizeQuestionType(q.type)}
            {@const isAnsVisible = quizStore.isReciteAnswerVisible(q.id)}
            {@const isMistake = syncStore.isMistake(quizStore.bank.id, q.id)}
            {@const isMastered = syncStore.isMastered(quizStore.bank.id, q.id)}

            <article
              id={`q-${q.id}`}
              class="q-item"
              class:jump-flash={flashQid === q.id}
            >
              <div class="q-head">
                <div class="q-meta">
                  <span class="q-num">{idx + 1}.</span>
                  <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
                  {#if q.examTag}
                    <span class="q-topic-tag">{q.examTag}</span>
                  {:else if q.topic}
                    <span class="q-topic-tag">{q.topic}</span>
                  {/if}
                  <button
                    type="button"
                    class="tag-eye"
                    aria-pressed={isAnsVisible}
                    aria-label={isAnsVisible ? '隐藏本题答案' : '显示本题答案'}
                    title={isAnsVisible ? '隐藏本题答案' : '显示本题答案'}
                    onclick={() => quizStore.toggleReciteAnswerVisible(q.id)}
                  >
                    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                      <path
                        d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                      />
                      <circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="2" />
                      {#if !isAnsVisible}
                        <path
                          d="M4 20L20 4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                        />
                      {/if}
                    </svg>
                  </button>
                </div>

                <div class="q-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    class:btn-active-mistake={isMistake}
                    aria-pressed={isMistake}
                    onclick={() => handleToggleMistake(q.id)}
                  >
                    错题
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    class:btn-active-mastered={isMastered}
                    aria-pressed={isMastered}
                    onclick={() => handleToggleMastered(q.id)}
                  >
                    掌握
                  </button>
                </div>
              </div>

              <RichText text={q.stem} class="q-stem" />

              {#if q.options && q.options.length > 0}
                <div
                  class="opt-list"
                  class:is-multi={qType === 'multi'}
                  class:tf-grid={qType === 'judge'}
                >
                  {#each q.options as opt (opt.key)}
                    <div class={optionCssClass(q, opt.key, true, isAnsVisible)}>
                      <span class="opt-key">{opt.key}</span>
                      <span class="opt-text">{opt.text}</span>
                    </div>
                  {/each}
                </div>
              {/if}

              <AnswerBox
                question={q}
                mode="recite"
                visible={isAnsVisible}
                showPeekToggle={false}
              />
            </article>
          {/each}

          {#if reciteRemainingCount > 0}
            <div class="recite-load-more" bind:this={reciteSentinelEl}>
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => {
                  reciteLimit = Math.min(quizStore.currentSet.length, reciteLimit + RECITE_PAGE_SIZE);
                }}
              >
                继续加载（剩余 {reciteRemainingCount} 题）
              </button>
            </div>
          {/if}
        {/if}
      </section>
    {:else if quizStore.mode === 'mock' && quizStore.mockSubmitted}
      <!-- ==================== 期末模拟卷：交卷估分与全卷核对自评 ==================== -->
      <MockReviewView onRedraw={handleRedrawMock} {flashQid} />
    {:else}
      <!-- ==================== 刷题 / 错题 / 期末模拟卷答题聚焦视图 ==================== -->
      <progress
        class="eh-progress drill-progress"
        max={progressMax}
        value={progressValue}
        aria-label={quizStore.mode === 'mock' ? '模拟卷进度' : '本组进度'}
      ></progress>

      <div class="drill-stage" bind:this={stageEl}>
        <div class="drill-inner">
          {#if quizStore.mode === 'mock' && quizStore.examBlueprint}
            <div class="mock-header-strip">
              <div class="min-w-0">
                <div class="mock-paper-title">
                  {quizStore.activeMockPaperTitle ?? quizStore.examBlueprint.title}
                </div>
                <div class="mock-paper-meta">
                  满分 {mockSummary.totalMax} 分 · 限时 {quizStore.examBlueprint.durationMinutes} 分钟 · 已答 {mockSummary.answeredCount}/{mockSummary.totalQuestions}
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <button type="button" class="btn btn-sm" onclick={handleRedrawMock}>
                  生成新卷
                </button>
                <button type="button" class="btn btn-primary btn-sm" onclick={handleSubmitMock}>
                  交卷估分
                </button>
              </div>
            </div>
          {/if}

          {#if quizStore.mode !== 'mock' && quizStore.cycleResetNotice}
            <div class="cycle-notice-bar" role="status">
              <span>{quizStore.cycleResetNotice}</span>
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => quizStore.clearCycleNotice()}
              >
                知道了
              </button>
            </div>
          {/if}

          {#if !quizStore.currentQuestion}
            <section class="empty-state">
              {#if quizStore.mode === 'wrong'}
                <p class="mb-4 text-sm">暂无符合条件的错题</p>
                <div class="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    class="btn btn-primary"
                    onclick={() => handleModeSwitch('practice')}
                  >
                    去刷题
                  </button>
                  <button type="button" class="btn" onclick={() => quizStore.resetFilter()}>
                    重置筛选
                  </button>
                </div>
              {:else}
                <p class="mb-4 text-sm">当前筛选下暂无题目</p>
                <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>
                  重置筛选
                </button>
              {/if}
            </section>
          {:else}
            {@const q = quizStore.currentQuestion}
            {@const qType = normalizeQuestionType(q.type)}
            {@const mockItem = quizStore.currentMockItem}

            {#if quizStore.mode === 'mock' && mockItem}
              <div class="mock-section-banner">
                <span>{mockItem.sectionTitle}</span>
                <span>
                  第 {mockItem.indexInSection}/{mockItem.sectionCount} 题 · {mockItem.score} 分
                </span>
              </div>
            {/if}

            <div class="drill-subbar">
              <div class="drill-meta-left">
                <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
                {#if quizStore.mode === 'mock' && mockItem}
                  <span class="mock-score-pill">{mockItem.score} 分</span>
                {:else}
                  {#if q.examTag}
                    <span class="q-topic-tag">{q.examTag}</span>
                  {:else if q.topic}
                    <span class="q-topic-tag">{q.topic}</span>
                  {/if}
                  <span class="text-xs" style="color: var(--text-3);">
                    {STUDY_MODE_LABELS[quizStore.mode]} · {q.id}
                  </span>
                  {#if quizStore.currentIsMistake}
                    <span class="pill-badge">错题</span>
                  {/if}
                  {#if quizStore.currentIsMastered}
                    <span class="pill-badge-mastered">已掌握</span>
                  {/if}
                {/if}
              </div>
              <span class="drill-count">
                {quizStore.currentIndex + 1} / {quizStore.currentSet.length}
              </span>
            </div>

            <RichText text={q.stem} class="drill-stem" />

            <!-- 答题交互区：按题型分支 -->
            {#if qType === 'single' || qType === 'judge'}
              <div
                class="opt-list"
                class:tf-grid={qType === 'judge' && (q.options?.length ?? 0) === 2}
              >
                {#each q.options ?? [] as opt, optIdx (opt.key)}
                  {@const hintKey = optionShortcutHint(optIdx)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.key)}
                    class:is-readonly={quizStore.mode !== 'mock' && quizStore.hasAnswered}
                    onclick={() => handleOptionClick(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text">{opt.text}</span>
                    {#if hintKey && (quizStore.mode === 'mock' || !quizStore.hasAnswered)}
                      <kbd class="opt-kbd-hint" aria-hidden="true">{hintKey}</kbd>
                    {/if}
                  </button>
                {/each}
              </div>
            {:else if qType === 'multi'}
              <div class="opt-list is-multi">
                {#each q.options ?? [] as opt, optIdx (opt.key)}
                  {@const hintKey = optionShortcutHint(optIdx)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.key)}
                    class:is-readonly={quizStore.mode !== 'mock' && quizStore.hasAnswered}
                    onclick={() => handleOptionClick(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text">{opt.text}</span>
                    {#if hintKey && (quizStore.mode === 'mock' || !quizStore.hasAnswered)}
                      <kbd class="opt-kbd-hint" aria-hidden="true">{hintKey}</kbd>
                    {/if}
                  </button>
                {/each}
              </div>
              {#if quizStore.mode !== 'mock' && !quizStore.hasAnswered}
                <div class="mt-3 flex justify-end">
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={quizStore.selectedOptions.length === 0}
                    onclick={handleSubmitMulti}
                  >
                    提交多选 ({quizStore.selectedOptions.length})
                  </button>
                </div>
              {/if}
            {:else if qType === 'blank'}
              {@const blanks = getExpectedBlanks(q)}
              <div class="flex flex-col gap-3">
                {#each blanks as _, bIdx (bIdx)}
                  {@const isWrongBlank =
                    quizStore.mode !== 'mock' && quizStore.wrongBlankIndices.includes(bIdx)}
                  {@const isRightBlank =
                    quizStore.mode !== 'mock' &&
                    quizStore.hasAnswered &&
                    !quizStore.wrongBlankIndices.includes(bIdx)}
                  <div>
                    <label
                      for={`blank-input-${q.id}-${bIdx}`}
                      class="mb-1 block text-xs font-semibold"
                      style="color: var(--text-2);"
                    >
                      第 {bIdx + 1} 空
                    </label>
                    <input
                      id={`blank-input-${q.id}-${bIdx}`}
                      type="text"
                      class="blank-input"
                      class:is-wrong={isWrongBlank}
                      class:is-correct={isRightBlank}
                      value={quizStore.blankInputs[bIdx] ?? ''}
                      placeholder={`输入第 ${bIdx + 1} 空`}
                      oninput={(e) => quizStore.setBlankInput(bIdx, e.currentTarget.value)}
                      onkeydown={handleBlankKeydown}
                    />
                  </div>
                {/each}

                {#if quizStore.mode !== 'mock'}
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      class="btn btn-primary"
                      title={`核对填空 (${formatShortcutKey(shortcuts.submitOrNext)})`}
                      onclick={handleSubmitBlank}
                    >
                      核对填空
                    </button>
                  </div>

                  {#if quizStore.isNextLocked}
                    <div class="blank-lock-banner" role="alert">
                      第 {quizStore.wrongBlankIndices.map((i) => i + 1).join('、')} 空有误，请全部订正后再继续
                    </div>
                  {:else if quizStore.hasAnswered && quizStore.lastSubmissionCorrect === true && quizStore.blankFailedOnce}
                    <div class="blank-pass-banner" role="status">
                      订正通过，已解锁下一题
                    </div>
                  {/if}
                {/if}
              </div>
            {:else}
              <div>
                <textarea
                  class="essay-input"
                  aria-label="作答要点草稿"
                  value={quizStore.shortDraft}
                  placeholder={quizStore.mode === 'mock'
                    ? '在此记录答题要点（交卷后对照参考答案自评）…'
                    : '在此默写要点…'}
                  oninput={(e) => quizStore.setShortDraft(e.currentTarget.value)}
                ></textarea>
              </div>
            {/if}

            {#if quizStore.mode !== 'mock'}
              <AnswerBox
                question={q}
                mode={quizStore.mode}
                visible={quizStore.isAnswerVisible}
                hasAnswered={quizStore.hasAnswered}
                lastSubmissionCorrect={quizStore.lastSubmissionCorrect}
              />

              {#if summary.completed}
                <div class="set-complete-strip" role="status">
                  <span>
                    本组已完成 · 答对 <strong>{summary.correct}</strong> / {summary.total}
                  </span>
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onclick={() => {
                        quizStore.clearSetDrafts();
                        showToast('已清空本组临时草稿');
                      }}
                    >
                      清空草稿
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      onclick={() => {
                        const res = quizStore.nextSet();
                        if (res.notice) showToast(res.notice, 2600);
                      }}
                    >
                      再来一组 →
                    </button>
                  </div>
                </div>
              {:else if quizStore.currentIndex === quizStore.currentSet.length - 1 && !quizStore.isNextLocked}
                <div class="set-complete-strip">
                  <span>本组最后一题（本轮余 {quizStore.remainingInCycleCount} 题）</span>
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    onclick={() => {
                      const res = quizStore.nextSet();
                      if (res.notice) showToast(res.notice, 2600);
                    }}
                  >
                    再来一组 →
                  </button>
                </div>
              {/if}
            {/if}
          {/if}
        </div>
      </div>

      <!-- 桌面与移动端共用的底部触控操作栏 -->
      <footer class="drill-bottombar" aria-label={quizStore.mode === 'mock' ? '模拟卷操作栏' : '刷题操作栏'}>
        <div class="drill-bottombar-inner">
          <div class="drill-group">
            <button
              type="button"
              class="btn"
              title={`上一题 (${formatShortcutKey(shortcuts.prev)})`}
              disabled={!quizStore.canGoPrev}
              onclick={handlePrevAction}
            >
              上一题
            </button>
            {#if quizStore.mode === 'mock'}
              <button
                type="button"
                class="btn"
                onclick={handleRedrawMock}
              >
                生成新卷
              </button>
            {:else}
              <button
                type="button"
                class="btn"
                class:btn-accent={quizStore.isAnswerVisible}
                aria-pressed={quizStore.isAnswerVisible}
                title={`看答案 (${formatShortcutKey(shortcuts.toggleAnswer)})`}
                disabled={!quizStore.currentQuestion}
                onclick={() => quizStore.toggleAnswerVisibility()}
              >
                {quizStore.isAnswerVisible ? '隐藏答案' : '看答案'}
              </button>
            {/if}
          </div>

          <div class="drill-group">
            {#if quizStore.mode !== 'mock'}
              <button
                type="button"
                class="btn"
                class:btn-active-mistake={quizStore.currentIsMistake}
                aria-pressed={quizStore.currentIsMistake}
                title={`错题 (${formatShortcutKey(shortcuts.toggleMistake)})`}
                disabled={!quizStore.currentQuestion}
                onclick={() => handleToggleMistake()}
              >
                错题
              </button>
              <button
                type="button"
                class="btn"
                class:btn-active-mastered={quizStore.currentIsMastered}
                aria-pressed={quizStore.currentIsMastered}
                title={`掌握 (${formatShortcutKey(shortcuts.toggleMastered)})`}
                disabled={!quizStore.currentQuestion}
                onclick={() => handleToggleMastered()}
              >
                掌握
              </button>
            {/if}

            <button
              type="button"
              class="btn btn-primary"
              style="min-inline-size: 96px;"
              disabled={!quizStore.currentQuestion || quizStore.isNextLocked}
              onclick={handleNextAction}
            >
              {#if quizStore.mode === 'mock'}
                {quizStore.canGoNext ? '下一题 →' : '交卷估分'}
              {:else if quizStore.isNextLocked}
                先订正填空
              {:else if quizStore.canGoNext}
                下一题 →
              {:else}
                再来一组 →
              {/if}
            </button>
          </div>
        </div>
      </footer>
    {/if}
  {/if}
</main>

<SearchModal
  open={searchOpen}
  bank={quizStore.bank}
  onClose={() => (searchOpen = false)}
  onSelectQuestion={(qid) => void jumpToQuestionFromSearch(qid)}
/>

<KeyboardHelpModal
  open={kbdOpen}
  onClose={() => (kbdOpen = false)}
  onCustomize={() => onOpenSettings('shortcuts')}
/>
