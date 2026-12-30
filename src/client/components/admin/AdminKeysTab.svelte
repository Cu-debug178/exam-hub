<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { isSecretScopeId, type LimitedKeyView, type SubjectKeyOverview } from '../../../shared/types';
  import { randomKeyPart } from '../../../shared/key-format';
  import {
    clearAdminSubjectKey, createLimitedKey, fetchAdminKeys, retireLegacyActivations,
    revokeAllActivations, revokeLimitedKey, setAdminSubjectKey,
  } from '../../lib/admin-api';
  import { closeDialog, openDialog, showToast } from '../../lib/modern-ui';
  import { formatDateTime } from './admin-utils';

  let { target = $bindable(), onMutated }: { target: string; onMutated: () => Promise<void> } = $props();
  const states = { active: '可用', exhausted: '已用完', expired: '已过期', revoked: '已作废' };
  const titles = {
    fixed: '设置固定密钥', limited: '生成限次密钥', clear: '取消密钥保护',
    revoke: '撤销全部激活', retire: '停用旧版共享凭证', single: '作废这把密钥',
  };
  type Action = keyof typeof titles;
  let subjects = $state<SubjectKeyOverview[]>([]);
  let current = $derived(subjects.find((s) => s.subjectId === target));
  let loading = $state(true);
  let loadError = $state('');
  let dialog: HTMLDialogElement;
  let action = $state<Action>('fixed');
  let pending = $state(false);
  let error = $state('');
  let value = $state('');
  let keep = $state<boolean | 'selected'>(true);
  let retained = $state<number[]>([]);
  let query = $state('');
  let deviceRows = $derived.by(() => {
    if (!current) return [];
    const labels = new Map(current.limitedKeys.map((k) => [k.id, k.label]));
    return current.activations.map((a) => {
      const source = a.limitedKeyId ? ('OTK-' + a.limitedKeyId + ' ' + (labels.get(a.limitedKeyId) ?? '')).trim()
        : a.origin === 'key' ? '固定密钥' : '旧版升级';
      return { id: a.id, text: '#' + a.id + ' · ' + source + ' · ' + formatDateTime(a.createdAt) };
    }).filter((row) => row.text.toLowerCase().includes(query.trim().toLowerCase()));
  });
  let uses = $state(1);
  let days = $state(0);
  let label = $state('');
  let selected = $state<LimitedKeyView>();
  let result = $state('');
  let copied = $state(false);
  let destructive = $derived(action !== 'limited' && (action !== 'fixed' || keep !== true));

  // 代次守卫：操作后刷新与手动刷新竞态时，慢的旧响应不得覆盖新密钥状态/选中科目（hunt22 未修 1）。
  let refreshSeq = 0;
  async function refresh() {
    const seq = ++refreshSeq;
    loading = true;
    loadError = '';
    try {
      const next = (await fetchAdminKeys()).subjects;
      if (seq !== refreshSeq) return;
      subjects = next;
      if (!subjects.some((s) => s.subjectId === target)) target = subjects[0]?.subjectId ?? '';
    } catch (err) {
      if (seq === refreshSeq) loadError = err instanceof Error ? err.message : '加载失败，请刷新';
    } finally {
      if (seq === refreshSeq) loading = false;
    }
  }

  onMount(() => { void refresh(); });

  async function begin(mode: Action, item?: LimitedKeyView, count = 1) {
    if (loading || pending) return;
    action = mode;
    selected = item;
    value = result = error = label = '';
    copied = false;
    keep = true;
    retained = [];
    query = '';
    uses = count;
    days = 0;
    await tick();
    openDialog(dialog);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(result || value.trim());
      copied = true;
      error = '';
    } catch {
      error = '请选中密钥手动复制';
    }
  }

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (pending || !current || result) return;
    const id = current.subjectId;
    pending = true;
    error = '';
    try {
      switch (action) {
        case 'fixed':
          if (keep === 'selected' && !retained.length) return;
          await setAdminSubjectKey(id, value.trim(), keep === 'selected' ? retained : keep, current.keyUpdatedAt);
          break;
        case 'limited': result = (await createLimitedKey(id, uses, days || undefined, label.trim())).plaintext; break;
        case 'single': if (selected) await revokeLimitedKey(id, selected.id); break;
        case 'revoke': await revokeAllActivations(id); break;
        case 'retire': await retireLegacyActivations(id); break;
        case 'clear': await clearAdminSubjectKey(id); break;
      }
      if (!result) {
        await closeDialog(dialog);
        showToast('科目密钥已更新');
      }
      // 刷新失败不应将一次性明文丢掉，或提示用户重复提交已经生效的操作。
      void refresh();
      void onMutated();
    } catch (err) {
      error = err instanceof Error ? err.message : '操作失败，请刷新后重试';
    } finally {
      pending = false;
    }
  }
