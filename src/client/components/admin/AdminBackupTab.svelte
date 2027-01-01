<script lang="ts">
  import { onMount } from 'svelte';
  import {
    BACKUP_PROVIDER_LIMIT,
    type AdminBackupStatus,
    type AdminForceRefreshStatusResponse,
    type AdminQuotaInspectionResponse,
    type BackupProvider,
    type BackupProviderResult,
    type BackupReplayResult,
    type D1DegradeMode,
    type D1DegradePolicyMode,
    type D1QuotaMetric,
    type D1UsageSource,
    type FullBackupConfig,
    type FullBackupStatus,
    type QuotaAlertLevel,
    type SyncStorageMode,
  } from '../../../shared/types';
  import {
    clearForceRefresh,
    fetchAdminBackup,
    fetchForceRefreshStatus,
    fetchFullBackup,
    fetchQuotaInspection,
    replayAdminBackup,
    saveAdminBackupConfig,
    setAdminDegradeMode,
    setAdminStorageMode,
    startFullBackup,
    testAdminBackup,
    triggerForceRefresh,
    triggerManualDrain,
  } from '../../lib/admin-api';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import AppleSwitch from '../AppleSwitch.svelte';
  import AdminIcon from './AdminIcon.svelte';

  interface Props {
    isSuperAdmin?: boolean;
    canOpsRefresh?: boolean;
  }

  let { isSuperAdmin = true, canOpsRefresh = true }: Props = $props();

  const FORCE_REFRESH_DONE_KEY = 'eh_force_refresh_done_v1';

  const ALERT_LEVEL_META: Record<QuotaAlertLevel, { label: string; cls: string }> = {
    normal: { label: '正常', cls: 'is-ok' },
    elevated: { label: '关注', cls: 'is-primary' },
    tight: { label: '紧张', cls: 'is-amber' },
    critical: { label: '危急', cls: 'is-warn' },
    exhausted: { label: '已耗尽', cls: 'is-warn' },
  };

  const USAGE_SOURCE_META: Record<D1UsageSource, { label: string; cls: string }> = {
    graphql: { label: 'GraphQL 实测', cls: 'is-ok' },
    kv_external: { label: '外部 KV', cls: 'is-primary' },
    estimated: { label: '本地估算', cls: 'is-amber' },
    none: { label: '暂无遥测', cls: '' },
  };

  const DEGRADE_MODE_META: Record<D1DegradeMode, { label: string; cls: string }> = {
    normal: { label: '正常', cls: 'is-ok' },
    saver: { label: '60% 省流档', cls: 'is-amber' },
    local_only: { label: '90% 本地保命档', cls: 'is-warn' },
  };

  const DEGRADE_OPTIONS: ReadonlyArray<{ mode: D1DegradePolicyMode; label: string }> = [
    { mode: 'auto', label: '自动' },
    { mode: 'normal', label: '强制正常' },
    { mode: 'saver', label: '60% 省流' },
    { mode: 'local_only', label: '90% 本地保命' },
  ];

  // ==================== Section 1: Force Global Refresh ====================
  let refreshStatus = $state<AdminForceRefreshStatusResponse | null>(null);
  let refreshLoading = $state(false);
  let refreshError = $state('');
  let refreshReason = $state('');
  let refreshConfirmOpen = $state(false);
  let refreshConfirmEl = $state<HTMLDialogElement | null>(null);
  let triggeringRefresh = $state(false);
  let clearingRefresh = $state(false);

  // ==================== Section 2: Quota & Staging Inspection ====================
  let quota = $state<AdminQuotaInspectionResponse | null>(null);
  let quotaLoading = $state(false);
  let quotaError = $state('');
  let drainingManual = $state(false);
  let savingDegrade = $state(false);
  let savingStorage = $state(false);

  // ==================== Section 3: Super Admin Backup & Providers ====================
  let data = $state<AdminBackupStatus | null>(null);
  let providers = $derived(data?.config.providers ?? []);
  let hasKV = $derived(providers.some((p) => p.type === 'kv'));
  let busy = $state('');
  let error = $state('');
  let probe = $state<BackupProviderResult | null>(null);
  let replay = $state<BackupReplayResult | null>(null);
  const defaults: FullBackupConfig = { intervalHours: 0, keep: 3, targets: [] };
  let draft = $state<FullBackupConfig>({ ...defaults });
  let full = $state<FullBackupStatus | null>(null);
  let changed = $derived(JSON.stringify(draft) !== JSON.stringify(data?.config.full ?? defaults));
  let poll: ReturnType<typeof setTimeout> | undefined;
  let type = $state<BackupProvider['type']>('http');
  let name = $state('');
  let url = $state('');
  let secretEnv = $state('');
  let mounted = false;

  /** 记录本标签页已下发的全站刷新指令 ID，防止管理员返回前台时自我触发重载。 */
  function markForceRefreshHandled(commandId: string) {
    if (typeof window === 'undefined' || !commandId) return;
    try {
      const raw = window.sessionStorage.getItem(FORCE_REFRESH_DONE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      const list = Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === 'string' && x !== commandId)
        : [];
      list.push(commandId);
      window.sessionStorage.setItem(FORCE_REFRESH_DONE_KEY, JSON.stringify(list.slice(-20)));
    } catch {
      // sessionStorage 不可用时忽略，避免影响后台操作反馈。
    }
  }

  $effect(() => {
    const dlg = refreshConfirmEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (refreshConfirmOpen && !dlg.open) openDialog(dlg);
    else if (!refreshConfirmOpen && dlg.open) void closeDialog(dlg);
  });

  async function loadForceRefresh() {
    if (!canOpsRefresh) return;
    refreshLoading = true;
    refreshError = '';
    try {
      refreshStatus = await fetchForceRefreshStatus();
    } catch (err) {
      refreshError = err instanceof Error ? err.message : '加载全站刷新状态失败';
    } finally {
      refreshLoading = false;
    }
  }

  async function loadQuota(refresh = false) {
    if (!canOpsRefresh) return;
    quotaLoading = true;
    quotaError = '';
    try {
      quota = await fetchQuotaInspection(refresh);
    } catch (err) {
      quotaError = err instanceof Error ? err.message : '加载额度巡检数据失败';
    } finally {
      quotaLoading = false;
    }
  }

  async function handleSetDegrade(mode: D1DegradePolicyMode) {
    if (!isSuperAdmin || savingDegrade) return;
    savingDegrade = true;
    quotaError = '';
    try {
      await setAdminDegradeMode(mode);
      showToast('已更新分级兜底档位');
      await loadQuota();
    } catch (err) {
      quotaError = err instanceof Error ? err.message : '更新分级兜底档位失败';
    } finally {
      savingDegrade = false;
    }
  }

  async function handleSetStorageMode(mode: SyncStorageMode) {
    if (!isSuperAdmin || savingStorage || quota?.d1.storageMode === mode) return;
    savingStorage = true;
    quotaError = '';
    try {
      await setAdminStorageMode(mode);
      showToast(mode === 'legacy' ? '已手动回滚至旧表 question_states' : '已切换至分桶表 user_exam_states');
      await loadQuota();
    } catch (err) {
      quotaError = err instanceof Error ? err.message : '切换存储引擎失败';
    } finally {
      savingStorage = false;
    }
  }

  async function handleConfirmForceRefresh() {
    if (triggeringRefresh) return;
    triggeringRefresh = true;
    refreshError = '';
    try {
      const res = await triggerForceRefresh(refreshReason);
      markForceRefreshHandled(res.command.commandId);
      refreshReason = '';
      refreshConfirmOpen = false;
      if (refreshConfirmEl?.open) void closeDialog(refreshConfirmEl);
      showToast('已下发全员刷新指令（当前浏览器标签页已自动豁免）', 3400);
      await loadForceRefresh();
    } catch (err) {
      refreshError = err instanceof Error ? err.message : '触发全员刷新失败';
      refreshConfirmOpen = false;
      if (refreshConfirmEl?.open) void closeDialog(refreshConfirmEl);
    } finally {
      triggeringRefresh = false;
    }
  }

  async function handleClearForceRefresh() {
    if (clearingRefresh) return;
    clearingRefresh = true;
    refreshError = '';
    try {
      await clearForceRefresh();
      showToast('已取消当前生效的全站刷新指令');
      await loadForceRefresh();
    } catch (err) {
      refreshError = err instanceof Error ? err.message : '取消指令失败';
    } finally {
      clearingRefresh = false;
    }
  }

  async function handleManualDrain() {
    if (!isSuperAdmin || drainingManual) return;
    drainingManual = true;
    quotaError = '';
    try {
      const res = await triggerManualDrain();
      showToast(res.scheduled ? '已触发备用数据与暂存队列搬回任务' : '当前无待搬回任务或正在执行中');
      await loadQuota();
    } catch (err) {
      quotaError = err instanceof Error ? err.message : '触发手动搬回失败';
    } finally {
      drainingManual = false;
    }
  }

  onMount(() => {
    mounted = true;
    void refreshAll();
    return () => {
      mounted = false;
      clearTimeout(poll);
    };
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

  async function refreshBackupOnly() {
    if (!isSuperAdmin) return;
    await run('load', async () => {
      clearTimeout(poll);
      data = await fetchAdminBackup();
      if (hasKV) type = 'http';
      draft = { ...(data.config.full ?? defaults) };
      if (data.kvBound) updateStatus(await fetchFullBackup());
    });
  }

  async function refreshAll() {
    await Promise.all([
      canOpsRefresh ? loadForceRefresh() : Promise.resolve(),
      canOpsRefresh ? loadQuota() : Promise.resolve(),
      isSuperAdmin ? refreshBackupOnly() : Promise.resolve(),
    ]);
  }

  function updateStatus(status: FullBackupStatus) {
    full = status;
    clearTimeout(poll);
    if (!mounted || (!status.running && !status.cleanupPending)) return;
    // 仅轮询任务状态，避免每次翻遍暂存键或覆盖未保存的表单。
    poll = setTimeout(async () => {
      try {
        updateStatus(await fetchFullBackup());
      } catch {
        error = '无法获取任务进度，请稍后刷新';
      }
    }, status.running ? 3000 : 10_000);
  }

  function saveFull(e: SubmitEvent) {
    e.preventDefault();
    return run('save-full', async () => {
      if (!data) return;
      data.config = await saveAdminBackupConfig({ providers, full: draft });
      showToast('已保存全量备份设置');
    });
  }

  function backupNow() {
    return run('full', async () => {
      if (data) updateStatus(await startFullBackup(data.config));
    });
  }

  function size(bytes: number) {
    return bytes < 1024
      ? bytes + ' B'
      : bytes < 1048576
        ? (bytes / 1024).toFixed(1) + ' KiB'
        : (bytes / 1048576).toFixed(2) + ' MiB';
  }

  function activeTargets(config: FullBackupConfig, next: BackupProvider[]) {
    // 删除或停用后撤销全量授权。重新添加的同名 HTTP 地址也必须重新勾选。
    const targets = config.targets.filter((t) => next.some((p) => p.enabled && p.name === t));
    return { ...config, targets, intervalHours: targets.length ? config.intervalHours : 0 };
  }

  function save(next: BackupProvider[], added = false) {
    return run('save', async () => {
      if (!data) return;
      const previous = data.config;
      data.config = { providers: next, full: previous.full && activeTargets(previous.full, next) };
      try {
        data.config = await saveAdminBackupConfig(data.config);
        draft = activeTargets(draft, next);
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
    const provider: BackupProvider =
      type === 'kv'
        ? { type, ...common }
        : { type, ...common, url: url.trim(), secretEnv: secretEnv.trim() };
    if (providers.some((p) => p.name === provider.name)) {
      error = '备份名称不能重复';
      return;
    }
    void save([...providers, provider], true);
  }

  function test(providerName: string) {
    return run('test-' + providerName, async () => {
      probe = null;
      probe = await testAdminBackup(providerName);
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

  function meterPercent(metric: D1QuotaMetric): number {
    if (!metric.known) return 0;
    const raw = Number.isFinite(metric.ratio)
      ? metric.ratio * 100
      : metric.limit > 0
        ? (metric.used / metric.limit) * 100
        : 0;
    return Math.max(0, Math.min(100, raw));
  }

  function meterTone(metric: D1QuotaMetric): '' | 'is-amber' | 'is-warn' {
    if (!metric.known) return '';
    if (metric.level >= 3) return 'is-warn';
    if (metric.level >= 2) return 'is-amber';
    return '';
  }

  function formatCount(n: number): string {
    return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
  }
</script>

<section class="adm-page" aria-labelledby="adm-backup-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-backup-title" class="adm-page-title">运维与备份</h1>
      <p class="adm-page-sub">
        {#if isSuperAdmin}
          全站强制刷新、D1 额度巡检、备用通道状态及云端备份管理。
        {:else}
          全站强制刷新与 D1 额度巡检状态。
        {/if}
      </p>
    </div>
    <button
      type="button"
      class="adm-btn"
      disabled={!!busy || refreshLoading || quotaLoading}
      onclick={() => void refreshAll()}
    >
      <AdminIcon
        name="refresh"
        size={14}
        class={busy === 'load' || refreshLoading || quotaLoading ? 'adm-spin' : ''}
      />
      <span>{busy === 'load' || refreshLoading || quotaLoading ? '刷新中…' : '刷新全部'}</span>
    </button>
  </header>

  <!-- ==================== Section 1: Force Global Refresh ==================== -->
  {#if canOpsRefresh}
    <section class="adm-section" aria-labelledby="adm-force-refresh-title">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 id="adm-force-refresh-title" class="adm-section-title">全站强制刷新</h2>
          <span class="adm-muted">下发后 24 小时内有效，客户端安全保存当前进度与节点后再重载</span>
        </div>
        {#if refreshStatus?.current}
          <button
            type="button"
            class="adm-btn adm-btn-sm adm-btn-danger"
            disabled={clearingRefresh}
            onclick={() => void handleClearForceRefresh()}
          >
            <AdminIcon name="x" size={14} />
            <span>{clearingRefresh ? '取消中…' : '取消指令'}</span>
          </button>
        {/if}
      </div>

      {#if refreshError}
        <div class="adm-banner is-error" role="alert">
          <AdminIcon name="alert" size={16} />
          <div>{refreshError}</div>
        </div>
      {/if}

      <div class="adm-refresh-bar">
        <input
          type="text"
          class="adm-input adm-refresh-input"
          maxlength="120"
          aria-label="刷新说明（可选，最多120字）"
          placeholder="刷新说明（可选，最多 120 字，如：更新题库勘误与模拟卷规则）"
          bind:value={refreshReason}
          disabled={triggeringRefresh}
        />
        <button
          type="button"
          class="adm-btn adm-btn-primary"
          disabled={triggeringRefresh}
          onclick={() => (refreshConfirmOpen = true)}
        >
          <AdminIcon name="refresh" size={14} />
          <span>触发全员刷新</span>
        </button>
      </div>

      {#if refreshStatus?.current}
        <div class="adm-banner is-warn" role="status">
          <AdminIcon name="bell" size={16} />
          <div>
            <strong>当前生效指令</strong>
            <code class="adm-mono">{refreshStatus.current.commandId}</code> · 由
            <strong>{refreshStatus.current.issuedBy}</strong> 于 {time(refreshStatus.current.issuedAt)} 下发（有效期至 {time(refreshStatus.current.expiresAt)}）
            {#if refreshStatus.current.reason}
              · 说明：{refreshStatus.current.reason}
            {/if}
          </div>
        </div>
      {:else if refreshStatus}
        <p class="adm-muted">当前无生效中的全站刷新指令。</p>
      {/if}

      {#if refreshStatus?.history.length}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>下发时间</th>
                <th>操作人</th>
                <th>说明</th>
                <th>指令 ID</th>
              </tr>
            </thead>
            <tbody>
              {#each refreshStatus.history as item (item.commandId)}
                <tr>
                  <td>{time(item.issuedAt)}</td>
                  <td>{item.issuedBy}</td>
                  <td><span class="adm-muted">{item.reason || '—'}</span></td>
                  <td><code class="adm-mono">{item.commandId}</code></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>

    <!-- ==================== Section 2: Quota Inspection Panel ==================== -->
    <section class="adm-section" aria-labelledby="adm-quota-title">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 id="adm-quota-title" class="adm-section-title">
            D1 额度巡检与暂存监控
            {#if quota}
              <span class="adm-pill {ALERT_LEVEL_META[quota.alertLevel].cls}">
                {ALERT_LEVEL_META[quota.alertLevel].label}
              </span>
              {#if quota.d1.source}
                <span class="adm-pill {USAGE_SOURCE_META[quota.d1.source].cls}">
                  {USAGE_SOURCE_META[quota.d1.source].label}
                </span>
              {/if}
              {#if quota.d1.degrade}
                <span class="adm-pill {DEGRADE_MODE_META[quota.d1.degrade.effectiveMode].cls}">
                  {DEGRADE_MODE_META[quota.d1.degrade.effectiveMode].label}
                </span>
              {/if}
              {#if quota.d1.reachable === true}
                <span class="adm-pill is-ok">D1 可达</span>
              {:else if quota.d1.reachable === false}
                <span class="adm-pill is-warn">D1 不可达</span>
              {:else}
                <span class="adm-pill">未探测</span>
              {/if}
            {/if}
          </h2>
          {#if quota}
            <span class="adm-muted">
              统计日 {quota.d1.date || '—'} · 档位 L{quota.d1.budgetLevel}
              {#if quota.d1.degrade?.reason} · {quota.d1.degrade.reason}{/if}
              {#if quota.d1.updatedAt} · 更新于 {time(quota.d1.updatedAt)}{/if}
              {#if quota.d1.graphqlConfigured === false} · 未配置 CF_ANALYTICS_TOKEN，当前回退本地估算{/if}
            </span>
          {/if}
        </div>
        <div class="adm-head-actions">
          {#if isSuperAdmin}
            <button
              type="button"
              class="adm-btn adm-btn-sm adm-btn-primary"
              disabled={drainingManual || quotaLoading}
              onclick={() => void handleManualDrain()}
            >
              <AdminIcon name="rotate-ccw" size={14} class={drainingManual ? 'adm-spin' : ''} />
              <span>{drainingManual ? '触发中…' : '立即触发搬回'}</span>
            </button>
          {/if}
          <button
            type="button"
            class="adm-btn adm-btn-sm"
            disabled={quotaLoading}
            onclick={() => void loadQuota(true)}
          >
            <AdminIcon name="refresh" size={14} class={quotaLoading ? 'adm-spin' : ''} />
            <span>{quotaLoading ? '巡检中…' : '刷新巡检'}</span>
          </button>
        </div>
      </div>

      {#if quotaError}
        <div class="adm-banner is-error" role="alert">
          <AdminIcon name="alert" size={16} />
          <div>{quotaError}</div>
        </div>
      {:else if quota}
        <!-- D1 读/写用量计量条（带 60% 省流 / 90% 本地保命刻度线） -->
        <div class="adm-quota-meters">
          <div class="adm-meter-row">
            <div class="adm-meter-head">
              <strong>D1 每日读取 (Rows Read)</strong>
              {#if quota.d1.read.known}
                <span class="adm-num">
                  {formatCount(quota.d1.read.used)} / {formatCount(quota.d1.read.limit)}
                  <span class="adm-muted">({meterPercent(quota.d1.read).toFixed(1)}% · 60% 省流 / 90% 本地保命)</span>
                </span>
              {:else}
                <span class="adm-muted">暂无读额度遥测（limit {formatCount(quota.d1.read.limit)}）</span>
              {/if}
            </div>
            <div class="adm-meter-track" role="progressbar" aria-label="D1 读取用量" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(meterPercent(quota.d1.read))}>
              <span
                class="adm-meter-fill {meterTone(quota.d1.read)}"
                style="inline-size: {meterPercent(quota.d1.read)}%;"
              ></span>
              <span class="adm-meter-tick" style="inset-inline-start: 60%;" aria-hidden="true"></span>
              <span class="adm-meter-tick" style="inset-inline-start: 90%;" aria-hidden="true"></span>
            </div>
          </div>

          <div class="adm-meter-row">
            <div class="adm-meter-head">
              <strong>D1 每日写入 (Rows Written)</strong>
              {#if quota.d1.write.known}
                <span class="adm-num">
                  {formatCount(quota.d1.write.used)} / {formatCount(quota.d1.write.limit)}
                  <span class="adm-muted">({meterPercent(quota.d1.write).toFixed(1)}% · 60% 省流 / 90% 本地保命)</span>
                </span>
              {:else}
                <span class="adm-muted">暂无写额度遥测（limit {formatCount(quota.d1.write.limit)}）</span>
              {/if}
            </div>
            <div class="adm-meter-track" role="progressbar" aria-label="D1 写入用量" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(meterPercent(quota.d1.write))}>
              <span
                class="adm-meter-fill {meterTone(quota.d1.write)}"
                style="inline-size: {meterPercent(quota.d1.write)}%;"
              ></span>
              <span class="adm-meter-tick" style="inset-inline-start: 60%;" aria-hidden="true"></span>
              <span class="adm-meter-tick" style="inset-inline-start: 90%;" aria-hidden="true"></span>
            </div>
          </div>
        </div>

        {#if isSuperAdmin}
          <div class="adm-ops-controls">
            <div class="adm-ops-control-row">
              <div class="adm-ops-control-meta">
                <strong>分级兜底档位</strong>
                <span class="adm-muted">默认「自动」按 60% / 90% 水位及超额报错触发；支持一键强制切换</span>
              </div>
              <div class="adm-seg" role="group" aria-label="分级兜底档位">
                {#each DEGRADE_OPTIONS as opt (opt.mode)}
                  <button
                    type="button"
                    class="adm-seg-btn"
                    class:is-active={(quota.d1.degrade?.manualOverride ?? 'auto') === opt.mode}
                    disabled={savingDegrade}
                    onclick={() => void handleSetDegrade(opt.mode)}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="adm-ops-control-row">
              <div class="adm-ops-control-meta">
                <strong>题态存储引擎（手动回滚开关）</strong>
                <span class="adm-muted">
                  仅限管理员手动切换，绝不随额度自动切换；旧表 question_states 只读保留用于应急回滚
                  {#if quota.d1.storageUpdatedAt} · 最近切换 {time(quota.d1.storageUpdatedAt)}{/if}
                </span>
              </div>
              <div class="adm-seg" role="group" aria-label="题态存储引擎">
                <button
                  type="button"
                  class="adm-seg-btn"
                  class:is-active={(quota.d1.storageMode ?? 'bucket') === 'bucket'}
                  disabled={savingStorage}
                  onclick={() => void handleSetStorageMode('bucket')}
                >
                  分桶表 user_exam_states（推荐）
                </button>
                <button
                  type="button"
                  class="adm-seg-btn"
                  class:is-active={quota.d1.storageMode === 'legacy'}
                  disabled={savingStorage}
                  onclick={() => void handleSetStorageMode('legacy')}
                >
                  旧表 question_states（只读回滚）
                </button>
              </div>
            </div>
          </div>
        {/if}

        <!-- 普通用户 KV 暂存与 DO 备用通道指标条（复用单层 KPI 风格，零嵌套卡片） -->
        <div class="adm-kpi-strip" aria-label="暂存与备用通道汇总">
          <div class="adm-kpi" class:is-warn={quota.staging.pendingCount > 0}>
            <span class="adm-kpi-label">KV 普通用户暂存</span>
            <strong class="adm-kpi-val">{quota.staging.pendingCount}</strong>
            <span class="adm-kpi-sub">
              {#if !quota.staging.kvBound}
                未绑定 OPS_KV
              {:else if quota.staging.oldestAt}
                最早 {time(quota.staging.oldestAt)}
              {:else}
                队列空闲
              {/if}
            </span>
          </div>

          <div class="adm-kpi" class:is-warn={quota.fallback.pendingSyncChanges > 0 || quota.fallback.pendingCheckpoints > 0}>
            <span class="adm-kpi-label">DO 备用待搬回</span>
            <strong class="adm-kpi-val">
              {quota.fallback.pendingSyncChanges}
              <span class="adm-kpi-slash">/</span>
              {quota.fallback.pendingCheckpoints}
            </strong>
            <span class="adm-kpi-sub">
              {quota.fallback.pendingSyncUsers} 位用户同步 · {quota.fallback.pendingCheckpoints} 个节点槽位
            </span>
          </div>

          <div class="adm-kpi">
            <span class="adm-kpi-label">DO 备用会话 / 设备</span>
            <strong class="adm-kpi-val">
              {quota.fallback.activeSessions}
              <span class="adm-kpi-slash">/</span>
              {quota.fallback.activeDevices}
            </strong>
            <span class="adm-kpi-sub">
              {#if !quota.fallback.coordinatorBound}
                未绑定 BackupCoordinator
              {:else}
                {quota.fallback.active ? '备用通道活跃' : '备用通道待机'}
              {/if}
            </span>
          </div>

          <div class="adm-kpi">
            <span class="adm-kpi-label">特权用户占用</span>
            <strong class="adm-kpi-val">
              {quota.fallback.privilegeUsersBound}
              <span class="adm-kpi-slash">/</span>
              {quota.fallback.privilegeMaxUsers}
            </strong>
            <span class="adm-kpi-sub">
              {#if quota.fallback.drain?.pending}
                自动搬回排队中（退避 #{quota.fallback.drain.backoffStep}）
              {:else}
                自动搬回空闲
              {/if}
            </span>
          </div>
        </div>

        <!-- 暂存与自动搬回详细日志摘要 -->
        <div class="adm-feature-meta adm-backup-status">
          <span class="adm-feature-desc">
            KV 最近暂存：
            {#if quota.staging.lastStash}
              {time(quota.staging.lastStash.at)}
              {#each quota.staging.lastStash.results as res}
                <span class:adm-txt-danger={!res.ok}> · {res.name} {resultText(res)}</span>
              {/each}
            {:else}
              暂无记录
            {/if}
          </span>
          <span class="adm-feature-desc">
            KV 最近搬回：{quota.staging.lastReplay
              ? `${time(quota.staging.lastReplay.at)} · ${summary(quota.staging.lastReplay)}`
              : '暂无记录'}
          </span>
          {#if quota.fallback.drain}
            <span class="adm-feature-desc">
              自动搬回 (Alarm)：{quota.fallback.drain.pending ? '排队中' : '空闲'}
              {#if quota.fallback.drain.nextAlarmAt}
                · 下次执行 {time(quota.fallback.drain.nextAlarmAt)}
              {/if}
              {#if quota.fallback.drain.lastAttemptAt}
                · 最近尝试 {time(quota.fallback.drain.lastAttemptAt)}
              {/if}
              {#if quota.fallback.drain.lastSuccessAt}
                · 最近成功 {time(quota.fallback.drain.lastSuccessAt)}
              {/if}
            </span>
            {#if quota.fallback.drain.lastSummary}
              <span class="adm-feature-desc">
                上次搬回结果：DO 同步 {quota.fallback.drain.lastSummary.syncedUsers} 人 / {quota.fallback.drain.lastSummary.syncedChanges} 条，节点 {quota.fallback.drain.lastSummary.syncedCheckpoints} 槽，KV 回放 {quota.fallback.drain.lastSummary.kvReplayed} 条（作废 {quota.fallback.drain.lastSummary.kvObsolete}，跳过 {quota.fallback.drain.lastSummary.kvSkipped}）
              </span>
            {/if}
            {#if quota.fallback.drain.lastError}
              <span class="adm-feature-desc adm-txt-danger">
                上次搬回错误：{quota.fallback.drain.lastError}
              </span>
            {/if}
          {/if}
        </div>
      {:else if quotaLoading}
        <p class="adm-muted">正在巡检 D1 额度与暂存状态…</p>
      {/if}
    </section>
  {/if}

  <!-- ==================== Section 3: Full Backup & Providers (super_admin ONLY) ==================== -->
  {#if isSuperAdmin}
    {#if error}
      <div class="adm-banner is-error" role="alert"><AdminIcon name="alert" size={16} />{error}</div>
    {/if}

    {#if data}
      {#if data.kvBound}
        <form class="adm-section" onsubmit={saveFull}>
          <div class="adm-section-head">
            <h2 class="adm-section-title">
              全量备份
              <span class="adm-pill">
                {data.config.full?.intervalHours ? '每 ' + data.config.full.intervalHours + ' 小时' : '定时关闭'}
              </span>
            </h2>
            <button
              type="button"
              class="adm-btn adm-btn-primary"
              onclick={backupNow}
              disabled={!!busy || !full || !!full.running || changed || !draft.targets.length}
            >
              {busy === 'full' || full?.running ? '备份中…' : '立即全量备份'}
            </button>
          </div>
          <p class="adm-feature-desc">
            每次会扫描 D1 业务表。JSON 含账号密码哈希与盐、科目密钥摘要、学习记录、反馈和访客 IP。仅选择可信目标，妥善保管下载文件。
          </p>
          <div class="adm-form-2">
            <label class="adm-field">
              <span class="adm-field-label">间隔小时数（0 关闭）</span>
              <input
                class="adm-input"
                type="number"
                required
                min="0"
                max="8760"
                step="1"
                bind:value={draft.intervalHours}
                disabled={!!busy}
              />
            </label>
            <label class="adm-field">
              <span class="adm-field-label">保留份数</span>
              <input
                class="adm-input"
                type="number"
                required
                min="1"
                max="30"
                step="1"
                bind:value={draft.keep}
                disabled={!!busy}
              />
            </label>
          </div>
          <div class="adm-head-actions adm-backup-status">
            <span class="adm-field-label">全量目标</span>
            {#each providers.filter((p) => p.enabled) as p (p.name)}
              <label class="adm-feature-desc">
                <input type="checkbox" value={p.name} bind:group={draft.targets} disabled={!!busy} /> {p.name}
              </label>
            {:else}
              <span class="adm-muted">请先启用云端备份方式</span>
            {/each}
            <button class="adm-btn adm-btn-sm" disabled={!!busy || !changed || !full} type="submit">
              保存全量设置
            </button>
          </div>
          <p class="adm-muted">KV 新备份成功后清理旧份。HTTP 由接收端保留和提供下载。</p>
          <div class="adm-feature-meta adm-backup-status" aria-live="polite">
            {#if full?.running}
              <span class="adm-feature-desc">正在导出　{time(full.running.at)} · {size(full.running.bytes)}</span>
            {/if}
            {#if full?.last}
              <span class="adm-feature-label">
                最近全量　{time(full.last.at)} · {full.last.trigger === 'manual' ? '手动' : '定时'} · {size(full.last.bytes)}
              </span>
              {#each full.last.results as result}
                <span class="adm-feature-desc" class:adm-txt-danger={!result.ok}>
                  {result.name} · {resultText(result)}
                </span>
              {/each}
            {:else if full}
              <span class="adm-muted">暂无全量备份记录</span>
            {/if}
            {#if full?.cleanupPending}
              <span class="adm-muted">正在清理临时分片或旧份，失败会自动重试</span>
            {/if}
          </div>
          {#if full?.files.length}
            <div class="adm-feature-list adm-backup-list">
              {#each full.files as file (file.id)}
                <div class="adm-feature-row">
                  <span class="adm-feature-desc">KV · {time(file.at)} · {size(file.bytes)}</span>
                  <a class="adm-btn adm-btn-sm" href={'/api/admin/backup/full/' + file.id} download>下载 JSON</a>
                </div>
              {/each}
            </div>
          {/if}
        </form>
        <section class="adm-section">
          <div class="adm-section-head">
            <div>
              <h2 class="adm-section-title">KV 待搬回 <span class="adm-num">{data.pendingCount} 条</span></h2>
              {#if data.oldestAt}<p class="adm-muted">最早暂存于 {time(data.oldestAt)}</p>{/if}
            </div>
            <button
              type="button"
              class="adm-btn adm-btn-primary"
              disabled={!!busy || !data.pendingCount}
              onclick={restore}
            >
              <AdminIcon name="rotate-ccw" size={15} />{busy === 'replay' ? '搬回中…' : '手动搬回 D1'}
            </button>
          </div>
          <p class="adm-muted">D1 恢复后可搬回 KV 副本。停用或删除备份方式会保留已有记录。HTTP 仅单向备份。</p>
          <div class="adm-feature-meta adm-backup-status" aria-live="polite">
            {#if replay}
              <span class="adm-feature-label" class:adm-txt-danger={replay.failed > 0}>
                本次搬回　{summary(replay)}
              </span>
            {/if}
            <span class="adm-feature-desc">
              最近暂存　{#if data.lastStash}{time(data.lastStash.at)}
                {#each data.lastStash.results as result}
                  <span class:adm-txt-danger={!result.ok}> · {result.name} {resultText(result)}</span>
                {/each}
              {:else}暂无记录{/if}
            </span>
            <span class="adm-feature-desc">
              最近一批搬回　{data.lastReplay ? time(data.lastReplay.at) + ' · ' + summary(data.lastReplay) : '暂无记录'}
            </span>
          </div>
        </section>
      {:else}
        <div class="adm-banner is-warn" role="status">
          <AdminIcon name="alert" size={16} />未绑定 OPS_KV，仅启用本地队列。绑定后可配置云端备份。
        </div>
      {/if}

      <section class="adm-section">
        <h2 class="adm-section-title">备份方式</h2>
        <div class="adm-feature-list adm-backup-list">
          <div class="adm-feature-row">
            <div class="adm-feature-meta">
              <span class="adm-feature-label">本地队列 <span class="adm-pill">始终开启</span></span>
              <span class="adm-feature-desc">
                待传记录保存在当前浏览器。同步失败后自动重试，重开页面登录原账号后继续补传。
              </span>
            </div>
          </div>
          {#each providers as provider (provider.name)}
            <div class="adm-feature-row">
              <div class="adm-feature-meta">
                <span class="adm-feature-label">
                  {provider.name} <span class="adm-pill">{provider.type === 'kv' ? 'KV' : 'HTTP'}</span>
                </span>
                {#if provider.type === 'kv'}
                  <span class="adm-feature-desc">OPS_KV · 支持手动搬回</span>
                {:else}
                  <span class="adm-feature-desc">{provider.url}</span>
                  <span class="adm-feature-updated">单向备份 · 密钥变量 {provider.secretEnv}</span>
                {/if}
                {#if probe?.name === provider.name}
                  <span
                    role="status"
                    class="adm-feature-desc"
                    class:adm-txt-danger={!probe.ok}
                    class:adm-txt-ok={probe.ok}
                  >
                    测试{resultText(probe)}
                  </span>
                {/if}
              </div>
              <div class="adm-head-actions">
                <AppleSwitch
                  checked={provider.enabled}
                  disabled={!!busy}
                  ariaLabel={'启用' + provider.name}
                  onChange={(enabled) =>
                    void save(providers.map((p) => (p.name === provider.name ? { ...p, enabled } : p)))}
                />
                <button
                  type="button"
                  class="adm-btn adm-btn-sm"
                  disabled={!!busy}
                  aria-label={'测试' + provider.name}
                  onclick={() => test(provider.name)}
                >
                  {busy === 'test-' + provider.name ? '测试中…' : '测试'}
                </button>
                <button
                  type="button"
                  class="adm-btn adm-btn-sm adm-btn-danger"
                  disabled={!!busy}
                  aria-label={'删除' + provider.name}
                  onclick={() => save(providers.filter((p) => p.name !== provider.name))}
                >
                  删除
                </button>
              </div>
            </div>
          {/each}
        </div>
      </section>

      {#if data.kvBound}
        <form class="adm-section" onsubmit={add}>
          <h2 class="adm-section-title">
            添加云端备份 <span class="adm-pill">{providers.length} / {BACKUP_PROVIDER_LIMIT}</span>
          </h2>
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
                  <input
                    class="adm-input"
                    required
                    maxlength="2048"
                    placeholder="https://example.org/backup"
                    bind:value={url}
                    disabled={!!busy}
                  />
                </label>
                <label class="adm-field">
                  <span class="adm-field-label">密钥变量名（secretEnv）</span>
                  <input
                    class="adm-input"
                    required
                    maxlength="127"
                    placeholder="BACKUP_ALTARE_TOKEN"
                    bind:value={secretEnv}
                    disabled={!!busy}
                  />
                </label>
              {/if}
            </div>
            {#if type === 'http'}
              <p class="adm-muted">
                添加后，写入失败的答题记录和设置会发送至该地址。请使用可信端点，只填 BACKUP_ 开头的变量名，勿填密钥值。
              </p>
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
  {/if}
</section>

<!-- 触发全员刷新二次确认弹窗 -->
<dialog
  bind:this={refreshConfirmEl}
  class="eh-dialog adm-dialog"
  closedby={triggeringRefresh ? 'none' : 'any'}
  aria-labelledby="admForceRefreshConfirmTitle"
  onclose={() => {
    if (refreshConfirmOpen) refreshConfirmOpen = false;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="admForceRefreshConfirmTitle" class="eh-modal-title">确认触发全员刷新</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        disabled={triggeringRefresh}
        onclick={() => {
          refreshConfirmOpen = false;
          if (refreshConfirmEl?.open) void closeDialog(refreshConfirmEl);
        }}
      >
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <div class="adm-banner is-warn" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>所有在线普通会话将先强制保存当前进度/节点，保存成功才重载，失败则中止报错。</div>
    </div>

    {#if refreshReason.trim()}
      <p class="adm-dialog-lead">刷新说明：{refreshReason.trim()}</p>
    {:else}
      <p class="adm-dialog-lead">未填写刷新说明。指令下发后在 24 小时内对尚未执行过的在线标签页生效一次。</p>
    {/if}

    <div class="eh-modal-foot">
      <button
        type="button"
        class="adm-btn"
        disabled={triggeringRefresh}
        onclick={() => {
          refreshConfirmOpen = false;
          if (refreshConfirmEl?.open) void closeDialog(refreshConfirmEl);
        }}
      >
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-primary"
        disabled={triggeringRefresh}
        onclick={() => void handleConfirmForceRefresh()}
      >
        {triggeringRefresh ? '下发中…' : '确认下发刷新指令'}
      </button>
    </div>
  </div>
</dialog>
