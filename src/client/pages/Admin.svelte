<script lang="ts">
  import AdminBanksTab from '../components/admin/AdminBanksTab.svelte';
  import AdminBlueprintTab from '../components/admin/AdminBlueprintTab.svelte';
  import AdminOverviewTab from '../components/admin/AdminOverviewTab.svelte';
  import AdminQuestionsTab from '../components/admin/AdminQuestionsTab.svelte';
  import AdminUsersTab from '../components/admin/AdminUsersTab.svelte';
  import {
    fetchAdminCatalog,
    fetchAdminMe,
    fetchAdminOverview,
    loginAdmin,
    logoutAdmin,
    type AdminCatalogResponse,
    type AdminMeResponse,
    type AdminOverviewResponse,
  } from '../lib/admin-api';
  import { showToast } from '../lib/modern-ui';

  interface Props {
    themeLabel: string;
    onCycleTheme: () => void;
    onExitAdmin: () => void;
  }

  let { themeLabel, onCycleTheme, onExitAdmin }: Props = $props();

  type AdminTab = 'overview' | 'banks' | 'questions' | 'blueprint' | 'users';

  const NAV_ITEMS: Array<{ id: AdminTab; label: string }> = [
    { id: 'overview', label: '概览仪表盘' },
    { id: 'banks', label: '题库与目录' },
    { id: 'questions', label: '单题纠错' },
    { id: 'blueprint', label: '模拟卷蓝图' },
    { id: 'users', label: '用户与进度' },
  ];

  let activeTab = $state<AdminTab>('overview');
  let checkingAuth = $state(true);
  let me = $state<AdminMeResponse | null>(null);

  let secretInput = $state('');
  let loginLoading = $state(false);
  let loginError = $state<string | null>(null);

  let overview = $state<AdminOverviewResponse | null>(null);
  let overviewLoading = $state(false);
  let overviewError = $state<string | null>(null);

  let catalogData = $state<AdminCatalogResponse | null>(null);
  let catalogLoading = $state(false);

  let questionJump = $state<{ bankId: string; qid: string; seq: number } | null>(null);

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

  async function loadWorkspaceData() {
    await Promise.all([loadOverview(), loadCatalog()]);
  }

  async function checkSession() {
    checkingAuth = true;
    try {
      me = await fetchAdminMe();
      if (me.authenticated) {
        await loadWorkspaceData();
      }
    } catch (err) {
      me = {
        authenticated: false,
        authMode: null,
        label: null,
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
    showToast('已退出后台会话');
    await checkSession();
  }

  function handleJumpEditQuestion(bankId: string, qid: string) {
    questionJump = { bankId, qid, seq: (questionJump?.seq ?? 0) + 1 };
    activeTab = 'questions';
  }
</script>

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-group">
      <button type="button" class="btn btn-sm" onclick={onExitAdmin}>← 返回前台</button>
      <span class="topbar-crumb">管理后台</span>
    </div>

    <nav class="nav-actions" aria-label="后台顶部操作">
      <button type="button" class="btn btn-sm" onclick={onCycleTheme}>{themeLabel}</button>
      {#if me?.authenticated}
        <button type="button" class="btn btn-sm" onclick={() => void handleLogout()}>
          退出后台
        </button>
      {/if}
    </nav>
  </div>
</header>

<main class="admin-main" id="main-content">
  {#if checkingAuth}
    <div class="admin-login-box">
      <p class="admin-muted">正在验证管理员权限…</p>
    </div>
  {:else if !me?.authenticated}
    <section class="admin-login-box" aria-labelledby="admin-login-title">
      <h1 id="admin-login-title" class="admin-login-title">Exam Hub 管理后台</h1>
      <p class="admin-muted">请输入 Cloudflare Workers 环境变量 <code>ADMIN_SECRET</code> 进行身份验证。</p>

      {#if me && !me.secretConfigured}
        <div class="admin-alert is-warn" role="note">
          当前环境尚未配置 <code>ADMIN_SECRET</code>。请执行 <code>npx wrangler secret put ADMIN_SECRET</code>（本地开发请在 <code>.dev.vars</code> 中设置）后重试。
        </div>
      {/if}

      {#if loginError}
        <div class="admin-alert is-error" role="alert">{loginError}</div>
      {/if}

      <form class="admin-login-form" onsubmit={(e) => void handleLogin(e)}>
        <label class="admin-field">
          <span class="admin-field-label">管理员密钥</span>
          <input
            type="password"
            class="admin-input"
            autocomplete="current-password"
            placeholder="输入 ADMIN_SECRET"
            required
            bind:value={secretInput}
          />
        </label>

        <button type="submit" class="btn btn-primary" disabled={loginLoading || !secretInput.trim()}>
          {loginLoading ? '验证中…' : '进入后台'}
        </button>
      </form>
    </section>
  {:else}
    <div class="admin-layout">
      <!-- 左侧导航 -->
      <aside class="admin-sidebar" aria-label="后台导航">
        <div class="admin-sidebar-identity">
          <div class="admin-cell-strong">{me.label ?? '管理员'}</div>
          <div class="admin-cell-sub">
            {me.authMode === 'secret' ? 'ADMIN_SECRET Cookie' : '管理员账号会话'}
          </div>
        </div>

        <div class="admin-nav-list" role="tablist" aria-orientation="vertical">
          {#each NAV_ITEMS as item (item.id)}
            <button
              type="button"
              role="tab"
              class="admin-nav-btn"
              class:is-active={activeTab === item.id}
              aria-selected={activeTab === item.id}
              onclick={() => (activeTab = item.id)}
            >
              {item.label}
            </button>
          {/each}
        </div>
      </aside>

      <!-- 右侧工作区 -->
      <div class="admin-workspace">
        {#if activeTab === 'overview'}
          <AdminOverviewTab
            {overview}
            loading={overviewLoading}
            error={overviewError}
            onRefresh={() => void loadOverview()}
            onJumpEditQuestion={handleJumpEditQuestion}
          />
        {:else if activeTab === 'banks'}
          <AdminBanksTab
            {catalogData}
            loading={catalogLoading}
            onReload={loadWorkspaceData}
          />
        {:else if activeTab === 'questions'}
          <AdminQuestionsTab
            {catalogData}
            jumpTarget={questionJump}
            onMutated={loadWorkspaceData}
          />
        {:else if activeTab === 'blueprint'}
          <AdminBlueprintTab
            {catalogData}
            onMutated={loadWorkspaceData}
          />
        {:else}
          <AdminUsersTab
            initialUsers={overview?.users ?? []}
            onMutated={() => void loadOverview()}
          />
        {/if}
      </div>
    </div>
  {/if}
</main>
