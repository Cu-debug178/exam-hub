<script lang="ts">
  import { onMount } from 'svelte';
  import type {
    ContentEditRecord,
    EditLevel,
    EditPermissionMode,
    EditTrustMode,
    GovernanceConfig,
    SharedBankSummary,
    SiteCopyOverrideRecord,
  } from '../../../shared/types';
  import { showToast } from '../../lib/modern-ui';
  import { requestJson } from '../../lib/request-json';
  import { formatDateTime } from './admin-utils';

  interface Props {
    isSuperAdmin: boolean;
  }

  let { isSuperAdmin }: Props = $props();

  let subTab = $state<'policy' | 'edits' | 'shared' | 'copy'>('edits');
  $effect(() => {
    if (isSuperAdmin && subTab === 'edits' && !edits.length) subTab = 'policy';
  });
  let config = $state<GovernanceConfig | null>(null);
  let sensitiveText = $state('');
  let whitelistText = $state('');
  let saving = $state(false);

  let edits = $state<ContentEditRecord[]>([]);
  let editFilter = $state<string>('pending');
  let sharedBanks = $state<SharedBankSummary[]>([]);
  let sharedFilter = $state<string>('pending');
  let copyItems = $state<SiteCopyOverrideRecord[]>([]);
  let trustUsers = $state<Array<{ id: number; username: string; displayName: string; role: string; trustMode: EditTrustMode }>>([]);

  const MODE_LABELS: Record<EditPermissionMode, string> = {
    off: '关闭',
    review: '需审核',
    direct: '直改',
  };

  async function loadConfig() {
    if (!isSuperAdmin) return;
    const res = await requestJson<{ config: GovernanceConfig }>('/api/admin/governance/config');
    config = res.config;
    sensitiveText = res.config.customSensitiveWords.join('\n');
    whitelistText = res.config.whitelistWords.join('\n');
  }

  async function loadEdits() {
    const q = editFilter === 'all' ? '' : `?status=${editFilter}`;
    const res = await requestJson<{ edits: ContentEditRecord[] }>(`/api/admin/governance/edits${q}`);
    edits = res.edits;
  }

  async function loadShared() {
    const q = sharedFilter === 'all' ? '' : `?status=${sharedFilter}`;
    const res = await requestJson<{ banks: SharedBankSummary[] }>(`/api/admin/governance/shared-banks${q}`);
    sharedBanks = res.banks;
  }

  async function loadCopy() {
    if (!isSuperAdmin) return;
    const res = await requestJson<{ items: SiteCopyOverrideRecord[] }>('/api/admin/governance/site-copy');
    copyItems = res.items;
  }

  async function loadUsers() {
    if (!isSuperAdmin) return;
    const res = await requestJson<{ users: typeof trustUsers }>('/api/admin/governance/users');
    trustUsers = res.users;
  }

  onMount(() => {
    void Promise.all([loadConfig(), loadEdits(), loadShared(), loadCopy(), loadUsers()].map((p) => p.catch(() => {})));
  });

  async function saveConfig() {
    if (!config || saving) return;
    saving = true;
    try {
      const payload: Partial<GovernanceConfig> = {
        ...config,
        customSensitiveWords: sensitiveText.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean),
        whitelistWords: whitelistText.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean),
      };
      const res = await requestJson<{ ok: boolean; config: GovernanceConfig }>('/api/admin/governance/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      config = res.config;
      showToast('共创与审核策略已保存');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存失败');
    } finally {
      saving = false;
    }
  }

  async function updateTrust(userId: number, trustMode: EditTrustMode) {
    try {
      await requestJson(`/api/admin/governance/users/${userId}/trust`, {
        method: 'PUT',
        body: JSON.stringify({ trustMode }),
      });
      trustUsers = trustUsers.map((u) => (u.id === userId ? { ...u, trustMode } : u));
      showToast('用户编辑权限已更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新失败');
    }
  }

  async function actOnEdit(id: number, action: 'approve' | 'reject' | 'revert') {
    try {
      await requestJson(`/api/admin/governance/edits/${id}/${action}`, { method: 'POST', body: '{}' });
      showToast(action === 'approve' ? '已通过并上线' : action === 'reject' ? '已驳回' : '已精准回滚该改动');
      await loadEdits();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    }
  }

  async function actOnShared(id: string, action: 'approve' | 'reject' | 'hide' | 'delete') {
    try {
      if (action === 'delete') {
        if (!confirm('确定永久删除该共享题库？')) return;
        await requestJson(`/api/admin/governance/shared-banks/${id}`, { method: 'DELETE' });
      } else {
        await requestJson(`/api/admin/governance/shared-banks/${id}/${action}`, { method: 'POST', body: '{}' });
      }
      showToast('操作成功');
      await loadShared();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    }
  }

  async function deleteCopy(key: string) {
    try {
      await requestJson(`/api/admin/governance/site-copy/${encodeURIComponent(key)}`, { method: 'DELETE' });
      showToast('已恢复默认文案');
      await loadCopy();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    }
  }

  function setMatrix(role: 'admin' | 'user', level: EditLevel, mode: EditPermissionMode) {
    if (!config) return;
    config = {
      ...config,
      roleMatrix: {
        ...config.roleMatrix,
        [role]: { ...config.roleMatrix[role], [level]: mode },
      },
    };
  }
