<script lang="ts">
  import { tick } from 'svelte';
  import type { QuestionType, StudyMode, UserSettingsRecord } from '../shared/types';
  import GuideModal, { shouldAutoShowGuide } from './components/GuideModal.svelte';
  import SettingsModal, { type SettingsSection } from './components/SettingsModal.svelte';
  import {
    findSubjectById,
    findSubjectForBank,
    getCachedExamBank,
    loadCatalog,
    loadExamBankById,
    QUESTION_TYPE_BOOK_ORDER,
    resolveBankTitleFromCatalog,
    STUDY_MODE_LABELS,
    type BankCatalog,
  } from './lib/banks';
  import { applyCursorGlowToDom, applyThemeToDom, detectEinkDevice } from './lib/eink';
  import {
    attachCursorGlow,
    attachStickyTopbar,
    runDirectionalViewTransition,
    showToast,
  } from './lib/modern-ui';
  import Home from './pages/Home.svelte';
  import Quiz from './pages/Quiz.svelte';
  import SubjectSpace from './pages/SubjectSpace.svelte';
  import { mockPaperStore, type SavedMockPaper } from './stores/mock-papers.svelte';
  import { quizStore, type FilterPreset } from './stores/quiz.svelte';
  import { syncStore, type RemoteResumeAnchor } from './stores/sync.svelte';

  type ActiveView = 'home' | 'subject' | 'quiz';

  let view = $state<ActiveView>('home');
  let activeSubjectId = $state<string | null>(null);
  let activeExamId = $state<string | null>(null);

  let catalog = $state<BankCatalog | null>(null);
  let catalogLoading = $state(false);
  let catalogError = $state<string | null>(null);

  let bankLoading = $state(false);
  let bankLoadError = $state<string | null>(null);

  let settingsOpen = $state(false);
  let settingsSection = $state<SettingsSection>('account');
  let guideOpen = $state(false);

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

  async function fetchCatalog(): Promise<BankCatalog | null> {
    catalogLoading = true;
    catalogError = null;
    try {
      catalog = await loadCatalog();
      return catalog;
    } catch (err) {
      catalogError = err instanceof Error ? err.message : '加载目录失败';
      return null;
    } finally {
      catalogLoading = false;
    }
  }

  function syncUrl(
    params: {
      subject?: string | null;
      exam?: string | null;
      mode?: StudyMode | null;
      type?: QuestionType | null;
      paper?: string | null;
    },
    push = false
  ) {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      const setOrDel = (k: string, v: string | null | undefined) => {
        if (v) url.searchParams.set(k, v);
        else url.searchParams.delete(k);
      };
      setOrDel('subject', params.subject);
      setOrDel('exam', params.exam);
      setOrDel('mode', params.exam ? params.mode : null);
      setOrDel('type', params.exam ? params.type : null);
      setOrDel('paper', params.exam && params.mode === 'mock' ? params.paper : null);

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
      subjectId?: string | null;
      typeParam?: QuestionType | null;
      pushHistory?: boolean;
      animate?: boolean;
    } = {}
  ) {
    const {
      startQid = null,
      filterPreset = null,
      savedMockPaper = null,
      generateFreshMock = false,
      typeParam = null,
      pushHistory = true,
      animate = true,
    } = options;

    const resolvedSubjectId =
      options.subjectId ?? activeSubjectId ?? findSubjectForBank(examId, catalog)?.id ?? null;
    const cachedBank = getCachedExamBank(examId);

    const applyLoadedBank = (bank: Awaited<ReturnType<typeof loadExamBankById>>) => {
      const finalSubjectId = resolvedSubjectId ?? bank.subjectId;
      activeSubjectId = finalSubjectId;

      if (generateFreshMock) {
        quizStore.loadBank(bank, { mode: 'practice' });
        const created = quizStore.createSavedMockPaper(finalSubjectId);
        if (created) {
          showToast(`已生成「${created.title}」`);
          syncUrl(
            {
              subject: finalSubjectId,
              exam: examId,
              mode: 'mock',
              paper: created.id,
            },
            pushHistory
          );
        }
      } else {
        quizStore.loadBank(bank, {
          mode,
          ...(startQid ? { startQid } : {}),
          ...(filterPreset ? { filterPreset } : {}),
          ...(savedMockPaper ? { savedMockPaper } : {}),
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

    const enterQuiz = async () => {
      view = 'quiz';
      activeSubjectId = resolvedSubjectId;
      activeExamId = examId;
      bankLoadError = null;
      if (cachedBank) {
        bankLoading = false;
        applyLoadedBank(cachedBank);
      } else {
        bankLoading = true;
      }
      await tick();
    };

    // Kick off static bank fetch in parallel with the view transition instead of blocking network
    // start until the 240ms transition finishes.
    const bankFetchPromise = cachedBank
      ? null
      : loadExamBankById(examId).then(
          (bank) => ({ ok: true as const, bank }),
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

    if (cachedBank || !bankFetchPromise) return;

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
    if (view !== 'quiz' || activeExamId !== examId) return;
    if (fetchResult.ok) {
      applyLoadedBank(fetchResult.bank);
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

  function handleOpenTypeBook(bankId: string, type: QuestionType) {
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

  function handleGenerateMockPaper(bankId: string) {
    void openBank(bankId, 'mock', {
      generateFreshMock: true,
      subjectId: activeSubjectId,
    });
  }

  function handleOpenSavedMockPaper(paper: SavedMockPaper) {
    void openBank(paper.bankId, 'mock', {
      savedMockPaper: paper,
      subjectId: paper.subjectId,
    });
  }

  function cycleTheme() {
    const cur = syncStore.settings.theme;
    const idx = THEME_CYCLE.indexOf(cur);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    syncStore.updateSettings({ theme: next });
    showToast(`已切换为${THEME_LABEL_MAP[next]}`);
  }

  function openSettings(section: SettingsSection = 'account') {
    settingsSection = section;
    settingsOpen = true;
  }

  async function handleAcceptRemoteResume() {
    const anchor = quizStore.applyRemoteResumeAndJump();
    if (!anchor) return;
    await navigateToAnchor(anchor);
  }

  async function navigateToAnchor(anchor: RemoteResumeAnchor) {
    if (!anchor.lastExamId) return;
    const targetMode = anchor.lastMode ?? 'practice';
    if (view === 'quiz' && quizStore.bank?.id === anchor.lastExamId) {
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

  async function applyRouteFromUrl(animate = false) {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const urlSubject = params.get('subject');
    const urlExam = params.get('exam');
    const rawMode = params.get('mode');
    const rawType = params.get('type');
    const urlPaper = params.get('paper');

    const urlMode: StudyMode =
      rawMode === 'recite' || rawMode === 'wrong' || rawMode === 'mock' || rawMode === 'practice'
        ? rawMode
        : 'practice';
    const typeParam =
      rawType && VALID_TYPES.has(rawType) ? (rawType as QuestionType) : null;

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
    const stopResume = syncStore.onApplyRemoteResume((anchor) => {
      void navigateToAnchor(anchor);
    });

    const onPopState = () => {
      void applyRouteFromUrl(true);
    };
    const onPageHide = () => {
      quizStore.flushPendingMockPersist();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        quizStore.flushPendingMockPersist();
      }
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);

    void syncStore.checkSession();
    void fetchCatalog().then(() => {
      // If deep-linked to an exam without `?subject=`, resolve its parent subject cleanly.
      if (activeExamId && !activeSubjectId) {
        const parent = findSubjectForBank(activeExamId, catalog);
        if (parent) activeSubjectId = parent.id;
      }
    });

    // First-visit onboarding dialog (remembered via localStorage once closed).
    if (shouldAutoShowGuide()) {
      guideOpen = true;
    }

    void applyRouteFromUrl(false);

    return () => {
      stopGlow();
      stopSticky();
      stopResume();
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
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
    if (syncStore.syncStatus === 'error') return 'error';
    return 'synced';
  });

  let quizBackLabel = $derived(activeSubject?.name ?? '书架');
</script>

{#snippet resumeBanner()}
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
      class="btn btn-sm"
      title="切换主题"
      onclick={cycleTheme}
    >
      {THEME_LABEL_MAP[syncStore.settings.theme]}
    </button>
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

{#if view === 'home'}
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <button type="button" class="brand-title-link" onclick={() => void backToHome()}>
          <span class="brand-mark" aria-hidden="true"></span>
          <span>个人学习图书馆</span>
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
    onRetryCatalog={() => void fetchCatalog()}
    onOpenSubject={(subjectId) => void openSubject(subjectId)}
  />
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
      onOpenFullBank={handleOpenFullBank}
      onOpenTypeBook={handleOpenTypeBook}
      onGenerateMockPaper={handleGenerateMockPaper}
      onOpenSavedMockPaper={handleOpenSavedMockPaper}
      onResumeLast={(examId, mode, qid) =>
        void openBank(examId, mode, { startQid: qid, subjectId: activeSubject.id })}
    />
  {:else if catalogLoading}
    <main class="page-container" id="main-content">
      <p class="py-12 text-center text-sm" style="color: var(--text-3);">正在加载科目书架…</p>
    </main>
  {:else}
    <main class="page-container" id="main-content">
      <div class="empty-state">
        <p class="mb-4 text-sm">未找到对应科目</p>
        <button type="button" class="btn btn-primary btn-sm" onclick={() => void backToHome()}>
          返回书架
        </button>
      </div>
    </main>
  {/if}
{:else}
  <Quiz
    loading={bankLoading}
    loadError={bankLoadError}
    backLabel={quizBackLabel}
    onBackHome={() => void handleBackFromQuiz()}
    onRetryLoad={() => activeExamId && void openBank(activeExamId, quizStore.mode, { animate: false })}
    onOpenSettings={(section) => openSettings(section)}
    onModeSync={(mode) =>
      activeExamId &&
      syncUrl(
        {
          subject: activeSubjectId,
          exam: activeExamId,
          mode,
          paper: quizStore.activeMockPaperId,
        },
        false
      )}
    {resumeBanner}
  />
{/if}

<SettingsModal
  open={settingsOpen}
  initialSection={settingsSection}
  onClose={() => (settingsOpen = false)}
  onOpenGuide={() => (guideOpen = true)}
/>

<GuideModal open={guideOpen} onClose={() => (guideOpen = false)} />

<div class="eh-toast-region" role="region" aria-label="状态提示">
  <div class="eh-toast" id="ehToast" popover="manual"></div>
</div>
