<script lang="ts">
  import type { AdminTelemetryResponse, BankLoadSource } from '../../../shared/types';
  import { fetchAdminTelemetry } from '../../lib/admin-api';
  import { BANK_LOAD_SAMPLE_RATE } from '../../lib/telemetry';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime, formatPercent, formatRelativeTime } from './admin-utils';

  interface Props {
    initialReport?: AdminTelemetryResponse | null;
    onReportLoaded?: (report: AdminTelemetryResponse) => void;
  }

  let { initialReport = null, onReportLoaded }: Props = $props();

  const DAY_OPTIONS = [7, 14, 30] as const;
  const SOURCE_ORDER: readonly BankLoadSource[] = ['memory', 'idb', 'static', 'api'];
  const SOURCE_META: Record<BankLoadSource, { label: string; cls: string }> = {
    memory: { label: '内存命中', cls: 'is-src-memory' },
    idb: { label: 'IndexedDB', cls: 'is-src-idb' },
    static: { label: '静态直连', cls: 'is-src-static' },
    api: { label: 'Worker API', cls: 'is-src-api' },
  };

  let days = $state<number>(14);
  let report = $state<AdminTelemetryResponse | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    if (initialReport && !report) {
      report = initialReport;
    }
  });

  // 代次守卫：快速切 7/14/30 天时慢的旧报表后到不能覆盖新窗口，
  // 否则高亮的窗口与报表内容不一致；旧请求的 finally 也不能提前关 loading。
  let reportSeq = 0;

  async function loadReport(targetDays = days) {
    const seq = ++reportSeq;
    loading = true;
    error = null;
    try {
      const next = await fetchAdminTelemetry(targetDays);
      if (seq !== reportSeq) return;
      report = next;
      onReportLoaded?.(next);
    } catch (err) {
      if (seq !== reportSeq) return;
      error = err instanceof Error ? err.message : '加载访客与性能统计失败';
    } finally {
      if (seq === reportSeq) loading = false;
    }
  }

  $effect(() => {
    const targetDays = days;
    void loadReport(targetDays);
  });

  function formatWaitMs(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
    return `${Math.round(ms)} ms`;
  }

  function truncateId(id: string): string {
    if (id.length <= 14) return id;
    return `${id.slice(0, 8)}…${id.slice(-4)}`;
  }

  let networkLoadTotal = $derived(
    report ? report.summary.sourceCounts.static + report.summary.sourceCounts.api : 0
  );
</script>

