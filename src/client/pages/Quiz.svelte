<script lang="ts">
  import { isFenluAnswerCorrect } from '../../shared/fenlu';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import { tick, type Snippet } from 'svelte';
  import type { FilterQuestionType, Question, StudyMode } from '../../shared/types';
  import AiPanel from '../components/AiPanel.svelte';
  import AiMathText from '../components/AiMathText.svelte';
  import AnswerBox from '../components/AnswerBox.svelte';
  import AnswerSheetPopover from '../components/AnswerSheetPopover.svelte';
  import CheckpointPanel from '../components/CheckpointPanel.svelte';
  import AppleSwitch from '../components/AppleSwitch.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import MockReviewView from '../components/MockReviewView.svelte';
  import QuestionStem from '../components/QuestionStem.svelte';
  import StudyLabelButton from '../components/StudyLabelButton.svelte';
  import StudyLabelsDialog from '../components/StudyLabelsDialog.svelte';
  import SearchModal from '../components/SearchModal.svelte';
  import type { SettingsSection } from '../components/SettingsModal.svelte';
  import { capCountToBank, QUESTION_TYPE_FULL_LABELS, QUESTION_TYPE_LABELS } from '../lib/banks';
  import RecitePanel from '../components/RecitePanel.svelte';
  import { isEinkActive, isMotionSuppressed } from '../lib/eink';
  import {
    getModKeyLabel,
    maybeShowExportDiscoveryToast,
    shouldIgnoreCustomContextMenu,
    type ExportContextMenuRequest,
    type ExportOpenOverrides,
  } from '../lib/export/discoverability';
  import {
    closePopoverAnimated,
    hasNativePopover,
    refreshSegmentedControls,
    runScopedDirectionalTransition,
    showToast,
  } from '../lib/modern-ui';
  import {
    formatOptionShortcutRange,
    formatShortcutKey,
    markMarkKeyGuardSeen,
    normalizeKeyEvent,
    resolveOptionByShortcut,
    shouldGuardMarkKey,
  } from '../lib/shortcuts';
  import {
    getExpectedBlanks,
    isSubjectiveType,
    normalizeQuestionType,
    quizStore,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import { studyLabelStore } from '../stores/study-labels.svelte';

  interface Props {
    loading: boolean;
    loadError: string | null;
    backLabel?: string;
    onBackHome: () => void;
    onRetryLoad: () => void;
    onOpenSettings: (section?: SettingsSection) => void;
    onModeSync?: (mode: StudyMode) => void;
    onOpenExport?: (overrides?: ExportOpenOverrides) => void;
    onOpenContextMenu?: (req: ExportContextMenuRequest) => void;
    externalJump?: { qid: string; seq: number } | null;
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
    onOpenExport,
    onOpenContextMenu,
    externalJump = null,
    resumeBanner,
  }: Props = $props();

  const modKey = getModKeyLabel();

  let labelTarget = $state<{ bankId: string; qid: string; focusSearch: boolean } | null>(null);
  function openLabels(qid: string, focusSearch = false) {
    if (studyLabelStore.owner === null) return;
    cancelAutoNext();
    labelTarget = { bankId: quizStore.getOwnerBankId(qid), qid, focusSearch };
  }

  let searchOpen = $state(false);
  let flashQid = $state<string | null>(null);
  let lastExternalJumpSeq = 0;
  let stageEl = $state<HTMLElement | null>(null);
  let drillInnerEl = $state<HTMLElement | null>(null);
  let modeSwitchEl = $state<HTMLElement | null>(null);

  // Selected-text floating "问 AI" button & active excerpt routed to the unified AiPanel drawer.
  const AI_DRAWER_STORAGE_KEY = 'eh_ai_drawer_open';

  function readAiDrawerOpen(): boolean {
    try {
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(AI_DRAWER_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeAiDrawerOpen(next: boolean): void {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(AI_DRAWER_STORAGE_KEY, next ? '1' : '0');
      }
    } catch {
      // Ignore storage quota or private-mode access errors.
    }
  }

  let aiDrawerOpen = $state(readAiDrawerOpen());
  let reciteAiQid = $state<string | null>(null);
  let topbarHeight = $state(56);
  let bottomBarEl = $state<HTMLElement | null>(null);
  let bottomBarHeight = $state(61);
  let aiSelection = $state<{ qid: string; text: string; seq: number } | null>(null);
  let aiSelectionSeq = 0;
  let aiExplainReq = $state<{ qid: string; seq: number } | null>(null);
  let aiExplainSeq = 0;
  let selectionPill = $state<{
    qid: string;
    text: string;
    x: number;
    y: number;
    below: boolean;
  } | null>(null);

  // Native top-layer popover refs + open flags so heavy popover subtrees (e.g. 406 sheet buttons)
  // mount lazily on open instead of blocking mode switches.
  let filterPopoverEl = $state<HTMLElement | null>(null);
  let sheetPopoverEl = $state<HTMLElement | null>(null);
  let morePopoverEl = $state<HTMLElement | null>(null);
  let filterPopoverOpen = $state(false);
  let sheetPopoverOpen = $state(false);
  let morePopoverOpen = $state(false);
  let fallbackOpenPanel = $state<'filter' | 'sheet' | 'more' | null>(null);

  // Delay showing the loading skeleton by 200ms so fast memory/IndexedDB hits never flash.
  const SKELETON_DELAY_MS = 200;
  let showLoadingSkeleton = $state(false);
  $effect(() => {
    if (!loading) {
      showLoadingSkeleton = false;
      return;
    }
    const timer = setTimeout(() => {
      showLoadingSkeleton = true;
    }, SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  });

  // Brief confirmation pause after a correct objective answer in drill modes so the green
  // state registers before advancing; shorter in reduced-motion / e-ink for an instant hard cut.
  const AUTO_NEXT_DELAY_MS = 400;
  const AUTO_NEXT_REDUCED_DELAY_MS = 240;
  let autoNextTimer: ReturnType<typeof setTimeout> | null = null;
  let autoNextPending = $state(false);

  let morePanelVisible = $derived(
    morePopoverOpen || (!hasNativePopover && fallbackOpenPanel === 'more')
  );
  // Suppress transient AnswerBox mount during the brief auto-next beat to avoid layout flash;
  // canceling auto-next or returning via "上一题" reveals the saved answer immediately.
  let autoAnswer = $derived(quizStore.assistedPractice && syncStore.adminAutoAnswer);
  let highlight = $derived(quizStore.assistedPractice && syncStore.adminHighlight);
  let answerDisplayVisible = $derived(
    quizStore.isAnswerVisible && !autoNextPending && !(autoAnswer && quizStore.canGoNext)
  );

  let recitePanel = $state<ReturnType<typeof RecitePanel>>();

  // Measure bottom bar height only while the AI drawer is open (avoids ResizeObserver churn on
  // every 刷题 <-> 背题 mode switch when the drawer is closed).
  $effect(() => {
    if (!aiDrawerOpen || quizStore.mode === 'recite' || !bottomBarEl) return;
    const el = bottomBarEl;
    const measure = () => {
      if (el.offsetHeight > 0) bottomBarHeight = el.offsetHeight;
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  });

  const MODE_TABS: Array<{ id: StudyMode; label: string }> = [
    { id: 'practice', label: '刷题' },
    { id: 'recite', label: '背题' },
    { id: 'wrong', label: '错题' },
    { id: 'undone', label: '未做' },
  ];

  let shortcuts = $derived(syncStore.shortcuts);

  $effect(() => {
    const _mode = quizStore.mode;
    if (_mode !== 'mock' && modeSwitchEl) {
      queueMicrotask(() => refreshSegmentedControls(modeSwitchEl ?? undefined));
    }
    void _mode;
  });

  // Scroll drill/mock stage (and window on desktop) back to top on question switch, and clear stale timers / mobile tray.
  $effect(() => {
    const _bankId = quizStore.bank?.id;
    const _mode = quizStore.mode;
    const _qid = quizStore.currentQuestion?.id;
    cancelAutoNext();
    hidePopover(morePopoverEl);
    selectionPill = null;
    if (_mode !== 'recite') {
      aiSelection = null;
      if (stageEl && stageEl.scrollTop > 0) {
        stageEl.scrollTop = 0;
      }
      if (typeof window !== 'undefined' && window.scrollY > 0) {
        window.scrollTo({ top: 0 });
      }
    }
    void _bankId;
    void _qid;
    return () => {
      cancelAutoNext();
    };
  });

  // Clear recite-mode AI selection excerpt & explain trigger when switching bank or mode.
  $effect(() => {
    const _bankId = quizStore.bank?.id;
    const _mode = quizStore.mode;
    void _bankId;
    void _mode;
    aiSelection = null;
    aiExplainReq = null;
    selectionPill = null;
  });

  // Listen to selectionchange inside question content containers (stem + options + analysis)
  // to show a lightweight floating "问 AI" pill; disabled during mock mode.
  $effect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (!quizStore.bank || quizStore.mode === 'mock') {
      selectionPill = null;
      return;
    }

    let rafId: number | null = null;

    const findContentBox = (node: Node | null): HTMLElement | null => {
      const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
      if (!el) return null;
      if (el.closest('input, textarea, select, [contenteditable="true"], .ai-panel, .ai-drawer')) {
        return null;
      }
      return el.closest<HTMLElement>('.quiz-question-content');
    };

    const syncSelectionPill = () => {
      rafId = null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        selectionPill = null;
        return;
      }

      const text = sel.toString().trim();
      if (text.length < 2) {
        selectionPill = null;
        return;
      }

      const anchorBox = findContentBox(sel.anchorNode);
      const focusBox = findContentBox(sel.focusNode);
      if (!anchorBox || anchorBox !== focusBox) {
        selectionPill = null;
        return;
      }

      const qid = anchorBox.dataset.aiQid;
      if (!qid) {
        selectionPill = null;
        return;
      }

      const range = sel.getRangeAt(0);
      let rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        const firstRect = range.getClientRects()[0];
        if (!firstRect) {
          selectionPill = null;
          return;
        }
        rect = firstRect;
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (rect.bottom < 0 || rect.top > vh) {
        selectionPill = null;
        return;
      }

      const edgePad = 56;
      const x = Math.min(Math.max(rect.left + rect.width / 2, edgePad), Math.max(edgePad, vw - edgePad));
      const below = rect.top < 76;
      const rawY = below ? rect.bottom + 10 : rect.top - 10;
      const y = Math.min(Math.max(rawY, 64), Math.max(64, vh - 56));

      selectionPill = {
        qid,
        text: text.slice(0, 2000),
        x,
        y,
        below,
      };
    };

    const onSelectionChange = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(syncSelectionPill);
    };

    const hidePill = () => {
      if (selectionPill) selectionPill = null;
    };

    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('scroll', hidePill, { passive: true, capture: true });
    window.addEventListener('resize', hidePill, { passive: true });

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('scroll', hidePill, true);
      window.removeEventListener('resize', hidePill);
    };
  });

  function handleRequireLogin() {
    showToast('请先登录账号以使用 AI 功能');
    onOpenSettings('account');
  }

  function setAiDrawerOpen(next: boolean) {
    if (next) {
      cancelAutoNext();
      hidePopover(filterPopoverEl);
      hidePopover(sheetPopoverEl);
      hidePopover(morePopoverEl);
    }
    aiDrawerOpen = next;
    writeAiDrawerOpen(next);
  }

  export function visibleQuestionId(): string | null {
    if (quizStore.mode === 'recite') return recitePanel?.visibleQuestionId() ?? quizStore.currentQuestion?.id ?? null;
    if (quizStore.mode !== 'mock' || !quizStore.mockSubmitted) return quizStore.currentQuestion?.id ?? null;
    const cards = document.querySelectorAll<HTMLElement>('.q-item[id^="mock-q-"]');
    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      if (rect.top >= window.innerHeight) break;
      if (rect.bottom > (topbarHeight || 56) + 24) return card.id.slice('mock-q-'.length);
    }
    return null;
  }

  function handleToggleAiDrawer() {
    if (!aiDrawerOpen && quizStore.mode === 'recite') {
      reciteAiQid = visibleQuestionId();
    }
    setAiDrawerOpen(!aiDrawerOpen);
  }

  function handleOpenAiForQuestion(qid?: string) {
    if (quizStore.mode === 'recite') {
      reciteAiQid = qid ?? visibleQuestionId();
    }
    setAiDrawerOpen(true);
  }

  function handleOpenAiExplain(qid?: string) {
    const targetQid = qid ?? visibleQuestionId();
    if (!targetQid) return;
    if (quizStore.mode === 'recite') {
      reciteAiQid = targetQid;
    }
    aiExplainSeq += 1;
    aiExplainReq = { qid: targetQid, seq: aiExplainSeq };
    setAiDrawerOpen(true);
  }

  function handleSelectionAskClick() {
    const pill = selectionPill;
    if (!pill) return;
    if (quizStore.mode === 'recite') {
      reciteAiQid = pill.qid;
    }
    aiSelectionSeq += 1;
    aiSelection = { qid: pill.qid, text: pill.text, seq: aiSelectionSeq };
    selectionPill = null;
    setAiDrawerOpen(true);
    if (typeof window !== 'undefined') {
      window.getSelection()?.removeAllRanges();
    }
  }

  $effect(() => {
    if (!syncStore.autoNextOnCorrect) {
      cancelAutoNext();
    }
  });

  // Dismiss the mobile-only overflow tray cleanly if viewport widens to desktop layout.
  $effect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 601px)');
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) hidePopover(morePopoverEl);
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  });

  // Fallback click-outside & Esc dismiss when native Popover API is missing.
  $effect(() => {
    if (hasNativePopover || fallbackOpenPanel === null) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        filterPopoverEl?.contains(target) ||
        sheetPopoverEl?.contains(target) ||
        morePopoverEl?.contains(target)
      ) {
        return;
      }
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

  function cancelAutoNext() {
    if (autoNextTimer !== null) {
      clearTimeout(autoNextTimer);
      autoNextTimer = null;
    }
    autoNextPending = false;
  }

  function isAnyOverlayOpen(): boolean {
    if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) {
      return true;
    }
    if (hasNativePopover) {
      return Boolean(
        filterPopoverEl?.matches(':popover-open') ||
          sheetPopoverEl?.matches(':popover-open') ||
          morePopoverEl?.matches(':popover-open')
      );
    }
    return fallbackOpenPanel !== null;
  }

  // 每次只安排一次选答或翻页。切题、换组、撤权都销毁旧定时器，最后一题不自动换组。
  $effect(() => {
    if (!autoAnswer || loading || loadError) return;
    const question = quizStore.currentQuestion;
    const advance = quizStore.hasAnswered && !quizStore.isNextLocked;
    if (!question || (advance && !quizStore.canGoNext)) return;
    const step = () => {
      if (!autoAnswer || quizStore.currentQuestion !== question) return;
      if (document.hidden || isAnyOverlayOpen() || swipeTrack || swipeAnimating) {
        timer = setTimeout(step, 250);
        return;
      }
      if (advance) quizStore.nextQuestion();
      else if (!quizStore.autoAnswerCurrent() && !quizStore.nextQuestion()) {
        showToast('本题缺少有效答案');
      }
    };
    let timer = setTimeout(step, advance ? 160 : 100);
    return () => clearTimeout(timer);
  });

  async function advanceQuestionAnimated(direction: 'forward' | 'backward') {
    cancelAutoNext();
    hidePopover(morePopoverEl);
    await runScopedDirectionalTransition(drillInnerEl, direction, async () => {
      if (direction === 'forward') {
        quizStore.nextQuestion();
      } else {
        quizStore.prevQuestion();
      }
      await tick();
    });
  }

  /**
   * Schedules automatic forward advance for drill-mode objective questions
   * answered correctly on a non-final, non-completed item.
   */
  function scheduleAutoNext(expectedQid: string) {
    cancelAutoNext();
    if (!quizStore.isDrillMode || autoAnswer) return;
    if (!syncStore.autoNextOnCorrect) return;
    if (!quizStore.canGoNext) return;
    if (quizStore.setProgressSummary.completed) return;

    const expectedMode = quizStore.mode;
    const expectedBankId = quizStore.bank?.id ?? null;
    const expectedIndex = quizStore.currentIndex;
    const delay =
      isMotionSuppressed() || isEinkActive() ? AUTO_NEXT_REDUCED_DELAY_MS : AUTO_NEXT_DELAY_MS;

    autoNextPending = true;
    autoNextTimer = setTimeout(() => {
      autoNextTimer = null;
      autoNextPending = false;

      if (quizStore.mode !== expectedMode || autoAnswer) return;
      if (!syncStore.autoNextOnCorrect) return;
      if (quizStore.bank?.id !== expectedBankId) return;
      if (quizStore.currentQuestion?.id !== expectedQid) return;
      if (quizStore.currentIndex !== expectedIndex) return;
      if (quizStore.isNextLocked || !quizStore.canGoNext) return;
      if (quizStore.setProgressSummary.completed) return;
      if (isAnyOverlayOpen()) return;

      void advanceQuestionAnimated('forward');
    }, delay);
  }

  function hidePopover(el: HTMLElement | null) {
    if (hasNativePopover && el) {
      void closePopoverAnimated(el);
    }
    fallbackOpenPanel = null;
  }

  function handleFallbackToggle(panel: 'filter' | 'sheet' | 'more') {
    cancelAutoNext();
    if (hasNativePopover) return;
    fallbackOpenPanel = fallbackOpenPanel === panel ? null : panel;
  }

  function handlePopoverToggle(panel: 'filter' | 'sheet' | 'more', e: ToggleEvent) {
    const isOpen = e.newState === 'open';
    if (isOpen) {
      cancelAutoNext();
      (e.currentTarget as HTMLElement | null)?.removeAttribute('data-closing');
    }
    if (panel === 'filter') filterPopoverOpen = isOpen;
    else if (panel === 'sheet') sheetPopoverOpen = isOpen;
    else morePopoverOpen = isOpen;
  }

  function notifyGradeOutcome(res?: {
    autoMastered?: boolean;
    notifyAutoClearedMistake?: boolean;
  } | null) {
    if (!res) return;
    const n = quizStore.masteryThreshold;
    if (res.notifyAutoClearedMistake) {
      showToast(`已连对 ${n} 次，自动移出错题并加入已掌握，可在设置中调整`, 3200);
      return;
    }
    if (res.autoMastered) {
      showToast(n > 1 ? `连对 ${n} 次，已自动掌握` : '已自动掌握');
    }
  }

  function handleModeSwitch(nextMode: StudyMode) {
    if (nextMode === quizStore.mode && quizStore.currentSetIds.length > 0) return;
    cancelAutoNext();
    hidePopover(filterPopoverEl);
    hidePopover(sheetPopoverEl);
    hidePopover(morePopoverEl);
    if (!quizStore.assistedPractice && quizStore.isNextLocked && nextMode !== quizStore.mode) {
      showToast('已记入错题并切换模式');
    }
    quizStore.setMode(nextMode);
    onModeSync?.(quizStore.mode);
  }

  function handleModeKeydown(e: KeyboardEvent, currentIdx: number) {
    if (e.repeat) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % MODE_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + MODE_TABS.length) % MODE_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = MODE_TABS.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      handleModeSwitch(MODE_TABS[nextIdx].id);
      const btns = modeSwitchEl?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      btns?.[nextIdx]?.focus();
    }
  }

  function scrollAndFlashElement(elementId: string, qid: string) {
    flashQid = qid;
    // 交卷复盘可能尚未完成布局，在目标挂载后修正跳转位置。
    let frames = 0;
    const attempt = () => {
      const target = document.getElementById(elementId);
      if (target && typeof window !== 'undefined') {
        const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - 72);
        window.scrollTo({ top, behavior: isMotionSuppressed() ? 'auto' : 'smooth' });
        setTimeout(() => {
          const settled = document.getElementById(elementId);
          if (settled) {
            const drift = settled.getBoundingClientRect().top - 72;
            if (Math.abs(drift) > 80) {
              window.scrollTo({
                top: Math.max(0, settled.getBoundingClientRect().top + window.scrollY - 72),
                behavior: 'auto',
              });
            }
          }
        }, 380);
        return;
      }
      if (++frames < 20) requestAnimationFrame(attempt);
    };
    requestAnimationFrame(attempt);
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

    if (!quizStore.goToQuestion(qid) && quizStore.mode === 'undone') {
      showToast('这道题不在当前未做题范围内');
      return;
    }
    if (quizStore.mode === 'recite') {
      await tick();
      recitePanel?.jumpTo(qid);
    }
  }

  function handleSheetJump(qid: string) {
    if (quizStore.mode === 'recite') {
      recitePanel?.jumpTo(qid);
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
      if (created.persisted) showToast(`已生成「${created.title}」并保存到科目书架`);
    } else {
      showToast('当前题池不足，无法按蓝图抽题，请返回书架调整模拟卷来源', 3200);
    }
  }

  // 响应全局命令面板（Cmd/Ctrl+K）选中的题目跳转请求
  $effect(() => {
    const req = externalJump;
    if (!req || req.seq === lastExternalJumpSeq) return;
    lastExternalJumpSeq = req.seq;
    void jumpToQuestionFromSearch(req.qid);
  });

  // 高意图可发现性：进入错题本且当前题库错题数 ≥ 5 时，展示一次性轻量快捷键提示
  $effect(() => {
    const bank = quizStore.bank;
    if (!bank || quizStore.mode !== 'wrong') return;
    if (syncStore.getExamStats(bank.id).mistakes >= 5) {
      maybeShowExportDiscoveryToast('mistakes-threshold', 900);
    }
  });

  function checkMistakeThresholdTip() {
    const bank = quizStore.bank;
    if (!bank || quizStore.assistedPractice) return;
    if (syncStore.getExamStats(bank.id).mistakes >= 5) {
      maybeShowExportDiscoveryToast('mistakes-threshold', 2200);
    }
  }

  function handleQuizContextMenu(e: MouseEvent) {
    if (!onOpenContextMenu || !quizStore.bank || shouldIgnoreCustomContextMenu(e)) return;
    const target = e.target as HTMLElement | null;
    if (
      !target ||
      target.closest('button, .topbar, .drill-bottombar, .ai-drawer, .ai-edge-tab, .eh-popover-panel')
    ) {
      return;
    }
    e.preventDefault();
    const bank = quizStore.bank;
    const mistakes = capCountToBank(syncStore.getExamStats(bank.id).mistakes, bank.questions.length);
    if (quizStore.mode === 'mock') {
      onOpenContextMenu({
        x: e.clientX,
        y: e.clientY,
        label: quizStore.activeMockPaperTitle || '当前模拟卷',
        overrides: {
          initialBankId: bank.id,
          initialScope: 'mock-paper',
          initialMockPaperId: quizStore.activeMockPaperId,
        },
        mistakeCount: mistakes,
      });
      return;
    }
    if (quizStore.mode === 'wrong') {
      onOpenContextMenu({
        x: e.clientX,
        y: e.clientY,
        label: `${bank.title} · 错题本`,
        overrides: {
          initialBankId: bank.id,
          initialScope: 'mistakes',
        },
        mistakeCount: mistakes,
      });
      return;
    }
    onOpenContextMenu({
      x: e.clientX,
      y: e.clientY,
      label: bank.title,
      overrides: {
        initialBankId: bank.id,
      },
      mistakeCount: mistakes,
    });
  }

  function handleSubmitMock() {
    const res = quizStore.submitMockExam();
    if (res.saveError) {
      showToast(res.saveError, 4200);
      return;
    }
    if (res.notifyAutoClearedMistake) {
      const n = quizStore.masteryThreshold;
      showToast(`已交卷 · 连对 ${n} 次自动移出错题并加入已掌握，可在设置中调整`, 3400);
    } else {
      showToast(
        `已交卷 · 客观题 ${res.summary.objectiveScore}/${res.summary.objectiveMax} 分${res.summary.totalSubjectiveCount ? '，请对主观题自评' : ''}`,
        2800
      );
    }
    maybeShowExportDiscoveryToast('mock-submit', 3400);
  }

  type OptionFeedbackStatus = 'correct' | 'wrong' | 'missed' | null;

  function optionStatus(question: Question, optKey: string): OptionFeedbackStatus {
    const revealColors =
      quizStore.mode !== 'mock' && (quizStore.hasAnswered || quizStore.isAnswerVisible);
    if (!revealColors) return null;

    const qType = normalizeQuestionType(question.type);
    const normKey = normalizeOptionKey(optKey);
    const isCorrectOpt = correctOptionKeys(question).includes(normKey);
    const selectedKeys = quizStore.selectedOptions.map(normalizeOptionKey);
    const isSelected = selectedKeys.includes(normKey);

    if (qType === 'multi') {
      // When peeking the answer before selecting anything, mark correct options green
      // rather than labeling every answer "漏选" before an attempt was submitted.
      if (!quizStore.hasAnswered && selectedKeys.length === 0) {
        return isCorrectOpt ? 'correct' : null;
      }
      if (isCorrectOpt && isSelected) return 'correct';
      if (isCorrectOpt && !isSelected) return 'missed';
      if (!isCorrectOpt && isSelected) return 'wrong';
      return null;
    }

    if (isCorrectOpt) return 'correct';
    if (isSelected && !isCorrectOpt) return 'wrong';
    return null;
  }

  function optionCssClass(question: Question, optKey: string): string {
    const normKey = normalizeOptionKey(optKey);
    const isCorrectOpt = correctOptionKeys(question).includes(normKey);
    const isSelected = quizStore.selectedOptions.some((k) => normalizeOptionKey(k) === normKey);
    const revealColors =
      quizStore.mode !== 'mock' && (quizStore.hasAnswered || quizStore.isAnswerVisible);
    if (!revealColors) {
      if (highlight && isCorrectOpt) return isSelected ? 'opt-item opt-hint selected' : 'opt-item opt-hint';
      return isSelected ? 'opt-item selected' : 'opt-item';
    }

    const status = optionStatus(question, optKey);
    if (status === 'correct') return 'opt-item opt-correct';
    if (status === 'missed') return 'opt-item opt-missed';
    if (status === 'wrong') return 'opt-item opt-wrong';
    return 'opt-item opt-dim';
  }

  function optionStatusLabel(status: OptionFeedbackStatus): string {
    if (status === 'correct') return '✓ 正确';
    if (status === 'wrong') return '× 错选';
    if (status === 'missed') return '漏选';
    return '';
  }

  function handleOptionClick(optKey: string, e?: MouseEvent) {
    if (e?.shiftKey && syncStore.isAdmin) return;
    const q = quizStore.currentQuestion;
    if (!q) return;
    const wasAnswered = quizStore.hasAnswered;
    const wasAnswerVisible = quizStore.isAnswerVisible;
    const res = quizStore.selectOption(optKey);
    notifyGradeOutcome(res);
    if (res && !res.ok) checkMistakeThresholdTip();
    if (!wasAnswered && !wasAnswerVisible && res?.ok) {
      scheduleAutoNext(q.id);
    }
  }

  function handleSubmitMulti() {
    const q = quizStore.currentQuestion;
    if (!q) return;
    const wasAnswered = quizStore.hasAnswered;
    const wasAnswerVisible = quizStore.isAnswerVisible;
    const res = quizStore.submitMultiAnswer();
    notifyGradeOutcome(res);
    if (!res.ok) checkMistakeThresholdTip();
    if (!wasAnswered && !wasAnswerVisible && res.ok) {
      scheduleAutoNext(q.id);
    }
  }

  /**
   * Letter-choice blanks (连线 matching): when every expected blank is a single
   * letter A–D, offer tap-to-pick letter buttons instead of free-text inputs.
   * Candidate letters come from the stem's option list ("A. …" lines), falling
   * back to the letters used by the expected answers.
   */
  function getBlankLetterOptions(q: Question, blanks: string[]): string[] | null {
    if (blanks.length === 0) return null;
    if (!blanks.every((b) => /^[A-D]$/i.test(b.trim()))) return null;
    const fromStem = new Set<string>();
    for (const m of (q.stem ?? '').matchAll(/^\s*([A-D])[.、．]\s/gm)) {
      fromStem.add(m[1].toUpperCase());
    }
    const letters =
      fromStem.size >= 2
        ? Array.from(fromStem)
        : Array.from(new Set(blanks.map((b) => b.trim().toUpperCase())));
    return letters.sort();
  }

  function handleSubmitBlank() {
    const q = quizStore.currentQuestion;
    if (!q) return;
    // 预览时原位显示的是参考答案，不能误将屏幕上看不到的草稿提交判错。
    if (quizStore.currentFenluAnswers && answerDisplayVisible && !quizStore.hasAnswered) {
      quizStore.hideAnswer();
      return;
    }
    const wasCleanPass =
      quizStore.hasAnswered && !quizStore.isNextLocked && quizStore.lastSubmissionCorrect === true;
    const wasAnswerVisible = quizStore.isAnswerVisible;
    const res = quizStore.submitBlankAnswer();
    if (!res.ok) {
      showToast(quizStore.assistedPractice ? '请订正错误空位' : '存在错误空位，已记入错题并锁定下一题');
      checkMistakeThresholdTip();
    } else if (quizStore.blankFailedOnce) {
      showToast('订正通过，已解锁下一题');
    } else {
      notifyGradeOutcome(res);
      if (!wasCleanPass && !wasAnswerVisible) {
        scheduleAutoNext(q.id);
      }
    }
  }

  function handleNextAction() {
    cancelAutoNext();
    hidePopover(morePopoverEl);
    if (quizStore.mode === 'mock') {
      if (quizStore.canGoNext) {
        quizStore.nextQuestion();
      } else {
        handleSubmitMock();
      }
      return;
    }

    if (quizStore.isNextLocked) {
      showToast('请先订正全部错误空位后再继续');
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
    cancelAutoNext();
    hidePopover(morePopoverEl);
    quizStore.prevQuestion();
  }

  // Mobile swipe: left = next question, right = previous. Vertical page
  // scrolling stays native via `touch-action: pan-y` on .drill-stage, so the
  // browser only hands us horizontal drags; a horizontal-dominance check is
  // still kept for browsers that deliver diagonal moves. Swipe never crosses
  // set/paper boundaries (no accidental next-set or mock submit) — the
  // bottom-bar buttons keep those explicit actions.
  //
  // Motion design (why it feels continuous instead of sudden): the card
  // follows the finger near 1:1 with a soft rubber-band cap, easing into a
  // slight scale-down + fade + dynamic blur as drag progress grows. On
  // release past the threshold (or a fast flick) the SAME element keeps
  // travelling in the drag direction and blurs out, the question swaps at
  // peak blur/opacity-0, and the new question springs in from the opposite
  // side with the blur clearing — one unbroken trajectory, no reset-then-fade
  // cut. Transform/opacity do the heavy lifting; blur is capped at 6px and
  // only during the gesture so mid-range phones stay at 60fps. Reduced-motion
  // and e-ink skip all of it and swap instantly.
  type SwipeTrack = {
    id: number;
    x: number;
    y: number;
    t: number;
    active: boolean;
    lastX: number;
    lastT: number;
    velocity: number; // px/ms, signed, smoothed over recent moves
  };
  let swipeTrack: SwipeTrack | null = null;
  let suppressSwipeClickUntil = 0;
  let swipeAnimating = false;
  let swipeRaf = 0;
  let swipePendingDx: number | null = null;

  const swipeMotionOk = () => !isMotionSuppressed() && !isEinkActive();

  // Soft cap: near 1:1 for the first ~60px, then rubber-bands toward 128px
  // so a long drag still feels attached without leaving the stage.
  function swipeShift(dx: number): number {
    return 128 * Math.tanh(dx / 128);
  }

  function swipeFrame(dx: number): { transform: string; opacity: string; filter: string } {
    const progress = Math.min(Math.abs(dx) / 150, 1);
    const shift = swipeShift(dx);
    const scale = 1 - 0.022 * progress;
    return {
      transform: `translate3d(${shift.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`,
      opacity: (1 - 0.28 * progress).toFixed(3),
      filter: progress > 0.02 ? `blur(${(3.2 * progress).toFixed(2)}px)` : 'none',
    };
  }

  function clearSwipeStyles() {
    if (!drillInnerEl) return;
    drillInnerEl.style.transition = '';
    drillInnerEl.style.transform = '';
    drillInnerEl.style.opacity = '';
    drillInnerEl.style.filter = '';
    drillInnerEl.style.willChange = '';
  }

  function paintSwipeDrag() {
    swipeRaf = 0;
    if (swipePendingDx === null || !swipeMotionOk()) return;
    if (quizStore.mode === 'recite') {
      recitePanel?.dragCard(swipePendingDx);
      return;
    }
    if (!drillInnerEl) return;
    const frame = swipeFrame(swipePendingDx);
    drillInnerEl.style.transition = 'none';
    drillInnerEl.style.willChange = 'transform, opacity, filter';
    drillInnerEl.style.transform = frame.transform;
    drillInnerEl.style.opacity = frame.opacity;
    drillInnerEl.style.filter = frame.filter;
  }

  async function animateSwipeOutIn(direction: 'forward' | 'backward', dx: number, velocity: number) {
    const el = drillInnerEl;
    if (!el || !swipeMotionOk()) {
      if (direction === 'forward') quizStore.nextQuestion();
      else quizStore.prevQuestion();
      await tick();
      clearSwipeStyles();
      return;
    }
    swipeAnimating = true;
    try {
      const sign = direction === 'forward' ? -1 : 1; // drag direction
      const from = swipeFrame(dx);
      const exitX = sign * Math.max(110, Math.min(190, window.innerWidth * 0.42));
      // Faster flick = shorter exit, so the card keeps the finger's momentum.
      const exitMs = Math.max(150, Math.min(250, 250 - Math.abs(velocity) * 70));
      const out = el.animate(
        [
          { transform: from.transform, opacity: from.opacity, filter: from.filter },
          {
            transform: `translate3d(${exitX}px, 0, 0) scale(0.972)`,
            opacity: '0',
            filter: 'blur(6px)',
          },
        ],
        { duration: exitMs, easing: 'cubic-bezier(0.32, 0, 0.67, 0)', fill: 'forwards' }
      );
      await out.finished.catch(() => {});
      // Swap at peak blur / zero opacity: the cut itself is invisible.
      if (direction === 'forward') quizStore.nextQuestion();
      else quizStore.prevQuestion();
      await tick();
      out.cancel();
      // Spring in from the opposite side with a small overshoot settle;
      // blur clears as it lands, mirroring the exit.
      const enterX = -sign * Math.max(72, Math.min(130, window.innerWidth * 0.3));
      const into = el.animate(
        [
          {
            transform: `translate3d(${enterX}px, 0, 0) scale(0.982)`,
            opacity: '0',
            filter: 'blur(5px)',
            offset: 0,
          },
          {
            transform: `translate3d(${(-sign * 5).toFixed(1)}px, 0, 0) scale(1.002)`,
            opacity: '1',
            filter: 'blur(0.6px)',
            offset: 0.72,
          },
          { transform: 'translate3d(0, 0, 0) scale(1)', opacity: '1', filter: 'blur(0px)', offset: 1 },
        ],
        { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
      );
      await into.finished.catch(() => {});
      into.cancel();
    } finally {
      clearSwipeStyles();
      swipeAnimating = false;
    }
  }

  function snapSwipeBack(dx: number) {
    const el = drillInnerEl;
    if (!el || !swipeMotionOk() || Math.abs(dx) < 2) {
      clearSwipeStyles();
      return;
    }
    const from = swipeFrame(dx);
    const sign = dx < 0 ? -1 : 1;
    const anim = el.animate(
      [
        { transform: from.transform, opacity: from.opacity, filter: from.filter, offset: 0 },
        {
          transform: `translate3d(${(-sign * 4).toFixed(1)}px, 0, 0) scale(1.001)`,
          opacity: '1',
          filter: 'blur(0px)',
          offset: 0.7,
        },
        { transform: 'translate3d(0, 0, 0) scale(1)', opacity: '1', filter: 'blur(0px)', offset: 1 },
      ],
      { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
    );
    void anim.finished
      .catch(() => {})
      .then(() => {
        anim.cancel();
        clearSwipeStyles();
      });
  }

  function handleSwipePointerDown(e: PointerEvent) {
    if (e.pointerType !== 'touch' || !e.isPrimary || swipeTrack || swipeAnimating) return;
    // 新的一次真实触摸不属于上一次横滑合成的点击。
    suppressSwipeClickUntil = 0;
    if (aiDrawerOpen || isAnyOverlayOpen()) return;
    // Leave screen-edge gestures to the browser (back/forward navigation).
    if (e.clientX < 24 || e.clientX > window.innerWidth - 24) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // Inputs, editable text, and horizontally scrollable blocks (code,
    // tables, widgets) own their horizontal drags.
    if (target.closest('input, textarea, select, [contenteditable="true"], pre, table')) return;
    if (quizStore.mode === 'recite' && target.closest('button, .recite-toolbar, .eh-gs-widget, .eh-cfg-widget')) return;
    let node: HTMLElement | null = target;
    while (node && node !== stageEl) {
      if (node.scrollWidth > node.clientWidth + 4) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === 'auto' || overflowX === 'scroll') return;
      }
      node = node.parentElement;
    }
    // A live text selection means the user is selecting for 问 AI, not swiping.
    if ((window.getSelection()?.toString() ?? '').length > 0) return;
    const now = performance.now();
    swipeTrack = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      t: now,
      active: false,
      lastX: e.clientX,
      lastT: now,
      velocity: 0,
    };
  }

  function handleSwipePointerMove(e: PointerEvent) {
    if (!swipeTrack || e.pointerId !== swipeTrack.id) return;
    const dx = e.clientX - swipeTrack.x;
    const dy = e.clientY - swipeTrack.y;
    const now = performance.now();
    const dt = now - swipeTrack.lastT;
    if (dt > 0) {
      const instant = (e.clientX - swipeTrack.lastX) / dt;
      swipeTrack.velocity = swipeTrack.velocity * 0.65 + instant * 0.35;
      swipeTrack.lastX = e.clientX;
      swipeTrack.lastT = now;
    }
    if (!swipeTrack.active) {
      if (Math.abs(dx) < 10) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.5) {
        swipeTrack = null;
        return;
      }
      swipeTrack.active = true;
    }
    // Coalesce to one style write per frame; pointermove can fire faster.
    swipePendingDx = dx;
    if (!swipeRaf) swipeRaf = requestAnimationFrame(paintSwipeDrag);
  }

  function handleSwipePointerEnd(e: PointerEvent) {
    if (!swipeTrack || e.pointerId !== swipeTrack.id) return;
    const { x, y, t, active, velocity } = swipeTrack;
    swipeTrack = null;
    if (swipeRaf) cancelAnimationFrame(swipeRaf);
    swipeRaf = 0;
    swipePendingDx = null;
    if (!active) {
      clearSwipeStyles();
      return;
    }
    const dx = e.clientX - x;
    const dy = e.clientY - y;
    const elapsed = performance.now() - t;
    // Commit on distance, or on a short fast flick in the drag direction.
    const flick = Math.abs(dx) >= 26 && Math.abs(velocity) >= 0.42 && Math.sign(velocity) === Math.sign(dx);
    const commit =
      e.type !== 'pointercancel' &&
      elapsed <= 1200 &&
      Math.abs(dx) >= Math.abs(dy) * 1.4 &&
      (Math.abs(dx) >= 52 || flick);
    if (quizStore.mode === 'recite') {
      // 横拖结束时浏览器可能再合成一次点击，避免新卡被意外翻面。
      suppressSwipeClickUntil = performance.now() + 320;
      recitePanel?.dragCard(0);
      if (commit) recitePanel?.move(dx < 0 ? 1 : -1);
      return;
    }
    if (!commit) {
      snapSwipeBack(dx);
      return;
    }
    // The release would otherwise click whatever option sits under the finger.
    suppressSwipeClickUntil = performance.now() + 450;
    if (dx < 0) {
      if (quizStore.isNextLocked) {
        showToast('请先订正全部错误空位后再继续');
        snapSwipeBack(dx);
      } else if (quizStore.canGoNext) {
        cancelAutoNext();
        void animateSwipeOutIn('forward', dx, velocity);
      } else {
        snapSwipeBack(dx);
      }
    } else if (quizStore.canGoPrev) {
      cancelAutoNext();
      void animateSwipeOutIn('backward', dx, velocity);
    } else {
      snapSwipeBack(dx);
    }
  }

  function handleSwipeClickCapture(e: MouseEvent) {
    if (performance.now() < suppressSwipeClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function handleToggleAnswer() {
    if (autoNextPending) {
      // Interrupting auto-next via "看答案" keeps the user on the current card with the answer open.
      cancelAutoNext();
      return;
    }
    quizStore.toggleAnswerVisibility();
  }

  function handleToggleMistake(qid?: string) {
    if (quizStore.assistedPractice) return;
    if (!qid || qid === quizStore.currentQuestion?.id) {
      cancelAutoNext();
    }
    const next = quizStore.toggleMistake(qid);
    showToast(next ? '已加入错题' : '已移出错题');
    if (next) checkMistakeThresholdTip();
  }

  function handleToggleMastered(qid?: string) {
    if (quizStore.assistedPractice) return;
    if (!qid || qid === quizStore.currentQuestion?.id) {
      cancelAutoNext();
    }
    const next = quizStore.toggleMastered(qid);
    showToast(next ? '已标为掌握' : '已取消掌握');
  }

  // Long binary/decimal blank answers are shown grouped in 4s (1111 1110)
  // so digit count is easy to verify. Only pure digit strings longer than 4
  // are reformatted; anything with letters/Chinese/symbols is left untouched.
  // Grading strips whitespace, so the grouped display never affects scoring.
  function formatGroupedDigits(raw: string): string | null {
    const digits = raw.replace(/[\s,_]/g, '');
    if (!/^\d+$/.test(digits) || digits.length <= 4) return null;
    return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
  }

  function handleBlankInput(bIdx: number, e: Event & { currentTarget: HTMLInputElement }) {
    const el = e.currentTarget;
    const formatted = formatGroupedDigits(el.value);
    if (formatted === null || formatted === el.value) {
      quizStore.setBlankInput(bIdx, el.value);
      return;
    }
    // Preserve cursor by counting digits before it, then mapping that count
    // back into the grouped string (skipping the inserted spaces).
    const cursor = el.selectionStart ?? el.value.length;
    const digitsBefore = el.value.slice(0, cursor).replace(/\D/g, '').length;
    quizStore.setBlankInput(bIdx, formatted);
    el.value = formatted;
    let pos = 0;
    let seen = 0;
    while (pos < formatted.length && seen < digitsBefore) {
      if (/\d/.test(formatted[pos])) seen++;
      pos++;
    }
    el.setSelectionRange(pos, pos);
  }

  function handleBlankKeydown(e: KeyboardEvent, fenluIndex?: number) {
    if (e.isComposing || e.keyCode === 229) return;
    // 只拦 Enter 连发（连环提交/跳题）；退格等编辑键的长按连删要保留。
    if (e.repeat && e.key === 'Enter') {
      e.preventDefault();
      return;
    }
    // Grouped digits: Backspace/Delete landing on a grouping space would be
    // undone by re-formatting; remove the neighbouring digit instead.
    if (fenluIndex === undefined && (e.key === 'Backspace' || e.key === 'Delete') && e.currentTarget instanceof HTMLInputElement) {
      const el = e.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (start === end && formatGroupedDigits(el.value) !== null) {
        const at = e.key === 'Backspace' ? start - 1 : start;
        if (el.value[at] === ' ') {
          e.preventDefault();
          const digitAt = e.key === 'Backspace' ? at - 1 : at + 1;
          const next = el.value.slice(0, digitAt) + el.value.slice(digitAt + 1);
          el.value = next;
          el.setSelectionRange(digitAt, digitAt);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // 编号已校验为连续，DOM 顺序即空号顺序。回绕查找，避免漏填前面的空。
      if (fenluIndex !== undefined && e.currentTarget instanceof HTMLInputElement) {
        const inputs = e.currentTarget.closest('.drill-stem')?.querySelectorAll<HTMLInputElement>('input.fenlu-blank');
        if (inputs) {
          for (let step = 1; step <= inputs.length; step++) {
            const next = inputs[(fenluIndex + step) % inputs.length];
            if (!next.readOnly && !next.value.trim()) {
              next.focus();
              return;
            }
          }
          // 订正时从当前空位继续找错空，尚未核对的更改直接进入下一次核对。
          if (quizStore.isNextLocked) {
            for (let step = 1; step < inputs.length; step++) {
              const index = (fenluIndex + step) % inputs.length;
              const expected = quizStore.currentFenluAnswers?.[index];
              if (!inputs[index].readOnly && expected && !isFenluAnswerCorrect(inputs[index].value, expected)) {
                inputs[index].focus();
                return;
              }
            }
          }
        }
      }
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

  function handleMarkShortcut(action: 'toggleMistake' | 'toggleMastered', qid?: string) {
    // 首次按默认 X/C 只提示不落账：A–D 直觉用户按 C 是想选选项 C，
    // 直接标掌握会污染数据。提示后标记已读，再按一次才真正执行。
    if (shouldGuardMarkKey(action, shortcuts)) {
      markMarkKeyGuardSeen();
      showToast(
        `注意：${formatShortcutKey(shortcuts.toggleMastered)} 不是选项键——${formatShortcutKey(shortcuts.toggleMistake)} 进/出错题，${formatShortcutKey(shortcuts.toggleMastered)} 标掌握；选项是 ${formatOptionShortcutRange(shortcuts)} 或 1–6。本次未生效，再按一次才执行。`,
        6000
      );
      return;
    }
    if (action === 'toggleMistake') handleToggleMistake(qid);
    else handleToggleMastered(qid);
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    // 长按连发不算多次按键：否则长按方向键/Enter 连跳多题、长按选项键多选反复 toggle。
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;

    const target = e.target instanceof Element ? e.target : null;
    const isTyping =
      target !== null &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || (target instanceof HTMLElement && target.isContentEditable));
    const openDialog = document.querySelector('dialog[open]');
    const hasOpenPopover = hasNativePopover
      ? Boolean(
          filterPopoverEl?.matches(':popover-open') ||
            sheetPopoverEl?.matches(':popover-open') ||
            morePopoverEl?.matches(':popover-open')
        )
      : fallbackOpenPanel !== null;

    // Esc closes the AI drawer even while typing inside its composer, unless a higher modal/popover is open.
    if (
      e.key === 'Escape' &&
      !openDialog &&
      !hasOpenPopover &&
      aiDrawerOpen &&
      quizStore.mode !== 'mock'
    ) {
      e.preventDefault();
      setAiDrawerOpen(false);
      return;
    }

    const normKey = normalizeKeyEvent(e);
    if (!normKey) return;

    if (openDialog) return;
    if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

    // 放行 Shift + 字母组合（例如 Shift+E 全局导出），避免误触发单键字母快捷键（如主观自评 e）
    if (e.shiftKey && /^[a-zA-Z]$/.test(e.key)) return;

    // Avoid firing quiz shortcuts while any top-layer popover is open.
    if (hasOpenPopover) return;

    if (normKey === shortcuts.questionLabels && quizStore.mode !== 'mock') {
      const id = visibleQuestionId();
      if (id && !loading && !loadError) {
        e.preventDefault();
        openLabels(id, true);
      }
      return;
    }

    if (normKey === shortcuts.search) {
      if (quizStore.bank) {
        e.preventDefault();
        searchOpen = true;
      }
      return;
    }

    if (quizStore.mode === 'recite') {
      if (aiDrawerOpen || target?.closest('.eh-gs-widget, .eh-cfg-widget, .ai-drawer, pre, .eh-table-wrap') || e.shiftKey) return;
      if (recitePanel?.handleShortcut(normKey)) e.preventDefault();
      return;
    }
    if (quizStore.mode === 'mock' && quizStore.mockSubmitted) return;

    const q = quizStore.currentQuestion;
    if (!q) return;

    const qType = quizStore.currentFenluAnswers ? 'fenlu' : normalizeQuestionType(q.type);
    const canSelectOptions =
      (qType === 'single' || qType === 'multi' || qType === 'judge') &&
      (quizStore.mode === 'mock' || (!quizStore.hasAnswered && !quizStore.isAnswerVisible));

    if (canSelectOptions) {
      const optKey = resolveOptionByShortcut(quizStore.getDisplayOptions(q), shortcuts, normKey);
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
      if ((qType === 'blank' || qType === 'fenlu') && (!quizStore.hasAnswered || quizStore.isNextLocked)) {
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
      handleToggleAnswer();
      return;
    }

    if (normKey === shortcuts.toggleMistake || normKey === shortcuts.toggleMastered) {
      e.preventDefault();
      const action = normKey === shortcuts.toggleMistake ? 'toggleMistake' : 'toggleMastered';
      handleMarkShortcut(action);
      return;
    }

    if (normKey === shortcuts.selfCorrect || normKey === shortcuts.selfWrong) {
      e.preventDefault();
      // 自评只对主观题、已作答或已看答案的题生效；客观题未答按 E/W 不能直接判分，
      // 否则与选项键相邻的 W 一误触就污染错题本/掌握状态。管理员辅助模式数据隔离，
      // 高亮下手动判分是其既定用法，放行。
      if (qType === 'fenlu') return;
      const canSelfGrade =
        isSubjectiveType(qType) ||
        quizStore.hasAnswered ||
        quizStore.isAnswerVisible ||
        quizStore.assistedPractice;
      if (!canSelfGrade) {
        showToast('客观题请先作答，看过答案后才能自评');
        return;
      }
      const isCorrect = normKey === shortcuts.selfCorrect;
      const res = quizStore.gradeCurrentResult(isCorrect);
      if (res) {
        if (isCorrect) {
          if (res.notifyAutoClearedMistake || res.autoMastered) {
            notifyGradeOutcome(res);
          } else {
            showToast('已判对');
          }
        } else {
          showToast(quizStore.assistedPractice ? '已判错' : '已记入错题');
          checkMistakeThresholdTip();
        }
      }
      return;
    }
  }

  function getQuestionTopicLabel(q: Question, qType: FilterQuestionType): string {
    const topic = q.topic?.trim();
    if (topic) return topic;
    const tag = q.examTag?.trim();
    if (tag && tag !== QUESTION_TYPE_LABELS[qType] && tag !== QUESTION_TYPE_FULL_LABELS[qType]) {
      return tag;
    }
    return '';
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

  let aiTargetQuestion = $derived.by<Question | null>(() => {
    if (!quizStore.bank || quizStore.mode === 'mock') return null;
    if (quizStore.mode === 'recite') {
      if (reciteAiQid) {
        const found = quizStore.currentSet.find((q) => q.id === reciteAiQid);
        if (found) return found;
      }
      return quizStore.currentSet[0] ?? null;
    }
    return quizStore.currentQuestion ?? null;
  });

  let aiOptionOrder = $derived.by(() => {
    const options = quizStore.getDisplayOptions(aiTargetQuestion);
    return options.some((o) => o.displayKey !== o.originKey) ? options.map((o) => o.originKey) : undefined;
  });
  // 题号不变也能切换顺序，旧题面的选中文字不可带入新对话。
  let aiOrderKey = $derived(JSON.stringify(aiOptionOrder));
  $effect(() => {
    void aiOrderKey;
    aiSelection = null;
    selectionPill = null;
  });

  let aiTargetLabel = $derived.by<string | undefined>(() => {
    if (quizStore.mode !== 'recite' || !aiTargetQuestion) return undefined;
    const idx = quizStore.currentSet.findIndex((q) => q.id === aiTargetQuestion.id);
    return idx >= 0 ? `第 ${idx + 1} 题` : undefined;
  });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#snippet aiActions(q: Question)}
  {#if syncStore.showAiExplainButton}
    <button
      type="button"
      class="ai-explain-trigger"
      aria-label="查看本题 AI 讲解"
      aria-controls="ehAiDrawer"
      title="直接打开 AI 讲解本题"
      onclick={() => handleOpenAiExplain(q.id)}
    >
      <svg
        viewBox="0 0 24 24"
        width="13"
        height="13"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M9 18h6" />
        <path d="M10 22h4" />
        <path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z" />
      </svg>
      <span>AI讲解</span>
    </button>
  {/if}
  <button
    type="button"
    class="ai-mobile-trigger"
    aria-label="打开 AI 辅导"
    aria-expanded={aiDrawerOpen && aiTargetQuestion?.id === q.id}
    aria-controls="ehAiDrawer"
    onclick={() => handleOpenAiForQuestion(q.id)}
  >
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
    </svg>
    <span>AI辅导</span>
  </button>
{/snippet}

<!-- 极简单行顶部栏：模式切换 + 筛选 / 答题卡 / 搜索 / 设置（不放独立快捷键按钮） -->
<header class="topbar quiz-topbar" bind:offsetHeight={topbarHeight}>
  <div class="topbar-inner quiz-topbar-inner">
    <div class="quiz-topbar-left">
      <button
        type="button"
        class="btn btn-sm quiz-back-btn"
        aria-label={`返回${backLabel}`}
        title={`返回${backLabel}`}
        onclick={() => {
          cancelAutoNext();
          hidePopover(morePopoverEl);
          onBackHome();
        }}
      >
        <svg
          class="quiz-topbar-icon quiz-back-icon"
          viewBox="0 0 24 24"
          width="17"
          height="17"
          aria-hidden="true"
        >
          <path
            d="M15 6l-6 6 6 6"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span class="quiz-back-arrow" aria-hidden="true">←</span>
        <span class="quiz-back-label truncate">{backLabel}</span>
      </button>
    </div>

    {#if quizStore.mode !== 'mock'}
      <div
        bind:this={modeSwitchEl}
        class="mode-switch"
        role="tablist"
        aria-label="学习模式"
      >
        {#each MODE_TABS as tab, idx (tab.id)}
          <button
            type="button"
            class="mode-btn"
            class:active={quizStore.mode === tab.id}
            role="tab"
            aria-selected={quizStore.mode === tab.id}
            tabindex={quizStore.mode === tab.id ? 0 : -1}
            onclick={(e) => {
              handleModeSwitch(tab.id);
              // 指针点完标签就把方向键交还题目，Tab 进入的用户仍可用左右键选模式。
              if (e.detail > 0) e.currentTarget.blur();
            }}
            onkeydown={(e) => handleModeKeydown(e, idx)}
          >
            {tab.label}
          </button>
        {/each}
      </div>
    {/if}

    <div class="quiz-topbar-right">
      {#if quizStore.mode !== 'mock'}
        <button
          type="button"
          class="btn btn-sm quiz-tool-btn quiz-tool-iconable eh-anchor-filter"
          class:is-filtered={quizStore.activeFilterCount > 0}
          popovertarget="ehFilterPopover"
          data-popover-trigger="filter"
          aria-label={quizStore.activeFilterCount > 0
            ? `筛选（已启用 ${quizStore.activeFilterCount} 项）`
            : '筛选'}
          title="筛选"
          disabled={!quizStore.bank}
          onclick={() => handleFallbackToggle('filter')}
        >
          <svg
            class="quiz-topbar-icon"
            viewBox="0 0 24 24"
            width="16"
            height="16"
            aria-hidden="true"
          >
            <path
              d="M4 6h16M7 12h10M10 18h4"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            />
          </svg>
          <span class="quiz-tool-label">筛选</span>
          {#if quizStore.activeFilterCount > 0}
            <span class="tool-badge">{quizStore.activeFilterCount}</span>
          {/if}
        </button>
      {/if}

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn quiz-tool-iconable eh-anchor-sheet"
        popovertarget="ehSheetPopover"
        data-popover-trigger="sheet"
        aria-label={quizStore.bank && quizStore.currentSet.length > 0
          ? `答题卡 (${sheetProgressText})`
          : '答题卡'}
        title={quizStore.bank && quizStore.currentSet.length > 0
          ? `答题卡 ${sheetProgressText}`
          : '答题卡'}
        disabled={!quizStore.bank}
        onclick={() => handleFallbackToggle('sheet')}
      >
        <svg
          class="quiz-topbar-icon"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          aria-hidden="true"
        >
          <rect
            x="4"
            y="4"
            width="6.5"
            height="6.5"
            rx="1.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          />
          <rect
            x="13.5"
            y="4"
            width="6.5"
            height="6.5"
            rx="1.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          />
          <rect
            x="4"
            y="13.5"
            width="6.5"
            height="6.5"
            rx="1.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          />
          <rect
            x="13.5"
            y="13.5"
            width="6.5"
            height="6.5"
            rx="1.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          />
        </svg>
        <span class="quiz-tool-label">答题卡</span>
        {#if quizStore.bank && quizStore.currentSet.length > 0}
          <span class="tool-progress">{sheetProgressText}</span>
        {/if}
      </button>

      <CheckpointPanel {onModeSync} {visibleQuestionId}
        captureRecite={() => recitePanel?.capture()}
        restoreRecite={async (position) => {
          // 跨题库复原时，先让新题集对应的背题组件挂载。
          await tick();
          recitePanel?.restore(position);
        }} />

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn quiz-tool-iconable"
        aria-label="搜索"
        title={`搜索 (${formatShortcutKey(shortcuts.search)})`}
        disabled={!quizStore.bank}
        onclick={() => {
          cancelAutoNext();
          hidePopover(morePopoverEl);
          searchOpen = true;
        }}
      >
        <svg
          class="quiz-topbar-icon"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2" />
          <path
            d="M16 16l4 4"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          />
        </svg>
        <span class="quiz-tool-label">搜索</span>
      </button>

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn quiz-tool-iconable"
        aria-label="设置"
        title="设置"
        onclick={() => {
          cancelAutoNext();
          hidePopover(morePopoverEl);
          onOpenSettings(quizStore.assistedPractice ? 'admin' : 'practice');
        }}
      >
        <svg
          class="quiz-topbar-icon"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.9" />
          <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 .92-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51.92H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span class="quiz-tool-label">设置</span>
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
  ontoggle={(e) => handlePopoverToggle('filter', e)}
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
  ontoggle={(e) => handlePopoverToggle('sheet', e)}
>
  {#if quizStore.bank && (sheetPopoverOpen || (!hasNativePopover && fallbackOpenPanel === 'sheet'))}
    <AnswerSheetPopover
      onClose={() => hidePopover(sheetPopoverEl)}
      reciteCards={recitePanel?.sheetCards()}
      onJumpQuestion={(_, qid) => handleSheetJump(qid)}
      onSubmitMock={handleSubmitMock}
      onRedrawMock={handleRedrawMock}
    />
  {/if}
</div>

<!-- 移动端底部「更多」收纳浮层（原生 Top-Layer Popover，复用 Apple drawer 动效与轻触外部收起） -->
<div
  bind:this={morePopoverEl}
  id="ehMorePopover"
  popover="auto"
  class="eh-popover-panel eh-popover-more"
  class:eh-popover-open={!hasNativePopover && fallbackOpenPanel === 'more'}
  aria-label="更多操作"
  ontoggle={(e) => handlePopoverToggle('more', e)}
>
  {#if quizStore.bank && quizStore.currentQuestion && quizStore.mode !== 'mock' && quizStore.mode !== 'recite' && morePanelVisible}
    <div class="more-sheet-inner">
      <div class="more-sheet-head">
        <span class="more-sheet-title">本题操作</span>
        <button
          type="button"
          class="eh-icon-close"
          aria-label="收起更多操作"
          onclick={() => hidePopover(morePopoverEl)}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
            <path
              d="M6 6l12 12M18 6L6 18"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            />
          </svg>
        </button>
      </div>

      <div class="more-sheet-grid" role="group" aria-label="题目标记">
        <button
          type="button"
          class="btn more-sheet-toggle"
          disabled={quizStore.assistedPractice}
          class:btn-active-mistake={quizStore.currentIsMistake}
          aria-pressed={quizStore.currentIsMistake}
          onclick={() => handleToggleMistake()}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              d="M6 4h11a1 1 0 0 1 1 1v15l-6-3.5L6 20V5a1 1 0 0 1 1-1z"
              fill={quizStore.currentIsMistake ? 'currentColor' : 'none'}
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linejoin="round"
            />
          </svg>
          <span>{quizStore.currentIsMistake ? '已加错题' : '加入错题'}</span>
        </button>

        <button
          type="button"
          class="btn more-sheet-toggle"
          disabled={quizStore.assistedPractice}
          class:btn-active-mastered={quizStore.currentIsMastered}
          aria-pressed={quizStore.currentIsMastered}
          onclick={() => handleToggleMastered()}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.9" />
            <path
              d="M8.5 12.3l2.3 2.3 4.8-5"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span>{quizStore.currentIsMastered ? '已掌握' : '标为掌握'}</span>
        </button>
      </div>

      {#if quizStore.isDrillMode}
        <div class="more-sheet-row">
          <label class="more-sheet-switch-label" for="ehMoreAutoNext">
            <span>做对自动下一题</span>
          </label>
          <AppleSwitch
            id="ehMoreAutoNext"
            checked={syncStore.autoNextOnCorrect}
            onChange={(next) => syncStore.updateFilter({ autoNextOnCorrect: next })}
          />
        </div>
      {/if}

      <div class="more-sheet-row">
        <label class="more-sheet-switch-label" for="ehMoreShuffleOptions">
          <span>打乱选项顺序</span>
        </label>
        <AppleSwitch
          id="ehMoreShuffleOptions"
          checked={syncStore.shuffleOptions}
          onChange={(next) => quizStore.setShuffleOptions(next)}
        />
      </div>

      <div class="more-sheet-actions">
        <button
          type="button"
          class="btn btn-sm flex-1"
          disabled={!quizStore.hasSetDrafts}
          onclick={() => {
            hidePopover(morePopoverEl);
            quizStore.clearSetDrafts();
            showToast('已清空本组临时草稿');
          }}
        >
          清空本组草稿
        </button>
        <button
          type="button"
          class="btn btn-sm flex-1"
          disabled={quizStore.isNextLocked || quizStore.eligibleQuestions.length === 0}
          onclick={() => {
            hidePopover(morePopoverEl);
            const res = quizStore.nextSet();
            if (res.notice) showToast(res.notice, 2600);
          }}
        >
          换一组 →
        </button>
      </div>

      {#if onOpenExport}
        <!-- 仅触屏设备（pointer: coarse）显示，桌面端保持零导出按钮 -->
        <div class="more-sheet-touch-export">
          <button
            type="button"
            class="btn btn-sm w-full"
            onclick={() => {
              hidePopover(morePopoverEl);
              onOpenExport();
            }}
          >
            导出试题（PDF / Word / Anki）
          </button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<main class="quiz-shell" class:is-ai-open={aiDrawerOpen && !loading && !loadError && quizStore.mode !== 'mock' && !!aiTargetQuestion}
  id="main-content" oncontextmenu={handleQuizContextMenu}>
  <h1 class="visually-hidden">
    {quizStore.activeMockPaperTitle
      ? `${quizStore.activeMockPaperTitle} · ${quizStore.bank?.title ?? '学习空间'}`
      : (quizStore.studyLabelName ?? quizStore.bank?.title ?? '刷题空间')}
  </h1>
  {#if loading}
    <div class="drill-stage" aria-busy="true" aria-label="正在加载题库">
      {#if showLoadingSkeleton}
        <div class="drill-inner quiz-loading-skeleton" role="status" aria-live="polite">
          <div class="quiz-skeleton-bars" aria-hidden="true">
            <div class="quiz-skel-meta">
              <span class="quiz-skel-bar quiz-skel-pill"></span>
              <span class="quiz-skel-bar quiz-skel-tag"></span>
            </div>
            <div class="quiz-skel-stem">
              <div class="quiz-skel-bar quiz-skel-line is-wide"></div>
              <div class="quiz-skel-bar quiz-skel-line is-mid"></div>
              <div class="quiz-skel-bar quiz-skel-line is-short"></div>
            </div>
            <div class="quiz-skel-opts">
              <div class="quiz-skel-bar quiz-skel-opt"></div>
              <div class="quiz-skel-bar quiz-skel-opt"></div>
              <div class="quiz-skel-bar quiz-skel-opt"></div>
              <div class="quiz-skel-bar quiz-skel-opt"></div>
            </div>
          </div>
          <p class="quiz-loading-eink-note">正在加载题库…</p>
        </div>
      {/if}
    </div>
  {:else if loadError}
    <div class="empty-state">
      <div class="empty-state-icon is-error" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      </div>
      <p class="empty-state-title">题库加载失败</p>
      <p class="empty-state-hint">{loadError}</p>
      <div class="flex flex-wrap justify-center gap-2">
        <button type="button" class="btn btn-primary btn-sm" onclick={onRetryLoad}>重新加载</button>
        <button type="button" class="btn btn-sm" onclick={onBackHome}>返回书架</button>
      </div>
    </div>
  {:else if quizStore.bank}
    {#if quizStore.studyLabelName}
      <div class="quiz-label-title" title={quizStore.studyLabelName}><span>{quizStore.studyLabelName}</span></div>
    {/if}
    {#if quizStore.studyLabelId && quizStore.scopedQuestions.length === 0}
      <div class="empty-state">
        <p class="empty-state-title">{quizStore.studyLabelName ? '标签下暂无题目' : '找不到此标签'}</p>
        <div class="flex flex-wrap justify-center gap-2">
          {#if studyLabelStore.syncError}<button type="button" class="btn btn-sm" onclick={onRetryLoad}>重试同步</button>{/if}
          <button type="button" class="btn btn-sm" onclick={onBackHome}>返回书架</button>
        </div>
      </div>
    {:else if quizStore.mode === 'recite'}
      <div class="recite-stage" role="group" aria-label="背题区域"
        onpointerdown={handleSwipePointerDown} onpointermove={handleSwipePointerMove}
        onpointerup={handleSwipePointerEnd} onpointercancel={handleSwipePointerEnd}
        onclickcapture={handleSwipeClickCapture}>
        {#key quizStore.bank.id + ':' + (quizStore.studyLabelId ?? '')}
          <RecitePanel bind:this={recitePanel} adminBankId={quizStore.bank?.id ?? ''} onLabels={openLabels} {topbarHeight} {aiActions} isOverlayOpen={isAnyOverlayOpen}
            onMistake={handleToggleMistake} onMastered={handleToggleMastered}
            onMarkShortcut={handleMarkShortcut} onGradeNotice={notifyGradeOutcome} />
        {/key}
      </div>
    {:else if quizStore.mode === 'mock' && quizStore.mockSubmitted}
      <!-- ==================== 期末模拟卷：交卷估分与全卷核对自评 ==================== -->
      <MockReviewView
        adminBankId={quizStore.bank?.id ?? ''}
        onRedraw={handleRedrawMock}
        {flashQid}
        onRequireLogin={handleRequireLogin}
      />
      <footer class="eh-subtle-footer eh-subtle-footer--contained" aria-label="快捷操作提示">
        <span>按 <kbd>Shift</kbd>+<kbd>E</kbd> 导出本套模考复盘版 PDF / Word · <kbd>{modKey}</kbd>+<kbd>K</kbd> 命令面板</span>
      </footer>
    {:else}
      <!-- ==================== 刷题 / 错题 / 期末模拟卷答题聚焦视图 ==================== -->
      <progress
        class="eh-progress drill-progress"
        max={progressMax}
        value={progressValue}
        aria-label={quizStore.mode === 'mock' ? '模拟卷进度' : '本组进度'}
      ></progress>

      <div
        class="drill-stage"
        role="group"
        aria-label="题目区域，左右滑动切换上一题或下一题"
        bind:this={stageEl}
        onpointerdown={handleSwipePointerDown}
        onpointermove={handleSwipePointerMove}
        onpointerup={handleSwipePointerEnd}
        onpointercancel={handleSwipePointerEnd}
        onclickcapture={handleSwipeClickCapture}
      >
        <div class="drill-inner" bind:this={drillInnerEl}>
          {#if quizStore.mode === 'mock' && quizStore.activeMockExam}
            <div class="mock-header-strip">
              <div class="min-w-0">
                <div class="mock-paper-title">
                  {quizStore.activeMockExam.title}
                </div>
                <div class="mock-paper-meta">
                  满分 {mockSummary.totalMax} 分 · 限时 {quizStore.activeMockExam.durationMinutes} 分钟 · 已答 {mockSummary.answeredCount}/{mockSummary.totalQuestions}
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                {#if quizStore.hasExamBlueprint}
                  <button type="button" class="btn btn-sm" onclick={handleRedrawMock}>
                    生成新卷
                  </button>
                {/if}
                <button type="button" class="btn btn-primary btn-sm" onclick={handleSubmitMock}>
                  交卷估分
                </button>
              </div>
            </div>
          {/if}

          {#if !quizStore.currentQuestion}
            <section class="empty-state">
              {#if quizStore.mode === 'wrong'}
                <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg></div>
                <p class="empty-state-title">暂无符合条件的错题</p>
                <p class="empty-state-hint">这个范围里没有待订正的错题——要么都做对了，要么还没刷到。换个范围看看，或者直接去刷题。</p>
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
              {:else if quizStore.mode === 'undone' && quizStore.modeQuestions.length === 0}
                <p class="empty-state-title">本题库已全部做完</p>
                <button type="button" class="btn btn-primary" onclick={() => handleModeSwitch('practice')}>
                  去刷题
                </button>
              {:else}
                <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg></div>
                <p class="empty-state-title">当前筛选下暂无题目</p>
                <p class="empty-state-hint">章节、题型或掌握状态的组合把题目都滤掉了，放宽筛选就能继续。</p>
                <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>
                  重置筛选
                </button>
              {/if}
            </section>
          {:else}
            {@const q = quizStore.currentQuestion}
            {@const ownerBankId = quizStore.getOwnerBankId(q.id)}
            {@const qType = quizStore.getFenluReferenceAnswers(q) ? 'fenlu' : normalizeQuestionType(q.type)}
            {@const topicLabel = getQuestionTopicLabel(q, qType)}
            {@const mockItem = quizStore.currentMockItem}
            {@const displayedOptions = quizStore.getDisplayOptions(q)}

            {#if quizStore.mode === 'mock' && mockItem}
              <div class="mock-section-banner">
                <span>{mockItem.sectionTitle}</span>
                <span>
                  第 {mockItem.indexInSection}/{mockItem.sectionCount} 题 · {mockItem.score} 分
                </span>
              </div>
            {/if}

            <div class="drill-subbar">
              <div
                class="drill-meta-left"
                data-admin-edit="question"
                data-admin-bank={ownerBankId}
                data-admin-qid={q.id}
                data-admin-field="meta"
              >
                <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
                {#if quizStore.mode === 'mock' && mockItem}
                  <span class="mock-score-pill">{mockItem.score} 分</span>
                {:else}
                  {#if topicLabel}
                    <span class="q-topic-tag">{topicLabel}</span>
                  {/if}
                  {#if quizStore.currentIsMistake}
                    <span class="pill-badge">错题</span>
                  {/if}
                  {#if quizStore.currentIsMastered}
                    <span class="pill-badge-mastered">已掌握</span>
                  {/if}
                {/if}
              </div>
              <div class="drill-meta-right">
                {#if quizStore.assistedPractice}
                  <button type="button" class="btn btn-sm"
                    onclick={() => syncStore.setAdminOption(autoAnswer ? 'autoAnswer' : 'highlight', false)}>
                    {autoAnswer ? '停止自动答题' : '关闭高亮'}
                  </button>
                {/if}
                {#if quizStore.mode !== 'mock'}
                  <StudyLabelButton bankId={quizStore.getOwnerBankId(q.id)} qid={q.id} onclick={() => openLabels(q.id)} />
                  {@render aiActions(q)}
                {/if}
                <span class="drill-count">
                  {quizStore.currentIndex + 1} / {quizStore.currentSet.length}
                </span>
              </div>
            </div>

            <div class="quiz-question-content" data-ai-qid={q.id}>
              <div
                data-admin-edit="question"
                data-admin-bank={ownerBankId}
                data-admin-qid={q.id}
                data-admin-field="stem"
              >
                <QuestionStem question={q} view="drill" reveal={answerDisplayVisible} onkeydown={handleBlankKeydown} />
              </div>

              <!-- 答题交互区：按题型分支 -->
            {#if qType === 'single' || qType === 'judge'}
              <div
                class="opt-list"
                class:tf-grid={qType === 'judge' && displayedOptions.length === 2}
              >
                {#each displayedOptions as opt (opt.originKey)}
                  {@const status = optionStatus(q, opt.originKey)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.originKey)}
                    class:is-readonly={quizStore.mode !== 'mock' && quizStore.hasAnswered}
                    data-admin-edit="question"
                    data-admin-bank={ownerBankId}
                    data-admin-qid={q.id}
                    data-admin-field="option"
                    data-admin-opt-key={opt.originKey}
                    onclick={(e) => handleOptionClick(opt.originKey, e)}
                  >
                    <span class="opt-key">{opt.displayKey}</span>
                    <span class="opt-text"><AiMathText text={opt.text} /></span>
                    {#if status}
                      <span class="opt-status-mark">{optionStatusLabel(status)}</span>
                    {/if}
                  </button>
                {/each}
              </div>
            {:else if qType === 'multi'}
              <div class="opt-list is-multi">
                {#each displayedOptions as opt (opt.originKey)}
                  {@const status = optionStatus(q, opt.originKey)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.originKey)}
                    class:is-readonly={quizStore.mode !== 'mock' && quizStore.hasAnswered}
                    data-admin-edit="question"
                    data-admin-bank={ownerBankId}
                    data-admin-qid={q.id}
                    data-admin-field="option"
                    data-admin-opt-key={opt.originKey}
                    onclick={(e) => handleOptionClick(opt.originKey, e)}
                  >
                    <span class="opt-key">{opt.displayKey}</span>
                    <span class="opt-text"><AiMathText text={opt.text} /></span>
                    {#if status}
                      <span class="opt-status-mark">{optionStatusLabel(status)}</span>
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
            {:else if qType === 'blank' || (qType === 'fenlu' && quizStore.currentFenluAnswers)}
              {@const blanks = qType === 'blank' ? getExpectedBlanks(q) : []}
              {@const submitLabel = qType === 'fenlu' ? '核对分录' : '核对填空'}
              {@const letterOptions = getBlankLetterOptions(q, blanks)}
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
                    {#if letterOptions}
                      <div
                        class="blank-letter-row"
                        role="group"
                        aria-label={`第 ${bIdx + 1} 空选择字母`}
                      >
                        {#each letterOptions as letter (letter)}
                          {@const picked =
                            (quizStore.blankInputs[bIdx] ?? '').trim().toUpperCase() === letter}
                          <button
                            type="button"
                            class="blank-letter-btn"
                            class:opt-hint={highlight && !isRightBlank && blanks[bIdx].trim().toUpperCase() === letter}
                            class:selected={picked && !isWrongBlank && !isRightBlank}
                            class:is-wrong={picked && isWrongBlank}
                            class:is-correct={picked && isRightBlank}
                            aria-pressed={picked}
                            onclick={() => quizStore.setBlankInput(bIdx, letter)}
                          >
                            {letter}
                          </button>
                        {/each}
                      </div>
                    {:else}
                      <input
                        id={`blank-input-${q.id}-${bIdx}`}
                        type="text"
                        class="blank-input"
                        class:is-wrong={isWrongBlank}
                        class:is-correct={isRightBlank}
                        value={quizStore.blankInputs[bIdx] ?? ''}
                        placeholder={`输入第 ${bIdx + 1} 空`}
                        oninput={(e) => handleBlankInput(bIdx, e)}
                        onkeydown={handleBlankKeydown}
                      />
                    {/if}
                  </div>
                {/each}

                {#if quizStore.mode !== 'mock'}
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      class="btn btn-primary"
                      disabled={qType === 'fenlu' && answerDisplayVisible && !quizStore.hasAnswered}
                      title={`${submitLabel} (${formatShortcutKey(shortcuts.submitOrNext)})`}
                      onclick={handleSubmitBlank}
                    >
                      {submitLabel}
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
              <!-- 刷题/错题模式统一由底栏「看答案 / 隐藏答案」控制显隐，避免题面与底栏两处重复 -->
              <AnswerBox
                question={q}
                mode={quizStore.mode}
                visible={answerDisplayVisible}
                hasAnswered={quizStore.hasAnswered}
                lastSubmissionCorrect={quizStore.lastSubmissionCorrect}
                showPeekToggle={false}
                widgets={quizStore.getWidgetsForQuestion(q.id)}
                displayOptions={displayedOptions}
                adminBankId={ownerBankId}
              />
            {/if}
            </div>

            {#if quizStore.mode !== 'mock'}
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

      <!-- 桌面与移动端共用的底部触控操作栏（移动端单行拇指区 + 次要按钮收进「更多」） -->
      <footer
        class="drill-bottombar"
        bind:this={bottomBarEl}
        aria-label={quizStore.mode === 'mock' ? '模拟卷操作栏' : '刷题操作栏'}
      >
        <div class="drill-bottombar-inner" class:is-mock={quizStore.mode === 'mock'}>
          <div class="drill-group drill-group-left">
            <button
              type="button"
              class="btn drill-prev-btn"
              aria-label="上一题"
              title={`上一题 (${formatShortcutKey(shortcuts.prev)})`}
              disabled={!quizStore.canGoPrev}
              onclick={handlePrevAction}
            >
              <svg
                class="drill-mobile-icon"
                viewBox="0 0 24 24"
                width="18"
                height="18"
                aria-hidden="true"
              >
                <path
                  d="M15 6l-6 6 6 6"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              <span class="drill-prev-label">上一题</span>
            </button>
            {#if quizStore.mode === 'mock' && quizStore.hasExamBlueprint}
              <button type="button" class="btn" onclick={handleRedrawMock}>
                生成新卷
              </button>
            {:else if quizStore.mode !== 'mock'}
              <button
                type="button"
                class="btn drill-answer-btn"
                class:btn-accent={answerDisplayVisible}
                aria-pressed={answerDisplayVisible}
                title={`看答案 (${formatShortcutKey(shortcuts.toggleAnswer)})`}
                disabled={!quizStore.currentQuestion}
                onclick={handleToggleAnswer}
              >
                {answerDisplayVisible ? '隐藏答案' : '看答案'}
              </button>

              <button
                type="button"
                class="btn drill-more-btn eh-anchor-more"
                class:is-open={morePanelVisible}
                popovertarget="ehMorePopover"
                data-popover-trigger="more"
                aria-expanded={morePanelVisible}
                aria-controls="ehMorePopover"
                aria-label="更多操作"
                disabled={!quizStore.currentQuestion}
                onclick={() => handleFallbackToggle('more')}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                  <circle cx="5.5" cy="12" r="1.75" fill="currentColor" />
                  <circle cx="12" cy="12" r="1.75" fill="currentColor" />
                  <circle cx="18.5" cy="12" r="1.75" fill="currentColor" />
                </svg>
                <span>更多</span>
                {#if quizStore.currentIsMistake || quizStore.currentIsMastered}
                  <span class="drill-more-dots" aria-hidden="true">
                    {#if quizStore.currentIsMistake}
                      <span class="drill-more-dot is-mistake"></span>
                    {/if}
                    {#if quizStore.currentIsMastered}
                      <span class="drill-more-dot is-mastered"></span>
                    {/if}
                  </span>
                {/if}
              </button>
            {/if}
          </div>

          <div class="drill-group drill-group-right">
            {#if quizStore.mode !== 'mock'}
              <button
                type="button"
                class="btn drill-desktop-secondary"
                class:btn-active-mistake={quizStore.currentIsMistake}
                aria-pressed={quizStore.currentIsMistake}
                title={`错题 (${formatShortcutKey(shortcuts.toggleMistake)})`}
                disabled={!quizStore.currentQuestion || quizStore.assistedPractice}
                onclick={() => handleToggleMistake()}
              >
                错题
              </button>
              <button
                type="button"
                class="btn drill-desktop-secondary"
                class:btn-active-mastered={quizStore.currentIsMastered}
                aria-pressed={quizStore.currentIsMastered}
                title={`掌握 (${formatShortcutKey(shortcuts.toggleMastered)})`}
                disabled={!quizStore.currentQuestion || quizStore.assistedPractice}
                onclick={() => handleToggleMastered()}
              >
                掌握
              </button>
            {/if}

            <!-- 手机端靠左右滑动切题：纯「下一题」时隐藏此钮减杂乱；
                 交卷/订正/再来一组滑动做不了，仍保留按钮 -->
            <button
              type="button"
              class="btn btn-primary drill-next-btn"
              class:drill-nav-only={quizStore.canGoNext && !quizStore.isNextLocked}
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

{#if labelTarget}
  <StudyLabelsDialog {...labelTarget} onClose={() => (labelTarget = null)} />
{/if}

<SearchModal
  open={searchOpen}
  bank={quizStore.searchBank}
  onClose={() => (searchOpen = false)}
  onSelectQuestion={(qid) => void jumpToQuestionFromSearch(qid)}
  {onOpenExport}
/>

{#if quizStore.bank && quizStore.mode !== 'mock' && aiTargetQuestion}
  <AiPanel
    bankId={quizStore.getOwnerBankId(aiTargetQuestion.id) || quizStore.bank.id}
    question={aiTargetQuestion}
    optionOrder={aiOptionOrder}
    questionLabel={aiTargetLabel}
    open={aiDrawerOpen}
    loggedIn={syncStore.isAuthenticated}
    selection={aiSelection?.qid === aiTargetQuestion.id ? aiSelection.text : null}
    selectionSeq={aiSelection?.qid === aiTargetQuestion.id ? aiSelection.seq : 0}
    explainSeq={aiExplainReq?.qid === aiTargetQuestion.id ? aiExplainReq.seq : 0}
    topOffset={topbarHeight || 56}
    bottomOffset={quizStore.mode === 'recite' ? 0 : bottomBarHeight || 61}
    onToggle={handleToggleAiDrawer}
    onClose={() => setAiDrawerOpen(false)}
    onClearSelection={() => {
      if (aiSelection?.qid === aiTargetQuestion.id) aiSelection = null;
    }}
    onRequireLogin={handleRequireLogin}
  />
{/if}

{#if selectionPill && quizStore.mode !== 'mock'}
  <button
    type="button"
    class="ai-sel-pill"
    class:is-below={selectionPill.below}
    style={`left: ${selectionPill.x}px; top: ${selectionPill.y}px;`}
    onpointerdown={(e) => e.preventDefault()}
    onclick={handleSelectionAskClick}
  >
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
    </svg>
    <span>问 AI</span>
  </button>
{/if}