</script>

<div class="adm-page">
  <div class="adm-page-head">
    <div>
      <h2 class="adm-page-title">科目密钥</h2>
      <p class="adm-page-sub">密钥控制站内访问；管理员登录免密钥始终可见全部受保护与单独隐藏内容。公开仓库、静态文件和加速镜像中的题库仍可下载。</p>
    </div>
    <button class="adm-btn adm-btn-sm" onclick={refresh} disabled={loading}>刷新</button>
  </div>
  {#if loadError}
    <p role="alert" class="adm-field-err">{loadError}</p>
  {:else if current}
    {@const currentIsSecret = isSecretScopeId(current.subjectId)}
    <div class="adm-keys-layout">
      <div class="adm-keys-list" role="group" aria-label="选择科目">
        {#each subjects as s (s.subjectId)}
          {@const isSecret = isSecretScopeId(s.subjectId)}
          <button class="adm-btn" class:is-active={s.subjectId === target} aria-pressed={s.subjectId === target}
            onclick={() => target = s.subjectId}>
            <span>{s.name}</span>
            <span class="adm-inline-gap">
              {#if isSecret}
                <span class="adm-pill is-amber">单独隐藏</span>
              {/if}
              <span class="adm-pill" class:is-ok={s.hasKey}>{s.hasKey ? '已保护' : isSecret ? '未设钥' : '公开'}</span>
            </span>
          </button>
        {/each}
      </div>
      <div class="adm-page adm-keys-detail">
        <section class="adm-section">
          <div class="adm-section-head">
            <h3 class="adm-section-title">
              {current.name}
              {#if currentIsSecret}
                <span class="adm-pill is-amber">单独隐藏</span>
              {/if}
              <span class="adm-pill">{current.activationCount} 份独立凭证</span>
            </h3>
            <button class="adm-btn adm-btn-primary" onclick={() => begin('fixed')}>
              {current.hasKey ? '更换固定密钥' : '设置固定密钥'}
            </button>
          </div>
          {#if currentIsSecret}
            <p class="adm-muted">用于解锁该科目下单独隐藏的整库、题型书与题目；管理员免密钥始终可见，普通用户未激活时完全不可见。</p>
          {/if}
          {#if current.hasKey}
            <p class="adm-muted">固定密钥可重复激活 · 更新于 {formatDateTime(current.keyUpdatedAt)}</p>
            {#if current.keyWeak}<p class="adm-muted">旧版密钥尚未按新规则更新，建议更换并保留已激活的设备。</p>{/if}
          {:else}
            <p class="adm-muted">先设置固定密钥，再按需发放一次性或限次密钥。</p>
          {/if}
        </section>
        {#if current.hasKey || current.limitedKeys.length}
          <section class="adm-section">
            <div class="adm-section-head">
              <h3 class="adm-section-title">发放记录</h3>
              {#if current.hasKey}
                <div class="adm-head-actions">
                  <button class="adm-btn adm-btn-sm" onclick={() => begin('limited')}>生成一次性密钥</button>
                  <button class="adm-btn adm-btn-sm" onclick={() => begin('limited', undefined, 5)}>生成限次密钥</button>
                </div>
              {/if}
            </div>
            {#if current.limitedKeys.length}
              <div class="adm-table-wrap">
                <table class="adm-table">
                  <thead><tr><th>编号 / 备注</th><th>已用</th><th>到期时间</th><th>状态</th><th class="is-end">操作</th></tr></thead>
                  <tbody>
                    {#each current.limitedKeys as item (item.id)}
                      <tr>
                        <td><span class="adm-mono">OTK-{item.id}</span><div class="adm-muted">{item.label}</div></td>
                        <td>{item.useCount}/{item.maxUses}</td>
                        <td>{item.expiresAt ? formatDateTime(item.expiresAt) : '不限'}</td>
                        <td><span class="adm-pill" class:is-ok={item.status === 'active'}>{states[item.status]}</span></td>
                        <td class="is-end">
                          {#if item.status !== 'revoked'}
                            <button class="adm-btn adm-btn-xs adm-btn-danger" onclick={() => begin('single', item)}>作废</button>
                          {/if}
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {:else}
              <p class="adm-muted">还没有发放过限次密钥。</p>
            {/if}
          </section>
        {/if}
        {#if current.hasKey}
          <section class="adm-section">
            <h3 class="adm-section-title">已激活的设备</h3>
            <p class="adm-muted">按浏览器保存凭证，不等于用户人数。密钥用完或到期后，已激活的设备仍可使用；作废密钥才会一并撤销。</p>
            <div class="adm-head-actions">
              {#if !current.legacyRetired}
                <button class="adm-btn adm-btn-sm" onclick={() => begin('retire')}>停用旧版共享凭证</button>
              {/if}
              <button class="adm-btn adm-btn-sm adm-btn-danger" onclick={() => begin('revoke')}>撤销全部激活</button>
              <button class="adm-btn adm-btn-sm adm-btn-danger" onclick={() => begin('clear')}>取消密钥保护</button>
            </div>
          </section>
        {/if}
      </div>
    </div>
  {:else}
    <p class="adm-empty">{loading ? '正在加载…' : '暂无科目'}</p>
  {/if}
</div>

<dialog bind:this={dialog} class="eh-dialog adm-dialog" closedby={pending || result ? 'none' : 'closerequest'}
  aria-labelledby="keyDialogTitle" oncancel={(e) => { if (pending || result) e.preventDefault(); }}
  onclose={() => { result = value = ''; }}>
  <form class="eh-dialog-inner" onsubmit={submit} autocomplete="off">
    <div class="eh-modal-head">
      <h2 class="eh-modal-title" id="keyDialogTitle">
        {result ? '密钥已生成' : action === 'fixed' && current?.hasKey ? '更换固定密钥'
          : action === 'limited' && uses === 1 ? '生成一次性密钥' : titles[action]}
      </h2>
      <span class="adm-pill">{current?.name}</span>
    </div>
    {#if result}
      <p class="adm-dialog-lead">明文只显示这一次，请复制后妥善保存。可激活 {uses} 次。</p>
      <input class="adm-input adm-mono" aria-label="新密钥" readonly value={result} onclick={(e) => e.currentTarget.select()} />
    {:else if action === 'fixed'}
      <label class="adm-field">
        <span class="adm-field-label">新固定密钥 · 8–64 位，不能以 OTK 开头</span>
        <input class="adm-input adm-mono" bind:value required minlength="8" maxlength="64" spellcheck="false"
          autocapitalize="off" oninput={() => copied = false} />
      </label>
      <div class="adm-key-row">
        <button class="adm-btn adm-btn-sm" type="button" onclick={() => { value = randomKeyPart(6) + '-' + randomKeyPart(6); copied = false; }}>随机生成</button>
        <button class="adm-btn adm-btn-sm" type="button" disabled={!value.trim()} onclick={copy}>{copied ? '已复制' : '复制'}</button>
        <span class="adm-muted">保存后不能查看明文</span>
      </div>
      {#if current?.hasKey}
        <fieldset class="adm-keys-options">
          <legend class="adm-field-label">更换后，已激活的设备如何处理？</legend>
          <label><input type="radio" bind:group={keep} value={true} /> 保留激活，已发放的限次密钥继续有效</label>
          {#if current.activations.length}
            <label><input type="radio" bind:group={keep} value="selected" /> 只保留选中的凭证</label>
          {/if}
          <label><input type="radio" bind:group={keep} value={false} /> 全部失效，同时作废所有限次密钥</label>
          {#if keep === 'selected'}
            <p class="adm-muted">让使用者在设置里核对编号。未选中、保存前新增和旧版共享凭证会失效，剩余兑换立即到期。</p>
            <input class="adm-input" type="search" bind:value={query} placeholder="搜索凭证编号、来源或备注" aria-label="筛选激活凭证" />
            <div class="adm-activation-picker">
              {#each deviceRows as row (row.id)}
                <label>
                  <input type="checkbox" checked={retained.includes(row.id)}
                    onchange={(e) => retained = e.currentTarget.checked
                      ? [...retained, row.id] : retained.filter((id) => id !== row.id)} />
                  {row.text}
                </label>
              {:else}
                <span class="adm-muted">没有匹配的凭证</span>
              {/each}
            </div>
            <p class="adm-muted" aria-live="polite">已选 {retained.length} / {current.activations.length} 份，未选中的授权将无法恢复。</p>
          {/if}
        </fieldset>
      {/if}
    {:else if action === 'limited'}
      <div class="adm-keys-options">
        <label class="adm-field">激活次数（1 即一次性）<input class="adm-input" type="number" required min="1" max="1000" bind:value={uses} /></label>
        <label class="adm-field">兑换有效期
          <select class="adm-select" bind:value={days}>
            <option value={0}>不限</option><option value={1}>1 天</option><option value={7}>7 天</option><option value={30}>30 天</option><option value={365}>365 天</option>
          </select>
        </label>
        <label class="adm-field">备注（选填）<input class="adm-input" maxlength="40" bind:value={label} /></label>
      </div>
    {:else if action === 'single'}
      <p class="adm-dialog-lead">作废 OTK-{selected?.id} 并撤销通过它激活的所有设备？此操作无法撤回。</p>
    {:else if action === 'clear'}
      {#if current && isSecretScopeId(current.subjectId)}
        <p class="adm-dialog-lead">清除密钥后，所有已发放的密钥和激活凭证都会失效；单独隐藏的内容仍对普通用户隐藏（管理员免密钥可见），直到重新设置密钥或取消隐藏。</p>
      {:else}
        <p class="adm-dialog-lead">取消保护后，科目将不再要求密钥。所有已发放的密钥和激活凭证都会失效。</p>
      {/if}
    {:else if action === 'retire'}
      <p class="adm-dialog-lead">尚未升级为独立凭证的旧设备需要重新激活。已升级的设备不受影响。</p>
    {:else}
      <p class="adm-dialog-lead">所有设备需要重新激活，所有限次密钥也会作废。固定密钥不变，持有者仍可再次激活。</p>
    {/if}
    {#if error}<p class="adm-field-err" role="alert">{error}</p>{/if}
    <div class="eh-modal-foot">
      {#if result}
        <button type="button" class="adm-btn" onclick={() => closeDialog(dialog)}>关闭</button>
        <button type="button" class="adm-btn adm-btn-primary" onclick={copy}>{copied ? '已复制' : '复制密钥'}</button>
      {:else}
        <button type="button" class="adm-btn" disabled={pending} onclick={() => closeDialog(dialog)}>取消</button>
        <button type="submit" class="adm-btn" class:adm-btn-primary={!destructive} class:adm-btn-danger-solid={destructive}
            disabled={pending || (action === 'fixed' && keep === 'selected' && !retained.length)}>
          {pending ? '正在提交…' : action === 'fixed' ? (keep === 'selected' ? '更换并仅保留所选' : keep ? '保存密钥' : '更换并全部失效') : action === 'limited' ? '生成密钥' : '确认' + titles[action]}
        </button>
      {/if}
    </div>
  </form>
</dialog>
