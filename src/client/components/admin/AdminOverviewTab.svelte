<script lang="ts">
  import { untrack } from 'svelte';
  import {
    fetchAdminD1Budget,
    fetchAdminForceReload,
    triggerAdminForceReload,
    updateAdminD1Budget,
    type AdminCatalogResponse,
    type AdminForceReloadReport,
    type AdminForceReloadResponse,
    type AdminOverviewResponse,
    type D1BudgetSummary,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_LABELS } from '../../lib/banks';
  import { markForceReloadCommandSeen } from '../../lib/force-reload';
  import { showToast } from '../../lib/modern-ui';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime, formatPercent, formatShortDate } from './admin-utils';

  type AdminTab = 'overview' | 'banks' | 'questions' | 'blueprint' | 'announcements' | 'users' | 'telemetry';

  interface Props {
    overview: AdminOverviewResponse | null;
    catalogData: AdminCatalogResponse | null;
    loading: boolean;
    error: string | null;
    onRefresh: () => void;
    onJumpEditQuestion: (bankId: string, qid: string) => void;
    onJumpBlueprint: (bankId: string) => void;
    onJumpQuestions: (bankId: string) => void;
    onJumpTab: (tab: AdminTab) => void;
  }

  let {
    overview,
    catalogData,
    loading,
    error,
    onRefresh,
    onJumpEditQuestion,
    onJumpBlueprint,
    onJumpQuestions,
    onJumpTab,
  }: Props = $props();

  let activeDayIdx = $state<number | null>(null);

  // Local optimistic override for D1 quota controls; resets whenever parent reloads overview.
  let budgetOverride = $state<D1BudgetSummary | null>(null);
  let budgetKvBound = $state<boolean | null>(null);
  let budgetBusy = $state(false);
  let budgetError = $state<string | null>(null);
  let budgetEditOpen = $state(false);
  let rowsReadDraft = $state('');
  let rowsWrittenDraft = $state('');

  $effect(() => {
    void overview?.d1Budget;
    budgetOverride = null;
  });

  let d1Budget = $derived(budgetOverride ?? overview?.d1Budget ?? null);

  // Force-reload-all command & live client report state
  let forceReloadData = $state<AdminForceReloadResponse | null>(null);
  let forceReloadLoading = $state(false);
  let forceReloadTriggering = $state(false);
  let forceReloadError = $state<string | null>(null);
  let forceReloadReason = $state('');
  let confirmingForceReload = $state(false);

  async function loadForceReload(notify = false) {
    if (forceReloadLoading) return;
    forceReloadLoading = true;
    forceReloadError = null;
    try {
      forceReloadData = await fetchAdminForceReload();
      if (notify) showToast('已刷新全员刷新汇报');
    } catch (err) {
      forceReloadError = err instanceof Error ? err.message : '读取强制刷新状态失败';
    } finally {
      forceReloadLoading = false;
    }
  }

  $effect(() => {
    if (!overview) return;
    untrack(() => void loadForceReload(false));
  });

  async function handleConfirmForceReload() {
    if (forceReloadTriggering) return;
    forceReloadTriggering = true;
    forceReloadError = null;
    try {
      const res = await triggerAdminForceReload(forceReloadReason);
      // Mark issued command seen locally so the admin's own browser does not self-reload on leaving /admin.
      markForceReloadCommandSeen(res.command.id);
      forceReloadReason = '';
      confirmingForceReload = false;
      forceReloadData = {
        command: res.command,
        summary: { totalReported: 0, savedOkCount: 0, savedFailedCount: 0 },
        reports: [],
      };
      showToast('已下发强制全员刷新指令');
    } catch (err) {
      forceReloadError = err instanceof Error ? err.message : '下发强制刷新指令失败';
    } finally {
      forceReloadTriggering = false;
    }
  }

  let sortedForceReloadReports = $derived.by<AdminForceReloadReport[]>(() => {
    const list = forceReloadData?.reports ?? [];
    return [...list].sort((a, b) => {
      if (a.savedOk !== b.savedOk) return a.savedOk ? 1 : -1;
      return b.reportedAt - a.reportedAt;
    });
  });

  function formatReportLocation(report: AdminForceReloadReport): string {
    const parts = [report.page || 'unknown'];
    if (report.examId) parts.push(report.examId);
    if (report.mode) parts.push(report.mode);
    if (report.qid) parts.push(report.qid);
    return parts.join(' · ');
  }

  function formatQuotaCount(n: number): string {
    if (!Number.isFinite(n)) return '0';
    return Math.max(0, Math.floor(n)).toLocaleString('en-US');
  }

  function formatRatioPct(ratio: number): string {
    if (!Number.isFinite(ratio) || ratio <= 0) return '0.0%';
    return `${(ratio * 100).toFixed(1)}%`;
  }

  function meterTone(ratio: number, exhausted: boolean): 'is-danger' | 'is-amber' | 'is-primary' | 'is-ok' {
    if (exhausted || ratio >= 0.9) return 'is-danger';
    if (ratio >= 0.7) return 'is-amber';
    if (ratio >= 0.5) return 'is-primary';
    return 'is-ok';
  }

  function openBudgetEditor() {
    if (!d1Budget) return;
    rowsReadDraft = String(d1Budget.rowsRead);
    rowsWrittenDraft = String(d1Budget.rowsWritten);
    budgetError = null;
    budgetEditOpen = !budgetEditOpen;
  }

  async function handleRefreshD1Budget() {
    if (budgetBusy) return;
    budgetBusy = true;
    budgetError = null;
    try {
      const res = await fetchAdminD1Budget();
      budgetOverride = res.d1Budget;
      budgetKvBound = res.kvBound;
      if (budgetEditOpen) {
        rowsReadDraft = String(res.d1Budget.rowsRead);
        rowsWrittenDraft = String(res.d1Budget.rowsWritten);
      }
      showToast(res.kvBound ? '已同步最新 D1 配额状态' : '当前未绑定 OPS_KV，仅显示默认值');
    } catch (err) {
      budgetError = err instanceof Error ? err.message : '读取 D1 配额失败';
    } finally {
      budgetBusy = false;
    }
  }

  async function handleToggleCutoffProtection() {
    if (!d1Budget || budgetBusy) return;
    budgetBusy = true;
    budgetError = null;
    try {
      const enabling = !d1Budget.exhausted;
      const res = await updateAdminD1Budget(
        enabling
          ? { level: 3 }
          : { level: null, rowsRead: 0, rowsWritten: 0 }
      );
      budgetOverride = res.d1Budget;
      budgetKvBound = true;
      rowsReadDraft = String(res.d1Budget.rowsRead);
      rowsWrittenDraft = String(res.d1Budget.rowsWritten);
      showToast(
        enabling
          ? '已开启 90% 离线保护：非管理员已切断 D1，管理员保留 10% 预留额度'
          : '已恢复正常服务（Lv.0），全站读写已重新放行'
      );
    } catch (err) {
      budgetError = err instanceof Error ? err.message : '更新 D1 配额状态失败';
    } finally {
      budgetBusy = false;
    }
  }

  async function handleSaveBudgetDraft(e: SubmitEvent) {
    e.preventDefault();
    if (!d1Budget || budgetBusy) return;
    const parsedRead = Number(rowsReadDraft.trim());
    const parsedWrite = Number(rowsWrittenDraft.trim());
    if (!Number.isFinite(parsedRead) || parsedRead < 0 || !Number.isFinite(parsedWrite) || parsedWrite < 0) {
      budgetError = '读取与写入行数须为非负数字';
      return;
    }
    budgetBusy = true;
    budgetError = null;
    try {
      const res = await updateAdminD1Budget({
        level: null,
        rowsRead: Math.floor(parsedRead),
        rowsWritten: Math.floor(parsedWrite),
      });
      budgetOverride = res.d1Budget;
      budgetKvBound = true;
      budgetEditOpen = false;
      showToast(`已校准配额（当前 Lv.${res.d1Budget.level}）`);
    } catch (err) {
      budgetError = err instanceof Error ? err.message : '保存 D1 配额校准失败';
    } finally {
      budgetBusy = false;
    }
  }

  let activityDays = $derived(overview?.activity ?? []);
  let activityMax = $derived(
    Math.max(1, ...activityDays.map((d) => d.records))
  );
  let activityTotalRecords = $derived(
    activityDays.reduce((acc, d) => acc + d.records, 0)
  );
  let activityPeakDay = $derived(
    activityDays.reduce((best, d) => (d.records > best.records ? d : best), {
      dayStart: 0,
      records: 0,
      users: 0,
    })
  );
  let focusedDay = $derived(
    activeDayIdx !== null && activityDays[activeDayIdx] ? activityDays[activeDayIdx] : null
  );

  let flatBanks = $derived.by(() => {
    const out: Array<{
      id: string;
      subjectName: string;
      title: string;
      questionCount: number;
      isOverridden: boolean;
      overrideVersion: number | null;
      overrideUpdatedAt: number | null;
      hasExamBlueprint: boolean;
      hidden: boolean;
    }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      for (const b of subj.banks) {
        out.push({
          id: b.id,
          subjectName: subj.shortName,
          title: b.title,
          questionCount: b.questionCount,
          isOverridden: b.isOverridden,
          overrideVersion: b.overrideVersion,
          overrideUpdatedAt: b.overrideUpdatedAt,
          hasExamBlueprint: Boolean(b.hasExamBlueprint),
          hidden: subj.hidden || b.hidden,
        });
      }
    }
    return out;
  });

  let blueprintBankCount = $derived(flatBanks.filter((b) => b.hasExamBlueprint).length);
