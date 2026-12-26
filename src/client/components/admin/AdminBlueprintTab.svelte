<script lang="ts">
  import VersionConflictDialog from './VersionConflictDialog.svelte';
  import type {
    AdminBankBaseVersion,
    ExamBank,
    ExamBlueprint,
    ExamBlueprintSection,
    QuestionType,
  } from '../../../shared/types';
  import {
    fetchAdminBankDetail,
    saveAdminBlueprint,
    type AdminCatalogResponse,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_RAW_ORDER, QUESTION_TYPE_FULL_LABELS } from '../../lib/banks';
  import { evaluateMockPool } from '../../lib/mock-sources';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import AdminIcon from './AdminIcon.svelte';
  import {
    sampleBlueprintPreview,
    TYPE_BAR_CLASS,
    type BlueprintSampleSection,
  } from './admin-utils';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    targetBank?: { bankId: string; seq: number } | null;
    onMutated: () => Promise<void>;
    onInspectPool: (bankId: string, type: QuestionType, examTag: string) => void;
  }

  let { catalogData, targetBank = null, onMutated, onInspectPool }: Props = $props();

  let selectedBankId = $state('');
  let baseVersion = $state<AdminBankBaseVersion | null>(null);
  let loadedBank = $state<ExamBank | null>(null);
  let loadingBank = $state(false);
  let saving = $state(false);
  let loadError = $state<string | null>(null);

  let bpTitle = $state('');
  let bpTotalScore = $state(100);
  let bpDuration = $state(100);
  let bpDescription = $state('');
  let bpSections = $state<ExamBlueprintSection[]>([]);
  let initialSnapshot = $state('');

  // Dry-run sample preview dialog
  let sampleResult = $state<BlueprintSampleSection[] | null>(null);
  let sampleDialogEl = $state<HTMLDialogElement | null>(null);

  let allBanksList = $derived.by(() => {
    const out: Array<{ id: string; title: string; hasExamBlueprint?: boolean }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      for (const b of subj.banks) {
        out.push({
          id: b.id,
          title: `${subj.shortName} · ${b.title}`,
          hasExamBlueprint: b.hasExamBlueprint,
        });
      }
    }
    return out;
  });

  // Handle cross-tab jump from Overview / Banks ("编辑蓝图").
  let lastHandledTargetSeq = 0;
  $effect(() => {
    const t = targetBank;
    if (!t || t.seq === lastHandledTargetSeq) return;
    lastHandledTargetSeq = t.seq;
    selectedBankId = t.bankId;
  });

  // Default to the first blueprint-bearing bank once catalog loads.
  $effect(() => {
    if (!selectedBankId && allBanksList.length > 0) {
      const firstBp = allBanksList.find((b) => b.hasExamBlueprint) ?? allBanksList[0];
      selectedBankId = firstBp.id;
    }
  });

  $effect(() => {
    const dlg = sampleDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (sampleResult && !dlg.open) openDialog(dlg);
    else if (!sampleResult && dlg.open) void closeDialog(dlg);
  });

  function snapshotDraft(): string {
    return JSON.stringify({
      title: bpTitle.trim(),
      totalScore: Number(bpTotalScore) || 0,
      durationMinutes: Number(bpDuration) || 0,
      description: bpDescription.trim(),
      sections: bpSections.map((s) => ({
        id: s.id,
        title: s.title,
        type: s.type,
        examTag: s.examTag,
        count: s.count,
        scorePerQuestion: s.scorePerQuestion,
        keepOrder: Boolean(s.keepOrder),
      })),
    });
  }

  function applyBankToDraft(bank: ExamBank) {
    const bp = bank.examBlueprint;
    if (bp) {
      bpTitle = bp.title;
      bpTotalScore = bp.totalScore;
      bpDuration = bp.durationMinutes;
      bpDescription = bp.description ?? '';
      bpSections = bp.sections.map((s) => ({ ...s }));
    } else {
      bpTitle = `${bank.title} · 模拟卷`;
      bpTotalScore = 100;
      bpDuration = 100;
      bpDescription = '';
      bpSections = [];
    }
    initialSnapshot = snapshotDraft();
  }

  async function loadTargetBank(bankId: string) {
    if (!bankId) return;
    loadingBank = true;
    baseVersion = null;
    loadError = null;
    try {
      const detail = await fetchAdminBankDetail(bankId);
      if (selectedBankId !== bankId) return;
      baseVersion = detail.baseVersion;
      loadedBank = detail.bank;
      applyBankToDraft(detail.bank);
    } catch (err) {
      if (selectedBankId !== bankId) return;
      loadError = err instanceof Error ? err.message : '加载题库失败';
      loadedBank = null;
    } finally {
      if (selectedBankId === bankId) loadingBank = false;
    }
  }

  $effect(() => {
    if (selectedBankId) {
      void loadTargetBank(selectedBankId);
    }
  });

  let availableExamTags = $derived.by(() => {
    if (!loadedBank) return [] as string[];
    const set = new Set<string>();
    for (const q of loadedBank.questions) {
      const t = (q.examTag ?? '').trim();
      if (t) set.add(t);
    }
    return Array.from(set);
  });

  let draftBlueprint = $derived<ExamBlueprint | null>(
    bpSections.length > 0
      ? {
          title: bpTitle.trim() || '模拟卷',
          totalScore: Number(bpTotalScore) || 100,
          durationMinutes: Number(bpDuration) || 100,
          ...(bpDescription.trim() ? { description: bpDescription.trim() } : {}),
          sections: bpSections.map((s) => ({
            ...s,
            totalScore: Math.round(s.count * s.scorePerQuestion * 10) / 10,
          })),
        }
      : null
  );

  let isDirty = $derived(loadedBank !== null && snapshotDraft() !== initialSnapshot);

  let poolCheck = $derived(
    loadedBank && draftBlueprint
      ? evaluateMockPool(draftBlueprint, [loadedBank], [])
      : null
  );

  let computedScoreSum = $derived(
    Math.round(
      bpSections.reduce(
        (sum, s) => sum + (Number(s.count) || 0) * (Number(s.scorePerQuestion) || 0),
        0
      ) * 10
    ) / 10
  );

  let scoreMismatch = $derived(
    bpSections.length > 0 && Math.abs(computedScoreSum - (Number(bpTotalScore) || 0)) > 0.01
  );

  function addSection() {
    const idx = bpSections.length + 1;
    bpSections = [
      ...bpSections,
      {
        id: `sec-${idx}-${Date.now().toString(36).slice(-3)}`,
        title: `第 ${idx} 大题`,
        type: 'single',
        examTag: availableExamTags[0] ?? '',
        count: 5,
        scorePerQuestion: 2,
        totalScore: 10,
      },
    ];
  }

  function duplicateSection(idx: number) {
    const src = bpSections[idx];
    if (!src) return;
    const copy: ExamBlueprintSection = {
      ...src,
      id: `sec-${bpSections.length + 1}-${Date.now().toString(36).slice(-3)}`,
      title: `${src.title}（副本）`,
    };
    const next = [...bpSections];
    next.splice(idx + 1, 0, copy);
    bpSections = next;
  }

  function updateSection(idx: number, patch: Partial<ExamBlueprintSection>) {
    const next = [...bpSections];
    const merged = { ...next[idx], ...patch };
    merged.totalScore =
      Math.round((Number(merged.count) || 0) * (Number(merged.scorePerQuestion) || 0) * 10) / 10;
    next[idx] = merged;
    bpSections = next;
  }

  function moveSection(idx: number, delta: -1 | 1) {
    const target = idx + delta;
    if (target < 0 || target >= bpSections.length) return;
    const next = [...bpSections];
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    bpSections = next;
  }

  function removeSection(idx: number) {
    bpSections = bpSections.filter((_, i) => i !== idx);
  }

  function revertDraft() {
    if (!loadedBank) return;
    applyBankToDraft(loadedBank);
    showToast('已撤销未保存的蓝图修改');
  }

  function syncTotalScore() {
    if (computedScoreSum > 0) {
      bpTotalScore = computedScoreSum;
      showToast(`已将卷面总分对齐为 ${computedScoreSum} 分`);
    }
  }

  function runDryRunPreview() {
    if (!loadedBank || !draftBlueprint) return;
    sampleResult = sampleBlueprintPreview(draftBlueprint, loadedBank);
  }

  function closeSampleModal() {
    sampleResult = null;
    if (sampleDialogEl?.open) void closeDialog(sampleDialogEl);
  }

  async function handleSaveBlueprint() {
    if (!selectedBankId || saving || loadedBank?.id !== selectedBankId || baseVersion === null) return;
    if (draftBlueprint && poolCheck && !poolCheck.canGenerate) {
      showToast('存在题池数量不足的大题，请调整抽题数或先补充题目', 3400);
      return;
    }

    saving = true;
    try {
      await saveAdminBlueprint(selectedBankId, baseVersion, draftBlueprint);
      showToast(
        draftBlueprint
          ? '模拟卷蓝图已保存，新生成的模拟卷将按此规则抽题'
          : '已清除该题库的模拟卷蓝图',
        3200
      );
      await Promise.all([loadTargetBank(selectedBankId), onMutated()]);
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '保存蓝图失败', 3600);
    } finally {
      saving = false;
    }
  }
  let conflictDialog: VersionConflictDialog;
