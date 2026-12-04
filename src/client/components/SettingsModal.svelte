<script lang="ts" module>
  export type SettingsSection = 'account' | 'practice' | 'appearance' | 'data';
</script>

<script lang="ts">
  import type { AnswerFormat, MasteryThreshold, UserSettingsRecord } from '../../shared/types';
  import {
    closeDialog,
    markNativeSwitches,
    openDialog,
    refreshSegmentedControls,
    showToast,
    wireDialog,
  } from '../lib/modern-ui';
  import { quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    open: boolean;
    initialSection?: SettingsSection;
    onClose: () => void;
    onOpenGuide: () => void;
  }

  let { open, initialSection = 'account', onClose, onOpenGuide }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let activeSection = $state<SettingsSection>('account');
  let authMode = $state<'login' | 'register'>('login');

  let username = $state('');
  let displayName = $state('');
  let password = $state('');
  let showPassword = $state(false);
  let authError = $state('');
  let authSubmitting = $state(false);
  let syncingNow = $state(false);
  let nowTs = $state(Date.now());

  const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
    { id: 'account', label: '账号与同步' },
    { id: 'practice', label: '刷题与掌握' },
    { id: 'appearance', label: '外观与阅读' },
    { id: 'data', label: '数据与帮助' },
  ];

  const MASTERY_OPTIONS: Array<{ value: MasteryThreshold; label: string }> = [
    { value: 0, label: '仅手动' },
    { value: 1, label: '对 1 次' },
    { value: 2, label: '连对 2 次' },
    { value: 3, label: '连对 3 次' },
  ];

  const BATCH_PRESETS = [10, 20, 30, 50] as const;

  const ANSWER_FORMAT_OPTIONS: Array<{ value: AnswerFormat; label: string }> = [
    { value: 'points', label: '分点' },
    { value: 'brief', label: '速记' },
    { value: 'detail', label: '详析' },
  ];

  const THEME_OPTIONS: Array<{ value: UserSettingsRecord['theme']; label: string }> = [
    { value: 'light', label: '浅色' },
    { value: 'dark', label: '深色' },
    { value: 'eink', label: '水墨屏' },
  ];

  $effect(() => {
    if (open) {
      activeSection = initialSection;
      authError = '';
      nowTs = Date.now();
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => {
        markNativeSwitches(dlg);
        refreshSegmentedControls(dlg);
      });
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  $effect(() => {
    // Re-sync native switch markers & sliding segmented thumbs whenever active pane re-renders.
    const _sec = activeSection;
    const _auth = authMode;
    const _authed = syncStore.isAuthenticated;
    const _theme = syncStore.settings.theme;
    if (dialogEl?.open) {
      requestAnimationFrame(() => {
        if (dialogEl) {
          markNativeSwitches(dialogEl);
          refreshSegmentedControls(dialogEl);
        }
      });
    }
    void _sec;
    void _auth;
    void _authed;
    void _theme;
  });

  function handleDialogClose() {
    if (open) onClose();
  }

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  function handleNavKeydown(e: KeyboardEvent, idx: number) {
    let nextIdx = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % SECTIONS.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + SECTIONS.length) % SECTIONS.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = SECTIONS.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      activeSection = SECTIONS[nextIdx].id;
      queueMicrotask(() => {
        document.getElementById(`ehSettingsTab-${SECTIONS[nextIdx].id}`)?.focus();
      });
    }
  }

  function setAnswerFormat(answerFormat: AnswerFormat) {
    syncStore.updateSettings({ answerFormat });
  }

  function setTheme(theme: UserSettingsRecord['theme']) {
    syncStore.updateSettings({ theme });
  }

  function setMasteryThreshold(threshold: MasteryThreshold) {
    quizStore.setMasteryThreshold(threshold);
  }

  function setBatchSize(size: number) {
    quizStore.setBatchSize(size);
  }

  async function handleAuthSubmit(e: SubmitEvent) {
    e.preventDefault();
    authError = '';
    const trimmedUser = username.trim();
    if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(trimmedUser)) {
      authError = '用户名需为 2–24 位字符';
      return;
    }
    if (password.length < 4 || password.length > 64) {
      authError = '密码需为 4–64 位';
      return;
    }

    authSubmitting = true;
    try {
      const res =
        authMode === 'register'
          ? await syncStore.register(
              trimmedUser,
              password,
              displayName.trim() ? displayName.trim() : undefined
            )
          : await syncStore.login(trimmedUser, password);

      if (!res.ok) {
        authError = res.error;
        return;
      }

      password = '';
      nowTs = Date.now();
      showToast(authMode === 'register' ? '注册成功' : '已登录');
    } finally {
      authSubmitting = false;
    }
  }

  async function handleManualSync() {
    syncingNow = true;
    try {
      const ok = await syncStore.syncNow('manual');
      nowTs = Date.now();
      showToast(ok ? '已同步' : (syncStore.lastError ?? '同步失败'));
    } finally {
      syncingNow = false;
    }
  }

  async function handleLogout() {
    await syncStore.logout();
    showToast('已退出登录');
  }

  function handleOpenGuide() {
    requestClose();
    queueMicrotask(() => onOpenGuide());
  }

  function handleClearDrafts() {
    const hadDrafts = quizStore.hasSetDrafts;
    quizStore.clearSetDrafts();
    showToast(hadDrafts ? '已清空本组临时草稿' : '当前无临时草稿');
  }

  let isEink = $derived(syncStore.settings.theme === 'eink');

  let avatarInitial = $derived.by(() => {
    const raw = (syncStore.user?.displayName || syncStore.user?.username || '').trim();
    return raw ? Array.from(raw)[0].toUpperCase() : '?';
  });

  let syncStatusText = $derived.by(() => {
    if (!syncStore.isAuthenticated) return '未登录';
    if (syncStore.syncStatus === 'syncing' || syncingNow) return '同步中…';
    if (syncStore.syncStatus === 'error') return '同步异常';
    if (syncStore.lastSyncedAt) {
      const diffSec = Math.max(0, Math.floor((nowTs - syncStore.lastSyncedAt) / 1000));
      if (diffSec < 60) return '已同步 · 刚刚';
      if (diffSec < 3600) return `已同步 · ${Math.floor(diffSec / 60)} 分钟前`;
      const hhmm = new Date(syncStore.lastSyncedAt).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
      });
      return `已同步 · ${hhmm}`;
    }
    return '已同步';
  });

  let currentSectionTitle = $derived(
    SECTIONS.find((s) => s.id === activeSection)?.label ?? '设置'
  );
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-settings-dialog"
  closedby="any"
  aria-labelledby="settingsHeading"
  onclose={handleDialogClose}
