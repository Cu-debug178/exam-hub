<script lang="ts">
  import { online } from 'svelte/reactivity/window';
  import { networkButton, OFFLINE_HINT } from './lib/online-status';
  import { overlayStack, registerOverlay } from './lib/overlay-stack';
  import { detectEinkDevice, isAppShell, isWindowsApp } from './lib/platform-adapter';
  import ReviewButton from './components/windows/ReviewButton.svelte';
  import { setContext, tick, untrack } from 'svelte';
  import { MODES } from '../shared/sync-validation';
  import { isMember } from '../shared/validation';
  import type { AnnouncementRecord, FeedbackContext, FilterQuestionType, StudyMode, UserSettingsRecord } from '../shared/types';
  import AnnouncementModals from './components/AnnouncementModals.svelte';
  import CommandPaletteModal from './components/CommandPaletteModal.svelte';
  import ExportContextMenu from './components/export/ExportContextMenu.svelte';
  import KeyboardHelpModal from './components/KeyboardHelpModal.svelte';
  import LazyView from './components/LazyView.svelte';
  import SettingsModal, { type SettingsSection } from './components/SettingsModal.svelte';
  import type ExportModalType from './components/ExportModal.svelte';
  import {
    ANNOUNCEMENT_LEVEL_LABELS,
    formatAnnouncementExcerpt,
    isAnnouncementSeen,
    pickAutoModalAnnouncement,
    loadActiveAnnouncements,
    matchesAnnouncementScope,
    readSeenAnnouncements,
    writeSeenAnnouncements,
    type SeenAnnouncementMap,
  } from './lib/announcements';
  import {
    AUTHORITATIVE_MOCK_ID,
    consumeMemoryHitPreloadFlag,
    findSubjectById,
    findSubjectForBank,
    getCachedExamBank,
    getCatalogBudgetLevel,
    getSubjectPrimaryBankId,
    invalidateBankCache,
    isCatalogDegraded,
    loadCatalog,
    loadExamBankById,
    loadExamBankWithMeta,
    QUESTION_TYPE_BOOK_ORDER,
    resolveBankTitleFromCatalog,
    scheduleBootPreload,
    scheduleIdleSubjectPreload,
    STUDY_MODE_LABELS,
    type BankCatalog,
  } from './lib/banks';
  import {
    markExportDiscovered,
    type ExportContextMenuRequest,
    type ExportOpenOverrides,
  } from './lib/export/discoverability';
  import type { ExportContext } from './lib/export/types';
  import { normalizeRoomCode, PK_ROOM_CODE_RE } from './lib/pk';
  import { featureStore, loadFeatureFlags } from './lib/features.svelte';
  import { shouldAutoShowGuide } from './lib/guide-preference';
  import { normalizeKeyEvent } from './lib/shortcuts';
  import { reportBankLoadMetric, reportVisitHeartbeat } from './lib/telemetry';
  import { applyCursorGlowToDom, applyThemeToDom } from './lib/eink';
  import {
    attachCursorGlow,
    attachStickyTopbar,
    runDirectionalViewTransition,
    showToast,
  } from './lib/modern-ui';
  import Home from './pages/Home.svelte';
  import { pkLobbyStore } from './lib/pk-lobby.svelte';
  import Quiz from './pages/Quiz.svelte';
  import SubjectSpace, { type GenerateMockPayload } from './pages/SubjectSpace.svelte';
  import type { ExamBank } from '../shared/types';
  import { mockPaperStore, type SavedMockPaper } from './stores/mock-papers.svelte';
  import { quizStore, type FilterPreset } from './stores/quiz.svelte';
  import { syncStore, type RemoteResumeAnchor } from './stores/sync.svelte';
  import { dailyReviewPreferenceKey, reviewBankAllowed, type ReviewItem } from './lib/daily-review';

  type ActiveView = 'home' | 'subject' | 'quiz' | 'pk' | 'pk-lobby' | 'admin' | 'guide';

  // 独立只读窗口也复用 RichText，渲染器自身不能初始化主应用的同步仓库。
  setContext('widgetsEnabled', () => syncStore.widgetsEnabled);
  let view = $state<ActiveView>(
    isAdminPathname() ? 'admin' : isGuidePathname() ? 'guide' : 'home'
  );
  let guideTopbarHeight = $state(0);
  let activeSubjectId = $state<string | null>(null);
  let activeExamId = $state<string | null>(null);
  let activePkRoom = $state<string | null>(null);
  let pkEntryOpen = $state(false);
  let pkInitialBankId = $state<string | null>(null);
  let adminComponentPromise = $derived(
    view === 'admin' ? import('./pages/Admin.svelte').then((m) => m.default) : null
  );

  let catalog = $state<BankCatalog | null>(null);
  let catalogLoading = $state(false);
  let catalogError = $state<string | null>(null);
  const DEGRADED_BANNER_DISMISSED_KEY = 'exam_hub_degraded_banner_dismissed';
  function readDegradedBannerDismissed(): boolean {
    if (typeof sessionStorage === 'undefined') return false;
    try {
      return sessionStorage.getItem(DEGRADED_BANNER_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  }
  let catalogDegraded = $state(false);
  let catalogBudgetLevel = $state(0);
  let degradedBannerDismissed = $state(readDegradedBannerDismissed());

  function dismissDegradedBanner() {
    degradedBannerDismissed = true;
    try {
      sessionStorage.setItem(DEGRADED_BANNER_DISMISSED_KEY, '1');
    } catch {
      // Ignore sessionStorage errors in restricted/private browsing contexts.
    }
  }

  let bankLoading = $state(false);
  let bankLoadError = $state<string | null>(null);
  let dailyReviewVersion = $state<string | null>(null);
  let quizView = $state<ReturnType<typeof Quiz>>();

  let settingsOpen = $state(false);
  let settingsSection = $state<SettingsSection>('account');
  let feedbackContext = $state<FeedbackContext>({ page: 'home' });
  let guideOpen = $state(false);
  let kbdHelpOpen = $state(false);
  let cmdPaletteOpen = $state(false);

  // 导出弹窗按需懒加载：首屏零导出代码，首次触发 Shift+E / Cmd+K / Cmd+P / 右键时加载
  let exportOpen = $state(false);
  let exportOverrides = $state<ExportOpenOverrides>({});
  let ExportModalComponent = $state<typeof ExportModalType | null>(null);
  let bootRouteApplied = false;
  let studyRevision = 0;
  let exportLoadPromise: Promise<void> | null = null;
  let contextMenuReq = $state<ExportContextMenuRequest | null>(null);
  let paletteJumpReq = $state<{ qid: string; seq: number } | null>(null);
  let paletteJumpSeq = 0;

  // Active site announcements & per-browser seen version map (`id -> version`).
  let announcements = $state<AnnouncementRecord[]>([]);
  let seenAnnouncements = $state<SeenAnnouncementMap>(readSeenAnnouncements());
  let noticeCenterOpen = $state(false);
  let noticeCenterFocusId = $state<number | null>(null);
  let lastAnnouncementsFetchAt = 0;

  const THEME_CYCLE: UserSettingsRecord['theme'][] = ['light', 'dark', 'eink'];
  const THEME_LABEL_MAP: Record<UserSettingsRecord['theme'], string> = {
    light: '浅色',
    dark: '深色',
    eink: '水墨屏',
  };
  const VALID_TYPES = new Set<string>(QUESTION_TYPE_BOOK_ORDER);

  // Detect e-ink hardware once so untouched default settings respect dedicated e-ink readers.
  const initialDeviceEink = detectEinkDevice();

  // Track primitive theme/glow signals so toggling `answerFormat` never re-runs root DOM writes.
  let hasExplicitSettings = $derived(syncStore.settings.updatedAt > 0);
  $effect(() => {
    const t = syncStore.theme;
    const effective = !hasExplicitSettings && initialDeviceEink && t === 'light' ? 'eink' : t;
    applyThemeToDom(effective);
    applyCursorGlowToDom(syncStore.cursorGlowEnabled, effective === 'eink');
  });

  let activeSubject = $derived(findSubjectById(activeSubjectId, catalog));
  let paletteBank = $derived(view !== 'quiz' || !quizStore.bank ? null : quizStore.dailyReviewActive
    ? { ...quizStore.bank, questions: quizStore.currentSet } : quizStore.bank);

  $effect(() => {
    if (!quizStore.dailyReviewActive) return;
    if (view !== 'quiz') {
      untrack(() => quizStore.leaveDailyReview());
      return;
    }
    const entry = activeSubject?.banks.find((item) => item.id === activeExamId);
    if (!entry || !reviewBankAllowed(entry, AUTHORITATIVE_MOCK_ID) || entry.contentVersion !== dailyReviewVersion) {
      untrack(() => {
        // 清单变化后重新安排题组，避免继续提交刚撤下或已更新的题。
        void handleBackFromQuiz();
        showToast('题库目录已更新，请重新开始复习');
      });
    }
  });

  async function fetchCatalog(forceRefresh = false): Promise<BankCatalog | null> {
    catalogLoading = true;
    catalogError = null;
    try {
      catalog = await loadCatalog(undefined, { forceRefresh });
      catalogDegraded = isCatalogDegraded();
      catalogBudgetLevel = getCatalogBudgetLevel();
      if (!catalogDegraded && degradedBannerDismissed) {
        degradedBannerDismissed = false;
        try {
          sessionStorage.removeItem(DEGRADED_BANNER_DISMISSED_KEY);
        } catch {
          // Ignore sessionStorage errors.
        }
      }
      if (forceRefresh && ((view === 'quiz' && activeExamId && !findSubjectForBank(activeExamId, catalog)) ||
        (view === 'subject' && activeSubjectId && !findSubjectById(activeSubjectId, catalog)))) {
        await backToHome({ pushHistory: false, animate: false });
      }
      return catalog;
    } catch (err) {
      catalogError = err instanceof Error ? err.message : '加载目录失败';
      return null;
    } finally {
      catalogLoading = false;
    }
  }

  async function fetchAnnouncements(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastAnnouncementsFetchAt < 60_000) return;
    lastAnnouncementsFetchAt = now;
    try {
      announcements = await loadActiveAnnouncements();
    } catch {
      // Non-critical: keep existing announcement list silently on transient network error.
    }
  }

  // Web 保持浏览器原有前进/后退语义。每层独立订阅，底层内容变化不会把它提到栈顶。
  if (isAppShell()) overlayStack.bindHistory(window.history);
  $effect(() => {
    if (settingsOpen) return registerOverlay(() => (settingsOpen = false));
  });
  $effect(() => {
    if (exportOpen) return registerOverlay(() => (exportOpen = false));
  });
  $effect(() => {
    if (guideOpen) return registerOverlay(() => (guideOpen = false));
  });
  $effect(() => {
    if (pkEntryOpen) return registerOverlay(() => (pkEntryOpen = false));
  });
  $effect(() => {
    if (kbdHelpOpen) return registerOverlay(() => (kbdHelpOpen = false));
  });
  $effect(() => {
    if (cmdPaletteOpen) return registerOverlay(() => (cmdPaletteOpen = false));
  });

  function markAnnouncementSeen(item: AnnouncementRecord) {
    const key = String(item.id);
    if ((seenAnnouncements[key] ?? 0) >= item.version) return;
    const next: SeenAnnouncementMap = { ...seenAnnouncements, [key]: item.version };
    seenAnnouncements = next;
    writeSeenAnnouncements(next);
  }

  function markAllAnnouncementsSeen() {
    if (announcements.length === 0) return;
    const next: SeenAnnouncementMap = { ...seenAnnouncements };
    let changed = false;
    for (const item of announcements) {
      const key = String(item.id);
      if ((next[key] ?? 0) < item.version) {
        next[key] = item.version;
        changed = true;
      }
    }
    if (!changed) return;
    seenAnnouncements = next;
    writeSeenAnnouncements(next);
  }

  function openNoticeCenter(focusId: number | null = null) {
    noticeCenterFocusId = focusId;
    noticeCenterOpen = true;
  }

  function handleAnnouncementAction(item: AnnouncementRecord) {
    const url = (item.actionUrl ?? '').trim();
    if (!url || typeof window === 'undefined') return;
    if (url.startsWith('/') && !url.startsWith('//')) {
      overlayStack.writeRoute(url, true);
      void applyRouteFromUrl(true);
      return;
    }
    if (/^https?:\/\//i.test(url)) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  function isAdminPathname(): boolean {
    if (typeof window === 'undefined') return false;
    return /^\/admin(\/|$)/.test(window.location.pathname);
  }

  function isGuidePathname(): boolean {
    return typeof window !== 'undefined' && /^\/guide\/?$/.test(window.location.pathname);
  }

  function syncUrl(
    params: {
      subject?: string | null;
      exam?: string | null;
      mode?: StudyMode | null;
      type?: FilterQuestionType | null;
      paper?: string | null;
      pk?: string | null;
      lobby?: boolean;
      daily?: boolean;
      pathname?: string | null;
    },
    push = false
  ) {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (params.pathname !== undefined && params.pathname !== null) {
        url.pathname = params.pathname;
      } else if (isAdminPathname() || isGuidePathname()) {
        url.pathname = '/';
      }
      const setOrDel = (k: string, v: string | null | undefined) => {
        if (v) url.searchParams.set(k, v);
        else url.searchParams.delete(k);
      };
      setOrDel('pk', params.pk);
      setOrDel('lobby', params.lobby ? '1' : null);
      setOrDel('daily', params.daily ? '1' : null);
      setOrDel('subject', params.pk || params.lobby ? null : params.subject);
      setOrDel('exam', params.pk || params.lobby ? null : params.exam);
      setOrDel('mode', !params.pk && !params.lobby && params.exam ? params.mode : null);
      setOrDel('type', !params.pk && !params.lobby && params.exam ? params.type : null);
      setOrDel(
        'paper',
        !params.pk && !params.lobby && params.exam && params.mode === 'mock' ? params.paper : null
      );

      const next = url.pathname + url.search;
      if (next === window.location.pathname + window.location.search) return;
      overlayStack.writeRoute(next, push);
    } catch {
      // Ignore history errors in restricted frames.
    }
  }

  async function openSubject(subjectId: string, options: { pushHistory?: boolean; animate?: boolean } = {}) {
    const { pushHistory = true, animate = true } = options;
    const direction = view === 'quiz' ? 'backward' : 'forward';
    const commit = async () => {
      view = 'subject';
      activeSubjectId = subjectId;
      activeExamId = null;
      activePkRoom = null;
      await tick();
      if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
    };

    if (animate && view !== 'subject') {
      await runDirectionalViewTransition(direction, commit);
    } else {
      await commit();
    }

    syncUrl({ subject: subjectId }, pushHistory);
  }

  function startDailyReview(bankId: string, version: string, items: readonly ReviewItem[]) {
    if (!syncStore.authReady || syncStore.localOwnerChanging || view !== 'subject' || !activeSubject) return;
    const entry = activeSubject.banks.find((bank) => bank.id === bankId);
    const bank = getCachedExamBank(bankId, version);
    if (!entry || !reviewBankAllowed(entry, AUTHORITATIVE_MOCK_ID) || entry.contentVersion !== version ||
        !bank || bank.subjectId !== activeSubject.id || !quizStore.loadDailyReview(bank, items)) {
      showToast('复习建议已更新，请重新打开科目');
      return;
    }
    activeExamId = bank.id;
    dailyReviewVersion = version;
    bankLoadError = null;
    bankLoading = false;
    paletteJumpReq = null;
    view = 'quiz';
    // 不在网址中暴露账号专属题号。刷新或历史前进时回到科目页，按当前记录重新安排。
    syncUrl({ subject: bank.subjectId, daily: true }, true);
    window.scrollTo({ top: 0 });
  }

  async function openBank(
    examId: string,
    mode: StudyMode = 'practice',
    options: {
      startQid?: string | null;
      filterPreset?: FilterPreset | null;
      savedMockPaper?: SavedMockPaper | null;
      generateFreshMock?: boolean;
      /** Start a fixed preset paper (teacher-issued) instead of drawing randomly. */
      presetPaperId?: string;
      mockSourceBanks?: ExamBank[];
      mockDisabledTopics?: string[];
      subjectId?: string | null;
      typeParam?: FilterQuestionType | null;
      pushHistory?: boolean;
      animate?: boolean;
    } = {}
  ) {
    const {
      startQid = null,
      filterPreset = null,
      savedMockPaper = null,
      generateFreshMock = false,
      presetPaperId,
      mockSourceBanks,
      mockDisabledTopics,
      typeParam = null,
      pushHistory = true,
      animate = true,
    } = options;

    if (!syncStore.authReady || syncStore.localOwnerChanging) return;
    const revision = studyRevision;
    const current = () => revision === studyRevision && !syncStore.localOwnerChanging;
    const resolvedSubjectId =
      options.subjectId ?? activeSubjectId ?? findSubjectForBank(examId, catalog)?.id ?? null;
    const cachedBank = getCachedExamBank(examId);

    // When opening a saved multi-bank mock paper, ensure all supplementary source banks are loaded.
    const extraBankIds = (savedMockPaper?.sourceBankIds ?? []).filter((id) => id !== examId);
    const allExtraCached = extraBankIds.every((id) => getCachedExamBank(id) !== null);
    const cachedExtraBanks: ExamBank[] = allExtraCached
      ? extraBankIds.map((id) => getCachedExamBank(id)!).filter(Boolean)
      : [];

    const applyLoadedBank = (
      bank: Awaited<ReturnType<typeof loadExamBankById>>,
      extraBanks: ExamBank[] = []
    ) => {
      const finalSubjectId = resolvedSubjectId ?? bank.subjectId;
      activeSubjectId = finalSubjectId;

      if (presetPaperId) {
        quizStore.loadBank(bank, { mode: 'practice' });
        const created = quizStore.createPresetMockPaper(presetPaperId, finalSubjectId);
        if (created) {
          if (created.persisted) showToast(`已打开「${created.title}」`);
          syncUrl(
            {
              subject: finalSubjectId,
              exam: examId,
              mode: 'mock',
              paper: created.id,
            },
            pushHistory
          );
        } else {
          showToast('预置试卷加载失败，请刷新后重试');
        }
      } else if (generateFreshMock) {
        const mergedSourceBanks =
          mockSourceBanks && mockSourceBanks.length > 0 ? mockSourceBanks : [bank];
        quizStore.loadBank(bank, {
          mode: 'practice',
          extraBanks: mergedSourceBanks.filter((b) => b.id !== bank.id),
        });
        const created = quizStore.createSavedMockPaper(finalSubjectId, {
          sourceBanks: mergedSourceBanks,
          disabledTopics: mockDisabledTopics ?? [],
        });
        if (created) {
          if (created.persisted) showToast(`已生成「${created.title}」`);
          syncUrl(
            {
              subject: finalSubjectId,
              exam: examId,
              mode: 'mock',
              paper: created.id,
            },
            pushHistory
          );
        } else {
          showToast('当前题池不足，无法按蓝图抽题');
        }
      } else {
        quizStore.loadBank(bank, {
          mode,
          ...(startQid ? { startQid } : {}),
          ...(filterPreset ? { filterPreset } : {}),
          ...(savedMockPaper ? { savedMockPaper } : {}),
          ...(extraBanks.length > 0 ? { extraBanks } : {}),
        });
        syncUrl(
          {
            subject: finalSubjectId,
            exam: examId,
            mode: quizStore.mode,
            type: typeParam,
            paper: quizStore.activeMockPaperId,
          },
          pushHistory
        );
      }
    };

    const readyImmediately = Boolean(cachedBank && allExtraCached);

    const immediateLoadedInfo =
      readyImmediately && cachedBank
        ? {
            bankId: cachedBank.id,
            subjectId: resolvedSubjectId ?? cachedBank.subjectId,
            wasPreloaded: consumeMemoryHitPreloadFlag(examId),
          }
        : null;

    const enterQuiz = async () => {
      if (!current()) return;
      quizStore.leaveDailyReview();
      view = 'quiz';
      activeSubjectId = resolvedSubjectId;
      activeExamId = examId;
      bankLoadError = null;
      if (readyImmediately && cachedBank) {
        bankLoading = false;
        applyLoadedBank(cachedBank, cachedExtraBanks);
      } else {
        bankLoading = true;
      }
      await tick();
    };

    // Kick off bank fetch(es) in parallel with the view transition instead of blocking network
    // start until the 240ms transition finishes.
    const bankFetchPromise = readyImmediately
      ? null
      : Promise.all([
          cachedBank
            ? Promise.resolve({
                bank: cachedBank,
                loadSource: 'memory' as const,
                waitMs: 0,
                preloadHit: consumeMemoryHitPreloadFlag(examId),
              })
            : loadExamBankWithMeta(examId),
          ...extraBankIds.map((id) => {
            const c = getCachedExamBank(id);
            return c ? Promise.resolve(c) : loadExamBankById(id).catch(() => null);
          }),
        ]).then(
          ([primaryRes, ...extras]) => ({
            ok: true as const,
            primaryRes,
            extraBanks: extras.filter((b): b is ExamBank => b !== null),
          }),
          (err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : '加载题库失败',
          })
        );

    if (animate && view !== 'quiz') {
      await runDirectionalViewTransition('forward', enterQuiz);
    } else {
      await enterQuiz();
    }

    if (immediateLoadedInfo) {
      reportBankLoadMetric({
        bankId: immediateLoadedInfo.bankId,
        loadSource: 'memory',
        waitMs: 0,
        preloadHit: immediateLoadedInfo.wasPreloaded,
      });
      const parentSubj = findSubjectById(immediateLoadedInfo.subjectId, catalog);
      scheduleIdleSubjectPreload(parentSubj, [immediateLoadedInfo.bankId]);
    }

    if (!current() || readyImmediately || !bankFetchPromise) return;

    syncUrl(
      {
        subject: resolvedSubjectId,
        exam: examId,
        mode,
        type: typeParam,
        paper: savedMockPaper?.id ?? null,
      },
      pushHistory
    );

    const fetchResult = await bankFetchPromise;
    // Guard against stale async completion if user navigated away mid-fetch.
    if (!current() || view !== 'quiz' || activeExamId !== examId) return;
    if (fetchResult.ok) {
      const { primaryRes, extraBanks } = fetchResult;
      applyLoadedBank(primaryRes.bank, extraBanks);
      reportBankLoadMetric({
        bankId: primaryRes.bank.id,
        loadSource: primaryRes.loadSource,
        waitMs: primaryRes.waitMs,
        preloadHit: primaryRes.preloadHit,
      });
      const parentSubj = findSubjectById(
        resolvedSubjectId ?? primaryRes.bank.subjectId,
        catalog
      );
      scheduleIdleSubjectPreload(parentSubj, [primaryRes.bank.id]);
    } else {
      bankLoadError = fetchResult.error;
    }
    bankLoading = false;
  }

  async function backToHome(options: { pushHistory?: boolean; animate?: boolean } = {}) {
    const { pushHistory = true, animate = true } = options;
    const commit = async () => {
      view = 'home';
      activeSubjectId = null;
      activeExamId = null;
      activePkRoom = null;
      await tick();
      if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
    };

    if (animate && view !== 'home') {
      await runDirectionalViewTransition('backward', commit);
    } else {
      await commit();
    }

    syncUrl({}, pushHistory);
  }

  async function handleBackFromQuiz() {
    const targetSubjectId =
      activeSubjectId ?? findSubjectForBank(activeExamId, catalog)?.id ?? catalog?.subjects[0]?.id ?? null;
    if (targetSubjectId) {
      await openSubject(targetSubjectId, { pushHistory: true, animate: true });
    } else {
      await backToHome({ pushHistory: true, animate: true });
    }
  }

  function handleOpenFullBank(bankId: string, mode: StudyMode = 'practice') {
    void openBank(bankId, mode, {
      filterPreset: {
        includeTypes: [],
        excludeTypes: [],
        examTags: [],
        topics: [],
      },
      subjectId: activeSubjectId,
    });
  }

  function handleOpenTypeBook(bankId: string, type: FilterQuestionType) {
    void openBank(bankId, 'practice', {
      filterPreset: {
        includeTypes: [type],
        excludeTypes: [],
        examTags: [],
        topics: [],
      },
      subjectId: activeSubjectId,
      typeParam: type,
    });
  }

  function handleGenerateMockPaper(payload: GenerateMockPayload) {
    void openBank(payload.blueprintBankId, 'mock', {
      generateFreshMock: true,
      mockSourceBanks: payload.sourceBanks,
      mockDisabledTopics: payload.disabledTopics,
      subjectId: activeSubjectId,
    });
  }

  function handleOpenSavedMockPaper(paper: SavedMockPaper) {
    void openBank(paper.bankId, 'mock', {
      savedMockPaper: paper,
      subjectId: paper.subjectId,
    });
  }

  function handleStartPresetPaper(bankId: string, presetId: string) {
    // Reopen an unfinished attempt of the same preset instead of stacking duplicates.
    const existing = mockPaperStore.papers.find(
      (p) => p.bankId === bankId && p.presetId === presetId && !p.submitted
    );
    if (existing) {
      handleOpenSavedMockPaper(existing);
      return;
    }
    void openBank(bankId, 'mock', { presetPaperId: presetId });
  }

  // ≤430px 顶栏「更多」菜单：点选后收起 details（指南/下载/主题的次要入口）。
  function closeNavMore(event: MouseEvent) {
    (event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open');
  }

  function cycleTheme() {
    const cur = syncStore.settings.theme;
    const idx = THEME_CYCLE.indexOf(cur);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    syncStore.updateSettings({ theme: next });
    showToast(`已切换为${THEME_LABEL_MAP[next]}`);
  }

  function feedbackId(id?: string | null) {
    // 深链参数或旧题号可能超出接口限制，缺少定位信息时仍允许提交。
    return id && id.length <= 128 && !/[?#&\s]/.test(id) ? id : undefined;
  }

  function openSettings(section: SettingsSection = 'account') {
    if (section === 'feedback' && online.current === false) return showToast(OFFLINE_HINT);
    // 书架、科目和做题页共用 /，用视图名标识页面，不带 URL 查询串和答题内容。
    const context: FeedbackContext = { page: view, subjectId: feedbackId(activeSubjectId) };
    if (view === 'quiz') {
      context.bankId = feedbackId(activeExamId);
      if (!bankLoading && !bankLoadError && quizStore.bank?.id === activeExamId) {
        context.mode = quizStore.mode;
        // 从命令面板打开设置时也以题目视图为准，避免背题时总是关联第一题。
        const qid = quizView?.visibleQuestionId();
        if (qid) {
          context.questionId = feedbackId(qid);
          context.bankId = feedbackId(quizStore.getOwnerBankId(qid)) ?? context.bankId;
        }
      }
    }
    feedbackContext = context;
    settingsSection = section;
    settingsOpen = true;
  }

  function ensureExportModalLoaded(): void {
    if (ExportModalComponent || exportLoadPromise) return;
    exportLoadPromise = import('./components/ExportModal.svelte')
      .then((m) => {
        ExportModalComponent = m.default;
      })
      .catch((err) => {
        exportLoadPromise = null;
        if (exportOpen) {
          exportOpen = false;
          showToast(err instanceof Error ? `导出模块加载失败：${err.message}` : '导出模块加载失败');
        }
      });
  }

  function openExportMenu(request: ExportContextMenuRequest) {
    contextMenuReq = request;
    // 仅在打开导出菜单时预热。省流模式等用户选定导出项再请求。
    const nav = navigator as Navigator & { connection?: { saveData?: boolean } };
    if (!nav.connection?.saveData) ensureExportModalLoaded();
  }

  function openPkEntry(bankId: string | null = null) {
    if (online.current === false) return showToast(OFFLINE_HINT);
    // 管理员功能开关：PK 关闭时入口已隐藏，这里再兜底拦深链/旧缓存
    if (!featureStore.flags.pk_enabled) {
      showToast('PK 功能已关闭');
      return;
    }
    // 大厅开着时入口直接进看台（房间码在厅内兜底）；关着才用旧弹窗
    if (featureStore.flags.pk_lobby) {
      void openPkLobby(bankId);
      return;
    }
    pkInitialBankId = bankId;
    pkEntryOpen = true;
  }

  async function openPkLobby(
    bankId: string | null = null,
    options: { pushHistory?: boolean; animate?: boolean } = {}
  ) {
    if (!featureStore.flags.pk_enabled) {
      showToast('PK 功能已关闭');
      return;
    }
    if (featureStore.loaded && !featureStore.flags.pk_lobby) {
      openPkEntry(bankId);
      return;
    }
    const { pushHistory = true, animate = true } = options;
    pkInitialBankId = bankId;
    const commit = async () => {
      if (pkLobbyStore.myStatus === 'playing') {
        pkLobbyStore.setPresence({ status: 'idle', bankTitle: null, roomCode: null, room: null });
      }
      view = 'pk-lobby';
      activePkRoom = null;
      pkEntryOpen = false;
      await tick();
      if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
    };
    if (animate && view !== 'pk-lobby') {
      await runDirectionalViewTransition('forward', commit);
    } else {
      await commit();
    }
    syncUrl({ lobby: true }, pushHistory);
  }

  // 房主同意申请后自动进房（申请者可能停在大厅页）
  $effect(() => {
    const code = pkLobbyStore.approvedRoomCode;
    if (!code) return;
    pkLobbyStore.consumeApprovedRoom();
    if (view === 'pk-lobby') void openPkRoom(code);
  });

  // 离开 PK 相关页面就断开大厅，避免全站常驻连接、看台挂假在线
  $effect(() => {
    if (view !== 'pk' && view !== 'pk-lobby' && pkLobbyStore.connStatus !== 'idle') {
      pkLobbyStore.disconnect();
    }
  });

  async function openPkRoom(
    roomCode: string,
    options: { pushHistory?: boolean; animate?: boolean } = {}
  ) {
    const code = normalizeRoomCode(roomCode);
    if (!PK_ROOM_CODE_RE.test(code)) return;
    if (featureStore.loaded && !featureStore.flags.pk_enabled) {
      showToast('PK 功能已关闭');
      return;
    }
    const { pushHistory = true, animate = true } = options;
    const commit = async () => {
      view = 'pk';
      activePkRoom = code;
      activeSubjectId = null;
      activeExamId = null;
      pkEntryOpen = false;
      await tick();
      if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
    };

    if (animate && view !== 'pk') {
      await runDirectionalViewTransition('forward', commit);
    } else {
      await commit();
    }

    syncUrl({ pk: code }, pushHistory);
  }

  function openExport(overrides: ExportOpenOverrides = {}) {
    if (view === 'admin' || view === 'pk' || view === 'pk-lobby') return;
    contextMenuReq = null;
    markExportDiscovered();
    // 若在模拟卷作答/估分中立即呼出导出，先把防抖草稿刷入本地存储，确保复盘导出为最新状态
    if (view === 'quiz' && quizStore.mode === 'mock') {
      quizStore.flushPendingMockPersist();
    }
    exportOverrides = overrides;
    exportOpen = true;
    ensureExportModalLoaded();
  }

  function handlePaletteJumpToQuestion(qid: string) {
    paletteJumpSeq += 1;
    paletteJumpReq = { qid, seq: paletteJumpSeq };
  }

  async function handleAcceptRemoteResume() {
    const anchor = quizStore.applyRemoteResumeAndJump();
    if (!anchor) return;
    await navigateToAnchor(anchor);
  }

  async function navigateToAnchor(anchor: RemoteResumeAnchor) {
    if (!anchor.lastExamId) return;
    const targetMode = anchor.lastMode ?? 'practice';
    if (view === 'quiz' && !quizStore.dailyReviewActive && quizStore.bank?.id === anchor.lastExamId) {
      if (quizStore.mode !== targetMode) {
        quizStore.setMode(targetMode);
      }
      if (anchor.lastQid && quizStore.mode !== 'mock') {
        quizStore.goToQuestion(anchor.lastQid);
      }
      showToast('已跳转到最新进度');
      return;
    }
    await openBank(anchor.lastExamId, targetMode, { startQid: anchor.lastQid });
    showToast('已跳转到最新进度');
  }

  function openGuide(pushHistory = true) {
    view = 'guide';
    activeSubjectId = null;
    activeExamId = null;
    activePkRoom = null;
    syncUrl({ pathname: '/guide' }, pushHistory);
    window.scrollTo({ top: 0 });
  }

  function openAdminPortal() {
    settingsOpen = false;
    view = 'admin';
    activeSubjectId = null;
    activeExamId = null;
    syncUrl({ pathname: '/admin' }, true);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
  }

  async function exitAdminToHome() {
    invalidateBankCache();
    view = 'home';
    activeSubjectId = null;
    activeExamId = null;
    syncUrl({ pathname: '/' }, true);
    await Promise.all([fetchCatalog(true), fetchAnnouncements(true)]);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
  }

  async function applyRouteFromUrl(animate = false) {
    if (typeof window === 'undefined') return;
    if (isAdminPathname()) {
      view = 'admin';
      activeSubjectId = null;
      activeExamId = null;
      return;
    }
    if (isGuidePathname()) {
      openGuide(false);
      return;
    }
    const params = new URLSearchParams(window.location.search);
    if (params.get('lobby')) {
      await openPkLobby(null, { pushHistory: false, animate });
      return;
    }
    const urlPk = params.get('pk');
    if (urlPk) {
      const code = normalizeRoomCode(urlPk);
      if (PK_ROOM_CODE_RE.test(code)) {
        await openPkRoom(code, { pushHistory: false, animate });
        return;
      }
    }
    const urlSubject = params.get('subject');
    const urlExam = params.get('exam');
    const rawMode = params.get('mode');
    const rawType = params.get('type');
    const urlPaper = params.get('paper');

    const urlMode: StudyMode = isMember(MODES, rawMode) ? rawMode : 'practice';
    const typeParam =
      rawType && VALID_TYPES.has(rawType) ? (rawType as FilterQuestionType) : null;

    if (urlExam) {
      const savedPaper = urlPaper ? mockPaperStore.getById(urlPaper) : null;
      await openBank(urlExam, urlMode, {
        subjectId: urlSubject,
        typeParam,
        savedMockPaper: savedPaper,
        filterPreset: typeParam
          ? { includeTypes: [typeParam], excludeTypes: [], examTags: [], topics: [] }
          : null,
        pushHistory: false,
        animate,
      });
      return;
    }

    if (urlSubject) {
      await openSubject(urlSubject, { pushHistory: false, animate });
      return;
    }

    await backToHome({ pushHistory: false, animate });
  }

  $effect(() => {
    const stopGlow = attachCursorGlow();
    const stopSticky = attachStickyTopbar();
    const stopOwner = syncStore.onLocalOwnerChange(() => {
      studyRevision++;
      exportOpen = false;
      exportOverrides = {};
      cmdPaletteOpen = false;
      contextMenuReq = null;
      paletteJumpReq = null;
      feedbackContext = { page: 'home' };
      if (bootRouteApplied && (view === 'quiz' || view === 'subject')) {
        void backToHome({ pushHistory: false, animate: false });
      }
    });
    const stopResume = syncStore.onApplyRemoteResume((anchor) => {
      void navigateToAnchor(anchor);
    });

    const onPopState = () => {
      // 消费同页弹层标记时不能重走路由，否则会重新加载题组或断开 PK 连接。
      if (overlayStack.onPopState()) return;
      void applyRouteFromUrl(true);
    };
    const onPageHide = () => {
      quizStore.flushPendingMockPersist();
      quizStore.flushPendingSessionPersist();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === dailyReviewPreferenceKey(syncStore.localOwnerId) || event.key === null) {
        quizStore.refreshDailyReviewPreference();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        onPageHide();
      } else if (document.visibilityState === 'visible' && view !== 'admin') {
        void fetchAnnouncements(false);
        void loadFeatureFlags();
      }
    };
    const onGlobalKeydown = (e: KeyboardEvent) => {
      if (view === 'admin') return;
      // 严守 IME 输入法合成期与长按连发守卫
      if (e.isComposing || e.keyCode === 229 || e.repeat) return;

      const target = e.target as HTMLElement | null;
      const isTyping =
        target !== null &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
      const openDialog = document.querySelector('dialog[open]');
      const hasOpenPopover = Boolean(
        document.querySelector(
          '.eh-popover-panel:is(:popover-open, .eh-popover-open, .\\:popover-open)'
        )
      );

      if (isWindowsApp() && (e.defaultPrevented || hasOpenPopover ||
        ((e.key === 'Enter' || e.key === ' ') && target?.closest?.('button, summary, a[href]')))) return;

      // 1. Cmd/Ctrl + K：全局命令面板（搜「导出」及刷题页内快速搜题）
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        if (!openDialog || cmdPaletteOpen) {
          e.preventDefault();
          e.stopPropagation();
          contextMenuReq = null;
          cmdPaletteOpen = !cmdPaletteOpen;
        }
        return;
      }

      // 2. Cmd/Ctrl + P：温和拦截呼出 PDF/打印导出（保留弹窗内「浏览器原生打印」入口与 Shift+Cmd/Ctrl+P 直通）
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
        if (!openDialog) {
          e.preventDefault();
          e.stopPropagation();
          openExport({
            initialFormat: 'print-pdf',
            triggeredByPrintShortcut: true,
          });
        }
        return;
      }

      // 3. Shift + E：导出主入口（非输入焦点、无弹窗/浮层时触发）
      if (
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key === 'E' || e.key === 'e' || e.code === 'KeyE')
      ) {
        if (!isTyping && !openDialog && !hasOpenPopover) {
          e.preventDefault();
          e.stopPropagation();
          openExport();
        }
        return;
      }

      // 4. ?（或用户自定义帮助键）：全站呼出桌面快捷键速查（含导出与命令面板说明）
      if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const normKey = normalizeKeyEvent(e);
        if (normKey && normKey === syncStore.shortcuts.help) {
          if (!openDialog || kbdHelpOpen) {
            e.preventDefault();
            e.stopPropagation();
            contextMenuReq = null;
            kbdHelpOpen = !kbdHelpOpen;
          }
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibilityChange);
    // 捕获阶段注册全局快捷键，确保 Shift+E 等组合键先于子页面单键快捷键处理
    window.addEventListener('keydown', onGlobalKeydown, true);

    if (!bootRouteApplied) {
      void syncStore.checkSession().then(() => {
        if (bootRouteApplied) return;
        bootRouteApplied = true;
        void applyRouteFromUrl(false);
      });
    }
    if (!isAdminPathname()) {
      reportVisitHeartbeat();
    }
    void fetchAnnouncements(true);
    void loadFeatureFlags();
    void fetchCatalog().then((loadedCatalog) => {
      // If deep-linked to an exam without `?subject=`, resolve its parent subject cleanly.
      if (activeExamId && !activeSubjectId) {
        const parent = findSubjectForBank(activeExamId, catalog);
        if (parent) activeSubjectId = parent.id;
      }
      // Boot preload (P0 last_exam_id -> P1 admin preloadBankId) when browsing home/subject.
      if (loadedCatalog && !isAdminPathname() && !activeExamId) {
        scheduleBootPreload(loadedCatalog, syncStore.settings.lastExamId);
      }
    });

    // 直达指南时不再用首次使用引导遮住正文，也不写入「不再提示」。
    if (!isAdminPathname() && !isGuidePathname() && shouldAutoShowGuide()) {
      guideOpen = true;
    }

    return () => {
      stopGlow();
      stopSticky();
      stopOwner();
      stopResume();
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onGlobalKeydown, true);
    };
  });

  let pendingResume = $derived(
    syncStore.crossDeviceResumeEnabled ? syncStore.pendingRemoteResume : null
  );
  let pendingResumeDesc = $derived.by(() => {
    if (!pendingResume) return '';
    const title = resolveBankTitleFromCatalog(pendingResume.lastExamId, catalog);
    const modeTxt = pendingResume.lastMode
      ? STUDY_MODE_LABELS[pendingResume.lastMode]
      : '刷题';
    // Never expose internal question IDs (e.g. `sqt-121`) in user-facing UI; show topic if cached.
    const cached = pendingResume.lastExamId ? getCachedExamBank(pendingResume.lastExamId) : null;
    const topic = pendingResume.lastQid
      ? cached?.questions.find((q) => q.id === pendingResume.lastQid)?.topic?.trim()
      : '';
    return topic ? `${title} · ${modeTxt} · ${topic}` : `${title} · ${modeTxt}`;
  });

  let accountBtnLabel = $derived.by(() => {
    if (syncStore.isAuthenticated && syncStore.user) {
      return syncStore.user.displayName;
    }
    return '设置';
  });

  let syncDotState = $derived.by<'none' | 'synced' | 'syncing' | 'error'>(() => {
    if (!syncStore.isAuthenticated) return 'none';
    if (syncStore.syncStatus === 'syncing') return 'syncing';
    if (syncStore.storageError || syncStore.syncStatus === 'error') return 'error';
    return 'synced';
  });

  let quizBackLabel = $derived(activeSubject?.name ?? '书架');

  // Scope-matched active announcements for current page view.
  let scopedAnnouncements = $derived(
    announcements.filter((a) => view !== 'guide' && matchesAnnouncementScope(a, view, activeSubjectId))
  );
  let visibleBannerAnnouncement = $derived(
    scopedAnnouncements.find(
      (a) => a.kind === 'banner' && (!a.dismissible || !isAnnouncementSeen(a, seenAnnouncements))
    ) ?? null
  );
  // Suppress auto-modal while onboarding guide, settings, notice center, export, or command palette is open.
  let activeModalAnnouncement = $derived(
    view === 'admin' ||
      view === 'pk' ||
      view === 'pk-lobby' ||
      guideOpen ||
      settingsOpen ||
      noticeCenterOpen ||
      exportOpen ||
      cmdPaletteOpen ||
      kbdHelpOpen ||
      pkEntryOpen
      ? null
      : pickAutoModalAnnouncement(scopedAnnouncements, seenAnnouncements)
  );
  let unreadAnnouncementCount = $derived(
    announcements.filter((a) => !isAnnouncementSeen(a, seenAnnouncements)).length
  );

  let currentMistakeCount = $derived.by(() => {
    if (view === 'quiz' && quizStore.bank) {
      return syncStore.getExamStats(quizStore.bank.id).mistakes;
    }
    if (view === 'subject' && activeSubject) {
      return activeSubject.banks.reduce((sum, b) => sum + syncStore.getExamStats(b.id).mistakes, 0);
    }
    return 0;
  });

  // 指南没有当前题库，命令面板和导出沿用书架范围。
  let studyView = $derived<ExportContext['view']>(view === 'subject' || view === 'quiz' ? view : 'home');
  let exportContext = $derived.by<ExportContext>(() => ({
    view: studyView,
    catalog,
    subject: activeSubject,
    bank: view === 'quiz' ? quizStore.bank : null,
    extraBanks: view === 'quiz' ? [...quizStore.mockExtraBanks] : [],
    studyMode: view === 'quiz' ? quizStore.mode : null,
    currentSetIds: view === 'quiz' ? [...quizStore.currentSetIds] : [],
    currentOptionOrders: view === 'quiz' && exportOpen ? quizStore.getCurrentOptionOrders() : undefined,
    activeFilterTopics: view === 'quiz' ? [...syncStore.settings.filter.topics] : [],
    activeFilterExamTags: view === 'quiz' ? [...(syncStore.settings.filter.examTags ?? [])] : [],
    activeMockPaper:
      view === 'quiz' && quizStore.activeMockPaperId
        ? mockPaperStore.getById(quizStore.activeMockPaperId)
        : null,
    savedMockPapers: mockPaperStore.papers,
    ...exportOverrides,
  }));