</script>

<VersionConflictDialog bind:this={conflictDialog} />

<section class="adm-page" aria-labelledby="adm-bp-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-bp-title" class="adm-page-title">模拟卷蓝图管理</h1>
      <p class="adm-page-sub">修改仅对之后新生成的模拟卷生效，已有试卷记录不受影响。</p>
    </div>

    <div class="adm-head-actions adm-bp-head-actions">
      <select class="adm-select adm-bp-bank-select" aria-label="选择题库" disabled={saving} bind:value={selectedBankId}>
        {#each allBanksList as b (b.id)}
          <option value={b.id}>{b.title}</option>
        {/each}
      </select>

      <button
        type="button"
        class="adm-btn"
        disabled={loadingBank || !loadedBank || !draftBlueprint}
        onclick={runDryRunPreview}
      >
        <AdminIcon name="shuffle" size={14} />
        <span>试算抽卷</span>
      </button>

      <button
        type="button"
        class="adm-btn adm-btn-primary"
        disabled={
          saving ||
          loadingBank ||
          !loadedBank ||
          Boolean(draftBlueprint && poolCheck && !poolCheck.canGenerate)
        }
        onclick={() => void handleSaveBlueprint()}
      >
        <AdminIcon name="check" size={14} />
        <span>{saving ? '保存中…' : '保存蓝图'}</span>
      </button>
    </div>
  </header>

  {#if isDirty}
    <div class="adm-banner is-warn adm-dirty-bar" role="status">
      <div class="adm-inline-gap">
        <AdminIcon name="alert" size={16} />
        <span>当前蓝图有未保存的修改。</span>
      </div>
      <div class="adm-row-actions">
        <button type="button" class="adm-btn adm-btn-xs" onclick={revertDraft}>
          恢复原配置
        </button>
        <button
          type="button"
          class="adm-btn adm-btn-xs adm-btn-primary"
          disabled={saving || Boolean(draftBlueprint && poolCheck && !poolCheck.canGenerate)}
          onclick={() => void handleSaveBlueprint()}
        >
          {saving ? '保存中…' : '立即保存'}
        </button>
      </div>
    </div>
  {/if}

  {#if loadError}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{loadError}</div>
    </div>
  {:else if loadingBank}
    <div class="adm-skeleton-grid" aria-busy="true">
      <div class="adm-skeleton-bar" style="block-size: 68px;"></div>
      <div class="adm-skeleton-bar" style="block-size: 68px;"></div>
      <div class="adm-skeleton-bar" style="block-size: 68px;"></div>
      <div class="adm-skeleton-bar" style="block-size: 68px;"></div>
    </div>
  {:else if loadedBank}
    <datalist id="adm-exam-tag-list">
      {#each availableExamTags as tg (tg)}
        <option value={tg}></option>
      {/each}
    </datalist>

    <!-- 蓝图摘要指标条 -->
    <div class="adm-kpi-strip" aria-label="蓝图实时汇总">
      <div class="adm-kpi">
        <span class="adm-kpi-label">题库总题池</span>
        <strong class="adm-kpi-val">{loadedBank.questions.length}</strong>
        <span class="adm-kpi-sub">{availableExamTags.length} 个考点标签</span>
      </div>

      <div class="adm-kpi">
        <span class="adm-kpi-label">每卷抽题数</span>
        <strong class="adm-kpi-val">{poolCheck?.totalRequired ?? 0}</strong>
        <span class="adm-kpi-sub">{bpSections.length} 个大题</span>
      </div>

      <div class="adm-kpi" class:is-warn={scoreMismatch}>
        <span class="adm-kpi-label">分值合计 / 卷面总分</span>
        <strong class="adm-kpi-val">
          {computedScoreSum} <span class="adm-kpi-slash">/</span> {bpTotalScore}
        </strong>
        {#if scoreMismatch}
          <button type="button" class="adm-link-btn" onclick={syncTotalScore}>
            一键对齐卷面总分 →
          </button>
        {:else}
          <span class="adm-kpi-sub">总分已对齐</span>
        {/if}
      </div>

      <div class="adm-kpi" class:is-warn={Boolean(poolCheck && !poolCheck.canGenerate)}>
        <span class="adm-kpi-label">题池充足性</span>
        <strong class="adm-kpi-val">
          {#if !draftBlueprint}
            未启用
          {:else if poolCheck?.canGenerate}
            <span class="adm-txt-ok">充足</span>
          {:else}
            <span class="adm-txt-danger">{poolCheck?.shortages.length ?? 0} 项不足</span>
          {/if}
        </strong>
        <span class="adm-kpi-sub">点击下方题池胶囊可直查对应题目</span>
      </div>
    </div>

    <!-- 蓝图元信息 -->
    <div class="adm-section">
      <div class="adm-bp-meta-grid">
        <label class="adm-field">
          <span class="adm-field-label">蓝图标题</span>
          <input type="text" class="adm-input" bind:value={bpTitle} />
        </label>
        <label class="adm-field">
          <span class="adm-field-label">卷面总分</span>
          <input type="number" min="1" step="1" class="adm-input adm-num" bind:value={bpTotalScore} />
        </label>
        <label class="adm-field">
          <span class="adm-field-label">考试时长（分钟）</span>
          <input type="number" min="5" step="5" class="adm-input adm-num" bind:value={bpDuration} />
        </label>
      </div>

      <label class="adm-field">
        <span class="adm-field-label">组卷说明（可选，展示在模拟卷说明区）</span>
        <input type="text" class="adm-input" bind:value={bpDescription} />
      </label>
    </div>

    <!-- 大题分值占比条 -->
    {#if bpSections.length > 0 && computedScoreSum > 0}
      <div class="adm-section">
        <div class="adm-section-head">
          <h2 class="adm-section-title">卷面分值占比</h2>
          <span class="adm-muted">共 {computedScoreSum} 分</span>
        </div>
        <div class="adm-stack-bar adm-stack-bar-lg" aria-hidden="true">
          {#each bpSections as sec (sec.id)}
            {@const secScore = Math.round((Number(sec.count) || 0) * (Number(sec.scorePerQuestion) || 0) * 10) / 10}
            {#if secScore > 0}
              <span
                class="adm-stack-seg {TYPE_BAR_CLASS[sec.type]}"
                style="inline-size: {(secScore / computedScoreSum) * 100}%;"
                title="{sec.title}：{secScore} 分"
              ></span>
            {/if}
          {/each}
        </div>
        <div class="adm-legend-row">
          {#each bpSections as sec (sec.id)}
            {@const secScore = Math.round((Number(sec.count) || 0) * (Number(sec.scorePerQuestion) || 0) * 10) / 10}
            <span class="adm-legend-item">
              <span class="adm-legend-dot {TYPE_BAR_CLASS[sec.type]}" aria-hidden="true"></span>
              <span>{sec.title}</span>
              <strong class="adm-num">{sec.count}题/{secScore}分</strong>
            </span>
          {/each}
        </div>
      </div>
    {/if}

    <!-- 大题配比编辑表 -->
    <div class="adm-section">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">大题配比与实时题池校验</h2>
        </div>
        <div class="adm-row-actions">
          <button type="button" class="adm-btn adm-btn-sm" onclick={addSection}>
            <AdminIcon name="plus" size={14} />
            <span>新增大题</span>
          </button>
        </div>
      </div>

      {#if bpSections.length === 0}
        <div class="adm-empty-box">
          <p class="adm-empty">
            该题库暂未配置模拟卷蓝图。点击「新增大题」即可创建；若原有蓝图被清空并保存，前台将关闭该题库的模拟卷入口。
          </p>
        </div>
      {:else}
        <div class="adm-table-wrap">
          <table class="adm-table adm-bp-table">
            <thead>
              <tr>
                <th class="adm-bp-col-title">大题标题</th>
                <th class="adm-bp-col-type">题型</th>
                <th class="adm-bp-col-tag">考点标签 (examTag)</th>
                <th class="adm-bp-col-num is-num">题量</th>
                <th class="adm-bp-col-num is-num">单题分值</th>
                <th class="adm-bp-col-sub is-num">小计</th>
                <th class="adm-bp-col-order is-center">保序</th>
                <th class="adm-bp-col-pool">题池校验</th>
                <th class="adm-bp-col-ops is-end">排序 / 操作</th>
              </tr>
            </thead>
            <tbody>
              {#each bpSections as sec, idx (sec.id)}
                {@const check = poolCheck?.sections[idx]}
                {@const secScore = Math.round((Number(sec.count) || 0) * (Number(sec.scorePerQuestion) || 0) * 10) / 10}
                <tr class:is-row-warn={check && !check.ok}>
                  <td>
                    <input
                      type="text"
                      class="adm-input adm-input-sm"
                      aria-label="第 {idx + 1} 大题标题"
                      value={sec.title}
                      oninput={(e) => updateSection(idx, { title: e.currentTarget.value })}
                    />
                  </td>
                  <td>
                    <select
                      class="adm-select adm-input-sm"
                      aria-label="第 {idx + 1} 大题题型"
                      value={sec.type}
                      onchange={(e) =>
                        updateSection(idx, { type: e.currentTarget.value as QuestionType })}
                    >
                      {#each QUESTION_TYPE_RAW_ORDER as t (t)}
                        <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
                      {/each}
                    </select>
                  </td>
                  <td>
                    <input
                      type="text"
                      class="adm-input adm-input-sm"
                      list="adm-exam-tag-list"
                      aria-label="第 {idx + 1} 大题考点标签"
                      placeholder="留空按题型抽题"
                      value={sec.examTag}
                      oninput={(e) => updateSection(idx, { examTag: e.currentTarget.value })}
                    />
                  </td>
                  <td class="is-num">
                    <input
                      type="number"
                      min="1"
                      class="adm-input adm-input-sm adm-input-num"
                      aria-label="第 {idx + 1} 大题题量"
                      value={sec.count}
                      oninput={(e) =>
                        updateSection(idx, {
                          count: Math.max(1, Math.floor(Number(e.currentTarget.value) || 1)),
                        })}
                    />
                  </td>
                  <td class="is-num">
                    <input
                      type="number"
                      min="0"
                      step="0.5"
                      class="adm-input adm-input-sm adm-input-num"
                      aria-label="第 {idx + 1} 大题单题分值"
                      value={sec.scorePerQuestion}
                      oninput={(e) =>
                        updateSection(idx, {
                          scorePerQuestion: Math.max(0, Number(e.currentTarget.value) || 0),
                        })}
                    />
                  </td>
                  <td class="is-num">
                    <span class="adm-num adm-cell-main">{secScore} 分</span>
                  </td>
                  <td class="is-center">
                    <input
                      type="checkbox"
                      aria-label="保持题库顺序"
                      checked={Boolean(sec.keepOrder)}
                      onchange={(e) =>
                        updateSection(idx, { keepOrder: e.currentTarget.checked })}
                    />
                  </td>
                  <td>
                    {#if check}
                      <button
                        type="button"
                        class="adm-pill adm-pill-btn"
                        class:is-ok={check.ok}
                        class:is-warn={!check.ok}
                        title="点击前往单题纠错查看该题池中的题目"
                        onclick={() => onInspectPool(selectedBankId, sec.type, sec.examTag)}
                      >
                        可用 {check.effectiveAvailable} / 需 {check.required}
                      </button>
                    {/if}
                  </td>
                  <td class="is-end">
                    <div class="adm-row-actions adm-nowrap">
                      <button
                        type="button"
                        class="adm-btn adm-btn-icon"
                        disabled={idx === 0}
                        aria-label="上移大题"
                        title="上移"
                        onclick={() => moveSection(idx, -1)}
                      >
                        <AdminIcon name="chevron-up" size={14} />
                      </button>
                      <button
                        type="button"
                        class="adm-btn adm-btn-icon"
                        disabled={idx === bpSections.length - 1}
                        aria-label="下移大题"
                        title="下移"
                        onclick={() => moveSection(idx, 1)}
                      >
                        <AdminIcon name="chevron-down" size={14} />
                      </button>
                      <button
                        type="button"
                        class="adm-btn adm-btn-icon"
                        aria-label="复制大题"
                        title="复制一行"
                        onclick={() => duplicateSection(idx)}
                      >
                        <AdminIcon name="copy" size={13} />
                      </button>
                      <button
                        type="button"
                        class="adm-btn adm-btn-icon adm-btn-danger"
                        aria-label="删除大题"
                        title="删除"
                        onclick={() => removeSection(idx)}
                      >
                        <AdminIcon name="trash" size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>

        {#if poolCheck && !poolCheck.canGenerate}
          <div class="adm-banner is-error" role="alert">
            <AdminIcon name="alert" size={16} />
            <div>
              题池校验未通过：
              {poolCheck.shortages
                .map((s) => `「${s.title}」需 ${s.required} 题，当前仅 ${s.effectiveAvailable} 题`)
                .join('；')}。
            </div>
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</section>

<!-- 试算抽卷预览弹窗 -->
<dialog
  bind:this={sampleDialogEl}
  class="eh-dialog eh-dialog-wide adm-dialog"
  closedby="any"
  aria-labelledby="admSampleTitle"
  onclose={() => {
    if (sampleResult) sampleResult = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <div>
        <h2 id="admSampleTitle" class="eh-modal-title">蓝图试算抽卷预览</h2>
        <span class="adm-cell-sub">
          仅按当前表单配置随机试抽，不写入学生端已生成的模拟卷
        </span>
      </div>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeSampleModal}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    {#if sampleResult}
      <div class="adm-sample-list">
        {#each sampleResult as secRes (secRes.section.id)}
          <div class="adm-sample-sec">
            <div class="adm-sample-sec-head">
              <strong>{secRes.section.title}</strong>
              <span class="adm-muted">
                抽中 {secRes.picked.length} / {secRes.section.count} 题 · 单题 {secRes.section.scorePerQuestion} 分
                {#if secRes.section.keepOrder}· 保序{/if}
              </span>
            </div>
            {#if secRes.shortage > 0}
              <div class="adm-banner is-error">
                <AdminIcon name="alert" size={14} />
                <span>缺少 {secRes.shortage} 题，无法满足当前配比</span>
              </div>
            {/if}
            <ol class="adm-sample-qs">
              {#each secRes.picked as q (q.id)}
                <li>
                  <code class="adm-mono">{q.id}</code>
                  <span class="adm-sample-stem">{q.stem.slice(0, 110)}</span>
                </li>
              {/each}
            </ol>
          </div>
        {/each}
      </div>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" onclick={runDryRunPreview}>
        <AdminIcon name="shuffle" size={14} />
        <span>再抽一套</span>
      </button>
      <button type="button" class="adm-btn adm-btn-primary" onclick={closeSampleModal}>
        关闭预览
      </button>
    </div>
  </div>
</dialog>
