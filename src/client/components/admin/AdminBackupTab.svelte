<script lang="ts">
  import { onMount } from 'svelte';
  import {
    BACKUP_PROVIDER_LIMIT, type AdminBackupStatus, type BackupProvider,
    type BackupProviderResult, type BackupReplayResult,
  } from '../../../shared/types';
  import { fetchAdminBackup, replayAdminBackup, saveAdminBackupConfig, testAdminBackup } from '../../lib/admin-api';
  import { showToast } from '../../lib/modern-ui';
  import AppleSwitch from '../AppleSwitch.svelte';
  import AdminIcon from './AdminIcon.svelte';

  let data = $state<AdminBackupStatus | null>(null);
  let providers = $derived(data?.config.providers ?? []);
  let hasKV = $derived(providers.some(p => p.type === 'kv'));
  let busy = $state('');
  let error = $state('');
  let probe = $state<BackupProviderResult | null>(null);
  let replay = $state<BackupReplayResult | null>(null);
  let type = $state<BackupProvider['type']>('http');
  let name = $state('');
  let url = $state('');
  let secretEnv = $state('');
  let mounted = false;

  onMount(() => {
    mounted = true;
    void refresh();
    return () => { mounted = false; };
  });

  async function run(action: string, task: () => Promise<void>) {
    if (busy) return;
    busy = action;
    error = '';
    try {
      await task();
    } catch (err) {
      error = err instanceof Error ? err.message : '操作失败，请稍后重试';
    } finally {
      busy = '';
    }
  }

  function refresh() {
    return run('load', async () => {
      data = await fetchAdminBackup();
      if (hasKV) type = 'http';
    });
  }

  function save(next: BackupProvider[], added = false) {
    return run('save', async () => {
      if (!data) return;
      const previous = data.config;
      data.config = { providers: next };
      try {
        data.config = await saveAdminBackupConfig(data.config);
      } catch (err) {
        data.config = previous;
        throw err;
      }
      probe = null;
      if (added) {
        name = url = secretEnv = '';
        type = 'http';
      }
      showToast('已保存备份配置');
    });
  }

  function add(e: SubmitEvent) {
    e.preventDefault();
    const common = { name: name.trim(), enabled: true };
    const provider: BackupProvider = type === 'kv' ? { type, ...common }
      : { type, ...common, url: url.trim(), secretEnv: secretEnv.trim() };
    if (providers.some(p => p.name === provider.name)) {
      error = '备份名称不能重复';
      return;
    }
    void save([...providers, provider], true);
  }

  function test(name: string) {
    return run('test-' + name, async () => {
      probe = null;
      probe = await testAdminBackup(name);
    });
  }

  function restore() {
    return run('replay', async () => {
      let cursor: string | null = null;
      replay = { at: Date.now(), succeeded: 0, failed: 0, obsolete: 0 };
      // 本次合计留在页面上，KV 元数据只记最近一批。离开页签后不再请求下一批。
      do {
        const batch = await replayAdminBackup(cursor);
        replay.succeeded += batch.succeeded;
        replay.failed += batch.failed;
        replay.obsolete += batch.obsolete;
        cursor = batch.cursor;
      } while (cursor && mounted);
      if (mounted) data = await fetchAdminBackup();
    });
  }

  function time(at: number) {
    return new Date(at).toLocaleString('zh-CN', { hour12: false });
  }

  function resultText(result: BackupProviderResult) {
    const status = result.status ? ` · HTTP ${result.status}` : '';
    return (result.ok ? '成功' : result.error || '失败') + status;
  }

  function summary(result: BackupReplayResult) {
    return `成功 ${result.succeeded} 条，失败保留 ${result.failed} 条，清理已作废 ${result.obsolete} 条`;
  }
</script>