</script>

<section class="adm-page" aria-labelledby="adm-overview-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-overview-title" class="adm-page-title">概览仪表盘</h1>
    </div>
    <div class="adm-head-actions">
      <button
        type="button"
        class="adm-btn"
        onclick={() => onJumpTab('announcements')}
      >
        <AdminIcon name="megaphone" size={14} />
        <span>
          发布公告{#if (overview?.stats.activeAnnouncements ?? 0) > 0}（{overview?.stats.activeAnnouncements}）{/if}
        </span>
      </button>
      <button type="button" class="adm-btn" disabled={loading} onclick={onRefresh}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />
        <span>{loading ? '刷新中…' : '刷新统计'}</span>
      </button>
    </div>
  </header>

  {#if error}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{error}</div>
    </div>
  {/if}

  {#if overview}
    <!-- 核心 KPI 条：无嵌套卡片，用左侧细线与等宽数字建立视觉秩序 -->
    <div class="adm-kpi-strip" aria-label="核心运营指标">
      <div class="adm-kpi">
        <span class="adm-kpi-label">科目 / 题库</span>
        <strong class="adm-kpi-val">
          {overview.stats.totalSubjects} <span class="adm-kpi-slash">/</span> {overview.stats.totalBanks}
        </strong>
        <span class="adm-kpi-sub">
          D1 覆盖 {overview.stats.overriddenBanks} · 蓝图 {blueprintBankCount}
        </span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">全站总题数</span>
        <strong class="adm-kpi-val">{overview.stats.totalQuestions}</strong>
        <span class="adm-kpi-sub">静态与 D1 生效合计</span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">注册用户</span>
        <strong class="adm-kpi-val">{overview.stats.totalUsers}</strong>
        <span class="adm-kpi-sub">当前活跃会话 {overview.stats.activeSessions}</span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">云端答题记录</span>
        <strong class="adm-kpi-val">{overview.stats.totalQuestionStates}</strong>
        <span class="adm-kpi-sub">
          掌握 {overview.stats.totalMasteredMarks} ({formatPercent(overview.stats.totalMasteredMarks, overview.stats.totalQuestionStates)}) · 错题 {overview.stats.totalMistakeMarks}
        </span>
      </div>
    </div>

    <!-- D1 每日读写配额与 90% 保护 / 10% 管理员预留状态（单层分隔，绝不嵌套卡片） -->
    {#if d1Budget}
      {@const readPctClamped = Math.min(100, Math.max(0, d1Budget.readRatio * 100))}
      {@const writePctClamped = Math.min(100, Math.max(0, d1Budget.writeRatio * 100))}
      {@const thresholdPct = Math.round(d1Budget.exhaustedThreshold * 100)}
      {@const readCutoffRows = Math.round(d1Budget.readLimit * d1Budget.exhaustedThreshold)}
      {@const writeCutoffRows = Math.round(d1Budget.writeLimit * d1Budget.exhaustedThreshold)}
      <div class="adm-section adm-d1-budget" aria-label="D1 每日读写配额">
        <div class="adm-section-head">
          <div class="adm-section-title-group">
            <h2 class="adm-section-title">
              <AdminIcon name="shield" size={16} />
              <span>D1 每日读写配额</span>
            </h2>
            {#if d1Budget.exhausted}
              <span class="adm-pill is-warn">已触发 {thresholdPct}% 保护线 · 非管理员已切断</span>
            {:else if d1Budget.level === 2}
              <span class="adm-pill is-amber">Lv.2 额度紧张（≥70%）</span>
            {:else if d1Budget.level === 1}
              <span class="adm-pill is-amber">Lv.1 用量偏高（≥50%）</span>
            {:else}
              <span class="adm-pill is-ok">Lv.0 运行正常</span>
            {/if}
            <span class="adm-pill" class:is-primary={d1Budget.adminReserved}>
              {d1Budget.adminReserved ? '10% 管理员预留生效中' : '10% 管理员预留待命'}
            </span>
          </div>

          <div class="adm-row-actions">
            <span class="adm-muted adm-mono">
              UTC {d1Budget.date}{#if d1Budget.updatedAt} · 更新 {formatDateTime(d1Budget.updatedAt)}{/if}
            </span>
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              disabled={budgetBusy}
              onclick={() => void handleRefreshD1Budget()}
            >
              <AdminIcon name="refresh" size={13} class={budgetBusy ? 'adm-spin' : ''} />
              <span>同步 KV</span>
            </button>
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              class:is-active={budgetEditOpen}
              disabled={budgetBusy || budgetKvBound === false}
              onclick={openBudgetEditor}
            >
              <AdminIcon name="sliders" size={13} />
              <span>{budgetEditOpen ? '收起校准' : '校准数值'}</span>
            </button>
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              class:adm-btn-danger={!d1Budget.exhausted}
              class:adm-btn-primary={d1Budget.exhausted}
              disabled={budgetBusy || budgetKvBound === false}
              onclick={() => void handleToggleCutoffProtection()}
            >
              {d1Budget.exhausted ? '解除离线保护' : `开启 ${thresholdPct}% 保护`}
            </button>
          </div>
        </div>

        {#if budgetKvBound === false}
          <div class="adm-banner is-warn" role="note">
            <AdminIcon name="alert" size={15} />
            <div>当前环境未绑定 <code>OPS_KV</code>，无法持久化手动配额调节。</div>
          </div>
        {/if}

        {#if budgetError}
          <div class="adm-banner is-error" role="alert">
            <AdminIcon name="alert" size={15} />
            <div>{budgetError}</div>
          </div>
        {/if}

        <div class="adm-d1-meters">
          <div class="adm-d1-meter">
            <div class="adm-d1-meter-head">
              <span class="adm-d1-meter-label">每日读取（Read）</span>
              <span class="adm-d1-meter-val adm-num">
                <strong>{formatQuotaCount(d1Budget.rowsRead)}</strong>
                <span class="adm-muted"> / {formatQuotaCount(d1Budget.readLimit)}</span>
                <span class="adm-d1-meter-pct {meterTone(d1Budget.readRatio, d1Budget.exhausted)}">
                  {formatRatioPct(d1Budget.readRatio)}
                </span>
              </span>
            </div>
            <div
              class="adm-d1-track"
              role="progressbar"
              aria-label="D1 每日读取额度占比"
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={Math.round(readPctClamped)}
            >
              <span
                class="adm-d1-fill {meterTone(d1Budget.readRatio, d1Budget.exhausted)}"
                style="inline-size: {readPctClamped}%;"
              ></span>
              <span
                class="adm-d1-cutoff-mark"
                style="inset-inline-start: {thresholdPct}%;"
                title="{thresholdPct}% 离线保护线"
                aria-hidden="true"
              ></span>
            </div>
            <div class="adm-d1-meter-sub adm-num">
              <span>{thresholdPct}% 保护线：{formatQuotaCount(readCutoffRows)} 行</span>
              <span>管理员预留：{formatQuotaCount(Math.max(0, d1Budget.readLimit - readCutoffRows))} 行</span>
            </div>
          </div>

          <div class="adm-d1-meter">
            <div class="adm-d1-meter-head">
              <span class="adm-d1-meter-label">每日写入（Write）</span>
              <span class="adm-d1-meter-val adm-num">
                <strong>{formatQuotaCount(d1Budget.rowsWritten)}</strong>
                <span class="adm-muted"> / {formatQuotaCount(d1Budget.writeLimit)}</span>
                <span class="adm-d1-meter-pct {meterTone(d1Budget.writeRatio, d1Budget.exhausted)}">
                  {formatRatioPct(d1Budget.writeRatio)}
                </span>
              </span>
            </div>
            <div
              class="adm-d1-track"
              role="progressbar"
              aria-label="D1 每日写入额度占比"
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={Math.round(writePctClamped)}
            >
              <span
                class="adm-d1-fill {meterTone(d1Budget.writeRatio, d1Budget.exhausted)}"
                style="inline-size: {writePctClamped}%;"
              ></span>
              <span
                class="adm-d1-cutoff-mark"
                style="inset-inline-start: {thresholdPct}%;"
                title="{thresholdPct}% 离线保护线"
                aria-hidden="true"
              ></span>
            </div>
            <div class="adm-d1-meter-sub adm-num">
              <span>{thresholdPct}% 保护线：{formatQuotaCount(writeCutoffRows)} 行</span>
              <span>管理员预留：{formatQuotaCount(Math.max(0, d1Budget.writeLimit - writeCutoffRows))} 行</span>
            </div>
          </div>
        </div>

        {#if budgetEditOpen}
          <form class="adm-d1-edit-form" onsubmit={(e) => void handleSaveBudgetDraft(e)}>
            <label class="adm-field">
              <span class="adm-field-label">当日已读行数（上限 {formatQuotaCount(d1Budget.readLimit)}）</span>
              <input
                type="number"
                class="adm-input adm-input-sm adm-num"
                min="0"
                step="1000"
                required
                bind:value={rowsReadDraft}
              />
            </label>
            <label class="adm-field">
              <span class="adm-field-label">当日已写行数（上限 {formatQuotaCount(d1Budget.writeLimit)}）</span>
              <input
                type="number"
                class="adm-input adm-input-sm adm-num"
                min="0"
                step="100"
                required
                bind:value={rowsWrittenDraft}
              />
            </label>
            <div class="adm-d1-edit-actions">
              <button type="submit" class="adm-btn adm-btn-primary adm-btn-sm" disabled={budgetBusy}>
                {budgetBusy ? '保存中…' : '应用校准'}
              </button>
              <button
                type="button"
                class="adm-btn adm-btn-sm"
                disabled={budgetBusy}
                onclick={() => (budgetEditOpen = false)}
              >
                取消
              </button>
            </div>
          </form>
        {/if}
      </div>
    {/if}

    <!-- 强制全员刷新控制与异常汇报（单层分隔，绝不嵌套卡片） -->
    <div class="adm-section adm-force-reload" aria-label="强制全员刷新">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">
            <AdminIcon name="refresh" size={16} />
            <span>强制全员刷新</span>
          </h2>
          {#if forceReloadData?.command}
            {#if forceReloadData.summary.savedFailedCount > 0}
              <span class="adm-pill is-warn">
                保存失败 {forceReloadData.summary.savedFailedCount}
              </span>
            {:else}
              <span class="adm-pill is-ok">指令已生效</span>
            {/if}
          {:else}
            <span class="adm-pill">尚未下发指令</span>
          {/if}
        </div>

        <div class="adm-row-actions">
          <button
            type="button"
            class="adm-btn adm-btn-xs"
            disabled={forceReloadLoading}
            onclick={() => void loadForceReload(true)}
          >
            <AdminIcon name="refresh" size={13} class={forceReloadLoading ? 'adm-spin' : ''} />
            <span>{forceReloadLoading ? '刷新中…' : '刷新汇报'}</span>
          </button>
        </div>
      </div>

      <form
        class="adm-fr-trigger-row"
        onsubmit={(e) => {
          e.preventDefault();
          if (!forceReloadTriggering) confirmingForceReload = true;
        }}
      >
        <input
          type="text"
          class="adm-input adm-input-sm adm-flex-1"
          maxlength="160"
          aria-label="强制全员刷新原因（可选）"
          placeholder="刷新原因（可选，如：题库更新 / 修复线上问题）"
          disabled={forceReloadTriggering}
          bind:value={forceReloadReason}
        />
        <button
          type="submit"
          class="adm-btn adm-btn-danger adm-btn-sm"
          disabled={forceReloadTriggering || confirmingForceReload}
        >
          <AdminIcon name="refresh" size={14} class={forceReloadTriggering ? 'adm-spin' : ''} />
          <span>强制全员刷新</span>
        </button>
      </form>

      {#if confirmingForceReload}
        <div class="adm-banner is-warn adm-dirty-bar" role="alert">
          <div class="adm-inline-gap">
            <AdminIcon name="alert" size={15} />
            <span>确认向全站在线会话下发强制刷新指令？用户将先自动保存当前节点与进度再刷新，同一指令仅执行一次。</span>
          </div>
          <div class="adm-row-actions">
            <button
              type="button"
              class="adm-btn adm-btn-danger-solid adm-btn-xs"
              disabled={forceReloadTriggering}
              onclick={() => void handleConfirmForceReload()}
            >
              {forceReloadTriggering ? '下发中…' : '确认下发'}
            </button>
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              disabled={forceReloadTriggering}
              onclick={() => (confirmingForceReload = false)}
            >
              取消
            </button>
          </div>
        </div>
      {/if}

      {#if forceReloadError}
        <div class="adm-banner is-error" role="alert">
          <AdminIcon name="alert" size={15} />
          <div>{forceReloadError}</div>
        </div>
      {/if}

      {#if forceReloadData?.command}
        {@const cmd = forceReloadData.command}
        {@const sum = forceReloadData.summary}
        <div class="adm-fr-meta">
          <span>指令 <code class="adm-mono adm-code-tag">{cmd.id}</code></span>
          <span>下发于 <strong class="adm-num">{formatDateTime(cmd.issuedAt)}</strong></span>
          <span>操作人 <strong>{cmd.issuedBy}</strong></span>
          {#if cmd.reason}
            <span>原因：{cmd.reason}</span>
          {/if}
        </div>

        <div class="adm-fr-stats" aria-label="本次强制刷新执行统计">
          <div class="adm-fr-stat">
            <span class="adm-kpi-label">已执行</span>
            <strong class="adm-fr-stat-val adm-num">{sum.totalReported}</strong>
          </div>
          <div class="adm-fr-stat is-ok">
            <span class="adm-kpi-label">保存成功</span>
            <strong class="adm-fr-stat-val adm-num adm-txt-ok">{sum.savedOkCount}</strong>
          </div>
          <div class="adm-fr-stat" class:is-warn={sum.savedFailedCount > 0}>
            <span class="adm-kpi-label">保存失败</span>
            <strong class="adm-fr-stat-val adm-num" class:adm-txt-danger={sum.savedFailedCount > 0}>
              {sum.savedFailedCount}
            </strong>
          </div>
        </div>

        {#if sortedForceReloadReports.length > 0}
          <div class="adm-table-wrap">
            <table class="adm-table">
              <thead>
                <tr>
                  <th>状态</th>
                  <th>用户 / 会话</th>
                  <th>页面 / 节点</th>
                  <th>失败详情</th>
                  <th class="is-end">上报时间</th>
                </tr>
              </thead>
              <tbody>
                {#each sortedForceReloadReports as rep (`${rep.commandId}:${rep.clientId}`)}
                  <tr class:is-row-warn={!rep.savedOk}>
                    <td>
                      {#if rep.savedOk}
                        <span class="adm-pill is-ok">保存成功</span>
                      {:else}
                        <span class="adm-pill is-warn">保存失败</span>
                      {/if}
                    </td>
                    <td>
                      <div class="adm-cell-main">
                        {#if rep.username}
                          <span>{rep.username}</span>
                        {:else}
                          <span class="adm-muted">游客</span>
                        {/if}
                      </div>
                      <div class="adm-cell-sub adm-mono">
                        {#if rep.userId}#{rep.userId} · {/if}{rep.clientId.slice(0, 14)}
                      </div>
                    </td>
                    <td>
                      <span class="adm-mono adm-fr-loc">{formatReportLocation(rep)}</span>
                    </td>
                    <td class="adm-fr-err-cell">
                      {#if !rep.savedOk}
                        <span class="adm-txt-danger">{rep.errorMessage || '保存失败（未提供详情）'}</span>
                      {:else}
                        <span class="adm-muted">—</span>
                      {/if}
                    </td>
                    <td class="is-end adm-num adm-muted">{formatDateTime(rep.reportedAt)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p class="adm-muted">暂未收到客户端回传，等待在线会话执行刷新并回报结果。</p>
        {/if}
      {/if}
    </div>

    <!-- 近 14 天学习活跃度柱状图 -->
    {#if activityDays.length > 0}
      <div class="adm-section">
        <div class="adm-section-head">
          <div class="adm-section-title-group">
            <h2 class="adm-section-title">近 14 天刷题同步活跃度</h2>
            <span class="adm-muted">按北京时间（UTC+8）按日汇总</span>
          </div>
          <div class="adm-chart-readout" aria-live="polite">
            {#if focusedDay}
              <span class="adm-mono">{formatShortDate(focusedDay.dayStart)}</span>
              <strong>{focusedDay.records}</strong> 条记录 · <strong>{focusedDay.users}</strong> 人活跃
            {:else if activityTotalRecords > 0}
              合计 <strong>{activityTotalRecords}</strong> 条 · 峰值 {formatShortDate(activityPeakDay.dayStart)} ({activityPeakDay.records})
            {:else}
              近 14 天暂无云端同步记录
            {/if}
          </div>
        </div>

        <div
          class="adm-chart"
          role="group"
          aria-label="近 14 天每日同步答题数柱状图"
          onmouseleave={() => (activeDayIdx = null)}
        >
          {#each activityDays as day, idx (day.dayStart)}
            {@const pct = day.records > 0 ? Math.max(8, Math.round((day.records / activityMax) * 100)) : 2}
            {@const isToday = idx === activityDays.length - 1}
            <button
              type="button"
              class="adm-chart-col"
              class:is-active={activeDayIdx === idx}
              class:is-zero={day.records === 0}
              class:is-today={isToday}
              aria-label="{formatShortDate(day.dayStart)}：{day.records} 条答题记录，{day.users} 位活跃用户"
              onmouseenter={() => (activeDayIdx = idx)}
              onfocus={() => (activeDayIdx = idx)}
              onblur={() => {
                if (activeDayIdx === idx) activeDayIdx = null;
              }}
            >
              <span class="adm-chart-val">{day.records > 0 ? day.records : ''}</span>
              <span class="adm-chart-track">
                <span class="adm-chart-bar" style="block-size: {pct}%;"></span>
              </span>
              <span class="adm-chart-date">{formatShortDate(day.dayStart)}</span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <!-- 题库生效状态速览 -->
    {#if flatBanks.length > 0}
      <div class="adm-section">
        <div class="adm-section-head">
          <div class="adm-section-title-group">
            <h2 class="adm-section-title">题库状态速览</h2>
          </div>
          <button type="button" class="adm-link-btn" onclick={() => onJumpTab('banks')}>
            <span>进入题库与目录</span>
            <AdminIcon name="chevron-right" size={14} />
          </button>
        </div>

        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th>题库</th>
                <th>来源</th>
                <th>模拟卷蓝图</th>
                <th class="is-num">题数</th>
                <th class="is-end">快捷入口</th>
              </tr>
            </thead>
            <tbody>
              {#each flatBanks as b (b.id)}
                <tr>
                  <td>
                    <div class="adm-cell-main">
                      <span>{b.title}</span>
                      {#if b.hidden}
                        <span class="adm-pill is-warn">已隐藏</span>
                      {/if}
                    </div>
                    <div class="adm-cell-sub">{b.subjectName} · <span class="adm-mono">{b.id}</span></div>
                  </td>
                  <td>
                    {#if b.isOverridden}
                      <span class="adm-pill is-primary">D1 v{b.overrideVersion}</span>
                      {#if b.overrideUpdatedAt}
                        <div class="adm-cell-sub">{formatDateTime(b.overrideUpdatedAt)}</div>
                      {/if}
                    {:else}
                      <span class="adm-pill">静态默认</span>
                    {/if}
                  </td>
                  <td>
                    {#if b.hasExamBlueprint}
                      <span class="adm-pill is-ok">已配置</span>
                    {:else}
                      <span class="adm-muted">未配置</span>
                    {/if}
                  </td>
                  <td class="is-num"><span class="adm-num">{b.questionCount}</span></td>
                  <td class="is-end">
                    <div class="adm-row-actions">
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs"
                        onclick={() => onJumpQuestions(b.id)}
                      >
                        题目
                      </button>
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs"
                        onclick={() => onJumpBlueprint(b.id)}
                      >
                        蓝图
                      </button>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/if}

    <!-- 高频错题 Top 10 -->
    <div class="adm-section">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">全站高频错题 Top 10</h2>
          <span class="adm-muted">按错题标记人数降序排列</span>
        </div>
      </div>

      {#if overview.topMistakes.length === 0}
        <p class="adm-empty">暂无错题统计记录</p>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table">
            <thead>
              <tr>
                <th class="is-num">#</th>
                <th>题号 / 题库</th>
                <th>题型</th>
                <th>章节</th>
                <th>题干摘要</th>
                <th class="is-num">错题 / 答题</th>
                <th class="is-end">操作</th>
              </tr>
            </thead>
            <tbody>
              {#each overview.topMistakes as item, idx (`${item.bankId}:${item.qid}`)}
                <tr>
                  <td class="is-num"><span class="adm-rank">{idx + 1}</span></td>
                  <td>
                    <div class="adm-cell-main adm-mono">{item.qid}</div>
                    <div class="adm-cell-sub">{item.bankId}</div>
                  </td>
                  <td>
                    <span class="adm-pill">{QUESTION_TYPE_LABELS[item.type]}</span>
                  </td>
                  <td class="adm-cell-topic">{item.topic}</td>
                  <td class="adm-cell-stem">{item.stem}</td>
                  <td class="is-num">
                    <div class="adm-cell-main">
                      <span class="adm-txt-danger">{item.mistakeCount}</span>
                      <span class="adm-muted"> / {item.totalAttempts}</span>
                    </div>
                    <div class="adm-cell-sub">
                      错题率 {formatPercent(item.mistakeCount, item.totalAttempts)}
                    </div>
                  </td>
                  <td class="is-end">
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      onclick={() => onJumpEditQuestion(item.bankId, item.qid)}
                    >
                      去纠错
                    </button>
                  </td>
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

<style>
  @layer pages {
    .adm-d1-meters {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 20px 28px;
    }

    .adm-d1-meter {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-inline-size: 0;
    }

    .adm-d1-meter-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px 12px;
      font-size: 0.84375rem;
    }

    .adm-d1-meter-label {
      font-weight: 650;
      color: var(--text);
    }

    .adm-d1-meter-val {
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      color: var(--text);
    }

    .adm-d1-meter-pct {
      font-size: 0.8125rem;
      font-weight: 700;
    }

    .adm-d1-meter-pct.is-ok { color: var(--green); }
    .adm-d1-meter-pct.is-primary { color: var(--primary); }
    .adm-d1-meter-pct.is-amber { color: var(--amber); }
    .adm-d1-meter-pct.is-danger { color: var(--red); }

    .adm-d1-track {
      position: relative;
      inline-size: 100%;
      block-size: 8px;
      border-radius: 999px;
      background: var(--surface-2);
      overflow: hidden;
    }

    .adm-d1-fill {
      display: block;
      block-size: 100%;
      border-radius: 999px;
      transition: inline-size 240ms var(--ease-out);
    }

    .adm-d1-fill.is-ok { background: var(--green); }
    .adm-d1-fill.is-primary { background: var(--primary); }
    .adm-d1-fill.is-amber { background: var(--amber); }
    .adm-d1-fill.is-danger { background: var(--red); }

    .adm-d1-cutoff-mark {
      position: absolute;
      inset-block: 0;
      inline-size: 2px;
      background: var(--red);
      opacity: 0.75;
      pointer-events: none;
    }

    .adm-d1-meter-sub {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 4px 12px;
      font-size: 0.75rem;
      color: var(--text-3);
    }

    .adm-d1-edit-form {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr)) auto;
      gap: 12px;
      align-items: end;
      padding-block-start: 12px;
      border-block-start: 1px solid var(--border);
    }

    .adm-d1-edit-actions {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .adm-fr-trigger-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .adm-fr-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 16px;
      font-size: 0.8125rem;
      color: var(--text-2);
    }

    .adm-fr-stats {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
    }

    .adm-fr-stat {
      padding: 2px 0 2px 12px;
      border-inline-start: 2.5px solid var(--border-strong);
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-inline-size: 0;
    }

    .adm-fr-stat.is-ok {
      border-inline-start-color: var(--green);
    }

    .adm-fr-stat.is-warn {
      border-inline-start-color: var(--red);
    }

    .adm-fr-stat-val {
      font-size: 1.375rem;
      font-weight: 750;
      line-height: 1.2;
      color: var(--text);
    }

    .adm-fr-loc {
      color: var(--text-2);
      overflow-wrap: anywhere;
    }

    .adm-fr-err-cell {
      max-inline-size: 320px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }

    @media (max-width: 760px) {
      .adm-d1-meters,
      .adm-d1-edit-form {
        grid-template-columns: 1fr;
      }

      .adm-fr-stats {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 10px;
      }
    }
  }

  @layer overrides {
    @media (prefers-reduced-motion: reduce) {
      .adm-d1-fill {
        transition: none;
      }
    }

    :global(html[data-eink='on']) .adm-d1-track {
      background: #ffffff;
      border: 1px solid #000000;
      border-radius: 4px;
    }

    :global(html[data-eink='on']) .adm-d1-fill,
    :global(html[data-eink='on']) .adm-d1-cutoff-mark {
      background: #000000;
      border-radius: 2px;
      opacity: 1;
    }

    :global(html[data-eink='on']) .adm-d1-meter-pct {
      color: #000000;
    }

    :global(html[data-eink='on']) .adm-fr-stat,
    :global(html[data-eink='on']) .adm-fr-stat.is-ok,
    :global(html[data-eink='on']) .adm-fr-stat.is-warn {
      border-inline-start-color: #000000;
    }

    @media (forced-colors: active) {
      .adm-d1-track {
        border: 1px solid CanvasText;
      }
      .adm-d1-fill {
        background: Highlight;
      }
      .adm-d1-cutoff-mark {
        background: CanvasText;
      }
      .adm-fr-stat {
        border-inline-start-color: CanvasText;
      }
    }
  }
</style>
