<script lang="ts">
  import { onMount } from 'svelte';
  import type {
    AccessCodeKind,
    AccessCodeRedemptionView,
    AccessCodeStatus,
    AccessCodeView,
    AdminPermission,
    PrivilegeUserView,
    RegistrationMode,
  } from '../../../shared/types';
  import {
    createAccessCode,
    fetchAccessCodes,
    fetchAllCodeRedemptions,
    fetchAuthPolicy,
    fetchCodeRedemptions,
    fetchPrivilegeUsers,
    revokeAccessCode,
    updateAdminUserFallback,
    updateAuthPolicy,
    type AdminAuthPolicyResponse,
  } from '../../lib/admin-api';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime } from './admin-utils';

  interface Props {
    isSuperAdmin: boolean;
    canInvite: boolean;
    canGrantPrivilege: boolean;
    permissions?: AdminPermission[];
  }

  let { isSuperAdmin, canInvite, canGrantPrivilege }: Props = $props();

  const REG_MODE_LABELS: Record<RegistrationMode, string> = {
    open: '开放注册',
    invite_only: '仅限邀请码',
    closed: '关闭注册',
  };

  const CODE_KIND_LABELS: Record<AccessCodeKind, string> = {
    invite: '邀请码',
    privilege: '特权码',
  };

  const CODE_STATUS_LABELS: Record<AccessCodeStatus, string> = {
    active: '可用',
    exhausted: '已用完',
    expired: '已过期',
    revoked: '已吊销',
  };

  let policy = $state<AdminAuthPolicyResponse | null>(null);
  let policyLoading = $state(false);
  let policyError = $state<string | null>(null);
  let draftMode = $state<RegistrationMode>('open');
  let draftMaxUsers = $state(20);
  let draftRequireLogin = $state(false);
  let draftAccessNotice = $state('');
  let savingPolicy = $state(false);

  // 仅拥单一权限的子管理员，筛选和请求自动收窄到本人被授权的类型，避免触发 403。
  let kindFilter = $state<'all' | AccessCodeKind>('all');
  let statusFilter = $state<'all' | AccessCodeStatus>('all');
  let codes = $state<AccessCodeView[]>([]);
  let codesLoading = $state(false);
  let codesError = $state<string | null>(null);
  let codesSeq = 0;

  let privilegeUsers = $state<PrivilegeUserView[]>([]);
  let privilegeMaxUsers = $state(20);
  let privilegeLoading = $state(false);
  let privilegeError = $state<string | null>(null);

  // 生成访问码弹窗 & 一次性明文展示状态（明文仅留内存，关闭即清空）
  let createOpen = $state(false);
  let createKind = $state<AccessCodeKind>('invite');
  let createMaxUses = $state(1);
  let createExpiryPreset = $state<'none' | '24h' | '72h' | '7d' | '30d' | 'custom'>('none');
  let createCustomHours = $state(24);
  let createNote = $state('');
  let creating = $state(false);
  let createError = $state<string | null>(null);
  let createdPlaintext = $state('');
  let createdCode = $state<AccessCodeView | null>(null);
  let plaintextCopied = $state(false);
  let createDialogEl = $state<HTMLDialogElement | null>(null);

  // 吊销确认弹窗
  let revokeTarget = $state<AccessCodeView | null>(null);
  let revokeBoundUser = $state(false);
  let revoking = $state(false);
  let revokeDialogEl = $state<HTMLDialogElement | null>(null);

  // 撤销特权用户确认弹窗
  let revokeUserTarget = $state<PrivilegeUserView | null>(null);
  let revokingUser = $state(false);
  let revokeUserDialogEl = $state<HTMLDialogElement | null>(null);

  // 兑换记录弹窗（单码或全量）
  let redemptionsOpen = $state(false);
  let redemptionsTitle = $state('');
  let redemptions = $state<AccessCodeRedemptionView[]>([]);
  let redemptionsLoading = $state(false);
  let redemptionsError = $state<string | null>(null);
  let redemptionsSeq = 0;
  let redemptionsDialogEl = $state<HTMLDialogElement | null>(null);

  let effectiveKindFilter = $derived<'all' | AccessCodeKind>(
    canInvite && canGrantPrivilege
      ? kindFilter
      : canInvite
        ? 'invite'
        : canGrantPrivilege
          ? 'privilege'
          : 'all'
  );

  let policyDirty = $derived(
    policy !== null &&
      (draftMode !== policy.registrationMode ||
        Number(draftMaxUsers) !== policy.privilegeMaxUsers ||
        draftRequireLogin !== Boolean(policy.requireLoginToAccess) ||
        draftAccessNotice.trim() !== (policy.accessNotice ?? '').trim())
  );

  function codePrefix(kind: AccessCodeKind): string {
    return kind === 'invite' ? 'INV' : 'PRV';
  }

  function formatCodeId(code: Pick<AccessCodeView, 'id' | 'kind'>): string {
    return `${codePrefix(code.kind)}-${code.id}`;
  }

  async function loadPolicy() {
    policyLoading = true;
    policyError = null;
    try {
      const res = await fetchAuthPolicy();
      policy = res;
      draftMode = res.registrationMode;
      draftMaxUsers = res.privilegeMaxUsers;
      draftRequireLogin = Boolean(res.requireLoginToAccess);
      draftAccessNotice = res.accessNotice ?? '';
    } catch (err) {
      policyError = err instanceof Error ? err.message : '加载注册与特权策略失败';
    } finally {
      policyLoading = false;
    }
  }

  async function loadCodes() {
    if (!canInvite && !canGrantPrivilege) return;
    const seq = ++codesSeq;
    codesLoading = true;
    codesError = null;
    try {
      const res = await fetchAccessCodes({
        kind: effectiveKindFilter,
        status: statusFilter,
      });
      if (seq !== codesSeq) return;
      codes = res.codes;
    } catch (err) {
      if (seq === codesSeq) {
        codesError = err instanceof Error ? err.message : '加载访问码列表失败';
      }
    } finally {
      if (seq === codesSeq) codesLoading = false;
    }
  }

  async function loadPrivilegeUsers() {
    if (!canGrantPrivilege) return;
    privilegeLoading = true;
    privilegeError = null;
    try {
      const res = await fetchPrivilegeUsers();
      privilegeUsers = res.users;
      privilegeMaxUsers = res.maxUsers;
    } catch (err) {
      privilegeError = err instanceof Error ? err.message : '加载特权用户列表失败';
    } finally {
      privilegeLoading = false;
    }
  }

  async function refreshAll() {
    await Promise.all([
      loadPolicy(),
      loadCodes(),
      canGrantPrivilege ? loadPrivilegeUsers() : Promise.resolve(),
    ]);
  }

  onMount(() => {
    void Promise.all([
      loadPolicy(),
      canGrantPrivilege ? loadPrivilegeUsers() : Promise.resolve(),
    ]);
  });

  // 首次挂载与筛选条件变化均由本 effect 触发单次查询，避免首屏重复请求。
  $effect(() => {
    void effectiveKindFilter;
    void statusFilter;
    void loadCodes();
  });

  $effect(() => {
    const dlg = createDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (createOpen && !dlg.open) openDialog(dlg);
    else if (!createOpen && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = revokeDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (revokeTarget && !dlg.open) openDialog(dlg);
    else if (!revokeTarget && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = revokeUserDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (revokeUserTarget && !dlg.open) openDialog(dlg);
    else if (!revokeUserTarget && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = redemptionsDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (redemptionsOpen && !dlg.open) openDialog(dlg);
    else if (!redemptionsOpen && dlg.open) void closeDialog(dlg);
  });

  async function handleSavePolicy(e: SubmitEvent) {
    e.preventDefault();
    if (!isSuperAdmin || savingPolicy) return;
    const cap = Math.floor(Number(draftMaxUsers));
    if (!Number.isFinite(cap) || cap < 0 || cap > 500) {
      showToast('特权用户人数上限需为 0–500 的整数', 3000);
      return;
    }
    savingPolicy = true;
    try {
      const res = await updateAuthPolicy({
        registrationMode: draftMode,
        privilegeMaxUsers: cap,
        requireLoginToAccess: draftRequireLogin,
        accessNotice: draftAccessNotice.trim(),
      });
      policy = res.policy;
      draftMode = res.policy.registrationMode;
      draftMaxUsers = res.policy.privilegeMaxUsers;
      draftRequireLogin = Boolean(res.policy.requireLoginToAccess);
      draftAccessNotice = res.policy.accessNotice ?? '';
      privilegeMaxUsers = res.policy.privilegeMaxUsers;
      showToast('注册与特权策略已保存');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存策略失败', 3400);
    } finally {
      savingPolicy = false;
    }
  }

  function openCreateDialog(preferredKind?: AccessCodeKind) {
    if (preferredKind === 'invite' && canInvite) createKind = 'invite';
    else if (preferredKind === 'privilege' && canGrantPrivilege) createKind = 'privilege';
    else createKind = canInvite ? 'invite' : 'privilege';
    createMaxUses = 1;
    createExpiryPreset = 'none';
    createCustomHours = 24;
    createNote = '';
    createError = null;
    createdPlaintext = '';
    createdCode = null;
    plaintextCopied = false;
    createOpen = true;
  }

  function closeCreateDialog() {
    createOpen = false;
    // 关闭时立即擦除一次性明文，避免滞留在组件状态中。
    createdPlaintext = '';
    createdCode = null;
    createError = null;
    plaintextCopied = false;
    if (createDialogEl?.open) void closeDialog(createDialogEl);
  }

  async function handleCreateSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (creating || createdPlaintext) return;
    const maxUses = createKind === 'privilege' ? 1 : Math.floor(Number(createMaxUses));
    if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 1000) {
      createError = '可用次数需为 1–1000 的整数';
      return;
    }

    let expiresInHours: number | null = null;
    let expiresInDays: number | null = null;
    if (createExpiryPreset === '24h') expiresInHours = 24;
    else if (createExpiryPreset === '72h') expiresInHours = 72;
    else if (createExpiryPreset === '7d') expiresInDays = 7;
    else if (createExpiryPreset === '30d') expiresInDays = 30;
    else if (createExpiryPreset === 'custom') {
      const h = Math.floor(Number(createCustomHours));
      if (!Number.isFinite(h) || h < 1 || h > 8760) {
        createError = '自定义有效期需为 1–8760 小时';
        return;
      }
      expiresInHours = h;
    }

    creating = true;
    createError = null;
    try {
      const res = await createAccessCode({
        kind: createKind,
        maxUses,
        ...(expiresInHours !== null ? { expiresInHours } : {}),
        ...(expiresInDays !== null ? { expiresInDays } : {}),
        ...(createNote.trim() ? { note: createNote.trim() } : {}),
      });
      createdPlaintext = res.plaintext;
      createdCode = res.code;
      plaintextCopied = false;
      void loadCodes();
    } catch (err) {
      createError = err instanceof Error ? err.message : '生成访问码失败';
    } finally {
      creating = false;
    }
  }

  async function handleCopyPlaintext() {
    if (!createdPlaintext) return;
    try {
      await navigator.clipboard.writeText(createdPlaintext);
      plaintextCopied = true;
      showToast('已复制访问码明文');
    } catch {
      showToast('复制失败，请手动选中复制', 3000);
    }
  }

  function openRevokeDialog(code: AccessCodeView) {
    revokeTarget = code;
    revokeBoundUser = false;
  }

  function closeRevokeDialog() {
    revokeTarget = null;
    revokeBoundUser = false;
    if (revokeDialogEl?.open) void closeDialog(revokeDialogEl);
  }

  async function confirmRevokeCode() {
    if (!revokeTarget || revoking) return;
    const target = revokeTarget;
    const shouldRevokeUser = target.kind === 'privilege' && target.useCount > 0 && revokeBoundUser;
    revoking = true;
    try {
      await revokeAccessCode(target.id, shouldRevokeUser ? { revokeBoundUser: true } : undefined);
      showToast(
        shouldRevokeUser
          ? `已吊销 ${formatCodeId(target)} 并撤销绑定用户的备用特权`
          : `已吊销 ${formatCodeId(target)}`,
        3200
      );
      closeRevokeDialog();
      await Promise.all([
        loadCodes(),
        shouldRevokeUser ? loadPolicy() : Promise.resolve(),
        shouldRevokeUser && canGrantPrivilege ? loadPrivilegeUsers() : Promise.resolve(),
      ]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '吊销失败', 3400);
    } finally {
      revoking = false;
    }
  }

  function closeRevokeUserDialog() {
    revokeUserTarget = null;
    if (revokeUserDialogEl?.open) void closeDialog(revokeUserDialogEl);
  }

  async function confirmRevokePrivilegeUser() {
    if (!revokeUserTarget || revokingUser) return;
    const target = revokeUserTarget;
    revokingUser = true;
    try {
      await updateAdminUserFallback(target.id, false);
      showToast(`已撤销 ${target.username} 的备用通道特权`);
      closeRevokeUserDialog();
      await Promise.all([loadPrivilegeUsers(), loadPolicy()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '撤销特权失败', 3400);
    } finally {
      revokingUser = false;
    }
  }

  async function openCodeRedemptionsModal(code: AccessCodeView) {
    const seq = ++redemptionsSeq;
    redemptionsTitle = `兑换记录 · ${formatCodeId(code)}`;
    redemptions = [];
    redemptionsError = null;
    redemptionsLoading = true;
    redemptionsOpen = true;
    try {
      const res = await fetchCodeRedemptions(code.id);
      if (seq === redemptionsSeq) redemptions = res.redemptions;
    } catch (err) {
      if (seq === redemptionsSeq) {
        redemptionsError = err instanceof Error ? err.message : '加载兑换记录失败';
      }
    } finally {
      if (seq === redemptionsSeq) redemptionsLoading = false;
    }
  }

  async function openAllRedemptionsModal() {
    const seq = ++redemptionsSeq;
    redemptionsTitle = '近期兑换记录（最近 100 条）';
    redemptions = [];
    redemptionsError = null;
    redemptionsLoading = true;
    redemptionsOpen = true;
    try {
      const res = await fetchAllCodeRedemptions({ kind: effectiveKindFilter, limit: 100 });
      if (seq === redemptionsSeq) redemptions = res.redemptions;
    } catch (err) {
      if (seq === redemptionsSeq) {
        redemptionsError = err instanceof Error ? err.message : '加载兑换记录失败';
      }
    } finally {
      if (seq === redemptionsSeq) redemptionsLoading = false;
    }
  }

  function closeRedemptionsModal() {
    redemptionsSeq += 1;
    redemptionsOpen = false;
    if (redemptionsDialogEl?.open) void closeDialog(redemptionsDialogEl);
  }
</script>

<section class="adm-page" aria-labelledby="adm-codes-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-codes-title" class="adm-page-title">邀请与特权</h1>
      <p class="adm-page-sub">管理注册准入策略、邀请码与一次性备用通道特权码。</p>
    </div>
    <div class="adm-head-actions">
      <button
        type="button"
        class="adm-btn"
        disabled={policyLoading || codesLoading || privilegeLoading}
        onclick={() => void refreshAll()}
      >
        <AdminIcon name="refresh" size={14} class={policyLoading || codesLoading ? 'adm-spin' : ''} />
        <span>刷新</span>
      </button>
    </div>
  </header>

  <!-- 顶部注册策略与特权名额栏 -->
  <section class="adm-section" aria-labelledby="adm-policy-heading">
    <div class="adm-section-head">
      <div class="adm-section-title-group">
        <h2 id="adm-policy-heading" class="adm-section-title">注册模式与特权名额</h2>
        {#if policy?.updatedAt}
          <span class="adm-muted">
            更新于 {formatDateTime(policy.updatedAt)}{policy.updatedBy ? ` · ${policy.updatedBy}` : ''}
          </span>
        {/if}
      </div>
    </div>

    {#if policyError}
      <div class="adm-banner is-error" role="alert">
        <AdminIcon name="alert" size={16} />
        <div>{policyError}</div>
      </div>
    {:else if policy}
      {#if isSuperAdmin}
        <form class="adm-policy-bar" onsubmit={(e) => void handleSavePolicy(e)}>
          <div class="adm-field">
            <span class="adm-field-label">新用户注册模式</span>
            <div class="adm-seg" role="group" aria-label="注册模式">
              {#each (['open', 'invite_only', 'closed'] as const) as mode (mode)}
                <button
                  type="button"
                  class="adm-seg-btn"
                  class:is-active={draftMode === mode}
                  aria-pressed={draftMode === mode}
                  onclick={() => (draftMode = mode)}
                >
                  {REG_MODE_LABELS[mode]}
                </button>
              {/each}
            </div>
          </div>

          <label class="adm-field">
            <span class="adm-field-label">
              全局特权用户人数上限（当前已绑定 {policy.privilegeUsersCount} 人）
            </span>
            <div class="adm-inline-gap">
              <input
                type="number"
                class="adm-input adm-input-num"
                min="0"
                max="500"
                step="1"
                required
                bind:value={draftMaxUsers}
                disabled={savingPolicy}
              />
              <span class="adm-muted">人（0–500）</span>
            </div>
          </label>

          <label class="adm-field">
            <span class="adm-field-label">访问门禁（关闭后人人可看，开启后仅限已注册用户登录访问）</span>
            <span class="adm-inline-gap">
              <input type="checkbox" bind:checked={draftRequireLogin} disabled={savingPolicy} />
              <span>仅限已注册用户访问</span>
            </span>
          </label>

          <label class="adm-field" style="grid-column: 1 / -1;">
            <span class="adm-field-label">登录墙 / 暂停注册公告文案（可包含云资源征集说明）</span>
            <textarea
              class="adm-input"
              rows="2"
              maxlength="400"
              bind:value={draftAccessNotice}
              disabled={savingPolicy}
            ></textarea>
          </label>

          <div class="adm-policy-submit">
            <button
              type="submit"
              class="adm-btn adm-btn-primary"
              disabled={!policyDirty || savingPolicy}
            >
              <AdminIcon name="check" size={14} />
              <span>{savingPolicy ? '保存中…' : policyDirty ? '保存策略' : '已同步'}</span>
            </button>
          </div>
        </form>
      {:else}
        <div class="adm-policy-readonly" aria-label="当前注册与特权策略">
          <span
            class="adm-pill"
            class:is-ok={policy.registrationMode === 'open'}
            class:is-primary={policy.registrationMode === 'invite_only'}
            class:is-warn={policy.registrationMode === 'closed'}
          >
            注册模式：{REG_MODE_LABELS[policy.registrationMode]}
          </span>
          <span class="adm-pill">
            特权名额：{policy.privilegeUsersCount} / {policy.privilegeMaxUsers} 人
          </span>
          <span class="adm-muted">仅超级管理员可修改全局策略</span>
        </div>
      {/if}
    {:else if policyLoading}
      <p class="adm-muted">正在加载策略配置…</p>
    {/if}
  </section>

  <!-- 统一访问码（邀请码 / 特权码）管理 -->
  <section class="adm-section" aria-labelledby="adm-codes-list-heading">
    <div class="adm-section-head">
      <div class="adm-section-title-group">
        <h2 id="adm-codes-list-heading" class="adm-section-title">
          访问码列表
          <span class="adm-pill">{codes.length} 条</span>
        </h2>
      </div>
      <div class="adm-head-actions">
        <button type="button" class="adm-btn adm-btn-sm" onclick={() => void openAllRedemptionsModal()}>
          <AdminIcon name="history" size={14} />
          <span>兑换记录</span>
        </button>
        {#if canInvite || canGrantPrivilege}
          <button type="button" class="adm-btn adm-btn-primary adm-btn-sm" onclick={() => openCreateDialog()}>
            <AdminIcon name="plus" size={14} />
            <span>生成访问码</span>
          </button>
        {/if}
      </div>
    </div>

    <div class="adm-toolbar">
      {#if canInvite && canGrantPrivilege}
        <div class="adm-seg" role="group" aria-label="按类型筛选">
          <button
            type="button"
            class="adm-seg-btn"
            class:is-active={kindFilter === 'all'}
            onclick={() => (kindFilter = 'all')}
          >
            全部
          </button>
          <button
            type="button"
            class="adm-seg-btn"
            class:is-active={kindFilter === 'invite'}
            onclick={() => (kindFilter = 'invite')}
          >
            邀请码
          </button>
          <button
            type="button"
            class="adm-seg-btn"
            class:is-active={kindFilter === 'privilege'}
            onclick={() => (kindFilter = 'privilege')}
          >
            特权码
          </button>
        </div>
      {:else}
        <span class="adm-pill">
          当前范围：{canInvite ? '仅邀请码' : '仅特权码'}
        </span>
      {/if}

      <div class="adm-seg" role="group" aria-label="按状态筛选">
        {#each (['all', 'active', 'exhausted', 'expired', 'revoked'] as const) as st (st)}
          <button
            type="button"
            class="adm-seg-btn"
            class:is-active={statusFilter === st}
            onclick={() => (statusFilter = st)}
          >
            {st === 'all' ? '全部状态' : CODE_STATUS_LABELS[st]}
          </button>
        {/each}
      </div>
    </div>

    {#if codesError}
      <div class="adm-banner is-error" role="alert">
        <AdminIcon name="alert" size={16} />
        <div>{codesError}</div>
      </div>
    {:else if codes.length === 0}
      <p class="adm-empty">{codesLoading ? '正在加载访问码…' : '暂无符合条件的访问码'}</p>
    {:else}
      <div class="adm-table-wrap">
        <table class="adm-table">
          <thead>
            <tr>
              <th>编码 ID</th>
              <th>类型</th>
              <th class="is-num">用量</th>
              <th>状态</th>
              <th>创建人 / 时间</th>
              <th>有效期至</th>
              <th>备注</th>
              <th class="is-end">操作</th>
            </tr>
          </thead>
          <tbody>
            {#each codes as code (code.id)}
              <tr class:is-row-muted={code.status === 'revoked' || code.status === 'expired'}>
                <td><span class="adm-mono">{formatCodeId(code)}</span></td>
                <td>
                  <span
                    class="adm-pill"
                    class:is-primary={code.kind === 'invite'}
                    class:is-amber={code.kind === 'privilege'}
                  >
                    {CODE_KIND_LABELS[code.kind]}
                  </span>
                </td>
                <td class="is-num adm-num">{code.useCount} / {code.maxUses}</td>
                <td>
                  <span
                    class="adm-pill"
                    class:is-ok={code.status === 'active'}
                    class:is-amber={code.status === 'expired'}
                    class:is-warn={code.status === 'revoked'}
                  >
                    {CODE_STATUS_LABELS[code.status]}
                  </span>
                </td>
                <td>
                  <div class="adm-cell-main">{code.createdBy}</div>
                  <div class="adm-cell-sub">{formatDateTime(code.createdAt)}</div>
                </td>
                <td>{code.expiresAt ? formatDateTime(code.expiresAt) : '长期有效'}</td>
                <td><span class="adm-muted">{code.note || '—'}</span></td>
                <td class="is-end">
                  <div class="adm-row-actions">
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      onclick={() => void openCodeRedemptionsModal(code)}
                    >
                      兑换记录
                    </button>
                    {#if code.status !== 'revoked'}
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs adm-btn-danger"
                        onclick={() => openRevokeDialog(code)}
                      >
                        吊销
                      </button>
                    {/if}
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>

  <!-- 已绑定特权用户列表（仅 privilege:grant 可见） -->
  {#if canGrantPrivilege}
    <section class="adm-section" aria-labelledby="adm-priv-users-heading">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 id="adm-priv-users-heading" class="adm-section-title">
            备用通道特权用户
            <span class="adm-pill is-amber">{privilegeUsers.length} / {privilegeMaxUsers}</span>
          </h2>
          <span class="adm-muted">仅开通 D1 额度耗尽时的备用同步/登录，不含管理或隐藏题库权限</span>
        </div>
      </div>

      {#if privilegeError}
        <div class="adm-banner is-error" role="alert">
          <AdminIcon name="alert" size={16} />
          <div>{privilegeError}</div>
        </div>
      {:else if privilegeUsers.length === 0}
        <p class="adm-empty">{privilegeLoading ? '正在加载特权用户…' : '当前暂无已绑定的特权用户'}</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>账号 / 昵称</th>
                <th>角色</th>
                <th>授权时间</th>
                <th>来源特权码</th>
                <th class="is-end">操作</th>
              </tr>
            </thead>
            <tbody>
              {#each privilegeUsers as u (u.id)}
                <tr>
                  <td>
                    <div class="adm-cell-main adm-mono">{u.username}</div>
                    {#if u.displayName && u.displayName !== u.username}
                      <div class="adm-cell-sub">{u.displayName}</div>
                    {/if}
                  </td>
                  <td>
                    <span class="adm-pill" class:is-primary={u.role === 'admin'}>
                      {u.role === 'admin' ? '子管理员' : '普通用户'}
                    </span>
                  </td>
                  <td>{formatDateTime(u.fallbackGrantedAt)}</td>
                  <td>
                    {#if u.fallbackCodeId}
                      <span class="adm-mono">PRV-{u.fallbackCodeId}</span>
                    {:else}
                      <span class="adm-muted">管理员授予</span>
                    {/if}
                  </td>
                  <td class="is-end">
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs adm-btn-danger"
                      onclick={() => (revokeUserTarget = u)}
                    >
                      撤销备用特权
                    </button>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {/if}
</section>

<!-- 生成访问码 / 一次性明文展示弹窗 -->
<dialog
  bind:this={createDialogEl}
  class="eh-dialog adm-dialog"
  closedby={creating || Boolean(createdPlaintext) ? 'none' : 'any'}
  aria-labelledby="admCreateCodeTitle"
  oncancel={(e) => {
    if (creating || createdPlaintext) e.preventDefault();
  }}
  onclose={() => {
    createOpen = false;
    createdPlaintext = '';
    createdCode = null;
    createError = null;
    plaintextCopied = false;
  }}
>
  <form class="eh-dialog-inner" onsubmit={(e) => void handleCreateSubmit(e)} autocomplete="off">
    <div class="eh-modal-head">
      <h2 id="admCreateCodeTitle" class="eh-modal-title">
        {createdPlaintext
          ? `${createdCode ? CODE_KIND_LABELS[createdCode.kind] : '访问码'}已生成`
          : '生成访问码'}
      </h2>
      {#if !createdPlaintext && !creating}
        <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeCreateDialog}>
          <AdminIcon name="x" size={16} />
        </button>
      {/if}
    </div>

    {#if createdPlaintext}
      <div class="adm-banner is-warn" role="alert">
        <AdminIcon name="alert" size={16} />
        <div>明文仅此一次展示，关闭后不可再次查看，请立即复制并通过可靠渠道发给使用者。</div>
      </div>

      <div class="adm-reset-code adm-code-plaintext" aria-live="polite">
        <code class="adm-mono">{createdPlaintext}</code>
      </div>

      {#if createdCode}
        <p class="adm-muted">
          类型：{CODE_KIND_LABELS[createdCode.kind]} · 可用 {createdCode.maxUses} 次 ·
          {createdCode.expiresAt ? `有效期至 ${formatDateTime(createdCode.expiresAt)}` : '长期有效'}
        </p>
      {/if}
    {:else}
      <div class="adm-editor-form">
        <div class="adm-field">
          <span class="adm-field-label">访问码类型</span>
          <div class="adm-seg" role="group" aria-label="选择访问码类型">
            {#if canInvite}
              <button
                type="button"
                class="adm-seg-btn"
                class:is-active={createKind === 'invite'}
                onclick={() => {
                  createKind = 'invite';
                  createError = null;
                }}
              >
                注册邀请码
              </button>
            {/if}
            {#if canGrantPrivilege}
              <button
                type="button"
                class="adm-seg-btn"
                class:is-active={createKind === 'privilege'}
                onclick={() => {
                  createKind = 'privilege';
                  createMaxUses = 1;
                  createError = null;
                }}
              >
                备用通道特权码
              </button>
            {/if}
          </div>
        </div>

        {#if createKind === 'privilege'}
          <div class="adm-banner is-warn" role="note">
            <AdminIcon name="shield" size={16} />
            <div>一次性特权码，绑定后仅开通备用同步/登录，不授予管理或隐藏题库权限。</div>
          </div>
          <label class="adm-field">
            <span class="adm-field-label">可用次数（锁定）</span>
            <input type="number" class="adm-input" value="1" readonly disabled />
          </label>
        {:else}
          <label class="adm-field">
            <span class="adm-field-label">可用次数（1–1000，默认 1 次）</span>
            <input
              type="number"
              class="adm-input"
              min="1"
              max="1000"
              step="1"
              required
              bind:value={createMaxUses}
              disabled={creating}
            />
          </label>
        {/if}

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">有效期</span>
            <select class="adm-select" bind:value={createExpiryPreset} disabled={creating}>
              <option value="none">长期有效</option>
              <option value="24h">24 小时</option>
              <option value="72h">3 天（72 小时）</option>
              <option value="7d">7 天</option>
              <option value="30d">30 天</option>
              <option value="custom">自定义小时数</option>
            </select>
          </label>

          {#if createExpiryPreset === 'custom'}
            <label class="adm-field">
              <span class="adm-field-label">小时数（1–8760）</span>
              <input
                type="number"
                class="adm-input"
                min="1"
                max="8760"
                step="1"
                required
                bind:value={createCustomHours}
                disabled={creating}
              />
            </label>
          {/if}
        </div>

        <label class="adm-field">
          <span class="adm-field-label">备注（选填，最多 80 字）</span>
          <input
            type="text"
            class="adm-input"
            maxlength="80"
            placeholder="例如：2026 期末复习班 / 某某备用同步"
            bind:value={createNote}
            disabled={creating}
          />
        </label>

        {#if createError}
          <div class="adm-banner is-error" role="alert">
            <AdminIcon name="alert" size={16} />
            <div>{createError}</div>
          </div>
        {/if}
      </div>
    {/if}

    <div class="eh-modal-foot">
      {#if createdPlaintext}
        <button type="button" class="adm-btn" onclick={closeCreateDialog}>
          我已保存，关闭
        </button>
        <button type="button" class="adm-btn adm-btn-primary" onclick={() => void handleCopyPlaintext()}>
          <AdminIcon name="copy" size={14} />
          <span>{plaintextCopied ? '已复制' : '复制访问码'}</span>
        </button>
      {:else}
        <button type="button" class="adm-btn" disabled={creating} onclick={closeCreateDialog}>
          取消
        </button>
        <button type="submit" class="adm-btn adm-btn-primary" disabled={creating}>
          {creating ? '生成中…' : '立即生成'}
        </button>
      {/if}
    </div>
  </form>
</dialog>

<!-- 吊销访问码确认弹窗 -->
<dialog
  bind:this={revokeDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="admRevokeCodeTitle"
  onclose={() => {
    if (revokeTarget) {
      revokeTarget = null;
      revokeBoundUser = false;
    }
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="admRevokeCodeTitle" class="eh-modal-title">确认吊销访问码</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeRevokeDialog}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    {#if revokeTarget}
      <p class="adm-dialog-lead">
        确定吊销 {CODE_KIND_LABELS[revokeTarget.kind]} <code class="adm-mono">{formatCodeId(revokeTarget)}</code> 吗？吊销后将无法继续使用，此操作不可撤销。
      </p>

      {#if revokeTarget.kind === 'privilege' && revokeTarget.useCount > 0}
        <label class="adm-perm-item">
          <input type="checkbox" bind:checked={revokeBoundUser} disabled={revoking} />
          <span>
            <strong>同时撤销已绑定用户的备用特权</strong>
            <span class="adm-cell-sub">勾选后会同步撤销该特权码已绑定账号的备用通道资格与备用会话</span>
          </span>
        </label>
      {/if}
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" disabled={revoking} onclick={closeRevokeDialog}>
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        disabled={revoking || !revokeTarget}
        onclick={() => void confirmRevokeCode()}
      >
        {revoking ? '吊销中…' : '确认吊销'}
      </button>
    </div>
  </div>
</dialog>

<!-- 撤销特权用户确认弹窗 -->
<dialog
  bind:this={revokeUserDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="admRevokePrivUserTitle"
  onclose={() => {
    if (revokeUserTarget) revokeUserTarget = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="admRevokePrivUserTitle" class="eh-modal-title">撤销备用通道特权</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeRevokeUserDialog}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    {#if revokeUserTarget}
      <p class="adm-dialog-lead">
        确定撤销用户 <code class="adm-mono">{revokeUserTarget.username}</code> 的备用通道特权吗？撤销后将立即清理其备用登录镜像与备用会话，恢复为普通同步通道。
      </p>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" disabled={revokingUser} onclick={closeRevokeUserDialog}>
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        disabled={revokingUser || !revokeUserTarget}
        onclick={() => void confirmRevokePrivilegeUser()}
      >
        {revokingUser ? '处理中…' : '确认撤销'}
      </button>
    </div>
  </div>
</dialog>

<!-- 兑换审计记录弹窗 -->
<dialog
  bind:this={redemptionsDialogEl}
  class="eh-dialog eh-dialog-wide adm-dialog"
  closedby="any"
  aria-labelledby="admRedemptionsTitle"
  onclose={() => {
    if (redemptionsOpen) redemptionsOpen = false;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="admRedemptionsTitle" class="eh-modal-title">{redemptionsTitle}</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeRedemptionsModal}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    {#if redemptionsLoading}
      <p class="adm-empty">正在读取兑换记录…</p>
    {:else if redemptionsError}
      <div class="adm-banner is-error" role="alert">
        <AdminIcon name="alert" size={16} />
        <div>{redemptionsError}</div>
      </div>
    {:else if redemptions.length === 0}
      <p class="adm-empty">暂无兑换记录</p>
    {:else}
      <div class="adm-table-wrap">
        <table class="adm-table">
          <thead>
            <tr>
              <th>编码 ID</th>
              <th>类型</th>
              <th>兑换账号</th>
              <th>兑换时间</th>
            </tr>
          </thead>
          <tbody>
            {#each redemptions as rec (rec.id)}
              <tr>
                <td><span class="adm-mono">{codePrefix(rec.kind)}-{rec.codeId}</span></td>
                <td>
                  <span
                    class="adm-pill"
                    class:is-primary={rec.kind === 'invite'}
                    class:is-amber={rec.kind === 'privilege'}
                  >
                    {CODE_KIND_LABELS[rec.kind]}
                  </span>
                </td>
                <td>
                  <span class="adm-mono">{rec.username}</span>
                  <span class="adm-cell-sub"> #{rec.userId}</span>
                </td>
                <td>{formatDateTime(rec.redeemedAt)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" onclick={closeRedemptionsModal}>关闭</button>
    </div>
  </div>
</dialog>