</script>

{#snippet resumeBanner()}
  {#if syncStore.resetNotice}
    <aside class="eh-ann-banner is-level-warning" role="status">
      <div class="eh-ann-banner-inner">
        <span>{syncStore.resetNotice}</span>
        <button type="button" class="btn btn-ghost btn-sm eh-ann-dismiss-btn" aria-label="关闭进度重置提示"
          onclick={() => (syncStore.resetNotice = null)}>×</button>
      </div>
    </aside>
  {/if}
  {#if mockPaperStore.lastError || quizStore.sessionSaveError || syncStore.storageError}
    <aside class="eh-ann-banner is-level-warning" role="alert">
      <div class="eh-ann-banner-inner">
        {mockPaperStore.lastError ?? quizStore.sessionSaveError ?? syncStore.storageError}
      </div>
    </aside>
  {/if}
  {#if catalogDegraded && !degradedBannerDismissed}
    {@const isUrgent = catalogBudgetLevel >= 3}
    <aside
      class={`eh-ann-banner ${isUrgent ? 'is-level-urgent' : 'is-level-warning'}`}
      role={isUrgent ? 'alert' : 'status'}
      aria-live={isUrgent ? 'assertive' : 'polite'}
    >
      <div class="eh-ann-banner-inner" style="align-items: flex-start;">
        <div
          class="eh-ann-banner-copy"
          style="align-items: flex-start; min-width: 0; flex: 1; overflow: visible;"
        >
          <span
            class={`eh-ann-level-tag ${isUrgent ? 'is-level-urgent' : 'is-level-warning'}`}
            style="flex-shrink: 0; margin-top: 2px;"
          >
            {catalogBudgetLevel >= 2 ? '额度紧张' : '本地模式'}
          </span>
          <span style="white-space: normal; line-height: 1.55; word-break: break-word;">
            {#if catalogBudgetLevel >= 2}
              云端额度紧张，暂用静态题库。进度保存在本机，登录和同步可能延迟。
            {:else}
              暂时无法获取在线目录。可继续刷题，进度保存在本机。
            {/if}
          </span>
        </div>
        <div class="eh-ann-banner-actions" style="flex-shrink: 0;">
          <button
            type="button"
            class="btn btn-ghost btn-sm eh-ann-dismiss-btn"
            aria-label="关闭此通知"
            onclick={dismissDegradedBanner}
          >
            ×
          </button>
        </div>
      </div>
    </aside>
  {/if}
  {#if view !== 'home' && visibleBannerAnnouncement}
    {@const ann = visibleBannerAnnouncement}
    <aside
      class={`eh-ann-banner is-level-${ann.level}`}
      role={ann.level === 'urgent' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div class="eh-ann-banner-inner">
        <div class="eh-ann-banner-copy">
          <span class={`eh-ann-level-tag is-level-${ann.level}`}>
            {ANNOUNCEMENT_LEVEL_LABELS[ann.level]}
          </span>
          <button
            type="button"
            class="eh-ann-banner-trigger"
            onclick={() => openNoticeCenter(ann.id)}
          >
            <strong class="eh-ann-banner-title">{ann.title}</strong>
            {#if ann.content}
              <span class="eh-ann-banner-excerpt">
                {formatAnnouncementExcerpt(ann.content, 80)}
              </span>
            {/if}
          </button>
        </div>

        <div class="eh-ann-banner-actions">
          {#if ann.actionLabel && ann.actionUrl}
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onclick={() => {
                markAnnouncementSeen(ann);
                handleAnnouncementAction(ann);
              }}
            >
              {ann.actionLabel}
            </button>
          {/if}
          {#if announcements.length > 1}
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              onclick={() => openNoticeCenter(null)}
            >
              全部 ({announcements.length})
            </button>
          {/if}
          {#if ann.dismissible}
            <button
              type="button"
              class="btn btn-ghost btn-sm eh-ann-dismiss-btn"
              aria-label="关闭此公告"
              onclick={() => markAnnouncementSeen(ann)}
            >
              ×
            </button>
          {/if}
        </div>
      </div>
    </aside>
  {/if}
  {#if pendingResume}
    <aside class="remote-resume-banner" role="status" aria-live="polite">
      <div class="remote-resume-inner">
        <div class="remote-resume-copy">
          <span class="remote-resume-dot" aria-hidden="true"></span>
          <span class="truncate">
            其他设备有新进度：<strong>{pendingResumeDesc}</strong>
          </span>
        </div>
        <div class="remote-resume-actions">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onclick={() => void handleAcceptRemoteResume()}
          >
            跳转
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onclick={() => syncStore.dismissRemoteResume()}
          >
            忽略
          </button>
        </div>
      </div>
    </aside>
  {/if}
{/snippet}

{#snippet topbarRightNav()}
  <nav class="nav-actions" class:windows-nav={isWindowsApp()} aria-label="主导航">
    {#if isWindowsApp()}<ReviewButton />{/if}
    <button
      type="button"
      class="btn btn-sm nav-secondary"
      aria-current={view === 'guide' ? 'page' : undefined}
      onclick={() => openGuide()}
    >
      指南
    </button>
    {#if !isAppShell()}<a class="btn btn-sm nav-secondary" href="/download.html">下载</a>{/if}
    {#if announcements.length > 0}
      <button
        type="button"
        class="btn btn-sm eh-ann-bell-btn"
        title={unreadAnnouncementCount > 0 ? `查看公告（${unreadAnnouncementCount} 条未读）` : '查看站点公告'}
        aria-label={unreadAnnouncementCount > 0 ? `查看公告，${unreadAnnouncementCount} 条未读` : '查看站点公告'}
        onclick={() => openNoticeCenter(null)}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        <span class="eh-ann-bell-label">公告</span>
        {#if unreadAnnouncementCount > 0}
          <span class="eh-ann-bell-dot" aria-hidden="true"></span>
        {/if}
      </button>
    {/if}
    {#if featureStore.flags.pk_enabled}
    <button
      type="button"
      class="btn btn-sm pk-nav-btn"
      {...networkButton(online.current, '创建或加入联机 PK 对战')}
      onclick={() => openPkEntry(activeSubject ? getSubjectPrimaryBankId(activeSubject) : null)}
    >
      <span class="pk-nav-label-full">PK 对战</span>
      <span class="pk-nav-label-short">PK</span>
    </button>
    {/if}
    <button
      type="button"
      class="btn btn-sm nav-secondary"
      title="切换主题"
      onclick={cycleTheme}
    >
      {THEME_LABEL_MAP[syncStore.settings.theme]}
    </button>
    <!-- ≤430px：指南/下载/主题收进「更多」，顶栏只留公告/PK/更多/设置，避免换行成两行 -->
    <details class="nav-more">
      <summary class="btn btn-sm" aria-label={isWindowsApp() ? '更多入口，复习窗口、指南和主题' : isAppShell() ? '更多入口，指南和主题' : '更多入口，指南、下载和主题'}>更多</summary>
      <div class="nav-more-menu">
        {#if isWindowsApp()}<ReviewButton />{/if}
        <button
          type="button"
          class="btn btn-sm"
          aria-current={view === 'guide' ? 'page' : undefined}
          onclick={(e) => { closeNavMore(e); openGuide(); }}
        >
          指南
        </button>
        {#if !isAppShell()}<a class="btn btn-sm" href="/download.html" onclick={closeNavMore}>下载</a>{/if}
        <button
          type="button"
          class="btn btn-sm"
          title="切换主题"
          onclick={(e) => { closeNavMore(e); cycleTheme(); }}
        >
          主题：{THEME_LABEL_MAP[syncStore.settings.theme]}
        </button>
      </div>
    </details>
    <button
      type="button"
      class="btn btn-primary btn-sm btn-compact nav-account-btn"
      onclick={() => openSettings('account')}
    >
      {#if syncDotState !== 'none'}
        <span class={`nav-sync-dot is-${syncDotState}`} aria-hidden="true"></span>
      {/if}
      <span class="truncate">{accountBtnLabel}</span>
    </button>
  </nav>
{/snippet}

<a class="skip-link visually-hidden" href="#main-content">跳到主内容</a>

{#if view === 'admin'}
  {#if adminComponentPromise}
    {#await adminComponentPromise}
      <main class="page-container" id="main-content">
        <p class="py-12 text-center text-sm" style="color: var(--text-3);">正在加载管理后台…</p>
      </main>
    {:then AdminPage}
      <AdminPage
        themeLabel={THEME_LABEL_MAP[syncStore.settings.theme]}
        onCycleTheme={cycleTheme}
        onExitAdmin={() => void exitAdminToHome()}
      />
    {:catch}
      <main class="page-container" id="main-content">
        <div class="empty-state">
          <div class="empty-state-icon is-error" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v4" />
              <path d="M12 16h.01" />
            </svg>
          </div>
          <p class="empty-state-title">管理后台加载失败</p>
          <p class="empty-state-hint">可能是网络波动或资源更新所致，返回首页后可重新进入。</p>
          <button type="button" class="btn btn-primary btn-sm" onclick={() => void exitAdminToHome()}>
            返回首页
          </button>
        </div>
      </main>
    {/await}
  {/if}
{:else if view === 'home'}
  <header class="topbar home-topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <button type="button" class="brand-title-link" onclick={() => void backToHome()}>
          <span class="brand-mark" aria-hidden="true"></span>
          <span class="brand-title-text">个人学习图书馆</span>
        </button>
      </div>
      {@render topbarRightNav()}
    </div>
  </header>

  {@render resumeBanner()}

  <Home
    {scopedAnnouncements}
    {seenAnnouncements}
    {openNoticeCenter}
    {markAnnouncementSeen}
    {catalog}
    {catalogLoading}
    {catalogError}
    onRetryCatalog={() => void fetchCatalog(true)}
    onOpenSubject={(subjectId) => void openSubject(subjectId)}
    onOpenFullBank={handleOpenFullBank}
    onOpenTypeBook={handleOpenTypeBook}
    onOpenContextMenu={openExportMenu}
  />
{:else if view === 'guide'}
  <header class="topbar" bind:offsetHeight={guideTopbarHeight}>
    <div class="topbar-inner">
      <div class="brand-group">
        <button type="button" class="btn btn-sm" onclick={() => void backToHome()}>← 书架</button>
        <h1 class="topbar-crumb">使用指南</h1>
      </div>
      {@render topbarRightNav()}
    </div>
  </header>

  <LazyView label="使用指南" load={() => import('./pages/Guide.svelte')} onBack={() => void backToHome()}>
    {#snippet children(Guide)}
      <Guide
        topbarHeight={guideTopbarHeight}
        {announcements}
        seenMap={seenAnnouncements}
        onOpenPk={featureStore.flags.pk_enabled ? () => openPkEntry(null) : undefined}
        onOpenFeedback={featureStore.flags.feedback_enabled ? () => openSettings('feedback') : undefined}
        onOpenSettings={openSettings}
      />
    {/snippet}
  </LazyView>
{:else if view === 'subject'}
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => void backToHome()}
        >
          ← 书架
        </button>
        {#if activeSubject}
          <span class="topbar-crumb">{activeSubject.name}</span>
        {/if}
      </div>
      {@render topbarRightNav()}
    </div>
  </header>

  {@render resumeBanner()}

  {#if activeSubject}
    <SubjectSpace
      subject={activeSubject}
      onStartDailyReview={startDailyReview}
      serverDefaultMockSource={catalog?.defaultMockSources?.[activeSubject.id] ?? null}
      onOpenFullBank={handleOpenFullBank}
      onOpenTypeBook={handleOpenTypeBook}
      onGenerateMockPaper={handleGenerateMockPaper}
      onOpenSavedMockPaper={handleOpenSavedMockPaper}
      onStartPresetPaper={handleStartPresetPaper}
      onResumeLast={(examId, mode, qid) =>
        void openBank(examId, mode, { startQid: qid, subjectId: activeSubject.id })}
      onOpenPk={(bankId) => openPkEntry(bankId)}
      onOpenContextMenu={openExportMenu}
    />
  {:else if catalogLoading}
    <main class="page-container" id="main-content">
      <div class="bookshelf-grid home-shelf-grid" aria-busy="true" aria-label="正在加载书架">
        {#each Array(6) as _, i (i)}
          <div class="book-slot book-skeleton">
            <div class="book-cover-skeleton"></div>
            <div class="book-prog-skeleton"></div>
          </div>
        {/each}
      </div>
      <p class="bookshelf-loading-eink-note" role="status">正在加载书架…</p>
    </main>
  {:else}
    <main class="page-container" id="main-content">
      <div class="empty-state">
        <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg></div>
        <p class="empty-state-title">未找到对应科目</p>
        <p class="empty-state-hint">这个链接指向的科目不存在或已被移除，回到书架重新选一本。</p>
        <button type="button" class="btn btn-primary btn-sm" onclick={() => void backToHome()}>
          返回书架
        </button>
      </div>
    </main>
  {/if}
{:else if view === 'pk-lobby'}
  <LazyView label="PK 大厅" load={() => import('./pages/PkLobby.svelte')} onBack={() => void backToHome()}>
    {#snippet children(PkLobby)}
      <PkLobby
        {catalog}
        initialBankId={pkInitialBankId}
        onEnterRoom={(code) => void openPkRoom(code)}
        onBack={() => void backToHome()}
      />
    {/snippet}
  </LazyView>
{:else if view === 'pk' && activePkRoom}
  {@const roomCode = activePkRoom}
  <LazyView label="PK 房间" load={() => import('./pages/PkRoom.svelte')} onBack={() => void backToHome()}>
    {#snippet children(PkRoom)}
      <PkRoom
        {roomCode}
        {settingsOpen}
        onOpenAdminOptions={() => openSettings('admin')}
        onExit={() => {
          // 从房间退回看台继续等人/申请；大厅没连着才回书架
          pkLobbyStore.setPresence({ status: 'idle', bankTitle: null, roomCode: null, room: null });
          if (pkLobbyStore.connected) void openPkLobby();
          else void backToHome();
        }}
        onCreateAgain={(bankId) => openPkEntry(bankId)}
      />
    {/snippet}
  </LazyView>
{:else}
  <Quiz
    bind:this={quizView}
    loading={bankLoading}
    loadError={bankLoadError}
    backLabel={quizBackLabel}
    onBackHome={() => void handleBackFromQuiz()}
    onRetryLoad={() => activeExamId && void openBank(activeExamId, quizStore.mode, { animate: false })}
    onOpenSettings={openSettings}
    onModeSync={(mode) =>
      activeExamId &&
      !quizStore.dailyReviewActive &&
      syncUrl(
        {
          subject: activeSubjectId,
          exam: activeExamId,
          mode,
          paper: quizStore.activeMockPaperId,
        },
        false
      )}
    onOpenExport={(overrides) => openExport(overrides)}
    onOpenContextMenu={openExportMenu}
    externalJump={paletteJumpReq}
    {resumeBanner}
  />
{/if}

<SettingsModal
  open={settingsOpen}
  {feedbackContext}
  initialSection={settingsSection}
  onClose={() => (settingsOpen = false)}
  onOpenGuide={() => (guideOpen = true)}
  onOpenAdmin={openAdminPortal}
  onOpenExport={(overrides) => openExport(overrides)}
  subjects={catalog?.subjects}
  onCatalogChanged={() => void fetchCatalog(true)}
/>

{#if guideOpen}
  <LazyView label="使用引导" load={() => import('./components/GuideModal.svelte')} onClose={() => (guideOpen = false)}>
    {#snippet children(GuideModal)}
      <GuideModal open={guideOpen} onClose={() => (guideOpen = false)} />
    {/snippet}
  </LazyView>
{/if}

<KeyboardHelpModal
  open={kbdHelpOpen}
  onClose={() => (kbdHelpOpen = false)}
  onCustomize={() => openSettings('shortcuts')}
/>

{#if pkLobbyStore.incomingRequests.length > 0}
  <div class="pk-join-banner" role="alert">
    {#each pkLobbyStore.incomingRequests as req (req.requestId)}
      <div class="pk-join-banner-row">
        <span><strong>{req.fromName}</strong> 申请加入你的房间</span>
        <button
          type="button"
          class="btn btn-sm btn-primary"
          onclick={() => {
            pkLobbyStore.respondJoin(req.requestId, true);
            const code = pkLobbyStore.myRoomCode;
            if (view === 'pk-lobby' && code) void openPkRoom(code);
          }}
        >
          同意
        </button>
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => pkLobbyStore.respondJoin(req.requestId, false)}
        >
          拒绝
        </button>
      </div>
    {/each}
  </div>
{/if}

{#if pkEntryOpen}
  <LazyView label="联机 PK 对战" load={() => import('./components/PkEntryModal.svelte')} onClose={() => (pkEntryOpen = false)}>
    {#snippet children(PkEntryModal)}
      <PkEntryModal
        open={pkEntryOpen}
        {catalog}
        initialBankId={pkInitialBankId}
        onClose={() => (pkEntryOpen = false)}
        onEnterRoom={(code) => void openPkRoom(code)}
      />
    {/snippet}
  </LazyView>
{/if}

{#if view !== 'admin' && view !== 'pk' && view !== 'pk-lobby'}
  <CommandPaletteModal
    open={cmdPaletteOpen}
    view={studyView}
    bank={paletteBank}
    subjectName={activeSubject?.name ?? ''}
    themeLabel={THEME_LABEL_MAP[syncStore.settings.theme]}
    mistakeCount={currentMistakeCount}
    onClose={() => (cmdPaletteOpen = false)}
    onOpenExport={(overrides) => openExport(overrides)}
    onCycleTheme={cycleTheme}
    onOpenSettings={(section) => openSettings(section)}
    onOpenKeyboardHelp={() => (kbdHelpOpen = true)}
    onSelectQuestion={view === 'quiz' ? handlePaletteJumpToQuestion : undefined}
  />

  <ExportContextMenu
    request={contextMenuReq}
    onClose={() => (contextMenuReq = null)}
    onSelect={(overrides) => openExport(overrides)}
  />

  {#if ExportModalComponent}
    <ExportModalComponent
      open={exportOpen}
      context={exportContext}
      onClose={() => (exportOpen = false)}
    />
  {/if}
{/if}

<AnnouncementModals
  activeModal={activeModalAnnouncement}
  centerOpen={noticeCenterOpen}
  focusAnnouncementId={noticeCenterFocusId}
  allAnnouncements={announcements}
  seenMap={seenAnnouncements}
  onAcknowledge={markAnnouncementSeen}
  onAcknowledgeAll={markAllAnnouncementsSeen}
  onCloseCenter={() => {
    noticeCenterOpen = false;
    noticeCenterFocusId = null;
  }}
  onTriggerAction={handleAnnouncementAction}
/>

<div class="eh-toast-region" role="region" aria-label="状态提示">
  <div class="eh-toast" id="ehToast" popover="manual"></div>
</div>

<style>
  @layer pages {
    .nav-actions [aria-current="page"] {
      color: var(--primary-hover);
      border-color: var(--primary-border);
      background: var(--primary-surface);
    }

    /* 公告、PK 和长昵称同时出现时，让昵称先截断，保留窄屏上的所有入口。 */
    @media (max-width: 520px) {
      .brand-group { gap: 5px; }
      .brand-group .btn, .nav-actions .btn { padding-inline: 7px; }
      .nav-actions { flex: 1 0 auto; max-width: 100%; gap: 4px; }
      .nav-actions .btn { flex-grow: 1; }
      .nav-account-btn { min-width: 0; }
    }

    /* 「更多」菜单默认隐藏，仅 ≤430px 顶栏收起次要入口时出现。 */
    .nav-more { display: none; }

    /* 分屏时先截断昵称与面包屑，保留返回、公告、PK 和设置的操作宽度。 */
    .topbar-inner:has(.windows-nav) { flex-wrap: nowrap; }
    .windows-nav .nav-account-btn { min-inline-size: 0; max-inline-size: clamp(64px, 16vw, 168px); }
    @media (max-width: 620px) {
      .topbar-inner:has(.windows-nav) .brand-title-text { display: none; }
      .topbar-inner:has(.windows-nav) .brand-group .btn { flex: none; }
      .nav-actions.windows-nav { flex: 0 1 auto; min-inline-size: 0; gap: 4px; }
      .windows-nav .btn { flex-grow: 0; padding-inline: 7px; }
      .windows-nav .nav-account-btn { min-inline-size: 46px; }
    }

    @media (max-width: 430px) {
      /* 次要入口（指南/下载/主题）收进「更多」；品牌只留书标，科目名可截断，顶栏保持一行。 */
      .nav-actions .nav-secondary { display: none; }
      .brand-title-text { display: none; }
      .topbar-crumb { min-inline-size: 0; }
      .nav-actions { flex: 0 1 auto; }
      .nav-actions .btn { flex-grow: 0; }
      .nav-more { display: block; position: relative; flex-shrink: 0; }
      .nav-more > summary { list-style: none; cursor: pointer; }
      .nav-more > summary::-webkit-details-marker { display: none; }
      .nav-more-menu {
        position: absolute;
        inset-block-start: calc(100% + 6px);
        inset-inline-end: 0;
        z-index: 50;
        min-inline-size: 148px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 6px;
        border: 1px solid var(--border);
        border-radius: 14px;
        background: var(--surface);
        box-shadow: var(--shadow-md);
      }
      .nav-more-menu .btn { justify-content: flex-start; }
    }
  }
</style>
