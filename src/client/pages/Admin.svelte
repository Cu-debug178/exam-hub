<script lang="ts">
  import AdminAiTab from '../components/admin/AdminAiTab.svelte';
  import AdminAnnouncementsTab from '../components/admin/AdminAnnouncementsTab.svelte';
  import AdminBackupTab from '../components/admin/AdminBackupTab.svelte';
  import AdminBanksTab from '../components/admin/AdminBanksTab.svelte';
  import AdminBlueprintTab from '../components/admin/AdminBlueprintTab.svelte';
  import AdminCodesTab from '../components/admin/AdminCodesTab.svelte';
  import AdminFeaturesTab from '../components/admin/AdminFeaturesTab.svelte';
  import AdminFeedbackTab from '../components/admin/AdminFeedbackTab.svelte';
  import AdminGovernanceTab from '../components/admin/AdminGovernanceTab.svelte';
  import AdminIcon, { type AdminIconName } from '../components/admin/AdminIcon.svelte';
  import AdminKeysTab from '../components/admin/AdminKeysTab.svelte';
  import AdminOverviewTab from '../components/admin/AdminOverviewTab.svelte';
  import AdminQuestionsTab from '../components/admin/AdminQuestionsTab.svelte';
  import AdminTelemetryTab from '../components/admin/AdminTelemetryTab.svelte';
  import AdminUsersTab from '../components/admin/AdminUsersTab.svelte';
  import type { AdminPermission, AdminTelemetryResponse } from '../../shared/types';
  import {
    fetchAdminCatalog,
    fetchAdminMe,
    fetchAdminOverview,
    fetchAdminTelemetry,
    loginAdmin,
    logoutAdmin,
    type AdminCatalogResponse,
    type AdminMeResponse,
    type AdminOverviewResponse,
    type AdminQuestionHiddenFilter,
  } from '../lib/admin-api';
  import { showToast } from '../lib/modern-ui';
  import '../admin.css';

  interface Props {
    themeLabel: string;
    onCycleTheme: () => void;
    onExitAdmin: () => void;
  }

  let { themeLabel, onCycleTheme, onExitAdmin }: Props = $props();

  export type AdminTab =
    | 'overview'
    | 'banks'
    | 'keys'
    | 'questions'
    | 'blueprint'
    | 'announcements'
    | 'users'
    | 'codes'
    | 'telemetry'
    | 'ai'
    | 'features'
    | 'backup'
    | 'feedback'
    | 'governance';

  const NAV_ITEMS: Array<{ id: AdminTab; label: string; icon: AdminIconName; key: string }> = [
    { id: 'overview', label: '概览仪表盘', icon: 'dashboard', key: '1' },
    { id: 'banks', label: '题库与目录', icon: 'books', key: '2' },
    { id: 'keys', label: '密钥设置', icon: 'key', key: 'k' },
    { id: 'questions', label: '单题纠错', icon: 'edit', key: '3' },
    { id: 'blueprint', label: '模拟卷蓝图', icon: 'blueprint', key: '4' },
    { id: 'announcements', label: '通知与公告', icon: 'megaphone', key: '5' },
    { id: 'users', label: '用户与进度', icon: 'users', key: '6' },
    { id: 'codes', label: '邀请与特权', icon: 'tag', key: 'c' },
    { id: 'telemetry', label: '访客与加载统计', icon: 'activity', key: '7' },
    { id: 'ai', label: 'AI 用量', icon: 'sparkles', key: '8' },
    { id: 'features', label: '功能开关', icon: 'sliders', key: '9' },
    { id: 'governance', label: '共创与策略', icon: 'sliders', key: 'g' },
    { id: 'backup', label: '运维与备份', icon: 'layers', key: 'b' },
    { id: 'feedback', label: '反馈', icon: 'send', key: '0' },
  ];

  function resolveRole(resp: AdminMeResponse | null): 'super_admin' | 'admin' | null {
    if (!resp?.authenticated) return null;
    if (resp.role === 'super_admin' || resp.role === 'admin') return resp.role;
    if (
      resp.authMode === 'secret' ||
      resp.mode === 'secret' ||
      resp.admin?.role === 'super_admin' ||
      resp.admin?.username?.toLowerCase() === 'zhoushoutong'
    ) {
      return 'super_admin';
    }
    if (resp.admin?.role === 'admin') return 'admin';
    return null;
  }

  function resolvePermissions(resp: AdminMeResponse | null): AdminPermission[] {
    if (!resp?.authenticated) return [];
    return resp.permissions ?? resp.admin?.permissions ?? [];
  }

  function canAccessTabFor(
    tab: AdminTab,
    role: 'super_admin' | 'admin' | null,
    perms: readonly AdminPermission[]
  ): boolean {
    if (!role) return false;
    if (role === 'super_admin') return true;
    const has = (p: AdminPermission) => perms.includes(p);
    if (tab === 'banks' || tab === 'questions') return has('bank:edit') || has('bank:hide');
    if (tab === 'blueprint') return has('bank:edit');
    if (tab === 'codes') return has('invite:create') || has('privilege:grant');
    if (tab === 'governance') return has('edit:review');
    if (tab === 'backup') return has('ops:refresh');
    return false;
  }

  function readInitialTab(): AdminTab {
    if (typeof window === 'undefined') return 'overview';
    const raw = new URLSearchParams(window.location.search).get('tab');
    return NAV_ITEMS.find((n) => n.id === raw)?.id ?? 'overview';
  }

  let keyTarget = $state('');
  let activeTab = $state<AdminTab>(readInitialTab());
  let checkingAuth = $state(true);
  let me = $state<AdminMeResponse | null>(null);

  let secretInput = $state('');
  let showSecret = $state(false);
  let loginLoading = $state(false);
  let loginError = $state<string | null>(null);

  let overview = $state<AdminOverviewResponse | null>(null);
  let overviewLoading = $state(false);
  let overviewError = $state<string | null>(null);

  let catalogData = $state<AdminCatalogResponse | null>(null);
  let catalogLoading = $state(false);
  let telemetryReport = $state<AdminTelemetryResponse | null>(null);

  // 跨页签深度联动信号（用单调递增 seq 区分重复跳转到同一目标）
  let questionJump = $state<{
    bankId: string;
    qid?: string;
    type?: string;
    examTag?: string;
    hidden?: AdminQuestionHiddenFilter;
    seq: number;
  } | null>(null);
  let blueprintTargetBank = $state<{ bankId: string; seq: number } | null>(null);

  let adminRole = $derived<'super_admin' | 'admin' | null>(resolveRole(me));
  let adminPermissions = $derived<AdminPermission[]>(resolvePermissions(me));
  let isSuperAdmin = $derived(adminRole === 'super_admin');

  function hasPerm(perm: AdminPermission): boolean {
    return isSuperAdmin || adminPermissions.includes(perm);
  }

  function canAccessTab(tab: AdminTab): boolean {
    return canAccessTabFor(tab, adminRole, adminPermissions);
  }

  // 按 RBAC 矩阵动态过滤导航项；反馈页签对超管常显以便处理存量。
  let navItems = $derived(NAV_ITEMS.filter((item) => canAccessTab(item.id)));
  let activeNavItem = $derived(navItems.find((n) => n.id === activeTab) ?? navItems[0] ?? NAV_ITEMS[0]);
  let isSecretSession = $derived(me?.authMode === 'secret' || me?.mode === 'secret');
  let identityName = $derived.by(() => {
    // 严格显示账号用户名，不拼接中文昵称
    if (me?.admin?.username) return me.admin.username;
    if (isSecretSession) return 'admin';
    return me?.label || 'admin';
  });
  let identityInitial = $derived(Array.from(identityName.trim())[0]?.toUpperCase() || 'A');
  let identityRoleLabel = $derived(
    isSecretSession ? '密钥会话（超管）' : isSuperAdmin ? '超级管理员' : '子管理员'
  );
  let canReloadWorkspace = $derived(
    Boolean(me?.authenticated) &&
      (isSuperAdmin || hasPerm('bank:edit') || hasPerm('bank:hide')) &&
      activeTab !== 'keys' &&
      activeTab !== 'backup' &&
      activeTab !== 'codes'
  );

  let navCounts = $derived<Partial<Record<AdminTab, string>>>({
    banks: overview ? String(overview.stats.totalBanks) : undefined,
    questions: overview ? String(overview.stats.totalQuestions) : undefined,
    announcements:
      overview && (overview.stats.activeAnnouncements ?? 0) > 0
        ? String(overview.stats.activeAnnouncements)
        : undefined,
    users: overview ? String(overview.stats.totalUsers) : undefined,
    telemetry:
      telemetryReport && telemetryReport.multiAccountAlerts.length > 0
        ? String(telemetryReport.multiAccountAlerts.length)
        : undefined,
  });

  function switchTab(tab: AdminTab) {
    if (me?.authenticated && !canAccessTab(tab)) return;
    if (activeTab === 'questions' && tab !== 'questions') {
      questionJump = null;
    }
    activeTab = tab;
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (tab === 'overview') url.searchParams.delete('tab');
      else url.searchParams.set('tab', tab);
      window.history.replaceState(null, '', `${url.pathname}${url.search}`);
    }
  }

  async function loadOverview() {
    overviewLoading = true;
    overviewError = null;
    try {
      overview = await fetchAdminOverview();
    } catch (err) {
      overviewError = err instanceof Error ? err.message : '加载概览失败';
    } finally {
      overviewLoading = false;
    }
  }

  async function loadCatalog() {
    catalogLoading = true;
    try {
      catalogData = await fetchAdminCatalog();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载后台目录失败', 3200);
    } finally {
      catalogLoading = false;
    }
  }

  async function loadWorkspaceData(currentMe: AdminMeResponse | null = me) {
    const role = resolveRole(currentMe);
    const perms = resolvePermissions(currentMe);
    if (!role) return;

    // 严格按角色门控首屏数据请求，禁止子管理员触发仅超管接口产生 403。
    if (role === 'super_admin') {
      await Promise.all([
        loadOverview(),
        loadCatalog(),
        fetchAdminTelemetry(14)
          .then((res) => {
            telemetryReport = res;
          })
          .catch(() => {
            // Non-critical badge preview; full tab retries with visible error state.
          }),
      ]);
      return;
    }

    if (perms.includes('bank:edit') || perms.includes('bank:hide')) {
      await loadCatalog();
    }
  }

  async function checkSession() {
    checkingAuth = true;
    try {
      const resp = await fetchAdminMe();
      me = resp;
      if (resp.authenticated) {
        const role = resolveRole(resp);
        const perms = resolvePermissions(resp);
        const allowed = NAV_ITEMS.filter((item) => canAccessTabFor(item.id, role, perms));
        if (allowed.length > 0 && !allowed.some((item) => item.id === activeTab)) {
          activeTab = allowed[0].id;
          if (typeof window !== 'undefined') {
            const url = new URL(window.location.href);
            if (activeTab === 'overview') url.searchParams.delete('tab');
            else url.searchParams.set('tab', activeTab);
            window.history.replaceState(null, '', `${url.pathname}${url.search}`);
          }
        }
        await loadWorkspaceData(resp);
      }
    } catch (err) {
      me = {
        authenticated: false,
        authMode: null,
        label: null,
        role: null,
        permissions: [],
        admin: null,
        secretConfigured: false,
      };
      loginError = err instanceof Error ? err.message : '无法连接后台鉴权服务';
    } finally {
      checkingAuth = false;
    }
  }

  $effect(() => {
    void checkSession();
  });

  // 权限收窄或 URL 指向无权页签时，自动跳转到首个有权限的页签。
  $effect(() => {
    if (!me?.authenticated || navItems.length === 0) return;
    if (!navItems.some((item) => item.id === activeTab)) {
      switchTab(navItems[0].id);
    }
  });

  // 按显式键位切换各模块。
  $effect(() => {
    if (typeof window === 'undefined' || !me?.authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('dialog[open]')) return;
      const item = navItems.find((n) => n.key === e.key.toLowerCase());
      if (item) {
        e.preventDefault();
        switchTab(item.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  async function handleLogin(e: SubmitEvent) {
    e.preventDefault();
    if (!secretInput.trim() || loginLoading) return;
    loginLoading = true;
    loginError = null;
    try {
      await loginAdmin(secretInput.trim());
      secretInput = '';
      showToast('已登录管理后台');
      await checkSession();
    } catch (err) {
      loginError = err instanceof Error ? err.message : '登录失败';
    } finally {
      loginLoading = false;
    }
  }

  async function handleLogout() {
    try {
      await logoutAdmin();
    } catch {
      // Ignore logout transport errors.
    }
    overview = null;
    catalogData = null;
    telemetryReport = null;
    showToast('已退出后台会话');
    await checkSession();
  }

  function handleJumpEditQuestion(bankId: string, qid: string) {
    if (!canAccessTab('questions')) return;
    questionJump = { bankId, qid, seq: (questionJump?.seq ?? 0) + 1 };
    switchTab('questions');
  }

  function handleJumpQuestionsFilter(opts: {
    bankId: string;
    type?: string;
    examTag?: string;
    hidden?: AdminQuestionHiddenFilter;
  }) {
    if (!canAccessTab('questions')) return;
    questionJump = {
      bankId: opts.bankId,
      type: opts.type,
      examTag: opts.examTag,
      hidden: opts.hidden,
      seq: (questionJump?.seq ?? 0) + 1,
    };
    switchTab('questions');
  }

  function handleJumpBlueprint(bankId: string) {
    if (!canAccessTab('blueprint')) return;
    blueprintTargetBank = { bankId, seq: (blueprintTargetBank?.seq ?? 0) + 1 };
    switchTab('blueprint');
  }
</script>

<div class="adm-root">
  <header class="topbar adm-topbar">
    <div class="adm-topbar-inner">
      <div class="adm-topbar-left">
        <button type="button" class="adm-btn adm-btn-ghost" onclick={onExitAdmin}>
          <AdminIcon name="arrow-left" size={15} />
          <span>返回前台</span>
        </button>
        <span class="adm-topbar-sep" aria-hidden="true">/</span>
        <span class="adm-topbar-brand">管理后台</span>
        {#if me?.authenticated}
          <span class="adm-topbar-sep adm-hide-sm" aria-hidden="true">/</span>
          <span class="adm-topbar-crumb adm-hide-sm">{activeNavItem.label}</span>
        {/if}
      </div>

      <nav class="adm-topbar-right" aria-label="后台顶部操作">
        {#if canReloadWorkspace}
          <button
            type="button"
            class="adm-btn adm-btn-ghost"
            disabled={overviewLoading || catalogLoading}
            onclick={() => void loadWorkspaceData()}
            title="同步最新统计与目录"
          >
            <AdminIcon
              name="refresh"
              size={14}
              class={overviewLoading || catalogLoading ? 'adm-spin' : ''}
            />
            <span class="adm-hide-sm">刷新</span>
          </button>
        {/if}
        <button type="button" class="adm-btn adm-btn-subtle" onclick={onCycleTheme}>
          {themeLabel}
        </button>
        {#if me?.authenticated}
          <button type="button" class="adm-btn adm-btn-subtle" onclick={() => void handleLogout()}>
            <AdminIcon name="log-out" size={14} />
            <span class="adm-hide-sm">退出</span>
          </button>
        {/if}
      </nav>
    </div>
  </header>

  <main class="adm-shell" id="main-content">
    {#if checkingAuth}
      <div class="adm-auth-wrap">
        <div class="adm-auth-card">
          <div class="adm-skeleton-bar" style="inline-size: 46%; block-size: 20px;"></div>
          <div class="adm-skeleton-bar" style="inline-size: 82%; block-size: 14px;"></div>
          <p class="adm-muted">正在验证管理员权限…</p>
        </div>
      </div>
    {:else if !me?.authenticated}
      <div class="adm-auth-wrap">
        <section class="adm-auth-card" aria-labelledby="adm-login-title">
          <div class="adm-auth-badge">
            <AdminIcon name="shield" size={18} />
          </div>
          <div class="adm-auth-head">
            <h1 id="adm-login-title" class="adm-auth-title">Exam Hub 管理后台</h1>
            <p class="adm-muted">请输入环境变量 <code>ADMIN_SECRET</code> 或使用管理员账号登录。</p>
          </div>

          {#if me && !me.secretConfigured}
            <div class="adm-banner is-warn" role="note">
              <AdminIcon name="alert" size={16} />
              <div>
                尚未配置 <code>ADMIN_SECRET</code>。请执行 <code>npx wrangler secret put ADMIN_SECRET</code>（本地开发写入 <code>.dev.vars</code>）后重试。
              </div>
            </div>
          {/if}

          {#if loginError}
            <div class="adm-banner is-error" role="alert">
              <AdminIcon name="alert" size={16} />
              <div>{loginError}</div>
            </div>
          {/if}

          <form class="adm-auth-form" onsubmit={(e) => void handleLogin(e)}>
            <label class="adm-field">
              <span class="adm-field-label">管理员密钥</span>
              <div class="adm-input-wrap">
                <input
                  type={showSecret ? 'text' : 'password'}
                  class="adm-input adm-input-has-trail"
                  autocomplete="current-password"
                  placeholder="输入 ADMIN_SECRET"
                  required
                  bind:value={secretInput}
                />
                <button
                  type="button"
                  class="adm-input-trail"
                  aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                  onclick={() => (showSecret = !showSecret)}
                >
                  <AdminIcon name={showSecret ? 'eye-off' : 'eye'} size={15} />
                </button>
              </div>
            </label>

            <button
              type="submit"
              class="adm-btn adm-btn-primary adm-btn-block"
              disabled={loginLoading || !secretInput.trim()}
            >
              <AdminIcon name="key" size={15} />
              <span>{loginLoading ? '验证中…' : '进入后台'}</span>
            </button>
          </form>
        </section>
      </div>
    {:else}
      <div class="adm-grid">
        <!-- 左侧无框导航栏：避免与右侧主面板双框嵌套 -->
        <aside class="adm-rail" aria-label="后台模块导航">
          <div class="adm-identity">
            <div class="adm-avatar" aria-hidden="true">{identityInitial}</div>
            <div class="adm-identity-text">
              <div class="adm-identity-name" title={identityName}>{identityName}</div>
              <div class="adm-identity-role">{identityRoleLabel}</div>
            </div>
          </div>

          <div class="adm-nav" role="tablist" aria-orientation="vertical">
            {#each navItems as item (item.id)}
              <button
                type="button"
                role="tab"
                class="adm-nav-item"
                class:is-active={activeTab === item.id}
                aria-selected={activeTab === item.id}
                onclick={() => switchTab(item.id)}
              >
                <AdminIcon name={item.icon} size={16} />
                <span class="adm-nav-label">{item.label}</span>
                {#if navCounts[item.id]}
                  <span class="adm-nav-count">{navCounts[item.id]}</span>
                {/if}
              </button>
            {/each}
          </div>

          <div class="adm-rail-foot adm-hide-sm">
            {#if isSuperAdmin}
              <span class="adm-kbd-hint"><kbd>1</kbd>–<kbd>9</kbd>、<kbd>0</kbd> 切换模块</span>
              <span class="adm-kbd-hint"><kbd>K</kbd> 密钥　<kbd>C</kbd> 发码　<kbd>B</kbd> 运维</span>
            {:else if navItems.length > 0}
              <span class="adm-kbd-hint">
                {#each navItems as item (item.id)}
                  <kbd>{item.key.toUpperCase()}</kbd>
                {/each}
                <span>快捷切换</span>
              </span>
            {/if}
          </div>
        </aside>

        <!-- 右侧单一内容面板 -->
        <div class="adm-surface" role="tabpanel">
          {#if activeTab === 'overview' && isSuperAdmin}
            <AdminOverviewTab
              {overview}
              {catalogData}
              loading={overviewLoading}
              error={overviewError}
              onRefresh={() => void loadWorkspaceData()}
              onJumpEditQuestion={handleJumpEditQuestion}
              onJumpBlueprint={handleJumpBlueprint}
              onJumpQuestions={(bankId) => handleJumpQuestionsFilter({ bankId })}
              onJumpTab={switchTab}
            />
          {:else if activeTab === 'banks' && canAccessTab('banks')}
            <AdminBanksTab
              onManageKeys={(id) => {
                keyTarget = id;
                switchTab('keys');
              }}
              {catalogData}
              loading={catalogLoading}
              {isSuperAdmin}
              canEdit={hasPerm('bank:edit')}
              canHide={hasPerm('bank:hide')}
              onReload={loadWorkspaceData}
              onJumpBlueprint={handleJumpBlueprint}
              onJumpQuestions={(bankId) => handleJumpQuestionsFilter({ bankId })}
              onOpenHiddenQuestions={(bankId) =>
                handleJumpQuestionsFilter({ bankId, hidden: 'only' })}
            />
          {:else if activeTab === 'keys' && isSuperAdmin}
            <AdminKeysTab bind:target={keyTarget} {catalogData} onMutated={loadCatalog} />
          {:else if activeTab === 'questions' && canAccessTab('questions')}
            <AdminQuestionsTab
              {catalogData}
              canEdit={hasPerm('bank:edit')}
              canHide={hasPerm('bank:hide')}
              initialBankId={questionJump?.bankId}
              initialHiddenFilter={questionJump?.hidden}
              jumpTarget={questionJump}
              onMutated={loadWorkspaceData}
            />
          {:else if activeTab === 'blueprint' && canAccessTab('blueprint')}
            <AdminBlueprintTab
              {catalogData}
              targetBank={blueprintTargetBank}
              onMutated={loadWorkspaceData}
              onInspectPool={(bankId, type, examTag) =>
                handleJumpQuestionsFilter({ bankId, type, examTag })}
            />
          {:else if activeTab === 'announcements' && isSuperAdmin}
            <AdminAnnouncementsTab {catalogData} onMutated={loadOverview} />
          {:else if activeTab === 'users' && isSuperAdmin}
            <AdminUsersTab
              initialUsers={overview?.users ?? []}
              currentAdminId={me.admin?.id ?? null}
              onMutated={() => void loadOverview()}
            />
          {:else if activeTab === 'codes' && canAccessTab('codes')}
            <AdminCodesTab
              {isSuperAdmin}
              canInvite={hasPerm('invite:create')}
              canGrantPrivilege={hasPerm('privilege:grant')}
              permissions={adminPermissions}
            />
          {:else if activeTab === 'telemetry' && isSuperAdmin}
            <AdminTelemetryTab
              initialReport={telemetryReport}
              onReportLoaded={(r) => (telemetryReport = r)}
            />
          {:else if activeTab === 'ai' && isSuperAdmin}
            <AdminAiTab />
          {:else if activeTab === 'features' && isSuperAdmin}
            <AdminFeaturesTab />
          {:else if activeTab === 'backup' && canAccessTab('backup')}
            <AdminBackupTab {isSuperAdmin} canOpsRefresh={hasPerm('ops:refresh')} />
          {:else if activeTab === 'feedback' && isSuperAdmin}
            <AdminFeedbackTab />
          {:else if activeTab === 'governance' && canAccessTab('governance')}
            <AdminGovernanceTab {isSuperAdmin} />
          {:else}
            <p class="adm-empty">当前账号暂无可访问的管理模块权限，请联系超级管理员分配。</p>
          {/if}
        </div>
      </div>
    {/if}
  </main>
</div>
