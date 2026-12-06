<script lang="ts">
  import {
    fetchAdminUserDetail,
    fetchAdminUsers,
    resetAdminUserProgress,
    revokeAdminUserSessions,
    type AdminUserDetailResponse,
    type AdminUserRow,
  } from '../../lib/admin-api';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import AdminIcon from './AdminIcon.svelte';
  import {
    formatDateTime,
    formatPercent,
    formatRelativeTime,
    MODE_DISPLAY_LABELS,
  } from './admin-utils';

  interface Props {
    initialUsers?: AdminUserRow[];
    currentAdminId?: number | null;
    onMutated?: () => void;
  }

  let { initialUsers = [], currentAdminId = null, onMutated }: Props = $props();

  type RoleFilter = 'all' | 'admin' | 'user';
  type SortKey = 'recent' | 'states' | 'mistakes' | 'id';

  let users = $state<AdminUserRow[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let keyword = $state('');
  let roleFilter = $state<RoleFilter>('all');
  let sortKey = $state<SortKey>('recent');

  // Detail modal state
  let detailUserId = $state<number | null>(null);
  let detailData = $state<AdminUserDetailResponse | null>(null);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let revokingUserId = $state<number | null>(null);
  let detailDialogEl = $state<HTMLDialogElement | null>(null);

  // Reset confirm modal state
  let resetTarget = $state<AdminUserRow | null>(null);
  let confirmUsername = $state('');
  let resetting = $state(false);
  let resetDialogEl = $state<HTMLDialogElement | null>(null);

  $effect(() => {
    if (initialUsers.length > 0 && users.length === 0) {
      users = initialUsers;
    }
  });

  $effect(() => {
    void loadUsers();
  });

  $effect(() => {
    const dlg = detailDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (detailUserId !== null && !dlg.open) openDialog(dlg);
    else if (detailUserId === null && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = resetDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (resetTarget && !dlg.open) openDialog(dlg);
    else if (!resetTarget && dlg.open) void closeDialog(dlg);
  });

  async function loadUsers() {
    loading = true;
    error = null;
    try {
      const res = await fetchAdminUsers();
      users = res.users;
    } catch (err) {
      error = err instanceof Error ? err.message : '加载用户列表失败';
    } finally {
      loading = false;
    }
  }

  let summary = $derived.by(() => {
    let admins = 0;
    let onlineSessions = 0;
    let totalStates = 0;
    for (const u of users) {
      if (u.role === 'admin') admins += 1;
      onlineSessions += u.activeSessions ?? 0;
      totalStates += u.questionStates;
    }
    return { total: users.length, admins, onlineSessions, totalStates };
  });

  let filteredUsers = $derived.by(() => {
    const kw = keyword.trim().toLowerCase();
    const list = users.filter((u) => {
      if (roleFilter === 'admin' && u.role !== 'admin') return false;
      if (roleFilter === 'user' && u.role === 'admin') return false;
      if (!kw) return true;
      return u.username.toLowerCase().includes(kw) || String(u.id) === kw;
    });

    return [...list].sort((a, b) => {
      if (sortKey === 'recent') return (b.lastSyncAt ?? 0) - (a.lastSyncAt ?? 0) || a.id - b.id;
      if (sortKey === 'states') return b.questionStates - a.questionStates || a.id - b.id;
      if (sortKey === 'mistakes') return b.mistakeCount - a.mistakeCount || a.id - b.id;
      return a.id - b.id;
    });
  });

  async function openDetailModal(user: AdminUserRow) {
    detailUserId = user.id;
    detailData = null;
    detailError = null;
    detailLoading = true;
    try {
      detailData = await fetchAdminUserDetail(user.id);
    } catch (err) {
      detailError = err instanceof Error ? err.message : '加载用户详情失败';
    } finally {
      detailLoading = false;
    }
  }

  function closeDetailModal() {
    detailUserId = null;
    if (detailDialogEl?.open) void closeDialog(detailDialogEl);
  }

  async function handleRevokeSessions(userId: number, username: string) {
    if (revokingUserId !== null) return;
    revokingUserId = userId;
    try {
      const res = await revokeAdminUserSessions(userId);
      showToast(`已强制下线 ${username}（清除 ${res.revoked} 个会话）`, 3200);
      await loadUsers();
      if (detailUserId === userId) {
        detailData = await fetchAdminUserDetail(userId);
      }
      onMutated?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '强制下线失败', 3200);
    } finally {
      revokingUserId = null;
    }
  }

  function openResetModal(user: AdminUserRow) {
    resetTarget = user;
    confirmUsername = '';
  }

  function closeResetModal() {
    resetTarget = null;
    confirmUsername = '';
    if (resetDialogEl?.open) void closeDialog(resetDialogEl);
  }

  async function handleConfirmReset() {
    if (!resetTarget || resetting) return;
    if (confirmUsername.trim() !== resetTarget.username) return;
    resetting = true;
    try {
      const res = await resetAdminUserProgress(resetTarget.id);
      showToast(`已重置 ${res.username} 的进度（清除 ${res.clearedStates} 条记录）`, 3400);
      closeResetModal();
      await loadUsers();
      if (detailUserId === res.userId) {
        detailData = await fetchAdminUserDetail(res.userId);
      }
      onMutated?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重置失败', 3200);
    } finally {
      resetting = false;
    }
  }
</script>

<section class="adm-page" aria-labelledby="adm-users-title">
  <header class="adm-page-head">
    <h1 id="adm-users-title" class="adm-page-title">用户与学习进度</h1>
    <div class="adm-head-actions">
      <button type="button" class="adm-btn" disabled={loading} onclick={() => void loadUsers()}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />
        <span>{loading ? '刷新中…' : '刷新'}</span>
      </button>
    </div>
  </header>

  <div class="adm-kpi-strip" aria-label="用户汇总">
    <div class="adm-kpi">
      <span class="adm-kpi-label">注册用户</span>
      <strong class="adm-kpi-val">{summary.total}</strong>
    </div>
    <div class="adm-kpi">
      <span class="adm-kpi-label">管理员账号</span>
      <strong class="adm-kpi-val">{summary.admins}</strong>
    </div>
    <div class="adm-kpi">
      <span class="adm-kpi-label">在线会话</span>
      <strong class="adm-kpi-val">{summary.onlineSessions}</strong>
    </div>
    <div class="adm-kpi">
      <span class="adm-kpi-label">累计同步记录</span>
      <strong class="adm-kpi-val">{summary.totalStates}</strong>
    </div>
  </div>

  {#if error}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{error}</div>
    </div>
  {/if}

  <!-- 筛选与排序工具栏 -->
  <div class="adm-toolbar">
    <div class="adm-input-wrap adm-toolbar-search">
      <span class="adm-input-lead" aria-hidden="true">
        <AdminIcon name="search" size={15} />
      </span>
      <input
        type="search"
        class="adm-input adm-input-has-lead"
        aria-label="按用户名或 ID 搜索"
        placeholder="搜索用户名或 ID…"
        bind:value={keyword}
      />
    </div>

    <div class="adm-seg" role="group" aria-label="角色筛选">
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={roleFilter === 'all'}
        onclick={() => (roleFilter = 'all')}
      >
        全部
      </button>
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={roleFilter === 'admin'}
        onclick={() => (roleFilter = 'admin')}
      >
        管理员
      </button>
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={roleFilter === 'user'}
        onclick={() => (roleFilter = 'user')}
      >
        普通用户
      </button>
    </div>

    <select class="adm-select adm-toolbar-sort" aria-label="排序方式" bind:value={sortKey}>
      <option value="recent">按最近活跃</option>
      <option value="states">按答题最多</option>
      <option value="mistakes">按错题最多</option>
      <option value="id">按 ID 升序</option>
    </select>
  </div>

  <div class="adm-section">
    {#if filteredUsers.length === 0}
      <p class="adm-empty">{loading ? '正在读取 D1 用户数据…' : '暂无匹配的用户'}</p>
    {:else}
      <div class="adm-table-wrap">
        <table class="adm-table">
          <thead>
            <tr>
              <th class="is-num">ID</th>
              <th>用户名</th>
              <th>角色</th>
              <th class="is-num">会话</th>
              <th class="is-num">题库 / 答题</th>
              <th>错题 / 掌握</th>
              <th>最近同步</th>
              <th class="is-end">操作</th>
            </tr>
          </thead>
          <tbody>
            {#each filteredUsers as user (user.id)}
              {@const masteryPct = user.questionStates > 0 ? Math.round((user.masteredCount / user.questionStates) * 100) : 0}
              {@const isSelf = currentAdminId !== null && user.id === currentAdminId}
              <tr>
                <td class="is-num"><span class="adm-mono adm-muted">{user.id}</span></td>
                <td>
                  <div class="adm-cell-main">
                    <span class="adm-mono">{user.username}</span>
                    {#if isSelf}
                      <span class="adm-pill is-primary">当前</span>
                    {/if}
                  </div>
                  <div class="adm-cell-sub">注册 {formatDateTime(user.createdAt)}</div>
                </td>
                <td>
                  <span class="adm-pill" class:is-primary={user.role === 'admin'}>
                    {user.role === 'admin' ? '管理员' : '用户'}
                  </span>
                </td>
                <td class="is-num">
                  {#if (user.activeSessions ?? 0) > 0}
                    <span class="adm-pill is-ok">{user.activeSessions} 在线</span>
                  {:else}
                    <span class="adm-muted">0</span>
                  {/if}
                </td>
                <td class="is-num">
                  <div class="adm-cell-main adm-num">{user.questionStates}</div>
                  <div class="adm-cell-sub">{user.syncedExams} 题库</div>
                </td>
                <td>
                  <div class="adm-mastery-cell">
                    <div class="adm-cell-main adm-num">
                      <span class="adm-txt-danger">{user.mistakeCount}</span>
                      <span class="adm-muted"> / </span>
                      <span class="adm-txt-ok">{user.masteredCount}</span>
                      <span class="adm-cell-sub"> ({masteryPct}%)</span>
                    </div>
                    <div class="adm-mini-bar" aria-hidden="true">
                      <span class="adm-mini-bar-fill" style="inline-size: {masteryPct}%;"></span>
                    </div>
                  </div>
                </td>
                <td title={formatDateTime(user.lastSyncAt)}>
                  <div class="adm-cell-main">{formatRelativeTime(user.lastSyncAt)}</div>
                  {#if user.lastSyncAt}
                    <div class="adm-cell-sub">{formatDateTime(user.lastSyncAt)}</div>
                  {/if}
                </td>
                <td class="is-end">
                  <div class="adm-row-actions">
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      onclick={() => void openDetailModal(user)}
                    >
                      详情
                    </button>
                    {#if (user.activeSessions ?? 0) > 0 && !isSelf}
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs"
                        disabled={revokingUserId === user.id}
                        onclick={() => void handleRevokeSessions(user.id, user.username)}
                      >
                        {revokingUserId === user.id ? '处理中…' : '下线'}
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs adm-btn-danger"
                      onclick={() => openResetModal(user)}
                    >
                      重置
                    </button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</section>

<!-- 用户分题库进度详情弹窗 -->
<dialog
  bind:this={detailDialogEl}
  class="eh-dialog eh-dialog-wide adm-dialog"
  closedby="any"
  aria-labelledby="admUserDetailTitle"
  onclose={() => {
    if (detailUserId !== null) detailUserId = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="admUserDetailTitle" class="eh-modal-title">
        用户详情 {#if detailData}· <span class="adm-mono">{detailData.user.username}</span>{/if}
      </h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeDetailModal}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    {#if detailLoading}
      <p class="adm-empty">正在读取分题库学习数据…</p>
    {:else if detailError}
      <div class="adm-banner is-error" role="alert">
        <AdminIcon name="alert" size={16} />
        <div>{detailError}</div>
      </div>
    {:else if detailData}
      {@const isDetailSelf = currentAdminId !== null && detailData.user.id === currentAdminId}
      <div class="adm-detail-meta">
        <div class="adm-detail-stat">
          <span class="adm-kpi-label">账号</span>
          <strong class="adm-mono">{detailData.user.username}</strong>
        </div>
        <div class="adm-detail-stat">
          <span class="adm-kpi-label">注册时间</span>
          <strong>{formatDateTime(detailData.user.createdAt)}</strong>
        </div>
        <div class="adm-detail-stat">
          <span class="adm-kpi-label">在线会话</span>
          <div class="adm-inline-gap">
            <strong>{detailData.activeSessions}</strong>
            {#if detailData.activeSessions > 0 && !isDetailSelf}
              <button
                type="button"
                class="adm-btn adm-btn-xs adm-btn-danger"
                disabled={revokingUserId === detailData.user.id}
                onclick={() => void handleRevokeSessions(detailData!.user.id, detailData!.user.username)}
              >
                <AdminIcon name="user-x" size={13} />
                <span>强制下线</span>
              </button>
            {/if}
          </div>
        </div>
      </div>

      {#if detailData.resume && detailData.resume.examId}
        <div class="adm-resume-line">
          <span class="adm-kpi-label">断点恢复锚点</span>
          <span>
            {detailData.resume.examTitle} · {MODE_DISPLAY_LABELS[detailData.resume.mode ?? ''] ?? detailData.resume.mode ?? '—'}
            {#if detailData.resume.qid}
              · <code class="adm-mono">{detailData.resume.qid}</code>
            {/if}
          </span>
          <span class="adm-muted">{formatDateTime(detailData.resume.updatedAt)}</span>
        </div>
      {/if}

      {#if detailData.exams.length === 0}
        <p class="adm-empty">该用户暂无任何云端答题记录</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>题库</th>
                <th class="is-num">已同步 / 总题</th>
                <th class="is-num">正确</th>
                <th class="is-num">错题</th>
                <th class="is-num">掌握</th>
                <th>最近更新</th>
              </tr>
            </thead>
            <tbody>
              {#each detailData.exams as ex (ex.examId)}
                <tr>
                  <td>
                    <div class="adm-cell-main">{ex.examTitle}</div>
                    <div class="adm-cell-sub adm-mono">{ex.examId}</div>
                  </td>
                  <td class="is-num adm-num">
                    {ex.total}{#if ex.bankQuestionCount} <span class="adm-muted">/ {ex.bankQuestionCount}</span>{/if}
                  </td>
                  <td class="is-num adm-num">{ex.correct}</td>
                  <td class="is-num adm-num"><span class="adm-txt-danger">{ex.mistakes}</span></td>
                  <td class="is-num adm-num">
                    <span class="adm-txt-ok">{ex.mastered}</span>
                    <span class="adm-cell-sub">({formatPercent(ex.mastered, ex.total)})</span>
                  </td>
                  <td>{formatDateTime(ex.lastUpdatedAt)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" onclick={closeDetailModal}>关闭</button>
    </div>
  </div>
</dialog>

<!-- 二次确认重置用户进度弹窗 -->
<dialog
  bind:this={resetDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="resetUserTitle"
  onclose={() => {
    if (resetTarget) {
      resetTarget = null;
      confirmUsername = '';
    }
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="resetUserTitle" class="eh-modal-title">确认重置学习进度</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeResetModal}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    {#if resetTarget}
      <p class="adm-dialog-lead">
        即将清空用户 <code class="adm-mono">{resetTarget.username}</code> 的全部云端答题记录（共 <strong>{resetTarget.questionStates}</strong> 条）与断点恢复锚点。此操作不可撤销。
      </p>

      <label class="adm-field">
        <span class="adm-field-label">请输入用户名 <code class="adm-mono">{resetTarget.username}</code> 以确认：</span>
        <input
          type="text"
          class="adm-input"
          autocomplete="off"
          placeholder={resetTarget.username}
          bind:value={confirmUsername}
        />
      </label>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" onclick={closeResetModal}>取消</button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        disabled={resetting || !resetTarget || confirmUsername.trim() !== resetTarget.username}
        onclick={() => void handleConfirmReset()}
      >
        {resetting ? '重置中…' : '确认清空进度'}
      </button>
    </div>
  </div>
</dialog>
