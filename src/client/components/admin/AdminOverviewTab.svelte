<script lang="ts">
  import type {
    AdminCatalogResponse,
    AdminOverviewResponse,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_LABELS } from '../../lib/banks';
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
