<script lang="ts">
  import { QUESTION_TYPE_LABELS } from '../../lib/banks';
  import type { AdminOverviewResponse } from '../../lib/admin-api';

  interface Props {
    overview: AdminOverviewResponse | null;
    loading: boolean;
    error: string | null;
    onRefresh: () => void;
    onJumpEditQuestion: (bankId: string, qid: string) => void;
  }

  let { overview, loading, error, onRefresh, onJumpEditQuestion }: Props = $props();
</script>

<section class="admin-section" aria-labelledby="admin-overview-title">
  <div class="admin-sec-head">
    <h1 id="admin-overview-title" class="admin-sec-title">概览仪表盘</h1>
    <button type="button" class="btn btn-sm" disabled={loading} onclick={onRefresh}>
      {loading ? '刷新中…' : '刷新统计'}
    </button>
  </div>

  {#if error}
    <div class="admin-alert is-error" role="alert">{error}</div>
  {/if}

  {#if overview}
    <div class="admin-kpi-grid" aria-label="核心指标">
      <div class="admin-kpi-item">
        <span class="admin-kpi-label">科目 / 题库</span>
        <strong class="admin-kpi-val">
          {overview.stats.totalSubjects} / {overview.stats.totalBanks}
        </strong>
        <span class="admin-kpi-sub">D1 覆盖 {overview.stats.overriddenBanks} 库</span>
      </div>
      <div class="admin-kpi-item">
        <span class="admin-kpi-label">全站总题数</span>
        <strong class="admin-kpi-val">{overview.stats.totalQuestions}</strong>
        <span class="admin-kpi-sub">覆盖静态与 D1 生效题库</span>
      </div>
      <div class="admin-kpi-item">
        <span class="admin-kpi-label">D1 注册用户</span>
        <strong class="admin-kpi-val">{overview.stats.totalUsers}</strong>
        <span class="admin-kpi-sub">活跃会话 {overview.stats.activeSessions}</span>
      </div>
      <div class="admin-kpi-item">
        <span class="admin-kpi-label">单题进度记录</span>
        <strong class="admin-kpi-val">{overview.stats.totalQuestionStates}</strong>
        <span class="admin-kpi-sub">
          错题 {overview.stats.totalMistakeMarks} · 掌握 {overview.stats.totalMasteredMarks}
        </span>
      </div>
    </div>

    <div class="admin-block">
      <div class="admin-block-head">
        <h2 class="admin-block-title">全站高频错题 Top 10</h2>
        <span class="admin-muted">按 D1 错题标记人数降序排列</span>
      </div>

      {#if overview.topMistakes.length === 0}
        <p class="admin-empty">暂无错题统计记录</p>
      {:else}
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>#</th>
                <th>题库 / 题号</th>
                <th>题型</th>
                <th>章节</th>
                <th>题干摘要</th>
                <th class="is-num">错题人次</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {#each overview.topMistakes as item, idx (`${item.bankId}:${item.qid}`)}
                <tr>
                  <td class="is-num">{idx + 1}</td>
                  <td>
                    <div class="admin-cell-strong">{item.qid}</div>
                    <div class="admin-cell-sub">{item.bankId}</div>
                  </td>
                  <td>
                    <span class="admin-pill">{QUESTION_TYPE_LABELS[item.type]}</span>
                  </td>
                  <td class="admin-cell-topic">{item.topic}</td>
                  <td class="admin-cell-stem">{item.stem}</td>
                  <td class="is-num">
                    <strong class="admin-mistake-num">{item.mistakeCount}</strong>
                  </td>
                  <td>
                    <button
                      type="button"
                      class="btn btn-sm"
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
    <p class="admin-empty">正在加载仪表盘统计…</p>
  {/if}
</section>