<section class="adm-page" aria-labelledby="adm-backup-title">
  <header class="adm-page-head">
    <h1 id="adm-backup-title" class="adm-page-title">备份/暂存</h1>
    <button type="button" class="adm-btn" disabled={!!busy} onclick={refresh}>
      <AdminIcon name="refresh" size={14} class={busy === 'load' ? 'adm-spin' : ''} />
      {busy === 'load' ? '刷新中…' : '刷新'}
    </button>
  </header>
  {#if error}
    <div class="adm-banner is-error" role="alert"><AdminIcon name="alert" size={16} />{error}</div>
  {/if}

  {#if data}
    {#if data.kvBound}
      <section class="adm-section">
        <div class="adm-section-head">
          <div>
            <h2 class="adm-section-title">KV 待搬回 <span class="adm-num">{data.pendingCount} 条</span></h2>
            {#if data.oldestAt}<p class="adm-muted">最早暂存于 {time(data.oldestAt)}</p>{/if}
          </div>
          <button type="button" class="adm-btn adm-btn-primary" disabled={!!busy || !data.pendingCount} onclick={restore}>
            <AdminIcon name="rotate-ccw" size={15} />{busy === 'replay' ? '搬回中…' : '手动搬回 D1'}
          </button>
        </div>
        <p class="adm-muted">D1 恢复后可搬回 KV 副本。停用或删除备份方式会保留已有记录。HTTP 仅单向备份。</p>
        <div class="adm-feature-meta adm-backup-status" aria-live="polite">
          {#if replay}
            <span class="adm-feature-label" class:adm-txt-danger={replay.failed > 0}>本次搬回　{summary(replay)}</span>
          {/if}
          <span class="adm-feature-desc">最近暂存　{#if data.lastStash}{time(data.lastStash.at)}
            {#each data.lastStash.results as result}
              <span class:adm-txt-danger={!result.ok}> · {result.name} {resultText(result)}</span>
            {/each}
          {:else}暂无记录{/if}</span>
          <span class="adm-feature-desc">最近一批搬回　{data.lastReplay ? time(data.lastReplay.at) + ' · ' + summary(data.lastReplay) : '暂无记录'}</span>
        </div>
      </section>
    {:else}
      <div class="adm-banner is-warn" role="status"><AdminIcon name="alert" size={16} />未绑定 OPS_KV，仅启用本地队列。绑定后可配置云端备份。</div>
    {/if}

    <section class="adm-section">
      <h2 class="adm-section-title">备份方式</h2>
      <div class="adm-feature-list adm-backup-list">
        <div class="adm-feature-row">
          <div class="adm-feature-meta">
            <span class="adm-feature-label">本地队列 <span class="adm-pill">始终开启</span></span>
            <span class="adm-feature-desc">待传记录保存在当前浏览器。同步失败后自动重试，重开页面登录原账号后继续补传。</span>
          </div>
        </div>
        {#each providers as provider (provider.name)}
          <div class="adm-feature-row">
            <div class="adm-feature-meta">
              <span class="adm-feature-label">{provider.name} <span class="adm-pill">{provider.type === 'kv' ? 'KV' : 'HTTP'}</span></span>
              {#if provider.type === 'kv'}
                <span class="adm-feature-desc">OPS_KV · 支持手动搬回</span>
              {:else}
                <span class="adm-feature-desc">{provider.url}</span>
                <span class="adm-feature-updated">单向备份 · 密钥变量 {provider.secretEnv}</span>
              {/if}
              {#if probe?.name === provider.name}
                <span role="status" class="adm-feature-desc" class:adm-txt-danger={!probe.ok} class:adm-txt-ok={probe.ok}>测试{resultText(probe)}</span>
              {/if}
            </div>
            <div class="adm-head-actions">
              <AppleSwitch checked={provider.enabled} disabled={!!busy} ariaLabel={'启用' + provider.name}
                onChange={enabled => void save(providers.map(p => p.name === provider.name ? { ...p, enabled } : p))} />
              <button type="button" class="adm-btn adm-btn-sm" disabled={!!busy} aria-label={'测试' + provider.name} onclick={() => test(provider.name)}>
                {busy === 'test-' + provider.name ? '测试中…' : '测试'}
              </button>
              <button type="button" class="adm-btn adm-btn-sm adm-btn-danger" disabled={!!busy} aria-label={'删除' + provider.name}
                onclick={() => save(providers.filter(p => p.name !== provider.name))}>删除</button>
            </div>
          </div>
        {/each}
      </div>
    </section>

    {#if data.kvBound}
      <form class="adm-section" onsubmit={add}>
        <h2 class="adm-section-title">添加云端备份 <span class="adm-pill">{providers.length} / {BACKUP_PROVIDER_LIMIT}</span></h2>
        {#if providers.length < BACKUP_PROVIDER_LIMIT}
          <div class="adm-form-2">
            <label class="adm-field">
              <span class="adm-field-label">类型</span>
              <select class="adm-select" aria-label="类型" bind:value={type} disabled={!!busy}>
                <option value="http">HTTP 接收端</option>
                <option value="kv" disabled={hasKV}>Cloudflare KV{hasKV ? '（已添加）' : ''}</option>
              </select>
            </label>
            <label class="adm-field">
              <span class="adm-field-label">名称</span>
              <input class="adm-input" required maxlength="40" bind:value={name} disabled={!!busy} />
            </label>
            {#if type === 'http'}
              <label class="adm-field">
                <span class="adm-field-label">HTTPS 接收地址</span>
                <input class="adm-input" required maxlength="2048" placeholder="https://example.org/backup" bind:value={url} disabled={!!busy} />
              </label>
              <label class="adm-field">
                <span class="adm-field-label">密钥变量名（secretEnv）</span>
                <input class="adm-input" required maxlength="127" placeholder="BACKUP_ALTARE_TOKEN" bind:value={secretEnv} disabled={!!busy} />
              </label>
            {/if}
          </div>
          {#if type === 'http'}
            <p class="adm-muted">添加后，写入失败的答题记录和设置会发送至该地址。请使用可信端点，只填 BACKUP_ 开头的变量名，勿填密钥值。</p>
          {/if}
          <div class="adm-head-actions">
            <button class="adm-btn adm-btn-primary" type="submit" disabled={!!busy}>
              <AdminIcon name="plus" size={14} />添加并启用
            </button>
          </div>
        {:else}
          <p class="adm-muted">已达到云端备份数量上限。</p>
        {/if}
      </form>
    {/if}
  {:else if busy}
    <p class="adm-empty">加载中…</p>
  {/if}
</section>
