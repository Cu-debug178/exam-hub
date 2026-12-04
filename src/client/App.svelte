<script lang="ts">
  import type { StudyMode, UserSettingsRecord } from '../shared/types';
  import GuideModal, { shouldAutoShowGuide } from './components/GuideModal.svelte';
  import SettingsModal, { type SettingsSection } from './components/SettingsModal.svelte';
  import {
    loadCatalog,
    loadExamBankById,
    resolveBankTitleFromCatalog,
    STUDY_MODE_LABELS,
    type BankCatalog,
  } from './lib/banks';
  import { applyCursorGlowToDom, applyThemeToDom, detectEinkDevice } from './lib/eink';
  import { attachCursorGlow, attachStickyTopbar, showToast } from './lib/modern-ui';
  import Home from './pages/Home.svelte';
  import Quiz from './pages/Quiz.svelte';
  import { quizStore } from './stores/quiz.svelte';
  import { syncStore, type RemoteResumeAnchor } from './stores/sync.svelte';

  type ActiveView = 'home' | 'quiz';

  let view = $state<ActiveView>('home');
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

  // Detect e-ink hardware once so untouched default settings respect dedicated e-ink readers.
  const initialDeviceEink = detectEinkDevice();

  // Keep DOM attributes synchronized reactively with `syncStore.settings.theme` and `cursorGlow`.
  $effect(() => {
    const t = syncStore.settings.theme;
    const effective =
      syncStore.settings.updatedAt === 0 && initialDeviceEink && t === 'light' ? 'eink' : t;
    applyThemeToDom(effective);
    applyCursorGlowToDom(syncStore.cursorGlowEnabled, effective === 'eink');
  });

  async function fetchCatalog() {
    catalogLoading = true;
    catalogError = null;
    try {
      catalog = await loadCatalog();
    } catch (err) {
      catalogError = err instanceof Error ? err.message : '加载目录失败';
    } finally {
      catalogLoading = false;
    }
  }

  async function openBank(
    examId: string,
    mode: StudyMode = 'practice',
    startQid: string | null = null
  ) {
    view = 'quiz';
    activeExamId = examId;
    bankLoading = true;
    bankLoadError = null;
    syncUrl(examId, mode);

    try {
      const bank = await loadExamBankById(examId);
      // Guard against stale async completion if user returned to Home mid-fetch.
      if (view !== 'quiz' || activeExamId !== examId) return;
      quizStore.loadBank(bank, {
        mode,
        ...(startQid ? { startQid } : {}),
      });
      syncUrl(examId, quizStore.mode);
    } catch (err) {
      bankLoadError = err instanceof Error ? err.message : '加载题库失败';
    } finally {
      bankLoading = false;
    }
  }

  function backToHome() {
    view = 'home';
    activeExamId = null;
    syncUrl(null, null);
  }

  function syncUrl(examId: string | null, mode: StudyMode | null) {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (examId) {
        url.searchParams.set('exam', examId);
        if (mode) url.searchParams.set('mode', mode);
      } else {
        url.searchParams.delete('exam');
        url.searchParams.delete('mode');
      }
      window.history.replaceState(null, '', url.pathname + url.search);
    } catch {
      // Ignore history errors in restricted frames.
    }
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
    await openBank(anchor.lastExamId, targetMode, anchor.lastQid);
    showToast('已跳转到最新进度');
  }

  $effect(() => {
    const stopGlow = attachCursorGlow();
    const stopSticky = attachStickyTopbar();
    const stopResume = syncStore.onApplyRemoteResume((anchor) => {
      void navigateToAnchor(anchor);
    });

    void syncStore.checkSession();
    void fetchCatalog();

    // First-visit onboarding dialog (remembered via localStorage once closed).
    if (shouldAutoShowGuide()) {
      guideOpen = true;
    }

    // Restore deep-linked bank from URL query if present (`?exam=...&mode=...`).
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const urlExam = params.get('exam');
      const rawMode = params.get('mode');
      const urlMode: StudyMode =
        rawMode === 'recite' || rawMode === 'wrong' || rawMode === 'mock' || rawMode === 'practice'
          ? rawMode
          : 'practice';
      if (urlExam) {
        void openBank(urlExam, urlMode);
      }
    }

    return () => {
      stopGlow();
      stopSticky();
      stopResume();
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
    const qidTxt = pendingResume.lastQid ? ` · ${pendingResume.lastQid}` : '';
    return `${title} · ${modeTxt}${qidTxt}`;
  });

  let accountBtnLabel = $derived.by(() => {
    if (syncStore.isAuthenticated && syncStore.user) {
      return syncStore.user.displayName;
    }
    return '设置';
  });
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

<a class="skip-link visually-hidden" href="#main-content">跳到主内容</a>

{#if view === 'home'}
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-group">
        <button type="button" class="brand-title-link" onclick={backToHome}>
          <span class="brand-mark" aria-hidden="true"></span>
          <span>个人学习图书馆</span>
        </button>
      </div>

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
          class="btn btn-primary btn-sm btn-compact"
          onclick={() => openSettings(syncStore.isAuthenticated ? 'practice' : 'account')}
        >
          {accountBtnLabel}
        </button>
      </nav>
    </div>
  </header>

  {@render resumeBanner()}

  <Home
    {catalog}
    {catalogLoading}
    {catalogError}
    onRetryCatalog={() => void fetchCatalog()}
    onOpenBank={(examId, mode, startQid) => void openBank(examId, mode, startQid)}
    onOpenSettings={(section) => openSettings(section)}
  />
{:else}
  <Quiz
    loading={bankLoading}
    loadError={bankLoadError}
    onBackHome={backToHome}
    onRetryLoad={() => activeExamId && void openBank(activeExamId, quizStore.mode)}
    onOpenSettings={(section) => openSettings(section)}
    onModeSync={(mode) => activeExamId && syncUrl(activeExamId, mode)}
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
