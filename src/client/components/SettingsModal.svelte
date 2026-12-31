<script lang="ts" module>
  export type SettingsSection = 'account' | 'practice' | 'shelf' | 'feedback' | 'shortcuts' | 'appearance' | 'data' | 'admin';
</script>

<script lang="ts">
  import { DISPLAY_NAME_MAX_LENGTH } from '../../shared/nickname';
  import type {
    AnswerFormat,
    CatalogSubject,
    FeedbackContext,
    MasteryThreshold,
    PracticeOrder,
    RegistrationMode,
    ShortcutAction,
    UserSettingsRecord,
  } from '../../shared/types';
  import {
    getModKeyLabel,
    type ExportOpenOverrides,
  } from '../lib/export/discoverability';
  import {
    closeDialog,
    openDialog,
    refreshSegmentedControls,
    showToast,
    wireDialog,
  } from '../lib/modern-ui';
  import {
    findShortcutConflict,
    formatShortcutKey,
    getShortcutLabel,
    isUsingDefaultShortcuts,
    normalizeKeyEvent,
    SHORTCUT_META_LIST,
  } from '../lib/shortcuts';
  import {
    activateSubjectByKey,
    activatedSubjectCount,
    clearSubjectActivations,
  } from '../lib/subject-activation';
  import { invalidateBankCache } from '../lib/banks';
  import { featureStore } from '../lib/features.svelte';
  import { requestJson } from '../lib/request-json';
  import { quizStore, readReciteViewPreference, writeReciteViewPreference, type ReciteView } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AppleSwitch from './AppleSwitch.svelte';
  import BatchSizeControl from './BatchSizeControl.svelte';
  import DisplayNameEditor from './DisplayNameEditor.svelte';
  import FeedbackPanel from './FeedbackPanel.svelte';
  import SponsorModal from './SponsorModal.svelte';

  interface Props {
    open: boolean;
    feedbackContext: FeedbackContext;
    initialSection?: SettingsSection;
    onClose: () => void;
    onOpenGuide: () => void;
    onOpenAdmin?: () => void;
    /** 密钥激活/清除后刷新目录，让新科目立刻出现在书架。 */
    onCatalogChanged?: () => void;
    subjects?: CatalogSubject[];
    onOpenExport?: (overrides?: ExportOpenOverrides) => void;
  }

  let {
    open,
    feedbackContext,
    initialSection = 'account',
    onClose,
    onOpenGuide,
    onOpenAdmin,
    onOpenExport,
    onCatalogChanged,
    subjects = [],
  }: Props = $props();

  const modKey = getModKeyLabel();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let activeSection = $state<SettingsSection>('account');
  let authMode = $state<'login' | 'register' | 'reset'>('login');
  let resetCode = $state('');
  let resetConfirm = $state('');

  let username = $state('');
  let displayName = $state('');
  let password = $state('');
  let inviteCode = $state('');
  let registrationMode = $state<RegistrationMode>('open');
  let showPassword = $state(false);
  let authError = $state('');
  let authSubmitting = $state(false);
  let syncingNow = $state(false);
  let privilegeCodeInput = $state('');
  let privilegeBusy = $state(false);
  let privilegeError = $state('');
  let subjectKeyInput = $state('');
  let subjectKeyBusy = $state(false);
  let subjectKeyError = $state('');
  let activatedCount = $state(0);
  let confirmingClear = $state(false);
  let sponsorOpen = $state(false);
  let nowTs = $state(Date.now());

  // Interactive shortcut recorder state
  let recordingAction = $state<ShortcutAction | null>(null);
  let pendingConflict = $state<{
    targetAction: ShortcutAction;
    conflictAction: ShortcutAction;
    key: string;
  } | null>(null);

  const allSections: Array<{ id: SettingsSection; label: string }> = [
    { id: 'account', label: '账号与同步' },
    { id: 'practice', label: '刷题与掌握' },
    { id: 'shelf', label: '书架设置' },
    { id: 'feedback', label: '反馈' },
    { id: 'shortcuts', label: '快捷键' },
    { id: 'appearance', label: '外观与阅读' },
    { id: 'data', label: '数据与帮助' },
    { id: 'admin', label: '管理员选项' },
  ];

  let feedbackEnabled = $derived(featureStore.flags.feedback_enabled);
  let sections = $derived(allSections.filter((s) =>
    (s.id !== 'feedback' || feedbackEnabled) && (s.id !== 'admin' || syncStore.isSuperAdmin)
  ));
  let feedbackLogin = $state(false);
  let feedbackLatest = $state(0);
  let feedbackSeen = $state(0);
  let feedbackUnread = $derived(feedbackLatest > feedbackSeen);
  // 书架设置：排序方式/自定义顺序/置顶统一在此管理，首页只按结果展示。
  const shelfMode = $derived(syncStore.settings.filter.shelfSortMode ?? 'recent');
  const shelfPinned = $derived(syncStore.settings.filter.shelfPinned ?? []);
  const shelfOrderIds = $derived.by(() => {
    const ids = subjects.map((x) => x.id);
    const custom = (syncStore.settings.filter.shelfOrder ?? []).filter((id) => ids.includes(id));
    return [...custom, ...ids.filter((id) => !custom.includes(id))];
  });
  function shelfSubject(id: string) { return subjects.find((x) => x.id === id); }
  function moveShelfInSettings(id: string, delta: -1 | 1) {
    const order = [...shelfOrderIds];
    const i = order.indexOf(id); const j = i + delta;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    syncStore.updateFilter({ shelfSortMode: 'custom', shelfOrder: order });
  }
  function toggleShelfPin(id: string) {
    const next = shelfPinned.includes(id) ? shelfPinned.filter((x) => x !== id) : [...shelfPinned, id];
    syncStore.updateFilter({ shelfPinned: next });
  }

  $effect(() => {
    if (!sections.some((s) => s.id === activeSection)) activeSection = 'account';
    if (!open || activeSection !== 'account' || !feedbackEnabled) feedbackLogin = false;
    if (feedbackLogin && syncStore.isAuthenticated) activeSection = 'feedback';
  });

  $effect(() => {
    const userId = syncStore.user?.id;
    feedbackLatest = 0;
    feedbackSeen = 0;
    if (!open || !feedbackEnabled || !userId) return;
    // 设置打开时只读最近处理时间，正文留到「我的反馈」按需加载。
    try {
      feedbackSeen = Number(localStorage.getItem('examhub_feedback_seen_' + userId)) || 0;
    } catch { /* 禁用本地存储时仅标记本次查看。 */ }
    const controller = new AbortController();
    void requestJson<{ latest: number }>('/api/feedback/updates', { signal: controller.signal })
      .then(({ latest }) => {
        if (!controller.signal.aborted) feedbackLatest = latest;
      })
      .catch(() => { /* 提醒请求失败不影响设置与反馈表单。 */ });
    return () => controller.abort();
  });

  function markFeedbackSeen(timestamp: number) {
    if (!syncStore.user || timestamp <= feedbackSeen) return;
    feedbackSeen = timestamp;
    try {
      localStorage.setItem('examhub_feedback_seen_' + syncStore.user.id, String(timestamp));
    } catch { /* 无持久化权限。 */ }
  }

  const SHORTCUT_GROUPS: Array<{ id: 'options' | 'navigation' | 'grading'; label: string }> = [
    { id: 'options', label: '选项键（同时兼容数字 1–4）' },
    { id: 'navigation', label: '导航与查阅' },
    { id: 'grading', label: '标记与自评' },
  ];

  const MASTERY_OPTIONS: Array<{ value: MasteryThreshold; label: string }> = [
    { value: 0, label: '仅手动' },
    { value: 1, label: '对 1 次' },
    { value: 2, label: '连对 2 次' },
    { value: 3, label: '连对 3 次' },
  ];

  const PRACTICE_ORDER_OPTIONS: Array<{ value: PracticeOrder; label: string }> = [
    { value: 'by-type', label: '按题型划分' },
    { value: 'by-type-topic', label: '按题型与章节' },
    { value: 'random', label: '随机' },
  ];

  const ANSWER_FORMAT_OPTIONS: Array<{ value: AnswerFormat; label: string }> = [
    { value: 'points', label: '分点' },
    { value: 'brief', label: '速记' },
    { value: 'detail', label: '完整' },
  ];

  const THEME_OPTIONS: Array<{ value: UserSettingsRecord['theme']; label: string }> = [
    { value: 'light', label: '浅色' },
    { value: 'dark', label: '深色' },
    { value: 'eink', label: '水墨屏' },
  ];

  $effect(() => {
    if (open) {
      activeSection = initialSection;
      // 背题页也能直接切换视图，重新打开常驻设置弹窗时要读最新选择。
      reciteView = readReciteViewPreference();
      authError = '';
      inviteCode = '';
      resetCode = '';
      resetConfirm = '';
      privilegeCodeInput = '';
      privilegeError = '';
      recordingAction = null;
      pendingConflict = null;
      subjectKeyInput = '';
      subjectKeyError = '';
      confirmingClear = false;
      sponsorOpen = false;
      activatedCount = activatedSubjectCount();
      nowTs = Date.now();
    }
  });

  // 未登录查看「账号与同步」时异步拉取公开注册策略（非阻塞，异常默认按开放注册处理）。
  let authPolicySeq = 0;
  $effect(() => {
    if (!open || activeSection !== 'account' || syncStore.isAuthenticated) return;
    const seq = ++authPolicySeq;
    void syncStore.fetchAuthPolicy().then((policy) => {
      if (seq === authPolicySeq) {
        registrationMode = policy.registrationMode;
      }
    });
  });

  $effect(() => {
    if (activeSection !== 'shortcuts') {
      recordingAction = null;
      pendingConflict = null;
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => {
        refreshSegmentedControls(dlg);
      });
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  $effect(() => {
    // Re-sync sliding segmented thumbs whenever active pane re-renders.
    const _sec = activeSection;
    const _auth = authMode;
    const _authed = syncStore.isAuthenticated;
    const _theme = syncStore.settings.theme;
    if (dialogEl?.open) {
      requestAnimationFrame(() => {
        if (dialogEl) {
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
    // 关闭后下次打开回到登录页；不能放在 open 的 $effect 里，否则会读取 authMode 并在切到重置页时立刻被重置回登录
    if (authMode === 'reset') authMode = 'login';
    resetCode = '';
    resetConfirm = '';
    recordingAction = null;
    pendingConflict = null;
    if (open) onClose();
  }

  // Prevent Esc from closing the modal while actively capturing a shortcut key.
  function handleDialogCancel(e: Event) {
    if (recordingAction !== null) {
      e.preventDefault();
      recordingAction = null;
      pendingConflict = null;
    }
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if (recordingAction === null) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.key === 'Escape') {
      recordingAction = null;
      pendingConflict = null;
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }

    const normKey = normalizeKeyEvent(e);
    if (!normKey) return;

    const targetAction = recordingAction;
    const conflict = findShortcutConflict(syncStore.shortcuts, targetAction, normKey);
    if (conflict) {
      pendingConflict = { targetAction, conflictAction: conflict, key: normKey };
      recordingAction = null;
      return;
    }

    syncStore.setShortcut(targetAction, normKey);
    recordingAction = null;
    pendingConflict = null;
  }

  function startRecording(action: ShortcutAction) {
    pendingConflict = null;
    recordingAction = recordingAction === action ? null : action;
  }

  function confirmSwapConflict() {
    if (!pendingConflict) return;
    syncStore.swapShortcuts(
      pendingConflict.targetAction,
      pendingConflict.conflictAction,
      pendingConflict.key
    );
    pendingConflict = null;
  }

  function handleResetShortcuts() {
    recordingAction = null;
    pendingConflict = null;
    syncStore.resetShortcuts();
  }

  function requestClose() {
    recordingAction = null;
    pendingConflict = null;
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  function handleNavKeydown(e: KeyboardEvent, idx: number) {
    let nextIdx = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % sections.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + sections.length) % sections.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = sections.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      activeSection = sections[nextIdx].id;
      queueMicrotask(() => {
        document.getElementById('ehSettingsTab-' + activeSection)?.focus();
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

  function setPracticeOrder(order: PracticeOrder) {
    quizStore.setPracticeOrder(order);
  }
  // 背题方式只记本机，广播事件让背题页即时跟随。
  let reciteView = $state<ReciteView>(readReciteViewPreference());
  function setReciteView(view: ReciteView) {
    reciteView = view;
    writeReciteViewPreference(view);
  }

  async function handleResetSubmit() {
    const trimmedUser = username.trim();
    if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(trimmedUser)) {
      authError = '用户名需为 2–24 位字符';
      return;
    }
    if (!resetCode.trim()) {
      authError = '请输入重置码';
      return;
    }
    if (password.length < 4 || password.length > 64) {
      authError = '新密码需为 4–64 位';
      return;
    }
    if (password !== resetConfirm) {
      authError = '两次输入的新密码不一致';
      return;
    }
    authSubmitting = true;
    try {
      const res = await syncStore.resetPassword(trimmedUser, resetCode.trim(), password);
      if (!res.ok) {
        authError = res.error;
        return;
      }
      password = '';
      resetCode = '';
      resetConfirm = '';
      authMode = 'login';
      nowTs = Date.now();
      showToast('密码已重置，已登录');
    } finally {
      authSubmitting = false;
    }
  }

  async function handleAuthSubmit(e: SubmitEvent) {
    e.preventDefault();
    authError = '';
    if (authMode === 'reset') {
      await handleResetSubmit();
      return;
    }
    const trimmedUser = username.trim();
    if (authMode === 'register' && registrationMode === 'closed') {
      authError = '当前已暂停新用户注册';
      return;
    }
    if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(trimmedUser)) {
      authError = '用户名需为 2–24 位字符';
      return;
    }
    if (password.length < 4 || password.length > 64) {
      authError = '密码需为 4–64 位';
      return;
    }
    const trimmedInvite = inviteCode.trim();
    if (authMode === 'register' && registrationMode === 'invite_only' && !trimmedInvite) {
      authError = '请输入邀请码';
      return;
    }

    authSubmitting = true;
    try {
      const res =
        authMode === 'register'
          ? await syncStore.register(
              trimmedUser,
              password,
              displayName.trim() ? displayName.trim() : undefined,
              registrationMode === 'invite_only' ? trimmedInvite : undefined
            )
          : await syncStore.login(trimmedUser, password);

      if (!res.ok) {
        if (authMode === 'register' && res.code === 'registration_closed') {
          registrationMode = 'closed';
        } else if (authMode === 'register' && res.code === 'invite_code_required') {
          registrationMode = 'invite_only';
        }
        authError = res.error;
        return;
      }

      password = '';
      inviteCode = '';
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
    privilegeCodeInput = '';
    privilegeError = '';
    showToast('已退出登录');
  }

  async function handleRedeemPrivilege() {
    const code = privilegeCodeInput.trim();
    if (!code || privilegeBusy) return;
    privilegeBusy = true;
    privilegeError = '';
    try {
      const res = await syncStore.redeemPrivilegeCode(code);
      if (!res.ok) {
        privilegeError = res.error;
        return;
      }
      privilegeCodeInput = '';
      showToast('特权码兑换成功，备用同步通道已启用');
    } finally {
      privilegeBusy = false;
    }
  }

  async function handleActivateSubject() {
    const key = subjectKeyInput.trim();
    if (!key || subjectKeyBusy) return;
    subjectKeyBusy = true;
    subjectKeyError = '';
    try {
      const res = await activateSubjectByKey(key);
      if (!res.ok) {
        subjectKeyError = res.error;
        return;
      }
      subjectKeyInput = '';
      confirmingClear = false;
      activatedCount = activatedSubjectCount();
      invalidateBankCache();
      onCatalogChanged?.();
      showToast('科目已激活，回到书架就能看见');
    } finally {
      subjectKeyBusy = false;
    }
  }

  function handleClearActivations() {
    confirmingClear = false;
    clearSubjectActivations();
    activatedCount = 0;
    invalidateBankCache();
    onCatalogChanged?.();
    showToast('已清除本机激活记录');
  }

  function handleOpenGuide() {
    requestClose();
    queueMicrotask(() => onOpenGuide());
  }

  async function handleOpenSponsor() {
    // Close Settings first to keep a single top-layer dialog and single glass layer (DESIGN.md).
    if (dialogEl?.hasAttribute('data-closing')) return;
    recordingAction = null;
    pendingConflict = null;
    if (dialogEl?.open) {
      await closeDialog(dialogEl);
    } else {
      onClose();
    }
    sponsorOpen = true;
  }

  function handleClearDrafts() {
    const hadDrafts = quizStore.hasSetDrafts;
    quizStore.clearSetDrafts();
    showToast(hadDrafts ? '已清空本组临时草稿' : '当前无临时草稿');
  }

  let isEink = $derived(syncStore.theme === 'eink');
  let activeAnswerFormat = $derived<AnswerFormat>(syncStore.answerFormat);
  let usingDefaultShortcuts = $derived(isUsingDefaultShortcuts(syncStore.settings.filter.shortcuts));

  let avatarInitial = $derived.by(() => {
    const raw = (syncStore.user?.displayName || syncStore.user?.username || '').trim();
    return raw ? Array.from(raw)[0].toUpperCase() : '?';
  });

  let syncStatusText = $derived.by(() => {
    if (!syncStore.isAuthenticated) return '未登录';
    if (syncStore.syncStatus === 'syncing' || syncingNow) return '同步中…';
    if (syncStore.storageError) return '本机未保存';
    if (syncStore.pendingChangeCount) return `${syncStore.pendingChangeCount} 题待同步`;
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
    sections.find((s) => s.id === activeSection)?.label ?? '设置'
  );
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-settings-dialog"
  closedby="any"
  aria-labelledby="settingsHeading"
  onclose={handleDialogClose}
  oncancel={handleDialogCancel}
  onkeydown={handleDialogKeydown}
>
  <div class="settings-shell">
    <!-- 左侧 200px 竖排分类导航（<680px 自动折为顶部横向标签） -->
    <aside class="settings-nav-pane">
      <div class="settings-nav-head">
        <h2 id="settingsHeading">设置</h2>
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
        {#each sections as sec, idx (sec.id)}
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
            {:else if sec.id === 'admin'}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 3 4 6v5c0 5 4 8 8 10 4-2 8-5 8-10V6Z" />
                <path d="m9 12 2 2 4-5" />
              </svg>
            {:else if sec.id === 'feedback'}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-9l-6 3V7a3 3 0 0 1 3-3Z" />
                <path d="M8 9h8M8 13h5" />
              </svg>
            {:else if sec.id === 'shortcuts'}
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <rect
                  x="3"
                  y="6"
                  width="18"
                  height="12"
                  rx="2.5"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                />
                <path
                  d="M7 10h1M11 10h2M16 10h1M7 14h10"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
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
            {#if sec.id === 'feedback' && feedbackUnread}
              <span class="eh-ann-unread-dot" aria-hidden="true"></span>
              <span class="visually-hidden">有新进展</span>
            {/if}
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
        <h3>{currentSectionTitle}</h3>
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
                  {#if syncStore.canAccessAdmin && onOpenAdmin}
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      onclick={() => {
                        requestClose();
                        onOpenAdmin();
                      }}
                    >
                      管理后台
                    </button>
                  {/if}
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
              {#if open}
                {#key syncStore.user.id}
                  <DisplayNameEditor />
                {/key}
              {/if}
              {#if !syncStore.isSuperAdmin}
                <div class="settings-row settings-row-wrap">
                  {#if syncStore.user.fallbackEnabled}
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="settings-label">特权码兑换</span>
                        <span class="settings-privilege-badge">备用同步通道已启用</span>
                      </div>
                      <p class="settings-row-hint">主库额度耗尽时可自动切换备用通道登录与同步</p>
                    </div>
                  {:else}
                    <div class="min-w-0 flex-1">
                      <label class="settings-label" for="ehPrivilegeCode">特权码兑换</label>
                      <p class="settings-row-hint">仅用于主库额度耗尽时的备用同步/登录，不含管理员或隐藏题库权限</p>
                    </div>
                    <div class="flex min-w-0 flex-[1_1_15rem] items-center gap-2">
                      <input
                        id="ehPrivilegeCode"
                        bind:value={privilegeCodeInput}
                        oninput={() => (privilegeError = '')}
                        class="eh-input min-w-0"
                        type="text"
                        autocomplete="off"
                        autocapitalize="characters"
                        autocorrect="off"
                        spellcheck="false"
                        maxlength={40}
                        disabled={privilegeBusy}
                        placeholder="请输入特权码，如 PRV-XXXXX-XXXXXXXXXX"
                        onkeydown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleRedeemPrivilege();
                          }
                        }}
                      />
                      <button
                        type="button"
                        class="btn btn-primary btn-input"
                        disabled={privilegeBusy || !privilegeCodeInput.trim()}
                        onclick={() => void handleRedeemPrivilege()}
                      >
                        {privilegeBusy ? '兑换中…' : '兑换'}
                      </button>
                    </div>
                    {#if privilegeError}
                      <p class="w-full text-xs text-[var(--red)]" role="alert">{privilegeError}</p>
                    {/if}
                  {/if}
                </div>
              {/if}
            {:else}
              <div class="settings-auth-block">
                {#if authMode !== 'reset'}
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
                {/if}

                {#if authMode === 'register' && registrationMode === 'closed'}
                  <div class="settings-policy-notice" role="status">当前已暂停新用户注册</div>
                {/if}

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
                      autocorrect="off"
                      enterkeyhint="next"
                      spellcheck="false"
                      minlength={2}
                      maxlength={24}
                      required
                      placeholder="用户名"
                    />
                  </div>

                  {#if authMode === 'reset'}
                    <div class="settings-field">
                      <label for="ehResetCode">重置码</label>
                      <input
                        id="ehResetCode"
                        bind:value={resetCode}
                        class="eh-input"
                        type="text"
                        autocomplete="one-time-code"
                        autocapitalize="characters"
                        autocorrect="off"
                        spellcheck="false"
                        maxlength={20}
                        required
                        placeholder="例如 ABCDE-FGHJK"
                      />
                    </div>
                  {/if}

                  {#if authMode === 'register'}
                    <div class="settings-field">
                      <label for="ehAuthDisplay">昵称</label>
                      <input
                        id="ehAuthDisplay"
                        bind:value={displayName}
                        class="eh-input"
                        type="text"
                        autocomplete="nickname"
                        maxlength={DISPLAY_NAME_MAX_LENGTH}
                        placeholder="选填"
                      />
                    </div>
                    {#if registrationMode === 'invite_only'}
                      <div class="settings-field">
                        <label for="ehInviteCode">邀请码</label>
                        <input
                          id="ehInviteCode"
                          bind:value={inviteCode}
                          class="eh-input"
                          type="text"
                          autocomplete="off"
                          autocapitalize="characters"
                          autocorrect="off"
                          spellcheck="false"
                          maxlength={40}
                          required
                          placeholder="请输入邀请码，如 INV-XXXXX-XXXXXXXXXX"
                        />
                      </div>
                    {/if}
                  {/if}

                  <div class="settings-field">
                    <label for="ehAuthPwd">{authMode === 'reset' ? '新密码' : '密码'}</label>
                    <div class="flex items-center gap-2">
                      <input
                        id="ehAuthPwd"
                        bind:value={password}
                        class="eh-input"
                        type={showPassword ? 'text' : 'password'}
                        autocomplete={authMode === 'login' ? 'current-password' : 'new-password'}
                        enterkeyhint="done"
                        minlength={4}
                        maxlength={64}
                        required
                        placeholder={authMode === 'reset' ? '新密码' : '密码'}
                      />
                      <button
                        type="button"
                        class="btn btn-input"
                        aria-pressed={showPassword}
                        onclick={() => (showPassword = !showPassword)}
                      >
                        {showPassword ? '隐藏' : '显示'}
                      </button>
                    </div>
                  </div>

                  {#if authMode === 'reset'}
                    <div class="settings-field">
                      <label for="ehResetConfirm">确认新密码</label>
                      <input
                        id="ehResetConfirm"
                        bind:value={resetConfirm}
                        class="eh-input"
                        type={showPassword ? 'text' : 'password'}
                        autocomplete="new-password"
                        enterkeyhint="done"
                        minlength={4}
                        maxlength={64}
                        required
                        placeholder="再次输入新密码"
                      />
                    </div>
                  {/if}

                  <button
                    type="submit"
                    class="btn btn-primary settings-auth-submit"
                    disabled={authSubmitting || (authMode === 'register' && registrationMode === 'closed')}
                  >
                    {authSubmitting
                      ? authMode === 'register'
                        ? '注册中…'
                        : authMode === 'reset'
                          ? '重置中…'
                          : '登录中…'
                      : authMode === 'register'
                        ? '注册'
                        : authMode === 'reset'
                          ? '重置密码'
                          : '登录'}
                  </button>
                </form>

                <div class="settings-auth-switch">
                  {#if authMode === 'reset'}
                    <button
                      type="button"
                      class="settings-auth-link"
                      onclick={() => {
                        authMode = 'login';
                        authError = '';
                        password = '';
                        resetConfirm = '';
                      }}
                    >
                      返回登录
                    </button>
                  {:else if authMode === 'login'}
                    <button
                      type="button"
                      class="settings-auth-link"
                      onclick={() => {
                        authMode = 'reset';
                        authError = '';
                        password = '';
                      }}
                    >
                      忘记密码？用重置码重置
                    </button>
                  {/if}
                </div>
              </div>
            {/if}
          </div>

          <div class="settings-group">
            <div class="settings-row settings-row-wrap">
              <label class="settings-label" for="ehSubjectKey">密钥激活科目</label>
              <div class="flex items-center gap-2">
                <input
                  id="ehSubjectKey"
                  bind:value={subjectKeyInput}
                  class="eh-input"
                  type="password"
                  autocomplete="off"
                  autocapitalize="none"
                  autocorrect="off"
                  spellcheck="false"
                  maxlength={200}
                  placeholder="固定、一次性或限次密钥"
                  onkeydown={(e) => { if (e.key === 'Enter') void handleActivateSubject(); }}
                />
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  disabled={subjectKeyBusy || !subjectKeyInput.trim()}
                  onclick={() => void handleActivateSubject()}
                >
                  {subjectKeyBusy ? '激活中…' : '激活'}
                </button>
              </div>
            </div>
            {#if subjectKeyError}
              <div class="eh-auth-err" role="alert">{subjectKeyError}</div>
            {/if}
            {#if activatedCount > 0}
              <div class="settings-row settings-row-wrap">
                {#if confirmingClear}
                  <span class="settings-label">清除后需要重新激活，已使用的一次性密钥不能再次兑换。</span>
                  <div class="flex items-center gap-2">
                    <button type="button" class="btn btn-sm" onclick={() => confirmingClear = false}>取消</button>
                    <button type="button" class="btn btn-sm" disabled={subjectKeyBusy} onclick={handleClearActivations}>确认清除</button>
                  </div>
                {:else}
                  <div>
                    <span class="settings-label">本机已激活 {activatedCount} 个科目</span>
                    {#each subjects as s (s.id)}
                      {#if s.activationId}
                        <p class="text-xs mt-1">{s.name} · 凭证 #{s.activationId}</p>
                      {/if}
                    {/each}
                  </div>
                  <button type="button" class="btn btn-sm" disabled={subjectKeyBusy} onclick={() => confirmingClear = true}>清除激活</button>
                {/if}
              </div>
            {/if}
          </div>

          <div class="settings-group">
            <div class="settings-row">
              <label class="settings-label" for="ehCrossDeviceResume">跨端进度提醒</label>
              <AppleSwitch
                id="ehCrossDeviceResume"
                checked={syncStore.crossDeviceResumeEnabled}
                onChange={(next) => syncStore.updateFilter({ crossDeviceResume: next })}
              />
            </div>
          </div>
        {:else if activeSection === 'shelf'}
          <div class="settings-group">
            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehShelfSortLabel">书架排序</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehShelfSortLabel">
                <button type="button" class="eh-seg-opt" aria-pressed={shelfMode === 'recent'} onclick={() => syncStore.updateFilter({ shelfSortMode: 'recent' })}>最近刷题</button>
                <button type="button" class="eh-seg-opt" aria-pressed={shelfMode === 'custom'} onclick={() => syncStore.updateFilter({ shelfSortMode: 'custom' })}>自定义</button>
                <button type="button" class="eh-seg-opt" aria-pressed={shelfMode === 'default'} onclick={() => syncStore.updateFilter({ shelfSortMode: 'default' })}>默认</button>
              </div>
            </div>
            <div class="settings-row">
              <span class="settings-label">恢复默认书架</span>
              <button type="button" class="btn btn-sm" onclick={() => syncStore.updateFilter({ shelfSortMode: 'recent', shelfOrder: [], shelfPinned: [] })}>重置</button>
            </div>
          </div>
          <div class="settings-group">
            {#each shelfOrderIds as id (id)}
              {@const subj = shelfSubject(id)}
              {#if subj}
                <div class="settings-row">
                  <span class="settings-label">{subj.name}{#if shelfPinned.includes(id)} · 置顶{/if}</span>
                  <span class="flex items-center gap-1">
                    <button type="button" class="btn btn-sm" aria-label={`上移${subj.name}`} onclick={() => moveShelfInSettings(id, -1)}>↑</button>
                    <button type="button" class="btn btn-sm" aria-label={`下移${subj.name}`} onclick={() => moveShelfInSettings(id, 1)}>↓</button>
                    <button type="button" class="btn btn-sm" aria-pressed={shelfPinned.includes(id)} onclick={() => toggleShelfPin(id)}>{shelfPinned.includes(id) ? '取消置顶' : '置顶'}</button>
                  </span>
                </div>
              {/if}
            {/each}
          </div>
        {:else if activeSection === 'practice'}
          <div class="settings-group">
            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehMasteryLabel">自动掌握 / 移出错题</span>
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
              <BatchSizeControl
                value={quizStore.batchSize}
                ariaLabelledBy="ehBatchLabel"
                onChange={setBatchSize}
              />
            </div>

            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehPracticeOrderLabel">刷题顺序</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehPracticeOrderLabel">
                {#each PRACTICE_ORDER_OPTIONS as opt (opt.value)}
                  <button
                    type="button"
                    class="eh-seg-opt"
                    aria-pressed={quizStore.practiceOrder === opt.value}
                    onclick={() => setPracticeOrder(opt.value)}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehReciteViewLabel">背题方式</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehReciteViewLabel">
                <button type="button" class="eh-seg-opt" aria-pressed={reciteView === 'classic'} onclick={() => setReciteView('classic')}>原版</button>
                <button type="button" class="eh-seg-opt" aria-pressed={reciteView === 'knowledge'} onclick={() => setReciteView('knowledge')}>知识卡</button>
              </div>
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehShowAnalysis">显示题目解析</label>
              <AppleSwitch
                id="ehShowAnalysis"
                checked={syncStore.showAnalysis}
                onChange={(next) => syncStore.updateFilter({ showAnalysis: next })}
              />
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehShowAiExplainButton">AI 讲解按钮</label>
              <AppleSwitch
                id="ehShowAiExplainButton"
                checked={syncStore.showAiExplainButton}
                onChange={(next) => syncStore.updateFilter({ showAiExplainButton: next })}
              />
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehSettingsSkipMastered">默认跳过已掌握</label>
              <AppleSwitch
                id="ehSettingsSkipMastered"
                checked={syncStore.settings.filter.skipMastered}
                onChange={(next) => quizStore.setSkipMastered(next)}
              />
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehSettingsAutoNext">刷题做对自动下一题</label>
              <AppleSwitch
                id="ehSettingsAutoNext"
                checked={syncStore.autoNextOnCorrect}
                onChange={(next) => syncStore.updateFilter({ autoNextOnCorrect: next })}
              />
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehSettingsShuffleOptions">打乱选项顺序</label>
              <AppleSwitch
                id="ehSettingsShuffleOptions"
                checked={syncStore.shuffleOptions}
                onChange={(next) => quizStore.setShuffleOptions(next)}
              />
            </div>

            <div class="settings-row settings-row-wrap">
              <span class="settings-label" id="ehShortFormatLabel">简答 / 应用默认形式</span>
              <div class="eh-seg-pill" role="group" aria-labelledby="ehShortFormatLabel">
                {#each ANSWER_FORMAT_OPTIONS as opt (opt.value)}
                  <button
                    type="button"
                    class="eh-seg-opt"
                    aria-pressed={activeAnswerFormat === opt.value}
                    onclick={() => setAnswerFormat(opt.value)}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>
          </div>
        {:else if activeSection === 'admin' && syncStore.isSuperAdmin}
          <div class="settings-group">
            <div class="settings-row">
              <label class="settings-label" for="ehAdminAutoAnswer">自动光速答题</label>
              <AppleSwitch
                id="ehAdminAutoAnswer"
                checked={syncStore.adminAutoAnswer}
                onChange={(next) => syncStore.setAdminOption('autoAnswer', next)}
              />
            </div>
            <div class="settings-row">
              <label class="settings-label" for="ehAdminHighlight">答案高亮</label>
              <AppleSwitch
                id="ehAdminHighlight"
                checked={syncStore.adminHighlight}
                onChange={(next) => syncStore.setAdminOption('highlight', next)}
              />
            </div>
          </div>
          <p class="text-sm" style="color: var(--text-2)">
            仅本机生效。刷题不计入学习记录，两个开关都关闭后恢复原进度。PK 正常计入本局比分。
          </p>
        {:else if activeSection === 'feedback'}
          {#if open && feedbackEnabled && syncStore.user}
            {#key syncStore.user.id}
              <FeedbackPanel context={feedbackContext} unread={feedbackUnread} onSeen={markFeedbackSeen} />
            {/key}
          {:else if open && feedbackEnabled}
            <div class="flex flex-wrap items-center justify-between gap-3">
              <p class="text-sm">登录后可提交反馈、查看处理进度和回复。</p>
              <button type="button" class="btn btn-primary btn-sm" onclick={() => {
                authMode = 'login';
                authError = '';
                activeSection = 'account';
                feedbackLogin = true;
                queueMicrotask(() => document.getElementById('ehAuthUser')?.focus());
              }}>去登录</button>
            </div>
          {/if}
        {:else if activeSection === 'shortcuts'}
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs" style="color: var(--text-3);">
              点击按键开始录制，按 Esc 取消
            </span>
            <button
              type="button"
              class="btn btn-sm"
              disabled={usingDefaultShortcuts}
              onclick={handleResetShortcuts}
            >
              恢复默认
            </button>
          </div>

          {#if pendingConflict}
            <div class="kbd-conflict-banner" role="alert">
              <span>
                按键 <strong>{formatShortcutKey(pendingConflict.key)}</strong> 已绑定给「{getShortcutLabel(
                  pendingConflict.conflictAction
                )}」
              </span>
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  onclick={confirmSwapConflict}
                >
                  交换按键
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onclick={() => (pendingConflict = null)}
                >
                  取消
                </button>
              </div>
            </div>
          {/if}

          {#each SHORTCUT_GROUPS as group (group.id)}
            <div class="kbd-group-title">{group.label}</div>
            <div class="settings-group">
              {#each SHORTCUT_META_LIST.filter((item) => item.group === group.id) as item (item.action)}
                {@const isRec = recordingAction === item.action}
                <div class="settings-row kbd-setting-row">
                  <span class="settings-label">{item.label}</span>
                  <button
                    type="button"
                    class="kbd-record-btn"
                    class:is-recording={isRec}
                    aria-pressed={isRec}
                    onclick={() => startRecording(item.action)}
                  >
                    {isRec ? '请按键…' : formatShortcutKey(syncStore.shortcuts[item.action])}
                  </button>
                </div>
              {/each}
            </div>
          {/each}

          <div class="kbd-group-title">全局导出与命令（内置）</div>
          <div class="settings-group">
            <div class="settings-row kbd-setting-row">
              <span class="settings-label">导出试题 / 错题 / 模拟卷</span>
              <span class="eh-kbd-readonly"><kbd>Shift</kbd>+<kbd>E</kbd></span>
            </div>
            <div class="settings-row kbd-setting-row">
              <span class="settings-label">命令面板（搜索 / 导出）</span>
              <span class="eh-kbd-readonly"><kbd>{modKey}</kbd>+<kbd>K</kbd></span>
            </div>
            <div class="settings-row kbd-setting-row">
              <span class="settings-label">快速导出 PDF / 打印</span>
              <span class="eh-kbd-readonly"><kbd>{modKey}</kbd>+<kbd>P</kbd></span>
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
              <AppleSwitch
                id="ehCursorGlow"
                disabled={isEink}
                checked={!isEink && syncStore.cursorGlowEnabled}
                onChange={(next) => syncStore.updateFilter({ cursorGlow: next })}
              />
            </div>

            <div class="settings-row">
              <label class="settings-label" for="ehWidgets">可视化交互图</label>
              <AppleSwitch
                id="ehWidgets"
                checked={syncStore.widgetsEnabled}
                onChange={(next) => syncStore.updateFilter({ widgetsEnabled: next })}
              />
            </div>
          </div>
        {:else}
          <div class="settings-group">
            {#if onOpenExport}
              <div class="settings-row eh-touch-only-row">
                <span class="settings-label">导出试题（PDF / Word / Anki）</span>
                <button
                  type="button"
                  class="btn btn-sm"
                  onclick={() => {
                    requestClose();
                    setTimeout(() => onOpenExport(), 180);
                  }}
                >
                  打开
                </button>
              </div>
            {/if}

            <div class="settings-row">
              <span class="settings-label">使用引导</span>
              <button type="button" class="btn btn-sm" onclick={handleOpenGuide}>查看</button>
            </div>

            <div class="settings-row">
              <span class="settings-label">清空本组临时草稿</span>
              <button type="button" class="btn btn-sm" onclick={handleClearDrafts}>清空</button>
            </div>
          </div>

          <div class="settings-group">
            <div class="settings-row">
              <span class="settings-label">赞赏支持</span>
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => void handleOpenSponsor()}
              >
                查看赞赏码
              </button>
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</dialog>

<SponsorModal open={sponsorOpen} onClose={() => (sponsorOpen = false)} />

<style>
  .settings-row-hint {
    margin: 3px 0 0;
    font-size: 0.75rem;
    line-height: 1.5;
    color: var(--text-3);
  }

  .settings-privilege-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: var(--radius-pill);
    background: var(--green-soft);
    border: 1px solid var(--green-border);
    color: var(--green);
    font-size: 0.75rem;
    font-weight: 650;
    line-height: 1.35;
  }

  .settings-policy-notice {
    margin-block-end: 12px;
    padding: 10px 13px;
    border-radius: 14px;
    background: var(--amber-soft);
    border: 1px solid var(--amber-border);
    color: var(--text);
    font-size: 0.8125rem;
    font-weight: 600;
    line-height: 1.45;
  }

  :global(html[data-eink="on"]) .settings-privilege-badge,
  :global(html[data-eink="on"]) .settings-policy-notice {
    background: #ffffff;
    border: 1.5px solid #000000;
    color: #000000;
    border-radius: 4px;
  }

  @media (forced-colors: active) {
    .settings-privilege-badge,
    .settings-policy-notice {
      border: 1px solid CanvasText;
    }
  }
</style>