>
  <div class="settings-shell">
    <!-- 左侧 200px 竖排分类导航（<680px 自动折为顶部横向标签） -->
    <aside class="settings-nav-pane">
      <div class="settings-nav-head">
        <h1 id="settingsHeading">设置</h1>
        <button
          type="button"
          class="eh-icon-close settings-close-mobile"
          aria-label="关闭设置"
          onclick={requestClose}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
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

      <div class="settings-nav-list" role="tablist" aria-label="设置分类">
        {#each SECTIONS as sec, idx (sec.id)}
          <button
            id={`ehSettingsTab-${sec.id}`}
            type="button"
            class="settings-nav-item"
            role="tab"
            aria-selected={activeSection === sec.id}
            aria-controls={`ehSettingsPanel-${sec.id}`}
            tabindex={activeSection === sec.id ? 0 : -1}
            onclick={() => (activeSection = sec.id)}
            onkeydown={(e) => handleNavKeydown(e, idx)}
          >
            {#if sec.id === 'account'}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <circle cx="12" cy="8.5" r="3.5" fill="none" stroke="currentColor" stroke-width="1.8" />
                <path
                  d="M5 19.5c1.5-3.4 4-5 7-5s5.5 1.6 7 5"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                />
              </svg>
            {:else if sec.id === 'practice'}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <path
                  d="M9 12l2 2 4-4"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                <rect
                  x="4"
                  y="4"
                  width="16"
                  height="16"
                  rx="4"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                />
              </svg>
            {:else if sec.id === 'appearance'}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.8" />
                <path
                  d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                />
              </svg>
            {:else}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8" />
                <path
                  d="M12 16v-4.5M12 8.2h.01"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              </svg>
            {/if}
            <span>{sec.label}</span>
          </button>
        {/each}
      </div>
    </aside>

    <!-- 右侧单列设置流 -->
    <div
      id={`ehSettingsPanel-${activeSection}`}
      class="settings-main-pane"
      role="tabpanel"
      aria-labelledby={`ehSettingsTab-${activeSection}`}
    >
      <div class="settings-main-head">
        <h2>{currentSectionTitle}</h2>
        <button
          type="button"
          class="eh-icon-close settings-close-desktop"
          aria-label="关闭设置"
          onclick={requestClose}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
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

      <div class="settings-main-scroll">
        {#if activeSection === 'account'}
          <div class="settings-group">
            {#if syncStore.isAuthenticated && syncStore.user}
              <div class="settings-row settings-account-row">
                <div class="settings-account-meta">
                  <span class="settings-avatar" aria-hidden="true">{avatarInitial}</span>
                  <div class="min-w-0">
                    <div class="settings-account-name">{syncStore.user.displayName}</div>
                    <div class="settings-account-sub">
                      @{syncStore.user.username} · {syncStatusText}
                    </div>
                  </div>
                </div>
                <div class="settings-account-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={syncingNow}
                    onclick={() => void handleManualSync()}
                  >
                    {syncingNow ? '同步中…' : '立即同步'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    onclick={() => void handleLogout()}
                  >
                    退出
                  </button>
                </div>
              </div>
            {:else}
              <div class="settings-auth-block">
                <div class="eh-auth-tabs" role="group" aria-label="登录或注册">
                  <button
                    type="button"
                    class="eh-auth-tab"
                    class:active={authMode === 'login'}
                    aria-pressed={authMode === 'login'}
                    onclick={() => {
                      authMode = 'login';
                      authError = '';
                    }}
                  >
                    登录
                  </button>
                  <button
                    type="button"
                    class="eh-auth-tab"
                    class:active={authMode === 'register'}
                    aria-pressed={authMode === 'register'}
                    onclick={() => {
                      authMode = 'register';
                      authError = '';
                    }}
                  >
                    注册
                  </button>
                </div>

                {#if authError}
                  <div class="eh-auth-err" role="alert">{authError}</div>
                {/if}

                <form class="settings-auth-form" onsubmit={handleAuthSubmit} novalidate>
                  <div class="settings-field">
                    <label for="ehAuthUser">用户名</label>
                    <input
                      id="ehAuthUser"
                      bind:value={username}
                      class="eh-input"
                      type="text"
                      autocomplete="username"
                      autocapitalize="none"
                      spellcheck="false"
                      minlength={2}
                      maxlength={24}
                      required
                      placeholder="用户名"
                    />
                  </div>

                  {#if authMode === 'register'}
                    <div class="settings-field">
                      <label for="ehAuthDisplay">昵称</label>
                      <input
                        id="ehAuthDisplay"
                        bind:value={displayName}
                        class="eh-input"
                        type="text"
                        autocomplete="nickname"
                        maxlength={24}
                        placeholder="选填"
                      />
                    </div>
                  {/if}

                  <div class="settings-field">
                    <label for="ehAuthPwd">密码</label>
                    <div class="flex items-stretch gap-2">
                      <input
                        id="ehAuthPwd"
                        bind:value={password}
                        class="eh-input"
                        type={showPassword ? 'text' : 'password'}
                        autocomplete={authMode === 'register' ? 'new-password' : 'current-password'}
                        minlength={4}
                        maxlength={64}
                        required
                        placeholder="密码"
                      />
                      <button
                        type="button"
                        class="btn btn-sm"
                        aria-pressed={showPassword}
                        onclick={() => (showPassword = !showPassword)}
                      >
                        {showPassword ? '隐藏' : '显示'}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    class="btn btn-primary settings-auth-submit"
                    disabled={authSubmitting}
                  >
                    {authSubmitting
                      ? authMode === 'register'
                        ? '注册中…'
                        : '登录中…'
                      : authMode === 'register'
                        ? '注册'
                        : '登录'}
                  </button>
                </form>
              </div>
            {/if}
          </div>

          <div class="settings-group">
            <div class="settings-row">
              <label class="settings-label" for="ehCrossDeviceResume">跨端进度提醒</label>
              <input
                id="ehCrossDeviceResume"
                type="checkbox"
                {...({ switch: '' } as Record<string, string>)}
                class="eh-native-switch"
                checked={syncStore.crossDeviceResumeEnabled}
                onchange={(e) =>
                  syncStore.updateFilter({ crossDeviceResume: e.currentTarget.checked })}
              />
            </div>
          </div>
        {:else if activeSection === 'practice'}
          <div class="settings-group">
            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehMasteryLabel">自动掌握标准</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehMasteryLabel">
                {#each MASTERY_OPTIONS as opt (opt.value)}
                  <button
                    type="button"
                    class="eh-seg-opt"
                    aria-pressed={quizStore.masteryThreshold === opt.value}
                    onclick={() => setMasteryThreshold(opt.value)}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehBatchLabel">每组题量</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehBatchLabel">
                {#each BATCH_PRESETS as size (size)}
                  <button
                    type="button"
                    class="eh-seg-opt"
                    aria-pressed={quizStore.batchSize === size}
                    onclick={() => setBatchSize(size)}
                  >
                    {size}
                  </button>
                {/each}
              </div>
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehSettingsSkipMastered">默认跳过已掌握</label>
              <input
                id="ehSettingsSkipMastered"
                type="checkbox"
                {...({ switch: '' } as Record<string, string>)}
                class="eh-native-switch"
                checked={syncStore.settings.filter.skipMastered}
                onchange={(e) => quizStore.setSkipMastered(e.currentTarget.checked)}
              />
            </div>

            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehShortFormatLabel">简答题默认形式</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehShortFormatLabel">
                {#each ANSWER_FORMAT_OPTIONS as opt (opt.value)}
                  <button
                    type="button"
                    class="eh-seg-opt"
                    aria-pressed={syncStore.settings.answerFormat === opt.value}
                    onclick={() => setAnswerFormat(opt.value)}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>
          </div>
        {:else if activeSection === 'appearance'}
          <div class="settings-group">
            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehThemeLabel">主题</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehThemeLabel">
                {#each THEME_OPTIONS as opt (opt.value)}
                  <button
                    type="button"
                    class="eh-seg-opt"
                    aria-pressed={syncStore.settings.theme === opt.value}
                    onclick={() => setTheme(opt.value)}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="settings-row" class:is-disabled={isEink}>
              <label class="settings-label" for="ehCursorGlow">鼠标跟随微光</label>
              <input
                id="ehCursorGlow"
                type="checkbox"
                {...({ switch: '' } as Record<string, string>)}
                class="eh-native-switch"
                disabled={isEink}
                checked={!isEink && syncStore.cursorGlowEnabled}
                onchange={(e) => syncStore.updateFilter({ cursorGlow: e.currentTarget.checked })}
              />
            </div>
          </div>
        {:else}
          <div class="settings-group">
            <div class="settings-row">
              <span class="settings-label">使用引导</span>
              <button type="button" class="btn btn-sm" onclick={handleOpenGuide}>查看</button>
            </div>

            <div class="settings-row">
              <span class="settings-label">清空本组临时草稿</span>
              <button type="button" class="btn btn-sm" onclick={handleClearDrafts}>清空</button>
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</dialog>