</script>

<section class="adm-page" aria-labelledby="adm-gov-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-gov-title" class="adm-page-title">共创与策略</h1>
      <p class="adm-page-sub">统一管理共享题库审核模式、Shift+左键 四级权限矩阵、敏感词与全站文案覆写。</p>
    </div>
  </header>

  <div class="adm-seg" role="tablist">
    {#if isSuperAdmin}
      <button type="button" role="tab" class="adm-seg-btn" class:is-active={subTab === 'policy'} onclick={() => (subTab = 'policy')}>策略与权限</button>
    {/if}
    <button type="button" role="tab" class="adm-seg-btn" class:is-active={subTab === 'edits'} onclick={() => { subTab = 'edits'; void loadEdits(); }}>纠错队列与日志</button>
    <button type="button" role="tab" class="adm-seg-btn" class:is-active={subTab === 'shared'} onclick={() => { subTab = 'shared'; void loadShared(); }}>共享题库管理</button>
    {#if isSuperAdmin}
      <button type="button" role="tab" class="adm-seg-btn" class:is-active={subTab === 'copy'} onclick={() => { subTab = 'copy'; void loadCopy(); }}>L3 文案覆写</button>
    {/if}
  </div>

  {#if subTab === 'policy' && config}
    <div class="gov-grid">
      <div class="adm-surface gov-card">
        <h3>审核路由策略</h3>
        <label class="adm-field">
          <span class="adm-field-label">共享题库审核模式</span>
          <select class="adm-input" bind:value={config.sharedReviewMode}>
            <option value="three_way">三级分流（敏感词 + AI 自动/存疑待审）</option>
            <option value="binary_ai">AI 二元判定（无人工队列）</option>
            <option value="manual_only">仅人工审核</option>
            <option value="sensitive_only">仅敏感词筛查（通过即上架）</option>
          </select>
        </label>
        <label class="adm-field">
          <span class="adm-field-label">全民纠错审核模式</span>
          <select class="adm-input" bind:value={config.editReviewMode}>
            <option value="three_way">三级分流（推荐）</option>
            <option value="binary_ai">AI 二元判定</option>
            <option value="manual_only">仅人工审核</option>
          </select>
        </label>
        <div class="gov-row-2">
          <label class="adm-field">
            <span class="adm-field-label">AI 自动通过置信度阈值</span>
            <input type="number" step="0.05" min="0.5" max="0.99" class="adm-input" bind:value={config.aiAutoApproveThreshold} />
          </label>
          <label class="adm-field">
            <span class="adm-field-label">自动 AI 审查最大题数</span>
            <input type="number" min="10" max="1000" class="adm-input" bind:value={config.sharedBankMaxQuestionsForAutoAi} />
          </label>
        </div>
        <div class="gov-row-3">
          <label class="adm-field">
            <span class="adm-field-label">每人共享上限</span>
            <input type="number" min="1" max="100" class="adm-input" bind:value={config.sharedBankMaxPerUser} />
          </label>
          <label class="adm-field">
            <span class="adm-field-label">每日AI转题</span>
            <input type="number" min="0" max="200" class="adm-input" bind:value={config.dailyAiConverts} />
          </label>
          <label class="adm-field">
            <span class="adm-field-label">每日纠错提交</span>
            <input type="number" min="0" max="500" class="adm-input" bind:value={config.dailyInlineEdits} />
          </label>
        </div>
        <div class="gov-checks">
          <label><input type="checkbox" bind:checked={config.allowUserEditSharedBanks} /> 允许他人纠错共享题库</label>
          <label><input type="checkbox" bind:checked={config.allowUserEditPrivateSubjects} /> 允许普通用户提交私有科目修改</label>
        </div>
      </div>

      <div class="adm-surface gov-card">
        <h3>角色 × 数据级别 权限矩阵</h3>
        <table class="gov-table">
          <thead><tr><th>角色</th><th>L1 题目</th><th>L2 目录</th><th>L3 界面文案</th></tr></thead>
          <tbody>
            <tr><td>超级管理员</td><td>直改（锁定）</td><td>直改（锁定）</td><td>直改（锁定）</td></tr>
            {#each (['admin', 'user'] as const) as role (role)}
              <tr>
                <td>{role === 'admin' ? '子管理员' : '普通用户'}</td>
                {#each (['L1', 'L2', 'L3'] as const) as level (level)}
                  <td>
                    <select class="adm-input" value={config.roleMatrix[role][level]} onchange={(e) => setMatrix(role, level, (e.currentTarget as HTMLSelectElement).value as EditPermissionMode)}>
                      {#each (['off', 'review', 'direct'] as const) as m (m)}
                        <option value={m}>{MODE_LABELS[m]}</option>
                      {/each}
                    </select>
                  </td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <div class="adm-surface gov-card">
        <h3>自定义敏感词（每行或逗号分隔）</h3>
        <textarea class="adm-input" rows="5" bind:value={sensitiveText} placeholder="新增禁用词…"></textarea>
      </div>
      <div class="adm-surface gov-card">
        <h3>学术白名单（防误伤毛概/CS术语）</h3>
        <textarea class="adm-input" rows="5" bind:value={whitelistText}></textarea>
      </div>
    </div>
    <button type="button" class="adm-btn adm-btn-primary" disabled={saving} onclick={() => void saveConfig()}>
      {saving ? '保存中…' : '保存全部策略'}
    </button>

    <div class="adm-surface gov-card" style="margin-top: 16px;">
      <h3>单用户信任 / 封禁覆盖</h3>
      <table class="gov-table">
        <thead><tr><th>用户名</th><th>昵称</th><th>角色</th><th>编辑策略</th></tr></thead>
        <tbody>
          {#each trustUsers.slice(0, 60) as u (u.id)}
            <tr>
              <td>{u.username}</td>
              <td>{u.displayName}</td>
              <td>{u.role}</td>
              <td>
                <select class="adm-input" value={u.trustMode} onchange={(e) => void updateTrust(u.id, (e.currentTarget as HTMLSelectElement).value as EditTrustMode)}>
                  <option value="default">跟随角色矩阵</option>
                  <option value="trusted_direct">信任免审直改</option>
                  <option value="banned">暂停编辑权限</option>
                </select>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if subTab === 'edits'}
    <div class="gov-filter-row">
      {#each [['pending', '待复核'], ['applied', '已生效'], ['rejected', '已驳回'], ['reverted', '已回滚'], ['all', '全部']] as [val, label] (val)}
        <button type="button" class="adm-btn" class:adm-btn-primary={editFilter === val} onclick={() => { editFilter = val; void loadEdits(); }}>{label}</button>
      {/each}
    </div>
    <div class="gov-list">
      {#each edits as e (e.id)}
        <div class="adm-surface gov-item">
          <div class="gov-item-head">
            <strong>[{e.level}] {e.targetType} · {e.targetKey} · {e.field}</strong>
            <span class="adm-muted">{e.submitterName} · {formatDateTime(e.createdAt)} · {e.status}</span>
          </div>
          {#if e.moderationReason}<p class="adm-muted">审核：{e.moderationReason}{e.aiConfidence !== null ? `（置信度 ${e.aiConfidence}）` : ''}</p>{/if}
          {#if e.reason}<p class="adm-muted">理由：{e.reason}</p>{/if}
          <div class="gov-diff">
            <pre>原：{e.beforeJson.slice(0, 320)}</pre>
            <pre>改：{e.afterJson.slice(0, 320)}</pre>
          </div>
          <div class="gov-actions">
            {#if e.status === 'pending'}
              <button type="button" class="adm-btn adm-btn-primary" onclick={() => void actOnEdit(e.id, 'approve')}>通过上线</button>
              <button type="button" class="adm-btn" onclick={() => void actOnEdit(e.id, 'reject')}>驳回</button>
            {:else if e.status === 'applied'}
              <button type="button" class="adm-btn" onclick={() => void actOnEdit(e.id, 'revert')}>精准回滚</button>
            {/if}
          </div>
        </div>
      {:else}
        <p class="adm-muted">暂无记录</p>
      {/each}
    </div>
  {:else if subTab === 'shared'}
    <div class="gov-filter-row">
      {#each [['pending', '待审'], ['published', '已上架'], ['hidden', '已下架'], ['rejected', '未通过'], ['all', '全部']] as [val, label] (val)}
        <button type="button" class="adm-btn" class:adm-btn-primary={sharedFilter === val} onclick={() => { sharedFilter = val; void loadShared(); }}>{label}</button>
      {/each}
    </div>
    <div class="gov-list">
      {#each sharedBanks as b (b.id)}
        <div class="adm-surface gov-item">
          <div class="gov-item-head">
            <strong>{b.sharedTitle}</strong>
            <span class="adm-muted">{b.contributorName} · {b.questionCount} 题 · {b.status}</span>
          </div>
          {#if b.reviewNote}<p class="adm-muted">{b.reviewNote}</p>{/if}
          <div class="gov-actions">
            {#if b.status !== 'published'}
              <button type="button" class="adm-btn adm-btn-primary" onclick={() => void actOnShared(b.id, 'approve')}>上架</button>
            {/if}
            {#if b.status === 'published'}
              <button type="button" class="adm-btn" onclick={() => void actOnShared(b.id, 'hide')}>下架</button>
            {/if}
            {#if b.status === 'pending'}
              <button type="button" class="adm-btn" onclick={() => void actOnShared(b.id, 'reject')}>驳回</button>
            {/if}
            {#if isSuperAdmin}
              <button type="button" class="adm-btn" onclick={() => void actOnShared(b.id, 'delete')}>删除</button>
            {/if}
          </div>
        </div>
      {:else}
        <p class="adm-muted">暂无共享题库</p>
      {/each}
    </div>
  {:else if subTab === 'copy'}
    <div class="gov-list">
      {#each copyItems as item (item.copyKey)}
        <div class="adm-surface gov-item">
          <div class="gov-item-head">
            <strong>{item.copyKey}</strong>
            <button type="button" class="adm-btn" onclick={() => void deleteCopy(item.copyKey)}>恢复默认</button>
          </div>
          <p class="adm-muted">默认：{item.defaultText}</p>
          <p>当前：{item.overrideText}</p>
        </div>
      {:else}
        <p class="adm-muted">暂无 L3 文案覆写，前台按住 Shift + 左键点击任意界面文字即可修改。</p>
      {/each}
    </div>
  {/if}
</section>

<style>
  .gov-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; margin-block: 14px; }
  .gov-card { padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .gov-card h3 { margin: 0; font-size: 0.94rem; }
  .gov-row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .gov-row-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
  .gov-checks { display: flex; flex-direction: column; gap: 6px; font-size: 0.84rem; }
  .gov-table { inline-size: 100%; border-collapse: collapse; font-size: 0.84rem; }
  .gov-table th, .gov-table td { padding: 6px; text-align: left; border-block-end: 1px solid var(--border); }
  .gov-filter-row { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 12px; }
  .gov-list { display: flex; flex-direction: column; gap: 10px; }
  .gov-item { padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
  .gov-item-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
  .gov-diff { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .gov-diff pre { margin: 0; padding: 8px; background: var(--surface-2); border-radius: 8px; font-size: 0.76rem; white-space: pre-wrap; max-block-size: 120px; overflow: auto; }
  .gov-actions { display: flex; gap: 8px; }
</style>
