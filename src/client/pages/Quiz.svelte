<script lang="ts">
  import { isWindowsApp, supportsVolumeKeys } from '../lib/platform-adapter';
  import { isAndroidComposition, mountAndroidQuiz } from '../lib/android-quiz';
  import StudyBar from '../components/windows/StudyBar.svelte';
  import { online } from 'svelte/reactivity/window';
  import { networkButton } from '../lib/online-status';
  import { registerOverlay } from '../lib/overlay-stack';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import { tick, untrack, type Snippet } from 'svelte';
  import type { Question, StudyMode } from '../../shared/types';
  import AiPanel from '../components/AiPanel.svelte';
  import AnswerBox from '../components/AnswerBox.svelte';
  import AnswerSheetPopover from '../components/AnswerSheetPopover.svelte';
  import CheckpointPanel from '../components/CheckpointPanel.svelte';
  import AppleSwitch from '../components/AppleSwitch.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import MockReviewView from '../components/MockReviewView.svelte';
  import RichText from '../components/RichText.svelte';
  import SearchModal from '../components/SearchModal.svelte';
  import type { SettingsSection } from '../components/SettingsModal.svelte';
  import { QUESTION_TYPE_FULL_LABELS, QUESTION_TYPE_LABELS } from '../lib/banks';
  import { buildKnowledgeCards, type KnowledgeSelfGrade } from '../lib/knowledge-cards';
  import { isEinkActive, isMotionSuppressed } from '../lib/eink';
  import {
    getModKeyLabel,
    maybeShowExportDiscoveryToast,
    shouldIgnoreCustomContextMenu,
    type ExportContextMenuRequest,
    type ExportOpenOverrides,
  } from '../lib/export/discoverability';
  import {
    closeDialog,
    closePopoverAnimated,
    hasNativePopover,
    openDialog,
    refreshSegmentedControls,
    runScopedDirectionalTransition,
    showToast,
  } from '../lib/modern-ui';
  import {
    formatShortcutKey,
    normalizeKeyEvent,
    resolveOptionByShortcut,
  } from '../lib/shortcuts';
  import {
    getExpectedBlanks,
    isSubjectiveType,
    normalizeQuestionType,
    questionFilterType,
    quizStore,
    readReciteViewPreference,
    writeReciteViewPreference,
    RECITE_VIEW_CHANGE_EVENT,
    type ReciteView,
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

  let searchOpen = $state(false);
  let checkpointPanel = $state<ReturnType<typeof CheckpointPanel>>();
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

  let morePanelVisible = $derived(
    morePopoverOpen || (!hasNativePopover && fallbackOpenPanel === 'more')
  );

  // 原生 toggle（包括点外部、Esc）和旧 WebView 的回退面板使用同一个栈。
  $effect(() => {
    if (morePanelVisible) return registerOverlay(() => hidePopover(morePopoverEl));
    if (sheetPopoverOpen || fallbackOpenPanel === 'sheet') return registerOverlay(() => hidePopover(sheetPopoverEl));
    if (filterPopoverOpen || fallbackOpenPanel === 'filter') return registerOverlay(() => hidePopover(filterPopoverEl));
  });
  $effect(() => {
    if (searchOpen) return registerOverlay(() => (searchOpen = false));
  });
  $effect(() => {
    if (online.current === false && aiDrawerOpen) setAiDrawerOpen(false);
  });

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

  // Suppress transient AnswerBox mount during the brief auto-next beat to avoid layout flash;
  // canceling auto-next or returning via "上一题" reveals the saved answer immediately.
  let autoAnswer = $derived(quizStore.assistedPractice && syncStore.adminAutoAnswer);
  let highlight = $derived(quizStore.assistedPractice && syncStore.adminHighlight);
  let answerDisplayVisible = $derived(
    quizStore.isAnswerVisible && !autoNextPending && !(autoAnswer && quizStore.canGoNext)
  );

  // Progressive rendering in Recite mode: mount an initial 6-item viewport slice on the switch
  // frame so the mode-switch spring never stalls, then expand to 15 items on an idle frame and
  // keep expanding via IntersectionObserver as the user scrolls.
  const RECITE_INITIAL_SIZE = 6;
  const RECITE_PAGE_SIZE = 15;
  let reciteLimit = $state(RECITE_INITIAL_SIZE);
  let reciteSentinelEl = $state<HTMLElement | null>(null);

  let reciteVisibleItems = $derived(
    quizStore.mode === 'recite' ? quizStore.currentSet.slice(0, reciteLimit) : []
  );
  let reciteRemainingCount = $derived(
    quizStore.mode === 'recite' ? Math.max(0, quizStore.currentSet.length - reciteLimit) : 0
  );

  // 背题双模式：原模式（逐题显示答案，保留不变）与知识点记忆（整理成知识点卡片）。
  // 偏好只存本机（eh-recite-view），回退原版在设置里改；背题页只留低调切换。
  // 设置页经 writeReciteViewPreference 广播事件，已挂载的背题页即时跟随。
  let reciteView = $state<ReciteView>(readReciteViewPreference());
  // 展开/自评标记按题库隔离：不同题库同名知识点不能串状态。
  let knowledgeExpanded = $state<Record<string, boolean>>({});
  let knowledgeGraded = $state<Record<string, KnowledgeSelfGrade>>({});
  // 知识点用法只首次提示一次，关闭后本机记住，画面不常驻说明文字。
  let knowledgeHintSeen = $state(
    (() => {
      try {
        return localStorage.getItem('eh-knowledge-hint-seen') === '1';
      } catch {
        return false;
      }
    })()
  );
  function setReciteView(view: ReciteView) {
    reciteView = view;
    writeReciteViewPreference(view);
  }
  $effect(() => {
    const onChange = (event: Event) => {
      const view = (event as CustomEvent<ReciteView>).detail;
      if (view === 'classic' || view === 'knowledge') reciteView = view;
    };
    window.addEventListener(RECITE_VIEW_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(RECITE_VIEW_CHANGE_EVENT, onChange);
  });
  function knowledgeKey(cardId: string): string {
    return `${quizStore.bank?.id ?? ''}::${cardId}`;
  }
  function dismissKnowledgeHint() {
    knowledgeHintSeen = true;
    try {
      localStorage.setItem('eh-knowledge-hint-seen', '1');
    } catch {
      /* 本机偏好存不了不影响使用 */
    }
  }
  // 分组和要点只依赖题集，自评后仅重算各卡掌握数，避免重复提炼文本。
  let knowledgeGroups = $derived(quizStore.mode === 'recite' ? buildKnowledgeCards(quizStore.currentSet) : []);
  // 掌握数与自评落账同口径：跨题库题集按题目归属库读，避免读 A 库写 B 库数字不涨。
  let knowledgeCardsRaw = $derived.by(() => {
    if (quizStore.mode !== 'recite' || !quizStore.bank) return [];
    const bankId = quizStore.bank.id;
    return knowledgeGroups.map((card) => ({
      ...card,
      mastered: card.questions.filter((q) =>
        syncStore.isMastered(quizStore.getOwnerBankId(q.id) || bankId, q.id)
      ).length,
    }));
  });
  // 未掌握优先定序只在进入知识点视图/题集变化时做一次：自评后进度数字实时更新，
  // 但卡片不实时重排跳位；切回原模式再切回来会按最新掌握情况重新定序。
  const KNOWLEDGE_PAGE_SIZE = 30;
  let knowledgeLimit = $state(KNOWLEDGE_PAGE_SIZE);
  let knowledgeOrder = $state<{ sig: string; ids: string[] } | null>(null);
  let knowledgeSetSig = $derived(
    quizStore.mode === 'recite' && quizStore.bank
      ? `${quizStore.bank.id}\n${quizStore.currentSetIds.join(',')}`
      : ''
  );
  let prevKnowledgeSig = '';
  // svelte-ignore state_referenced_locally（定序快照只需初始值，后续在 effect 里手动同步）
  let prevReciteView: ReciteView = reciteView;
  $effect(() => {
    const sig = knowledgeSetSig;
    const view = reciteView;
    const entered = view === 'knowledge' && prevReciteView !== 'knowledge';
    const sigChanged = sig !== prevKnowledgeSig;
    prevReciteView = view;
    if (sigChanged) {
      prevKnowledgeSig = sig;
      knowledgeLimit = KNOWLEDGE_PAGE_SIZE;
    }
    if (view !== 'knowledge' || !sig) return;
    if (!entered && !sigChanged && untrack(() => knowledgeOrder)?.sig === sig) return;
    const sorted = untrack(() => knowledgeCardsRaw)
      .slice()
      .sort(
        (a, b) =>
          a.mastered / a.questions.length - b.mastered / b.questions.length ||
          b.questions.length - b.mastered - (a.questions.length - a.mastered)
      );
    knowledgeOrder = { sig, ids: sorted.map((card) => card.id) };
  });
  let knowledgeCards = $derived.by(() => {
    const raw = knowledgeCardsRaw;
    const order = knowledgeOrder;
    if (!order || order.sig !== knowledgeSetSig) {
      return raw
        .slice()
        .sort(
          (a, b) =>
            a.mastered / a.questions.length - b.mastered / b.questions.length ||
            b.questions.length - b.mastered - (a.questions.length - a.mastered)
        );
    }
    const byId = new Map(raw.map((card) => [card.id, card]));
    const ordered = order.ids
      .map((id) => byId.get(id))
      .filter((card): card is (typeof raw)[number] => Boolean(card));
    const seen = new Set(order.ids);
    for (const card of raw) if (!seen.has(card.id)) ordered.push(card);
    return ordered;
  });
  // 卡数多时增量渲染（与原模式 reciteLimit 同思路）；进度统计始终按全集。
  let knowledgeVisibleCards = $derived(knowledgeCards.slice(0, knowledgeLimit));
  let knowledgeRemainingCount = $derived(Math.max(0, knowledgeCards.length - knowledgeLimit));
  let knowledgeMasteredCount = $derived(knowledgeCards.reduce((n, c) => n + c.mastered, 0));
  function gradeKnowledgeCard(cardId: string, qids: string[], level: KnowledgeSelfGrade) {
    const key = knowledgeKey(cardId);
    const prev = knowledgeGraded[key];
    // 同等级重复点击不重复落账，避免连点「记得」刷连对；已落账后再点「模糊」
    // 不改标记，避免 UI 与已落账状态矛盾。改主意切记得/忘了仍可纠正。
    if (prev === level) return;
    if (level === 'fuzzy' && (prev === 'remember' || prev === 'forgot')) return;
    const result = quizStore.knowledgeSelfGrade(qids, level);
    if (result.ok) knowledgeGraded[key] = level;
    if (result.notifyAutoClearedMistake) notifyGradeOutcome(result);
  }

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

  // Reset progressive render window whenever bank, mode, or filtered question set changes,
  // then lazily top up the initial 6-item viewport slice to RECITE_PAGE_SIZE after paint settles.
  $effect(() => {
    const _bankId = quizStore.bank?.id;
    const mode = quizStore.mode;
    const setIds = quizStore.currentSetIds;
    reciteLimit = RECITE_INITIAL_SIZE;
    void _bankId;
    if (mode !== 'recite' || setIds.length <= RECITE_INITIAL_SIZE) return;

    let rafId = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      timerId = setTimeout(() => {
        timerId = null;
        if (reciteLimit < RECITE_PAGE_SIZE) {
          reciteLimit = Math.min(setIds.length, RECITE_PAGE_SIZE);
        }
      }, 48);
    });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId !== null) clearTimeout(timerId);
    };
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

  const MODE_TABS: Array<{ id: StudyMode; label: string }> = [
    { id: 'practice', label: '刷题' },
    { id: 'recite', label: '背题' },
    { id: 'wrong', label: '错题' },
    { id: 'undone', label: '未做' },
  ];

  let shortcuts = $derived(syncStore.shortcuts);
  const windowsApp = isWindowsApp();
  let focusMode = $state(false);
  const canFocus = $derived(windowsApp && !loading && !loadError && !!quizStore.bank);
  const focusShortcut = $derived(canFocus && !Object.values(shortcuts).includes('F8'));
  function toggleFocus() {
    if (!canFocus) return;
    focusMode = !focusMode;
    if (focusMode && aiDrawerOpen) setAiDrawerOpen(false);
    // 从即将隐藏的模式栏进入专注时，后续 dialog 需要一个可归还的焦点。
    if (focusMode && document.activeElement?.closest('.quiz-topbar, .ai-edge-tab, .ai-explain-trigger, .ai-mobile-trigger')) {
      document.getElementById('windows-study')?.focus({ preventScroll: true });
    }
    if (!focusMode) void tick().then(() => refreshSegmentedControls());
  }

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
      if (online.current === false) return;
      cancelAutoNext();
      hidePopover(filterPopoverEl);
      hidePopover(sheetPopoverEl);
      hidePopover(morePopoverEl);
    }
    aiDrawerOpen = next;
    writeAiDrawerOpen(next);
  }

  export function visibleQuestionId(): string | null {
    // 背题和交卷复盘按滚动位置定位，currentIndex 只跟踪逐题作答。
    const review = quizStore.mode === 'mock' && quizStore.mockSubmitted;
    if (!review && quizStore.mode !== 'recite') return quizStore.currentQuestion?.id ?? null;
    if (typeof document !== 'undefined') {
      const prefix = review ? 'mock-q-' : 'q-';
      const cards = document.querySelectorAll<HTMLElement>('.q-item[id^="' + prefix + '"]');
      const threshold = (topbarHeight || 56) + 24;
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.top >= window.innerHeight) break;
        if (rect.bottom > threshold) {
          return card.id.slice(prefix.length);
        }
      }
    }
    return review ? null : quizStore.currentSet[0]?.id ?? null;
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

  const android = supportsVolumeKeys();
  let androidPaused = $state(false);
  $effect(() => {
    if (!android) return;
    return mountAndroidQuiz({
      setPaused(paused) {
        androidPaused = paused;
        if (paused) {
          cancelAutoNext();
          swipeTrack = null;
          swipePendingDx = null;
          if (swipeRaf) cancelAnimationFrame(swipeRaf);
          swipeRaf = 0;
          clearSwipeStyles();
        }
      },
      canUseVolume: () => syncStore.volumeKeys && quizStore.mode !== 'recite',
      turnPage(up) {
        // 只在本组内移动，锁题时双向拦截。勿复用末题会换组或交卷的按钮处理器。
        if (!quizStore.currentQuestion || loading || loadError || isAnyOverlayOpen() || searchOpen ||
            aiDrawerOpen || document.querySelector('.eh-ctx-menu') || quizStore.isNextLocked ||
            (quizStore.mode === 'mock' && quizStore.mockSubmitted) ||
            swipeTrack || swipeAnimating) return;
        cancelAutoNext();
        if (up !== syncStore.volumeKeysReversed) quizStore.prevQuestion();
        else quizStore.nextQuestion();
      },
    });
  });

  // Dismiss the mobile-only overflow tray cleanly if viewport widens to desktop layout.
  $effect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 768px)');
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
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.repeat) return;
      if (windowsApp) e.preventDefault();
      fallbackOpenPanel = null;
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
    if (!autoAnswer || loading || loadError || androidPaused) return;
    const question = quizStore.currentQuestion;
    const advance = quizStore.hasAnswered && !quizStore.isNextLocked;
    if (!question || (advance && !quizStore.canGoNext)) return;
    const step = () => {
      if (!autoAnswer || androidPaused || quizStore.currentQuestion !== question) return;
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
    const question = quizStore.currentQuestion;
    await runScopedDirectionalTransition(drillInnerEl, direction, async () => {
      if (android && (androidPaused || quizStore.currentQuestion !== question)) return;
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

      if (quizStore.mode !== expectedMode || autoAnswer || androidPaused) return;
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
    if (e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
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
    // The recite list is windowed: after a search jump raises reciteLimit, the
    // target row may need a few frames to mount and settle. Retry the scroll
    // across frames (and once more after layout settles) so the jump lands on
    // the question instead of stopping short.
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
    if (quizStore.dailyReviewActive) {
      if (!quizStore.goToQuestion(qid)) showToast(quizStore.isNextLocked ? '请先订正当前填空' : '这道题不在当前复习组内');
      return;
    }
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
    const mistakes = syncStore.getExamStats(bank.id).mistakes;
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

  let submitDialog = $state<HTMLDialogElement | null>(null);
  let confirmPaper = $state.raw<typeof quizStore.mockPaper | null>(null);
  $effect(() => {
    if (!confirmPaper) return;
    if (quizStore.mode !== 'mock' || quizStore.mockSubmitted || quizStore.mockPaper !== confirmPaper) {
      void closeDialog(submitDialog);
      return;
    }
    return registerOverlay(() => void closeDialog(submitDialog));
  });

  // 顶栏、答题卡、末题、回车和手势共用此入口。只在仍有空题时增加一次确认。
  function handleSubmitMock() {
    if (quizStore.mode !== 'mock' || quizStore.mockSubmitted || !quizStore.mockPaper.length) return;
    if (mockSummary.answeredCount < mockSummary.totalQuestions) {
      confirmPaper = quizStore.mockPaper;
      openDialog(submitDialog);
      return;
    }
    submitMock();
  }

  function finishSubmitDialog(action: 'jump' | 'submit') {
    if (!submitDialog?.open || confirmPaper !== quizStore.mockPaper || quizStore.mockSubmitted) return;
    confirmPaper = null;
    void closeDialog(submitDialog);
    if (action === 'jump') {
      const first = quizStore.mockPaper.findIndex(item => !quizStore.isMockQuestionAnswered(item.qid));
      if (first >= 0) quizStore.goToIndex(first);
      return;
    }
    submitMock();
  }

  function submitMock() {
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
        `已交卷 · 客观题 ${res.summary.objectiveScore}/${res.summary.objectiveMax} 分，请对主观题自评`,
        2800
      );
    }
    maybeShowExportDiscoveryToast('mock-submit', 3400);
  }

  function optionCssClass(
    question: Question,
    optKey: string,
    isReadonly = false,
    answerShown = false
  ): string {
    const qType = normalizeQuestionType(question.type);
    const normKey = normalizeOptionKey(optKey);
    const isCorrectOpt = correctOptionKeys(question).includes(normKey);

    if (isReadonly) {
      if (!answerShown) return 'opt-item is-readonly';
      return isCorrectOpt ? 'opt-item is-readonly opt-correct' : 'opt-item is-readonly opt-dim';
    }

    const isSelected = quizStore.selectedOptions.includes(normKey);
    const revealColors =
      quizStore.mode !== 'mock' && (quizStore.hasAnswered || quizStore.isAnswerVisible);
    if (!revealColors) {
      if (highlight && isCorrectOpt) return isSelected ? 'opt-item opt-hint selected' : 'opt-item opt-hint';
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

  function handleSubmitChoice() {
    const q = quizStore.currentQuestion;
    if (!q) return;
    const wasAnswered = quizStore.hasAnswered;
    const wasAnswerVisible = quizStore.isAnswerVisible;
    const res = normalizeQuestionType(q.type) === 'multi'
      ? quizStore.submitMultiAnswer() : quizStore.submitSingleAnswer();
    if (!res) return;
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
    const wasCleanPass =
      quizStore.hasAnswered && !quizStore.isNextLocked && quizStore.lastSubmissionCorrect === true;
    const wasAnswerVisible = quizStore.isAnswerVisible;
    const res = quizStore.submitBlankAnswer();
    if (quizStore.dailyReviewActive && !res.ok && !res.wrongIndices.length) {
      showToast('请先填写答案');
      return;
    }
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
      showToast('请先订正全部错误填空后再继续');
      return;
    }
    if (quizStore.canGoNext) {
      quizStore.nextQuestion();
    } else if (quizStore.dailyReviewActive) {
      const count = quizStore.dailyReviewAnswered;
      showToast('本组已复习 ' + count + ' / ' + quizStore.currentSetIds.length + ' 题');
      onBackHome();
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

  // Right swipe confirms or advances, left goes back. Vertical page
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
    if (swipePendingDx === null || !drillInnerEl || !swipeMotionOk()) return;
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
      const sign = Math.sign(dx);
      const question = quizStore.currentQuestion;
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
      if (androidPaused || !el.isConnected || quizStore.currentQuestion !== question) {
        out.cancel();
        return;
      }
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
    if (!syncStore.swipeConfirm || e.pointerType !== 'touch' || swipeTrack || swipeAnimating) return;
    if (aiDrawerOpen || isAnyOverlayOpen()) return;
    // Leave screen-edge gestures to the browser (back/forward navigation).
    if (e.clientX < 24 || e.clientX > window.innerWidth - 24) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // Inputs, editable text, and horizontally scrollable blocks (code,
    // tables, widgets) own their horizontal drags.
    if (target.closest('input, textarea, select, [contenteditable="true"], pre, table')) return;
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
      cancelAutoNext();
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
      syncStore.swipeConfirm && e.type !== 'pointercancel' &&
      elapsed <= 1200 &&
      Math.abs(dx) >= Math.abs(dy) * 1.4 &&
      (Math.abs(dx) >= 52 || flick);
    if (!commit) {
      snapSwipeBack(dx);
      return;
    }
    // The release would otherwise click whatever option sits under the finger.
    suppressSwipeClickUntil = performance.now() + 450;
    if (dx < 0 && quizStore.canGoPrev) {
      void animateSwipeOutIn('backward', dx, velocity);
    } else if (dx > 0 && handleEnterAction('swipe') && quizStore.canGoNext) {
      void animateSwipeOutIn('forward', dx, velocity);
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
    if (android && isAndroidComposition(e)) {
      quizStore.setBlankInput(bIdx, el.value);
      return;
    }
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

  function handleBlankKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229 || (android && isAndroidComposition(e))) return;
    // 只拦 Enter 连发（连环提交/跳题）；退格等编辑键的长按连删要保留。
    if (e.repeat && e.key === 'Enter') {
      e.preventDefault();
      return;
    }
    // Grouped digits: Backspace/Delete landing on a grouping space would be
    // undone by re-formatting; remove the neighbouring digit instead.
    if ((e.key === 'Backspace' || e.key === 'Delete') && e.currentTarget instanceof HTMLInputElement) {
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
      handleEnterAction();
    }
  }

  // A true result requests navigation. Only the keyboard may cross set/paper boundaries.
  function handleEnterAction(source: 'keyboard' | 'swipe' = 'keyboard'): boolean {
    const q = quizStore.currentQuestion;
    if (!q || quizStore.mode === 'recite' || (quizStore.mode === 'mock' && quizStore.mockSubmitted)) return false;
    if (quizStore.isDrillMode) {
      const type = normalizeQuestionType(q.type);
      const single = type === 'single' || type === 'judge';
      // A pending selection can survive re-enabling instant grading mid-question.
      if (!quizStore.hasAnswered && (type === 'multi' || (single &&
          (!syncStore.instantGrade || quizStore.selectedOptions.length > 0)))) {
        if (quizStore.selectedOptions.length) handleSubmitChoice();
        else showToast('请至少选择一个选项');
        return false;
      }
      if (type === 'blank' && (!quizStore.hasAnswered || quizStore.isNextLocked)) {
        handleSubmitBlank();
        return false;
      }
      if (isSubjectiveType(type) && !quizStore.isAnswerVisible && !quizStore.hasAnswered) {
        quizStore.showAnswer();
        return false;
      }
    }
    if (source === 'keyboard') handleNextAction();
    return true;
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    // 长按连发不算多次按键：否则长按方向键/Enter 连跳多题、长按选项键多选反复 toggle。
    if (e.isComposing || e.keyCode === 229 || e.repeat) return;

    const target = e.target as HTMLElement | null;
    const isTyping =
      target !== null &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
    const openDialog = document.querySelector('dialog[open]');
    const hasOpenPopover = hasNativePopover
      ? Boolean(
          filterPopoverEl?.matches(':popover-open') ||
            sheetPopoverEl?.matches(':popover-open') ||
            morePopoverEl?.matches(':popover-open')
        )
      : fallbackOpenPanel !== null;

    if (windowsApp) {
      // 先让原生控件和上层浮窗消费按键，尤其是模式标签上的方向键和按钮上的 Enter。
      if (e.defaultPrevented || openDialog || hasOpenPopover || document.querySelector('.eh-ctx-menu')) return;
      // 鼠标点选后焦点仍在选项上，Enter 要继续提交或前进。空格仍可激活选项。
      const control = target?.closest?.('button, summary, a[href]');
      if (control && (e.key === ' ' || (e.key === 'Enter' && !control.matches('.opt-item')))) return;
      const drawerVisible = aiDrawerOpen && quizStore.mode !== 'mock';
      if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !drawerVisible &&
          ((e.key === 'F8' && focusShortcut) || (e.key === 'Escape' && focusMode && canFocus))) {
        e.preventDefault();
        toggleFocus();
        return;
      }
    }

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
      const optKey = resolveOptionByShortcut(quizStore.getDisplayOptions(q), shortcuts, normKey);
      if (optKey) {
        e.preventDefault();
        handleOptionClick(optKey);
        return;
      }
    }

    if (normKey === shortcuts.submitOrNext) {
      e.preventDefault();
      handleEnterAction();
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

    if (normKey === shortcuts.selfCorrect || normKey === shortcuts.selfWrong) {
      e.preventDefault();
      if (quizStore.dailyReviewActive && (!isSubjectiveType(qType) || !quizStore.isAnswerVisible || quizStore.hasAnswered)) {
        if (!quizStore.hasAnswered) showToast(isSubjectiveType(qType) ? '请先对照参考答案自评' : '复习时客观题以首次提交为准');
        return;
      }
      // 自评只对主观题、已作答或已看答案的题生效；客观题未答按 E/W 不能直接判分，
      // 否则与选项键相邻的 W 一误触就污染错题本/掌握状态。管理员辅助模式数据隔离，
      // 高亮下手动判分是其既定用法，放行。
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

  function getQuestionTopicLabel(q: Question, qType: ReturnType<typeof normalizeQuestionType>): string {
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

<!-- 极简单行顶部栏：模式切换 + 筛选 / 答题卡 / 搜索 / 设置（不放独立快捷键按钮） -->
<header class="topbar quiz-topbar" hidden={focusMode && canFocus} bind:offsetHeight={topbarHeight}>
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

    {#if quizStore.dailyReviewActive}
      <strong class="text-sm">每日复习</strong>
    {:else if quizStore.mode !== 'mock'}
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
            onclick={() => handleModeSwitch(tab.id)}
            onkeydown={(e) => handleModeKeydown(e, idx)}
          >
            {tab.label}
          </button>
        {/each}
      </div>
    {/if}

    <div class="quiz-topbar-right">
      {#if quizStore.mode !== 'mock' && !quizStore.dailyReviewActive}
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

      {#if !quizStore.dailyReviewActive}
        <CheckpointPanel bind:this={checkpointPanel} {onModeSync} />
      {/if}

      <button
        type="button"
        class="btn btn-sm quiz-tool-btn quiz-tool-iconable quiz-search-btn"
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
  {#if quizStore.bank && !quizStore.dailyReviewActive && (filterPopoverOpen || (!hasNativePopover && fallbackOpenPanel === 'filter'))}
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
      onJumpQuestion={(idx, qid) => void handleSheetJump(idx, qid)}
      onSubmitMock={handleSubmitMock}
      onRedrawMock={handleRedrawMock}
    >
      {#snippet compactTools()}
        <!-- 背题没有底栏「更多」，窄触屏统一在答题卡里保留收起的工具。 -->
        {#if quizStore.mode !== 'mock'}
          <div class="sheet-compact-tools">
            {#if !quizStore.dailyReviewActive}
            <button type="button" class="btn"
              {...networkButton(!syncStore.user || online.current !== false, '节点保存与复原')}
              onclick={() => { hidePopover(sheetPopoverEl); void checkpointPanel?.show(); }}>节点</button>
            {/if}
            <button type="button" class="btn sheet-search-btn"
              onclick={() => { hidePopover(sheetPopoverEl); searchOpen = true; }}>搜索</button>
          </div>
        {/if}
      {/snippet}
    </AnswerSheetPopover>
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
    <div class="popover-panel-inner">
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

      <div class="popover-scroll more-sheet-scroll">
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
              onChange={(next) => {
                syncStore.updateFilter({ autoNextOnCorrect: next });
                showToast('设置已保存，即时生效', 1400);
              }}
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

        {#if !quizStore.dailyReviewActive}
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
        {/if}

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
    </div>
  {/if}
</div>

<main class="quiz-shell" class:windows-focused={canFocus && focusMode} id="main-content" oncontextmenu={handleQuizContextMenu}>
  {#if canFocus}
    <StudyBar focused={focusMode} toggle={toggleFocus} shortcut={focusShortcut} />
  {/if}
  <h1 class="visually-hidden">
    {quizStore.activeMockPaperTitle
      ? `${quizStore.activeMockPaperTitle} · ${quizStore.bank?.title ?? '学习空间'}`
      : (quizStore.bank?.title ?? '刷题空间')}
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
    {#if quizStore.mode === 'recite'}
      <!-- ==================== 背题模式：无答题框，单题与全局眼睛显隐 ==================== -->
      <section class="recite-container" aria-label="背题列表">
        <div class="recite-toolbar">
          <div class="text-sm font-semibold" style="color: var(--text-2);">
            {quizStore.bank.title} · 共 {quizStore.currentSet.length} 题
            {#if reciteView === 'knowledge'}
              · {knowledgeCards.length} 个知识点 · 已掌握 {knowledgeMasteredCount}/{quizStore.currentSet.length} 题
            {/if}
          </div>

          <div class="recite-view-switch" role="group" aria-label="背题方式">
            <button type="button" class:active={reciteView === 'classic'} aria-pressed={reciteView === 'classic'} onclick={() => setReciteView('classic')}>原版</button>
            <button type="button" class:active={reciteView === 'knowledge'} aria-pressed={reciteView === 'knowledge'} onclick={() => setReciteView('knowledge')}>知识点</button>
          </div>

          {#if reciteView === 'classic'}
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
          {/if}
        </div>

        {#if quizStore.currentSet.length === 0}
          <div class="empty-state">
            <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg></div>
            <p class="empty-state-title">当前筛选下暂无题目</p>
            <p class="empty-state-hint">章节、题型或掌握状态的组合把题目都滤掉了，放宽筛选就能继续。</p>
            <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>
              重置筛选
            </button>
          </div>
        {:else if reciteView === 'knowledge'}
          <!-- 知识点记忆：先回忆要点，再展开核对，自评落账到掌握/错题状态 -->
          {#if !knowledgeHintSeen}
            <div class="knowledge-hint">
              <span>先回忆要点，再展开核对并自评。</span>
              <button type="button" class="btn btn-sm btn-ghost" onclick={dismissKnowledgeHint}>知道了</button>
            </div>
          {/if}
          {#each knowledgeVisibleCards as card (card.id)}
            {@const stateKey = knowledgeKey(card.id)}
            {@const expanded = Boolean(knowledgeExpanded[stateKey])}
            {@const graded = knowledgeGraded[stateKey]}
            <article class="knowledge-card">
              <div class="knowledge-head">
                <h3>{card.title}</h3>
                <span class="knowledge-meta">
                  {#if card.topic && card.topic !== card.title}{card.topic} · {/if}
                  关联 {card.questions.length} 题 · 已掌握 {card.mastered}
                </span>
              </div>
              <div class="knowledge-progress" aria-hidden="true">
                <span style={`transform: scaleX(${card.questions.length ? card.mastered / card.questions.length : 0})`}></span>
              </div>
              {#if !expanded}
                <button type="button" class="btn btn-sm btn-primary" aria-expanded="false" onclick={() => (knowledgeExpanded[stateKey] = true)}>展开要点</button>
              {:else}
                {#if card.points.length > 0}
                  <ul class="knowledge-points">
                    {#each card.points as point (point)}<li>{point}</li>{/each}
                  </ul>
                {/if}
                {#if card.pitfalls.length > 0}
                  <div class="knowledge-pitfalls">
                    <span>易错点</span>
                    <ul>{#each card.pitfalls as pitfall (pitfall)}<li>{pitfall}</li>{/each}</ul>
                  </div>
                {/if}
                <div class="knowledge-questions">
                  {#each card.questions as q (q.id)}
                    {@const qType = normalizeQuestionType(q.type)}
                    <div class="knowledge-q">
                      <RichText text={q.stem} widgets={quizStore.getWidgetsForQuestion(q.id)} class="q-stem" />
                      {#if q.options && q.options.length > 0}
                        <div
                          class="opt-list"
                          class:is-multi={qType === 'multi'}
                          class:tf-grid={qType === 'judge'}
                        >
                          {#each q.options as opt (opt.key)}
                            <div class={optionCssClass(q, opt.key, true, true)}>
                              <span class="opt-key">{opt.key}</span>
                              <RichText class="opt-text" text={opt.text} widgets={quizStore.getWidgetsForQuestion(q.id)} readOnly />
                            </div>
                          {/each}
                        </div>
                      {/if}
                      <AnswerBox question={q} mode="recite" visible={true} showPeekToggle={false} widgets={quizStore.getWidgetsForQuestion(q.id)} />
                    </div>
                  {/each}
                </div>
                <div class="knowledge-grade" role="group" aria-label="自评掌握程度">
                  <button type="button" class="btn btn-sm" class:btn-primary={graded === 'remember'} aria-pressed={graded === 'remember'} onclick={() => gradeKnowledgeCard(card.id, card.questions.map((q) => q.id), 'remember')}>记得</button>
                  <button type="button" class="btn btn-sm" class:btn-primary={graded === 'fuzzy'} aria-pressed={graded === 'fuzzy'} onclick={() => gradeKnowledgeCard(card.id, card.questions.map((q) => q.id), 'fuzzy')}>模糊</button>
                  <button type="button" class="btn btn-sm" class:btn-primary={graded === 'forgot'} aria-pressed={graded === 'forgot'} onclick={() => gradeKnowledgeCard(card.id, card.questions.map((q) => q.id), 'forgot')}>忘了</button>
                  <button type="button" class="btn btn-sm btn-ghost" aria-expanded="true" onclick={() => (knowledgeExpanded[stateKey] = false)}>收起</button>
                </div>
              {/if}
            </article>
          {/each}
          {#if knowledgeRemainingCount > 0}
            <div class="recite-load-more">
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => {
                  knowledgeLimit = Math.min(knowledgeCards.length, knowledgeLimit + KNOWLEDGE_PAGE_SIZE);
                }}
              >
                继续加载（剩余 {knowledgeRemainingCount} 个知识点）
              </button>
            </div>
          {/if}
        {:else}
          {#each reciteVisibleItems as q, idx (q.id)}
            {@const qType = normalizeQuestionType(q.type)}
            {@const topicLabel = getQuestionTopicLabel(q, qType)}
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
                  <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[questionFilterType(q)]}</span>
                  {#if topicLabel}
                    <span class="q-topic-tag">{topicLabel}</span>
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
                    class="ai-explain-trigger"
                    aria-label="查看本题 AI 讲解"
                    aria-controls="ehAiDrawer"
                    {...networkButton(online.current, '直接打开 AI 讲解本题')}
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
                  <button
                    type="button"
                    class="ai-mobile-trigger"
                    {...networkButton(online.current)}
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

              <div class="quiz-question-content" data-ai-qid={q.id}>
                <RichText text={q.stem} widgets={quizStore.getWidgetsForQuestion(q.id)} class="q-stem" />

                {#if q.options && q.options.length > 0}
                  <div
                    class="opt-list"
                    class:is-multi={qType === 'multi'}
                    class:tf-grid={qType === 'judge'}
                  >
                    {#each q.options as opt (opt.key)}
                      <div class={optionCssClass(q, opt.key, true, isAnsVisible)}>
                        <span class="opt-key">{opt.key}</span>
                        <RichText class="opt-text" text={opt.text} widgets={quizStore.getWidgetsForQuestion(q.id)} readOnly />
                      </div>
                    {/each}
                  </div>
                {/if}

                <AnswerBox
                  question={q}
                  mode="recite"
                  visible={isAnsVisible}
                  showPeekToggle={false}
                  widgets={quizStore.getWidgetsForQuestion(q.id)}
                />
              </div>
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

        <footer class="eh-subtle-footer" aria-label="快捷操作提示">
          <span>按 <kbd>Shift</kbd>+<kbd>E</kbd> 或 <kbd>{modKey}</kbd>+<kbd>P</kbd> 导出背诵版试卷 · <kbd>{modKey}</kbd>+<kbd>K</kbd> 命令面板 · <kbd>?</kbd> 快捷键</span>
        </footer>
      </section>
    {:else if quizStore.mode === 'mock' && quizStore.mockSubmitted}
      <!-- ==================== 期末模拟卷：交卷估分与全卷核对自评 ==================== -->
      <MockReviewView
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
        aria-label={syncStore.swipeConfirm ? '题目区域，右滑确认或下一题，左滑上一题' : '题目区域'}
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
            {@const qType = normalizeQuestionType(q.type)}
            {@const topicLabel = getQuestionTopicLabel(q, qType)}
            {@const mockItem = quizStore.currentMockItem}
            {@const displayedOptions = quizStore.getDisplayOptions(q)}

            {#if quizStore.dailyReviewActive}
              <div class="text-sm mb-3" role="status">
                {quizStore.dailyReviewKind(q.id) === 'due' ? '隔日复测' : '错题复习'} · 本组已复习 {quizStore.dailyReviewAnswered}/{quizStore.currentSet.length}
                {#if isSubjectiveType(qType)} · 主观题自评{/if}
                {#if quizStore.dailyReviewStorageError}<p>复测记录暂未保存，刷新后可能丢失。</p>{/if}
                {#if quizStore.hasPeeked && !isSubjectiveType(qType)}<p>已提前查看答案，本题不计入复测。</p>{/if}
              </div>
            {/if}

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
                <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[questionFilterType(q)]}</span>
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
                  <button
                    type="button"
                    class="ai-explain-trigger"
                    aria-label="查看本题 AI 讲解"
                    aria-controls="ehAiDrawer"
                    {...networkButton(online.current, '直接打开 AI 讲解本题')}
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
                  <button
                    type="button"
                    class="ai-mobile-trigger"
                    {...networkButton(online.current)}
                    aria-label="打开 AI 辅导"
                    aria-expanded={aiDrawerOpen}
                    aria-controls="ehAiDrawer"
                    onclick={() => handleOpenAiForQuestion()}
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
                {/if}
                <span class="drill-count">
                  {quizStore.currentIndex + 1} / {quizStore.currentSet.length}
                </span>
              </div>
            </div>

            <div class="quiz-question-content" data-ai-qid={q.id}>
              <RichText text={q.stem} widgets={quizStore.getWidgetsForQuestion(q.id)} class="drill-stem" />

              <!-- 答题交互区：按题型分支 -->
            {#if qType === 'single' || qType === 'judge'}
              <div
                class="opt-list"
                class:tf-grid={qType === 'judge' && displayedOptions.length === 2}
              >
                {#each displayedOptions as opt (opt.originKey)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.originKey)}
                    class:is-readonly={quizStore.mode !== 'mock' && quizStore.hasAnswered}
                    onclick={() => handleOptionClick(opt.originKey)}
                  >
                    <span class="opt-key">{opt.displayKey}</span>
                    <RichText class="opt-text" text={opt.text} widgets={quizStore.getWidgetsForQuestion(q.id)} readOnly />
                  </button>
                {/each}
              </div>
              {#if quizStore.mode !== 'mock' && !quizStore.hasAnswered && quizStore.selectedOptions.length > 0}
                <div class="mt-3 flex justify-end">
                  <button type="button" class="btn btn-primary" onclick={handleSubmitChoice}>提交</button>
                </div>
              {/if}
            {:else if qType === 'multi'}
              <div class="opt-list is-multi">
                {#each displayedOptions as opt (opt.originKey)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.originKey)}
                    class:is-readonly={quizStore.mode !== 'mock' && quizStore.hasAnswered}
                    onclick={() => handleOptionClick(opt.originKey)}
                  >
                    <span class="opt-key">{opt.displayKey}</span>
                    <RichText class="opt-text" text={opt.text} widgets={quizStore.getWidgetsForQuestion(q.id)} readOnly />
                  </button>
                {/each}
              </div>
              {#if quizStore.mode !== 'mock' && !quizStore.hasAnswered}
                <div class="mt-3 flex justify-end">
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={quizStore.selectedOptions.length === 0}
                    onclick={handleSubmitChoice}
                  >
                    提交多选 ({quizStore.selectedOptions.length})
                  </button>
                </div>
              {/if}
            {:else if qType === 'blank'}
              {@const blanks = getExpectedBlanks(q)}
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
                        oncompositionend={android ? (e) => handleBlankInput(bIdx, e) : undefined}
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
              />
            {/if}
            </div>

            {#if quizStore.dailyReviewActive}
              {#if quizStore.dailyReviewAnswered === quizStore.currentSet.length && !quizStore.isNextLocked}
                <div class="set-complete-strip" role="status">
                  <span>本组复习完成 · 首次复习和未通过的复测将在明天再测</span>
                  <button type="button" class="btn btn-sm" onclick={onBackHome}>返回科目</button>
                </div>
              {/if}
            {:else if quizStore.mode !== 'mock'}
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
              上一题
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
                <span class="drill-more-label">更多</span>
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

            <button
              type="button"
              class="btn btn-primary drill-next-btn"
              disabled={!quizStore.currentQuestion || quizStore.isNextLocked}
              onclick={handleNextAction}
            >
              {#if quizStore.mode === 'mock'}
                {quizStore.canGoNext ? '下一题 →' : '交卷估分'}
              {:else if quizStore.isNextLocked}
                先订正填空
              {:else if quizStore.canGoNext}
                下一题 →
              {:else if quizStore.dailyReviewActive}
                {quizStore.dailyReviewAnswered === quizStore.currentSet.length ? '完成复习' : '结束复习'}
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

<dialog bind:this={submitDialog} class="eh-dialog" closedby="any" aria-labelledby="submit-mock-title"
  aria-describedby="submit-mock-message" onclose={() => (confirmPaper = null)}>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 class="eh-modal-title" id="submit-mock-title">还有 {mockSummary.totalQuestions - mockSummary.answeredCount} 题未答</h2>
      <button type="button" class="eh-icon-close" aria-label="继续作答" onclick={() => void closeDialog(submitDialog)}>×</button>
    </div>
    <p id="submit-mock-message">已答 {mockSummary.answeredCount} / {mockSummary.totalQuestions} 题。交卷后无法修改答案，未答的客观题计 0 分，主观题可对照答案自评。</p>
    <div class="eh-modal-foot flex-wrap">
      <button type="button" class="btn" onclick={() => finishSubmitDialog('submit')}>仍然交卷</button>
      <button type="button" class="btn btn-primary" onclick={() => finishSubmitDialog('jump')}>去第一道未答题</button>
    </div>
  </div>
</dialog>

<SearchModal
  open={searchOpen}
  bank={quizStore.dailyReviewActive && quizStore.bank ? { ...quizStore.bank, questions: quizStore.currentSet } : quizStore.bank}
  onClose={() => (searchOpen = false)}
  onSelectQuestion={(qid) => void jumpToQuestionFromSearch(qid)}
  {onOpenExport}
/>

{#if quizStore.bank && quizStore.mode !== 'mock' && aiTargetQuestion && !(focusMode && canFocus)}
  <AiPanel
    bankId={quizStore.getOwnerBankId(aiTargetQuestion.id) || quizStore.bank.id}
    question={aiTargetQuestion}
    optionOrder={aiOptionOrder}
    questionLabel={aiTargetLabel}
    open={aiDrawerOpen && online.current !== false}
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

{#if selectionPill && quizStore.mode !== 'mock' && !(focusMode && canFocus)}
  <button
    type="button"
    class="ai-sel-pill"
    {...networkButton(online.current)}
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