<section class="adm-page" aria-labelledby="adm-telemetry-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-telemetry-title" class="adm-page-title">访客与加载统计</h1>
    </div>
    <div class="adm-head-actions">
      <div class="adm-seg" role="group" aria-label="统计时间窗口">
        {#each DAY_OPTIONS as d (d)}
          <button
            type="button"
            class="adm-seg-btn"
            class:is-active={days === d}
            onclick={() => (days = d)}
          >
            近 {d} 天
          </button>
        {/each}
      </div>
      <button type="button" class="adm-btn" disabled={loading} onclick={() => void loadReport(days)}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />
        <span>{loading ? '刷新中…' : '刷新'}</span>
      </button>
    </div>
  </header>

  {#if error}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{error}</div>
    </div>
  {/if}

  {#if report}
    {@const s = report.summary}
    <!-- 顶部 5 项 KPI 概览：沿用瑞士极简无边框竖线风格 -->
    <div class="adm-kpi-strip adm-kpi-strip-5" aria-label="访客与加载核心指标">
      <div class="adm-kpi">
        <span class="adm-kpi-label">独立设备数（含未登录）</span>
        <strong class="adm-kpi-val">{s.uniqueDevices}</strong>
        <span class="adm-kpi-sub">
          未登录访客 {s.anonymousOnlyDevices} · 累计访问 {s.totalVisits}
        </span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">已登录用户数</span>
        <strong class="adm-kpi-val">{s.loggedInUsers}</strong>
        <span class="adm-kpi-sub">
          多号关联预警 {report.multiAccountAlerts.length} 条
        </span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">缓存 / 预加载命中率</span>
        <strong class="adm-kpi-val">{s.cachePreloadHitRate}%</strong>
        <span class="adm-kpi-sub">
          本地缓存 {s.cacheHitCount} · 预加载命中 {s.preloadHitCount}
        </span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">平均首开等待耗时</span>
        <strong class="adm-kpi-val">{formatWaitMs(s.avgWaitMs)}</strong>
        <span class="adm-kpi-sub">
          网络均值 {formatWaitMs(s.avgNetworkWaitMs)} · 峰值 {formatWaitMs(s.maxWaitMs)}
        </span>
      </div>

      <div class="adm-kpi" class:is-warn={networkLoadTotal > 0 && s.staticDirectRatio < 50}>
        <span class="adm-kpi-label">静态直连占比</span>
        <strong class="adm-kpi-val">{networkLoadTotal > 0 ? `${s.staticDirectRatio}%` : '—'}</strong>
        <span class="adm-kpi-sub">
          静态 {s.sourceCounts.static} · API {s.sourceCounts.api}（共 {s.totalLoads} 个样本）
        </span>
      </div>
    </div>

    <!-- 同 IP / 同设备多账号关联预警列表 -->
    <div class="adm-section">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">
            同 IP / 同设备多账号关联预警
            {#if report.multiAccountAlerts.length > 0}
              <span class="adm-pill is-warn">{report.multiAccountAlerts.length}</span>
            {/if}
          </h2>
          <span class="adm-muted">自动筛选同一 IP 或同一设备下关联 2 个及以上不同账号的记录</span>
        </div>
      </div>

      {#if report.multiAccountAlerts.length === 0}
        <p class="adm-empty">暂未检测到同 IP 或同设备多账号关联记录</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>关联维度</th>
                <th>IP / 设备摘要</th>
                <th>关联账号列表</th>
                <th class="is-num">设备数</th>
                <th class="is-end">最近活跃</th>
              </tr>
            </thead>
            <tbody>
              {#each report.multiAccountAlerts as alert (`${alert.kind}:${alert.key}`)}
                <tr class:is-row-warn={alert.accounts.length >= 3}>
                  <td>
                    {#if alert.kind === 'device'}
                      <span class="adm-pill is-warn">同设备</span>
                    {:else}
                      <span class="adm-pill is-amber">同 IP</span>
                    {/if}
                  </td>
                  <td>
                    <div class="adm-cell-main adm-mono">{alert.ip || '—'}</div>
                    {#if alert.kind === 'device'}
                      <div class="adm-cell-sub">
                        <span class="adm-mono" title={alert.key}>{truncateId(alert.key)}</span>
                        {#if alert.uaSummary}
                          · {alert.uaSummary}
                        {/if}
                      </div>
                    {/if}
                  </td>
                  <td>
                    <div class="adm-mini-tags">
                      {#each alert.accounts as acc (acc.id)}
                        <span class="adm-pill" title={`ID ${acc.id} · ${acc.displayName}`}>
                          <span class="adm-mono">{acc.username}</span>
                          {#if acc.displayName && acc.displayName !== acc.username}
                            <span class="adm-muted">({acc.displayName})</span>
                          {/if}
                        </span>
                      {/each}
                    </div>
                  </td>
                  <td class="is-num"><span class="adm-num">{alert.deviceCount}</span></td>
                  <td class="is-end">
                    <div class="adm-cell-main">{formatRelativeTime(alert.lastSeenAt)}</div>
                    <div class="adm-cell-sub">{formatDateTime(alert.lastSeenAt)}</div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>

    <!-- 题库加载耗时与来源分布汇总表 -->
    <div class="adm-section">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">题库加载耗时与来源分布</h2>
          <span class="adm-muted">近 {s.days} 天 · 北京时间按日聚合 · 新版客户端采样 {BANK_LOAD_SAMPLE_RATE * 100}%</span>
        </div>

        <div class="adm-legend-row" aria-label="加载来源图例">
          {#each SOURCE_ORDER as src (src)}
            <span class="adm-legend-item">
              <span class={`adm-legend-dot ${SOURCE_META[src].cls}`} aria-hidden="true"></span>
              <span>{SOURCE_META[src].label} ({s.sourceCounts[src]})</span>
            </span>
          {/each}
        </div>
      </div>

      {#if report.bankMetrics.length === 0}
        <p class="adm-empty">近 {s.days} 天暂无题库加载上报记录</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>题库</th>
                <th class="is-num">样本数</th>
                <th class="is-num">平均 / 峰值等待</th>
                <th class="is-num">缓存 / 预加载命中</th>
                <th>来源分布</th>
              </tr>
            </thead>
            <tbody>
              {#each report.bankMetrics as row (row.bankId)}
                <tr>
                  <td>
                    <div class="adm-cell-main">{row.bankTitle}</div>
                    <div class="adm-cell-sub adm-mono">{row.bankId}</div>
                  </td>
                  <td class="is-num"><span class="adm-num">{row.totalLoads}</span></td>
                  <td class="is-num">
                    <div class="adm-cell-main adm-num">{formatWaitMs(row.avgWaitMs)}</div>
                    <div class="adm-cell-sub adm-num">峰值 {formatWaitMs(row.maxWaitMs)}</div>
                  </td>
                  <td class="is-num">
                    <div class="adm-cell-main adm-num">
                      {formatPercent(row.cacheHitCount, row.totalLoads)}
                    </div>
                    <div class="adm-cell-sub adm-num">
                      预加载 {row.preloadHitCount} 次
                    </div>
                  </td>
                  <td>
                    <div class="adm-dist-cell">
                      <div class="adm-stack-bar" aria-hidden="true">
                        {#each SOURCE_ORDER as src (src)}
                          {#if row.sources[src] > 0}
                            <span
                              class={`adm-stack-seg ${SOURCE_META[src].cls}`}
                              style={`inline-size: ${(row.sources[src] / Math.max(1, row.totalLoads)) * 100}%;`}
                              title={`${SOURCE_META[src].label}：${row.sources[src]} 次（均值 ${formatWaitMs(row.sourceAvgWaitMs[src])}）`}
                            ></span>
                          {/if}
                        {/each}
                      </div>
                      <div class="adm-cell-sub adm-num">
                        {#each SOURCE_ORDER.filter((src) => row.sources[src] > 0) as src, i (src)}
                          {#if i > 0} · {/if}{SOURCE_META[src].label}{row.sources[src]}
                        {/each}
                      </div>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
    <div class="adm-section">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">
            接口健康与耗时监控
            {#if report.source === 'do_hybrid'}
              <span class="adm-pill is-ok">Analytics Engine / DO 零写聚合</span>
            {:else}
              <span class="adm-pill">历史 D1 只读</span>
            {/if}
          </h2>
          <span class="adm-muted">按接口分组实时统计请求量、4xx/5xx 错误与平均耗时，不消耗 D1 写入额度</span>
        </div>
      </div>

      {#if !report.apiMetrics || report.apiMetrics.length === 0}
        <p class="adm-empty">暂无接口监控采样（请求产生后会按批聚合显示）</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>接口分组</th>
                <th class="is-num">请求数</th>
                <th class="is-num">4xx</th>
                <th class="is-num">5xx</th>
                <th class="is-end">平均耗时</th>
              </tr>
            </thead>
            <tbody>
              {#each report.apiMetrics as row (row.route)}
                <tr class:is-row-warn={row.errors5xx > 0}>
                  <td><code class="adm-mono">/api/{row.route}</code></td>
                  <td class="is-num"><span class="adm-num">{row.requests.toLocaleString('zh-CN')}</span></td>
                  <td class="is-num"><span class="adm-num" class:adm-muted={row.errors4xx === 0}>{row.errors4xx}</span></td>
                  <td class="is-num"><span class="adm-num" class:adm-txt-danger={row.errors5xx > 0} class:adm-muted={row.errors5xx === 0}>{row.errors5xx}</span></td>
                  <td class="is-end"><span class="adm-num">{formatWaitMs(row.avgDurationMs)}</span></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  {:else if loading}
    <div class="adm-skeleton-grid" aria-busy="true">
      <div class="adm-skeleton-bar" style="block-size: 72px;"></div>
      <div class="adm-skeleton-bar" style="block-size: 72px;"></div>
      <div class="adm-skeleton-bar" style="block-size: 72px;"></div>
      <div class="adm-skeleton-bar" style="block-size: 72px;"></div>
    </div>
  {/if}
</section>
