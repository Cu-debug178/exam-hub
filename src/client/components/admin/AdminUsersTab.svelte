<script lang="ts">
  import {
    fetchAdminUsers,
    resetAdminUserProgress,
    type AdminUserRow,
  } from '../../lib/admin-api';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';

  interface Props {
    initialUsers?: AdminUserRow[];
    onMutated?: () => void;
  }

  let { initialUsers = [], onMutated }: Props = $props();

  let users = $state<AdminUserRow[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let keyword = $state('');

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

  let filteredUsers = $derived.by(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return users;
    return users.filter(
      (u) =>
        u.username.toLowerCase().includes(kw) ||
        u.displayName.toLowerCase().includes(kw) ||
        String(u.id) === kw
    );
  });

  function formatDate(raw: string | number | null): string {
    if (!raw) return '—';
    try {
      const d = new Date(raw);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return `${y}-${m}-${day} ${hh}:${mm}`;
    } catch {
      return String(raw);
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
      showToast(`已重置用户「${res.username}」进度（清除 ${res.clearedStates} 条记录）`, 3400);
      closeResetModal();
      await loadUsers();
      onMutated?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重置失败', 3200);
    } finally {
      resetting = false;
    }
  }
</script>

<section class="admin-section" aria-labelledby="admin-users-title">
  <div class="admin-sec-head">
    <h1 id="admin-users-title" class="admin-sec-title">用户与学习数据管理</h1>
    <div class="admin-head-actions">
      <input
        type="search"
        class="admin-input admin-input-sm"
        placeholder="搜索用户名 / 昵称…"
        bind:value={keyword}
      />
      <button type="button" class="btn btn-sm" disabled={loading} onclick={() => void loadUsers()}>
        {loading ? '刷新中…' : '刷新'}
      </button>
    </div>
  </div>

  {#if error}
    <div class="admin-alert is-error" role="alert">{error}</div>
  {/if}

  <div class="admin-block">
    {#if filteredUsers.length === 0}
      <p class="admin-empty">{loading ? '正在读取 D1 用户数据…' : '暂无匹配的用户'}</p>
    {:else}
      <div class="admin-table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>用户</th>
              <th>角色</th>
              <th class="is-num">已同步题库</th>
              <th class="is-num">答题记录</th>
              <th class="is-num">错题 / 掌握</th>
              <th>最近同步</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {#each filteredUsers as user (user.id)}
              <tr>
                <td class="is-num">{user.id}</td>
                <td>
                  <div class="admin-cell-strong">{user.displayName}</div>
                  <div class="admin-cell-sub">@{user.username} · 注册 {formatDate(user.createdAt)}</div>
                </td>
                <td>
                  <span class="admin-pill" class:is-primary={user.role === 'admin'}>
                    {user.role}
                  </span>
                </td>
                <td class="is-num">{user.syncedExams}</td>
                <td class="is-num">{user.questionStates}</td>
                <td class="is-num">
                  <span class="admin-mistake-num">{user.mistakeCount}</span> /
                  <span class="admin-ok-num">{user.masteredCount}</span>
                </td>
                <td>{formatDate(user.lastSyncAt)}</td>
                <td>
                  <button
                    type="button"
                    class="btn btn-sm btn-danger"
                    onclick={() => openResetModal(user)}
                  >
                    重置进度
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</section>

<!-- 二次确认重置用户进度弹窗 -->
<dialog
  bind:this={resetDialogEl}
  class="eh-dialog"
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
        ✕
      </button>
    </div>

    {#if resetTarget}
      <p class="gen-paper-lead">
        即将清空用户 <strong>{resetTarget.displayName}</strong>（<code>@{resetTarget.username}</code>）的全部云端答题记录（共 {resetTarget.questionStates} 条）与断点恢复锚点。此操作不可撤销。
      </p>

      <label class="admin-field">
        <span class="admin-field-label">请输入用户名 <code>{resetTarget.username}</code> 以确认：</span>
        <input
          type="text"
          class="admin-input"
          autocomplete="off"
          placeholder={resetTarget.username}
          bind:value={confirmUsername}
        />
      </label>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="btn" onclick={closeResetModal}>取消</button>
      <button
        type="button"
        class="btn btn-danger"
        disabled={resetting || !resetTarget || confirmUsername.trim() !== resetTarget.username}
        onclick={() => void handleConfirmReset()}
      >
        {resetting ? '重置中…' : '确认清空进度'}
      </button>
    </div>
  </div>
</dialog>
