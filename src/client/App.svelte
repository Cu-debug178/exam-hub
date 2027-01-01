<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { MODES } from '../shared/sync-validation';
  import { isMember } from '../shared/validation';
  import { isStudyLabelId } from '../shared/study-labels';
  import type { AnnouncementRecord, FeedbackContext, FilterQuestionType, StudyMode, UserSettingsRecord } from '../shared/types';
  import AnnouncementModals from './components/AnnouncementModals.svelte';
  import BankImportModal from './components/BankImportModal.svelte';
  import CommandPaletteModal from './components/CommandPaletteModal.svelte';
  import ExportContextMenu from './components/export/ExportContextMenu.svelte';
  import InlineEditModal from './components/InlineEditModal.svelte';
  import KeyboardHelpModal from './components/KeyboardHelpModal.svelte';
  import LazyView from './components/LazyView.svelte';
  import LoginGate from './components/LoginGate.svelte';
  import SettingsModal, { type SettingsSection } from './components/SettingsModal.svelte';
  import type ExportModalType from './components/ExportModal.svelte';
  import { inlineEditController, type InlineEditRequest } from './lib/inline-edit.svelte';
  import { siteCopyStore } from './lib/site-copy.svelte';
  import type { PublicAuthPolicy, SharedBankPlacement } from '../shared/types';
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
    capCountToBank,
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
  import {
    consumeForceRefreshRestore,
    hasPendingForceRefreshRestore,
    startForceRefreshPoller,
    type ForceRefreshController,
    type ForceRefreshStatus,
  } from './lib/force-refresh';
  import { shouldAutoShowGuide } from './lib/guide-preference';
  import { normalizeKeyEvent } from './lib/shortcuts';
  import { reportBankLoadMetric, reportVisitHeartbeat } from './lib/telemetry';
  import { applyCursorGlowToDom, applyThemeToDom, detectEinkDevice } from './lib/eink';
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
  import { studyLabelStore } from './stores/study-labels.svelte';

  type ActiveView = 'home' | 'subject' | 'quiz' | 'pk' | 'pk-lobby' | 'admin' | 'guide' | 'shared-folder';

  let authPolicy = $state<PublicAuthPolicy | null>(null);
  let importOpen = $state(false);
  let importPlacement = $state<SharedBankPlacement>('home');
  let importSubjectId = $state<string | null>(null);
  let importDefaultShare = $state(false);

  function openImportModal(
    placement: SharedBankPlacement,
    subjectId: string | null,
    defaultShare = false
  ) {
    importPlacement = placement;
    importSubjectId = subjectId;
    importDefaultShare = defaultShare;
    importOpen = true;
  }

  function handleInlineEditApplied(req: InlineEditRequest, nextValue: string) {
    if (req.level === 'L1' || req.level === 'L2') {
      invalidateBankCache();
      void fetchCatalog(true, true);
      if (view === 'quiz' && activeExamId && req.level === 'L1') {
        void applyRouteFromUrl(false);
      }
    }
    void nextValue;
  }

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
  let localOnlyBannerDismissed = $state(false);

  $effect(() => {
    if (syncStore.degradeMode !== 'local_only' && localOnlyBannerDismissed) {
      localOnlyBannerDismissed = false;
    }
  });

  function dismissDegradedBanner() {
    degradedBannerDismissed = true;
    try {
      sessionStorage.setItem(DEGRADED_BANNER_DISMISSED_KEY, '1');
    } catch {
      // Ignore sessionStorage errors in restricted/private browsing contexts.
    }
  }

  let bankLoading = $state(false);
  // openBank 代次：同库快速切模式/定位时旧请求回包不得覆盖新状态。
  let openBankSeq = 0;
  let sessionReady: Promise<unknown> | undefined;
  let bankLoadError = $state<string | null>(null);
  let quizView = $state<ReturnType<typeof Quiz>>();
  let forceRefreshStatus = $state<ForceRefreshStatus>({ state: 'idle' });
  let forceRefreshController: ForceRefreshController | null = null;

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

  async function fetchCatalog(forceRefresh = false, direct = false): Promise<BankCatalog | null> {
    catalogLoading = true;
    catalogError = null;
    try {
      catalog = await loadCatalog(undefined, {
        forceRefresh,
        direct: direct || syncStore.isAdmin || Boolean(authPolicy?.requireLoginToAccess),
      });
      siteCopyStore.hydrate(catalog?.siteCopyOverrides);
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
    if (url.startsWith('/') && !url.startsWith('//') && !url.includes('\\')) {
      window.history.pushState(null, '', url);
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
      tag?: string | null;
      paper?: string | null;
      pk?: string | null;
      lobby?: boolean;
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
      setOrDel('subject', params.pk || params.lobby ? null : params.subject);
      setOrDel('exam', params.pk || params.lobby ? null : params.exam);
      setOrDel('mode', !params.pk && !params.lobby && params.exam ? params.mode : null);
      setOrDel('type', !params.pk && !params.lobby && params.exam ? params.type : null);
      setOrDel('tag', !params.pk && !params.lobby && params.exam && params.mode !== 'mock' ? params.tag : null);
      setOrDel(
        'paper',
        !params.pk && !params.lobby && params.exam && params.mode === 'mock' ? params.paper : null
      );

      const next = url.pathname + url.search;
      if (next === window.location.pathname + window.location.search) return;
      if (push) window.history.pushState(null, '', next);
      else window.history.replaceState(null, '', next);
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
      studyLabelId?: string | null;
      pushHistory?: boolean;
      animate?: boolean;
    } = {}
  ) {
    const seq = ++openBankSeq;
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
    const studyLabelId = mode === 'mock' ? null : options.studyLabelId ?? null;
    const labelReady = studyLabelId && (!syncStore.authReady || studyLabelStore.owner !== (syncStore.user?.id ?? 0) ||
      !studyLabelStore.byId.has(studyLabelId) || studyLabelStore.syncError)
      ? (async () => {
          if (!syncStore.authReady) await sessionReady;
          studyLabelStore.selectOwner(syncStore.user?.id ?? 0);
          if (!studyLabelStore.byId.has(studyLabelId) || studyLabelStore.syncError) await studyLabelStore.refresh({ force: true });
        })()
      : null;

    const resolvedSubjectId =
      options.subjectId ?? findSubjectForBank(examId, catalog)?.id ??
      (examId === activeExamId ? activeSubjectId : null);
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
          studyLabelId,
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
            tag: studyLabelId,
            paper: quizStore.activeMockPaperId,
          },
          pushHistory
        );
      }
    };

    const readyImmediately = Boolean(cachedBank && allExtraCached && !labelReady);

    const immediateLoadedInfo =
      readyImmediately && cachedBank
        ? {
            bankId: cachedBank.id,
            subjectId: resolvedSubjectId ?? cachedBank.subjectId,
            wasPreloaded: consumeMemoryHitPreloadFlag(examId),
          }
        : null;

    const enterQuiz = async () => {
      if (seq !== openBankSeq) return;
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
        ]).then(async ([primaryRes, ...extras]) => {
          await labelReady;
          return {
            ok: true as const,
            primaryRes,
            extraBanks: extras.filter((b): b is ExamBank => b !== null),
          };
        },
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

    if (seq !== openBankSeq || view !== 'quiz' || activeExamId !== examId || readyImmediately || !bankFetchPromise) return;

    syncUrl(
      {
        subject: resolvedSubjectId,
        exam: examId,
        mode,
        type: typeParam,
        tag: studyLabelId,
        paper: savedMockPaper?.id ?? null,
      },
      pushHistory
    );

    const fetchResult = await bankFetchPromise;
    // Guard against stale async completion if user navigated away mid-fetch,
    // or a newer openBank (same bank, different mode/startQid) superseded this one.
    if (seq !== openBankSeq || view !== 'quiz' || activeExamId !== examId) return;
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

  function handleOpenStudyLabel(bankId: string, studyLabelId: string) {
    void openBank(bankId, 'practice', {
      studyLabelId,
      filterPreset: { includeTypes: [], excludeTypes: [], examTags: [], topics: [] },
      subjectId: activeSubjectId,
    });
  }

  function handleResumeLast(bankId: string, mode: StudyMode, qid: string | null) {
    void openBank(bankId, mode, {
      startQid: qid,
      studyLabelId: quizStore.getPersistedStudyLabelId(bankId, mode, qid),
      subjectId: activeSubjectId,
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

  function handleAcceptRemoteResume() {
    syncStore.applyRemoteResume();
  }

  async function navigateToAnchor(anchor: RemoteResumeAnchor) {
    if (!anchor.lastExamId) return;
    const targetMode = anchor.lastMode ?? 'practice';
    if (view === 'quiz' && !bankLoading && !bankLoadError && quizStore.bank?.id === anchor.lastExamId &&
      (!quizStore.studyLabelId || (targetMode !== 'mock' &&
        (!anchor.lastQid || quizStore.scopedQuestions.some((q) => q.id === anchor.lastQid))))) {
      if (quizStore.mode !== targetMode) {
        quizStore.setMode(targetMode);
      }
      const jumped = !anchor.lastQid || quizStore.mode === 'mock' || quizStore.goToQuestion(anchor.lastQid);
      syncUrl({ subject: activeSubjectId, exam: activeExamId, mode: quizStore.mode,
        tag: quizStore.studyLabelId, paper: quizStore.activeMockPaperId });
      if (jumped) showToast('已跳转到最新进度');
      return;
    }
    await openBank(anchor.lastExamId, targetMode, {
      startQid: anchor.lastQid,
      filterPreset: quizStore.studyLabelId ? { includeTypes: [], excludeTypes: [], examTags: [], topics: [] } : null,
    });
    if (!bankLoadError && activeExamId === anchor.lastExamId &&
      (!anchor.lastQid || quizStore.mode === 'mock' || quizStore.currentQuestion?.id === anchor.lastQid)) {
      showToast('已跳转到最新进度');
    }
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
    const rawLabel = params.get('tag');

    const urlMode: StudyMode = isMember(MODES, rawMode) ? rawMode : 'practice';
    const studyLabelId = urlMode !== 'mock' && isStudyLabelId(rawLabel) ? rawLabel : null;
    const typeParam =
      rawType && VALID_TYPES.has(rawType) ? (rawType as FilterQuestionType) : null;

    if (urlExam) {
      const savedPaper = urlPaper ? mockPaperStore.getById(urlPaper) : null;
      await openBank(urlExam, urlMode, {
        subjectId: urlSubject,
        typeParam,
        studyLabelId,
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

  async function tryRestoreForceRefreshCheckpoint(loadedCatalog: BankCatalog | null): Promise<boolean> {
    const payload = consumeForceRefreshRestore(syncStore.user?.id ?? 0);
    if (!payload) return false;

    const { checkpoint } = payload;
    const owner = syncStore.user?.id ?? 0;
    studyLabelStore.selectOwner(owner);
    if (checkpoint.studyLabelId && !studyLabelStore.byId.has(checkpoint.studyLabelId)) {
      await studyLabelStore.refresh({ force: true });
    }

    const parentSubject = findSubjectForBank(checkpoint.bankId, loadedCatalog);
    if (!parentSubject) {
      await backToHome({ pushHistory: false, animate: false });
      showToast('已刷新至最新版本，原题库当前不可访问', 3200);
      return true;
    }

    const seq = ++openBankSeq;
    view = 'quiz';
    activeSubjectId = parentSubject.id;
    activeExamId = checkpoint.bankId;
    bankLoading = true;
    bankLoadError = null;
    await tick();

    let bank: ExamBank;
    try {
      const loaded = await loadExamBankWithMeta(checkpoint.bankId, undefined, { forceRefresh: true });
      bank = loaded.bank;
    } catch {
      if (seq !== openBankSeq) return true;
      bankLoading = false;
      await backToHome({ pushHistory: false, animate: false });
      showToast('已刷新至最新版本，原题库当前不可访问', 3200);
      return true;
    }

    if (seq !== openBankSeq) return true;
    try {
      const missing = quizStore.restoreCheckpoint(bank, checkpoint);
      activeSubjectId = findSubjectForBank(bank.id, loadedCatalog)?.id ?? bank.subjectId;
      bankLoading = false;
      syncUrl(
        {
          subject: activeSubjectId,
          exam: bank.id,
          mode: quizStore.mode,
          type: checkpoint.bookType,
          tag: quizStore.studyLabelId,
          paper: null,
        },
        false
      );
      await tick();
      if (quizStore.mode === 'recite') {
        await quizView?.restoreRecitePosition(checkpoint.recitePosition);
      }
      showToast(
        missing > 0
          ? `已刷新至最新版本并恢复当前进度（${missing} 题已下线或隐藏）`
          : '已刷新至最新版本并恢复当前进度',
        3200
      );
      return true;
    } catch {
      bankLoading = false;
      await openBank(checkpoint.bankId, checkpoint.mode, {
        subjectId: parentSubject.id,
        typeParam: checkpoint.bookType,
        pushHistory: false,
        animate: false,
      });
      showToast('已刷新至最新版本，原题组内容已更新', 3200);
      return true;
    }
  }

  let wasSuperAdmin = false;
  let adminCatalogFetched = false;
  $effect(() => {
    if (!syncStore.authReady) return;
    // 退出/切到普通账号后重置：
    // 1. super_admin -> 非 super_admin 时立即清空内存与 IDB 题库缓存并重拉公开目录，防止隐藏科目/题目残留。
    // 2. 再次以 super_admin 登录时直连重拉目录，确保免密钥隐藏科目立即可见。
    if (!syncStore.isSuperAdmin) {
      const leavingSuperAdmin = wasSuperAdmin;
      wasSuperAdmin = false;
      adminCatalogFetched = false;
      if (leavingSuperAdmin) {
        untrack(() => {
          invalidateBankCache();
          void fetchCatalog(true).then((loaded) => {
            if (loaded && view === 'quiz' && activeExamId && findSubjectForBank(activeExamId, loaded)) {
              void applyRouteFromUrl(false);
            }
          });
        });
      }
      return;
    }
    wasSuperAdmin = true;
    if (adminCatalogFetched) return;
    adminCatalogFetched = true;
    untrack(() => void fetchCatalog(true, true));
  });

  $effect(() => {
    if (!syncStore.authReady) return;
    const owner = syncStore.user?.id ?? 0;
    untrack(() => {
      if (studyLabelStore.owner === owner) return;
      studyLabelStore.selectOwner(owner);
      if (view === 'quiz' && new URLSearchParams(location.search).has('tag') && !bankLoading) {
        // 账号切换后不能沿用上一账号的标签题目和草稿。
        void applyRouteFromUrl(false);
      } else {
        void studyLabelStore.refresh();
      }
    });
  });

  $effect(() => {
    if (view !== 'quiz' || bankLoading || bankLoadError || !quizStore.studyLabelId ||
      studyLabelStore.owner !== (syncStore.user?.id ?? 0)) return;
    // 只在标签数据改变时核对范围，避免把筛选和临时作答状态作为依赖。
    studyLabelStore.data;
    untrack(() => quizStore.reconcileStudyLabel());
  });

  $effect(() => {
    const stopGlow = attachCursorGlow();
    const stopSticky = attachStickyTopbar();
    const stopResume = syncStore.onApplyRemoteResume((anchor) => {
      void navigateToAnchor(anchor);
    });

    const onPopState = () => {
      void applyRouteFromUrl(true);
    };
    const onPageHide = () => {
      quizStore.flushPendingMockPersist();
      quizStore.flushPendingSessionPersist();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        onPageHide();
      } else if (document.visibilityState === 'visible' && view !== 'admin') {
        void fetchAnnouncements(false);
        void loadFeatureFlags();
        void studyLabelStore.refresh();
      }
    };
    const onPageShow = () => { void studyLabelStore.refresh(); };
    const onOnline = () => { void studyLabelStore.refresh({ force: true }); };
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
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    // 捕获阶段注册全局快捷键，确保 Shift+E 等组合键先于子页面单键快捷键处理
    window.addEventListener('keydown', onGlobalKeydown, true);

    sessionReady = syncStore.checkSession();
    if (!isAdminPathname()) {
      reportVisitHeartbeat();
    }
    void fetchAnnouncements(true);
    void loadFeatureFlags();

    forceRefreshController = startForceRefreshPoller({
      isAdminView: () => view === 'admin' || isAdminPathname(),
      flushLocalState: async () => {
        quizStore.flushPendingMockPersist();
        if (mockPaperStore.lastError) {
          return { ok: false, reason: mockPaperStore.lastError };
        }
        quizStore.flushPendingSessionPersist();
        if (quizStore.sessionSaveError) {
          return { ok: false, reason: quizStore.sessionSaveError };
        }
        const localSaved = await syncStore.flushLocalPersist();
        if (!localSaved || syncStore.storageError) {
          return { ok: false, reason: syncStore.storageError ?? '本机学习记录保存失败' };
        }
        return { ok: true };
      },
      captureActiveCheckpoint: () => {
        if (
          view !== 'quiz' ||
          bankLoading ||
          bankLoadError ||
          !quizStore.bank ||
          !quizStore.currentQuestion ||
          quizStore.mode === 'mock' ||
          quizStore.mode === 'undone' ||
          quizStore.assistedPractice
        ) {
          return null;
        }
        const bank = quizStore.bank;
        const subjectName =
          findSubjectById(bank.subjectId, catalog)?.name ??
          activeSubject?.name ??
          bank.title;
        const checkpoint = quizStore.captureCheckpoint(
          '刷新自动暂存',
          subjectName,
          quizView?.captureRecitePosition(),
          quizView?.visibleQuestionId()
        );
        return { userId: syncStore.user?.id ?? 0, checkpoint };
      },
      syncPendingCloud: async () => {
        if (!syncStore.isAuthenticated || !syncStore.hasPendingSync) {
          return { ok: true };
        }
        const ok = await syncStore.syncNow('manual');
        if (!ok || syncStore.hasPendingSync || Boolean(syncStore.lastError)) {
          return { ok: false, reason: syncStore.lastError ?? '云端同步失败' };
        }
        return { ok: true };
      },
      onStatusChange: (status) => {
        forceRefreshStatus = status;
      },
      onOpsStatus: (status) => {
        if (status.degradeMode) {
          syncStore.applyServerDegradeState(status.degradeMode, status.syncDebounceMs);
        }
      },
    });

    // 直达指南时不再用首次使用引导遮住正文，也不写入「不再提示」。
    if (!isAdminPathname() && !isGuidePathname() && shouldAutoShowGuide()) {
      guideOpen = true;
    }

    // Attach Shift+Left-Click inline edit listener & keep capabilities reactive.
    inlineEditController.attach();
    void syncStore.fetchAuthPolicy().then((p) => {
      authPolicy = p;
      if (!p.requireLoginToAccess || syncStore.isAuthenticated) {
        if (!catalog && !catalogLoading && !isAdminPathname()) {
          void fetchCatalog(false, Boolean(p.requireLoginToAccess));
        }
      }
    });

    // Boot only: this effect must not re-apply the URL if it ever reruns,
    // because reopening the current bank writes state that can retrigger it.
    if (!bootRouteApplied) {
      bootRouteApplied = true;
      if (!isAdminPathname() && hasPendingForceRefreshRestore()) {
        // 强制刷新重载后先等会话与最新目录就绪，再恢复刷新前捕获的练习节点，避免与默认路由竞态。
        void (async () => {
          await syncStore.ready;
          await sessionReady;
          const loadedCatalog = await fetchCatalog(true);
          const restored = await tryRestoreForceRefreshCheckpoint(loadedCatalog);
          if (!restored) {
            await applyRouteFromUrl(false);
            if (loadedCatalog && !isAdminPathname() && !activeExamId) {
              scheduleBootPreload(loadedCatalog, syncStore.settings.lastExamId);
            }
          }
        })();
      } else {
        void syncStore.ready.then(async () => {
          await sessionReady;
          const policy = authPolicy ?? (await syncStore.fetchAuthPolicy());
          authPolicy = policy;
          if (policy.requireLoginToAccess && !syncStore.isAuthenticated && !isAdminPathname()) {
            return;
          }
          const loadedCatalog = await fetchCatalog(false, Boolean(policy.requireLoginToAccess));
          if (activeExamId && !activeSubjectId) {
            const parent = findSubjectForBank(activeExamId, catalog);
            if (parent) activeSubjectId = parent.id;
          }
          if (loadedCatalog && !isAdminPathname() && !activeExamId) {
            scheduleBootPreload(loadedCatalog, syncStore.settings.lastExamId);
          }
          void applyRouteFromUrl(false);
        });
      }
    }

    return () => {
      inlineEditController.detach();
      forceRefreshController?.stop();
      forceRefreshController = null;
      stopGlow();
      stopSticky();
      stopResume();
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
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
  let gateBlocked = $derived(
    view !== 'admin' &&
      syncStore.authReady &&
      Boolean(authPolicy?.requireLoginToAccess) &&
      !syncStore.isAuthenticated
  );

  $effect(() => {
    inlineEditController.configure(
      syncStore.user?.editCapabilities,
      syncStore.isSuperAdmin,
      view
    );
  });

  let scopedAnnouncements = $derived(
    announcements.filter((a) => view !== 'guide' && view !== 'shared-folder' && matchesAnnouncementScope(a, view, activeSubjectId))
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

  // 与书架 computeSubjectStats 同口径封顶：删题留下的孤儿 qid 不让命令面板/导出计数超现存题数。
  let currentMistakeCount = $derived.by(() => {
    if (view === 'quiz' && quizStore.bank) {
      if (quizStore.studyLabelId) return quizStore.scopedQuestions.filter((q) =>
        syncStore.getQuestionState(quizStore.getOwnerBankId(q.id), q.id)?.isMistake).length;
      return capCountToBank(
        syncStore.getExamStats(quizStore.bank.id).mistakes,
        quizStore.bank.questions.length
      );
    }
    if (view === 'subject' && activeSubject) {
      return activeSubject.banks.reduce(
        (sum, b) => sum + capCountToBank(syncStore.getExamStats(b.id).mistakes, b.questionCount),
        0
      );
    }
    return 0;
  });

  // 指南没有当前题库，命令面板和导出沿用书架范围。
  let studyView = $derived<ExportContext['view']>(view === 'subject' || view === 'quiz' ? view : 'home');
  let exportContext = $derived.by<ExportContext>(() => ({
    view: studyView,
    catalog,
    subject: activeSubject,
    bank: view === 'quiz' ? quizStore.searchBank : null,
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
  {#if forceRefreshStatus.state === 'saving'}
    <aside class="eh-ann-banner" role="status" aria-live="polite">
      <div class="eh-ann-banner-inner">
        <div class="eh-ann-banner-copy">
          <span class="eh-ann-level-tag">刷新中</span>
          <span>管理员触发全站刷新，正在保存当前进度与节点…</span>
        </div>
      </div>
    </aside>
  {:else if forceRefreshStatus.state === 'failed'}
    <aside class="eh-ann-banner is-level-urgent" role="alert" aria-live="assertive">
      <div class="eh-ann-banner-inner" style="align-items: flex-start;">
        <div
          class="eh-ann-banner-copy"
          style="align-items: flex-start; min-width: 0; flex: 1; overflow: visible;"
        >
          <span
            class="eh-ann-level-tag is-level-urgent"
            style="flex-shrink: 0; margin-top: 2px;"
          >
            刷新中止
          </span>
          <span style="white-space: normal; line-height: 1.55; word-break: break-word;">
            全站刷新已中止：保存进度/节点失败（{forceRefreshStatus.reason}），页面未重载，请稍后重试。
          </span>
        </div>
        <div class="eh-ann-banner-actions" style="flex-shrink: 0;">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onclick={() => void forceRefreshController?.retry()}
          >
            重试保存并刷新
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onclick={() => forceRefreshController?.dismissFailed()}
          >
            忽略本次
          </button>
        </div>
      </div>
    </aside>
  {/if}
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
        <span>{mockPaperStore.lastError ?? quizStore.sessionSaveError ?? syncStore.storageError}</span>
        {#if syncStore.storageError && !mockPaperStore.lastError && !quizStore.sessionSaveError}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            disabled={syncStore.storageRepairing}
            onclick={() => void syncStore.repairLocalStorage()}
          >
            {syncStore.storageRepairing ? '修复中…' : '修复本机记录'}
          </button>
        {/if}
      </div>
    </aside>
  {/if}
  {#if syncStore.degradeMode === 'local_only' && !localOnlyBannerDismissed && !(catalogDegraded && !degradedBannerDismissed)}
    <aside class="eh-ann-banner is-level-warning" role="status" aria-live="polite">
      <div class="eh-ann-banner-inner" style="align-items: flex-start;">
        <div
          class="eh-ann-banner-copy"
          style="align-items: flex-start; min-width: 0; flex: 1; overflow: visible;"
        >
          <span
            class="eh-ann-level-tag is-level-warning"
            style="flex-shrink: 0; margin-top: 2px;"
          >
            本地保存
          </span>
          <span style="white-space: normal; line-height: 1.55; word-break: break-word;">
            当前云端写入额度紧张，进度已安全保存在本机，次日额度重置后将自动补传。
          </span>
        </div>
        <div class="eh-ann-banner-actions" style="flex-shrink: 0;">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onclick={() => void syncStore.syncNow('manual')}
          >
            立即重试
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm eh-ann-dismiss-btn"
            aria-label="关闭本地保存提示"
            onclick={() => (localOnlyBannerDismissed = true)}
          >
            ×
          </button>
        </div>
      </div>
    </aside>
  {/if}
  {#if catalogDegraded && !degradedBannerDismissed}
    {@const isTightBudget = catalogBudgetLevel === 2}
    <aside
      class={`eh-ann-banner ${isTightBudget ? 'is-level-warning' : 'is-level-urgent'}`}
      role={isTightBudget ? 'status' : 'alert'}
      aria-live={isTightBudget ? 'polite' : 'assertive'}
    >
      <div class="eh-ann-banner-inner" style="align-items: flex-start;">
        <div
          class="eh-ann-banner-copy"
          style="align-items: flex-start; min-width: 0; flex: 1; overflow: visible;"
        >
          <span
            class={`eh-ann-level-tag ${isTightBudget ? 'is-level-warning' : 'is-level-urgent'}`}
            style="flex-shrink: 0; margin-top: 2px;"
          >
            {isTightBudget ? '额度紧张' : '紧急'}
          </span>
          <span style="white-space: normal; line-height: 1.55; word-break: break-word;">
            {#if isTightBudget}
              今日数据库额度紧张，已切换静态题库模式，进度保存在本机，恢复后自动同步。
            {:else}
              云端服务暂时不可用，已切换本地模式：刷题照常，进度保存在本机，请勿清除浏览器缓存、不要重复注册账号；云端恢复后进度会自动同步。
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
  {#if visibleBannerAnnouncement}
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
  <nav class="nav-actions" aria-label="主导航">
    <button
      type="button"
      class="btn btn-sm nav-secondary"
      aria-current={view === 'guide' ? 'page' : undefined}
      onclick={() => openGuide()}
    >
      指南
    </button>
    <a class="btn btn-sm nav-secondary" href="/download.html">下载</a>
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
      title="创建或加入联机 PK 对战"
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
      <summary class="btn btn-sm" aria-label="更多入口：指南、下载、主题">更多</summary>
      <div class="nav-more-menu">
        <button
          type="button"
          class="btn btn-sm"
          aria-current={view === 'guide' ? 'page' : undefined}
          onclick={(e) => { closeNavMore(e); openGuide(); }}
        >
          指南
        </button>
        <a class="btn btn-sm" href="/download.html" onclick={closeNavMore}>下载</a>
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
{:else if gateBlocked}
  <LoginGate
    registrationMode={authPolicy?.registrationMode ?? 'closed'}
    accessNotice={authPolicy?.accessNotice ?? ''}
    onAuthenticated={() => {
      void fetchCatalog(true, true).then(() => void applyRouteFromUrl(false));
      void fetchAnnouncements(true);
    }}
    onOpenAdmin={openAdminPortal}
  />
{:else if view === 'home'}
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <button type="button" class="brand-title-link" onclick={() => void backToHome()}>
          <span class="brand-mark" aria-hidden="true"></span>
          <span class="brand-title-text">{siteCopyStore.copy('brand.title', '个人学习图书馆')}</span>
        </button>
      </div>
      {@render topbarRightNav()}
    </div>
  </header>

  {@render resumeBanner()}

  <Home
    {catalog}
    {catalogLoading}
    {catalogError}
    onRetryCatalog={() => void fetchCatalog(true)}
    onOpenSubject={(subjectId) => void openSubject(subjectId)}
    onOpenLocalBank={(localExamId) => void openBank(localExamId, 'practice', { subjectId: localExamId })}
    onOpenSharedFolder={() => { view = 'shared-folder'; }}
    onOpenImport={(placement, subjectId) => openImportModal(placement, subjectId, false)}
    onOpenContextMenu={openExportMenu}
  />
{:else if view === 'shared-folder'}
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <button type="button" class="btn btn-sm" onclick={() => void backToHome()}>← 书架</button>
        <span class="topbar-crumb">共享题库</span>
      </div>
      {@render topbarRightNav()}
    </div>
  </header>

  <LazyView label="共享题库" load={() => import('./pages/SharedFolder.svelte')} onBack={() => void backToHome()}>
    {#snippet children(SharedFolder)}
      <SharedFolder
        subjects={catalog?.subjects ?? []}
        onOpenBank={(bankId, subjectId) => void openBank(bankId, 'practice', { subjectId })}
        onOpenImport={() => openImportModal('home', null, true)}
        onBack={() => void backToHome()}
      />
    {/snippet}
  </LazyView>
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
        onOpenJavaWebPractice={(target) =>
          void openBank('javaee-exam', 'practice', {
            subjectId: 'javaee',
            // 代表题定位不带 topic 筛选（代表题 topic 可能与卡片章节不同）；
            // 按章节刷题则只带 topic 筛选，不定位单题。
            ...(target.qid ? { startQid: target.qid } : {}),
            ...(target.topic ? { filterPreset: { topics: [target.topic] } } : {}),
          })}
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
      serverDefaultMockSource={catalog?.defaultMockSources?.[activeSubject.id] ?? null}
      sharedBanks={catalog?.sharedBanks ?? []}
      onOpenFullBank={handleOpenFullBank}
      onOpenTypeBook={handleOpenTypeBook}
      onOpenStudyLabel={handleOpenStudyLabel}
      onOpenLocalBank={(localExamId) => void openBank(localExamId, 'practice', { subjectId: activeSubject?.id ?? localExamId })}
      onOpenSharedBank={(bankId, subjectId) => void openBank(bankId, 'practice', { subjectId })}
      onOpenImport={(placement, subjectId) => openImportModal(placement, subjectId, false)}
      onGenerateMockPaper={handleGenerateMockPaper}
      onOpenSavedMockPaper={handleOpenSavedMockPaper}
      onStartPresetPaper={handleStartPresetPaper}
      onResumeLast={handleResumeLast}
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
    onRetryLoad={() => void applyRouteFromUrl(false)}
    onOpenSettings={openSettings}
    onModeSync={(mode) =>
      activeExamId &&
      syncUrl(
        {
          subject: activeSubjectId,
          exam: activeExamId,
          mode,
          tag: quizStore.studyLabelId,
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

<BankImportModal
  open={importOpen}
  placement={importPlacement}
  subjectId={importSubjectId}
  subjects={catalog?.subjects ?? []}
  defaultShare={importDefaultShare}
  onClose={() => (importOpen = false)}
  onImported={(res) => {
    if (res.sharedStatus === 'published') void fetchCatalog(true, true);
  }}
/>

<InlineEditModal
  request={inlineEditController.activeRequest}
  onClose={() => inlineEditController.close()}
  onApplied={handleInlineEditApplied}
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
    bank={view === 'quiz' ? quizStore.searchBank : null}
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
