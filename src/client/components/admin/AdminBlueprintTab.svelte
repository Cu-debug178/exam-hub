<script lang="ts">
  import type { ExamBank, ExamBlueprint, ExamBlueprintSection, QuestionType } from '../../../shared/types';
  import {
    fetchAdminBankDetail,
    saveAdminBlueprint,
    type AdminCatalogResponse,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_BOOK_ORDER, QUESTION_TYPE_FULL_LABELS } from '../../lib/banks';
  import { evaluateMockPool } from '../../lib/mock-sources';
  import { showToast } from '../../lib/modern-ui';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    onMutated: () => Promise<void>;
  }

  let { catalogData, onMutated }: Props = $props();

  let selectedBankId = $state('');
  let loadedBank = $state<ExamBank | null>(null);
  let loadingBank = $state(false);
  let saving = $state(false);
  let loadError = $state<string | null>(null);

  let bpTitle = $state('');
  let bpTotalScore = $state(100);
  let bpDuration = $state(100);
  let bpDescription = $state('');
  let bpSections = $state<ExamBlueprintSection[]>([]);

  let allBanksList = $derived.by(() => {
    const out: Array<{ id: string; title: string; hasExamBlueprint?: boolean }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      for (const b of subj.banks) {
        out.push({ id: b.id, title: `${subj.shortName} · ${b.title}`, hasExamBlueprint: b.hasExamBlueprint });
      }
    }
    return out;
  });

  // Default to the first blueprint-bearing bank once catalog loads.
  $effect(() => {
    if (!selectedBankId && allBanksList.length > 0) {
      const firstBp = allBanksList.find((b) => b.hasExamBlueprint) ?? allBanksList[0];
      selectedBankId = firstBp.id;
    }
  });

  async function loadTargetBank(bankId: string) {
    if (!bankId) return;
    loadingBank = true;
    loadError = null;
    try {
      const detail = await fetchAdminBankDetail(bankId);
      loadedBank = detail.bank;
      const bp = detail.bank.examBlueprint;
      if (bp) {
        bpTitle = bp.title;
        bpTotalScore = bp.totalScore;
        bpDuration = bp.durationMinutes;
        bpDescription = bp.description ?? '';
        bpSections = bp.sections.map((s) => ({ ...s }));
      } else {
        bpTitle = `${detail.bank.title} · 模拟卷`;
        bpTotalScore = 100;
        bpDuration = 100;
        bpDescription = '';
        bpSections = [];
      }
    } catch (err) {
      loadError = err instanceof Error ? err.message : '加载题库失败';
      loadedBank = null;
    } finally {
      loadingBank = false;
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

  let poolCheck = $derived(
    loadedBank && draftBlueprint
      ? evaluateMockPool(draftBlueprint, [loadedBank], [])
      : null
  );

  let computedScoreSum = $derived(
    Math.round(
      bpSections.reduce((sum, s) => sum + (Number(s.count) || 0) * (Number(s.scorePerQuestion) || 0), 0) * 10
    ) / 10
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

  function updateSection(idx: number, patch: Partial<ExamBlueprintSection>) {
    const next = [...bpSections];
    const merged = { ...next[idx], ...patch };
    merged.totalScore = Math.round((Number(merged.count) || 0) * (Number(merged.scorePerQuestion) || 0) * 10) / 10;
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

  async function handleSaveBlueprint() {
    if (!selectedBankId || saving) return;
    if (draftBlueprint && poolCheck && !poolCheck.canGenerate) {
      showToast('存在题池数量不足的大题，请调整抽题数或先补充题目', 3400);
      return;
    }

    saving = true;
    try {
      await saveAdminBlueprint(selectedBankId, draftBlueprint);
      showToast(draftBlueprint ? '模拟卷蓝图已保存并生效' : '已清除该题库的模拟卷蓝图');
      await Promise.all([loadTargetBank(selectedBankId), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存蓝图失败', 3400);
    } finally {
      saving = false;
    }
  }
</script>

<section class="admin-section" aria-labelledby="admin-bp-title">
  <div class="admin-sec-head">
    <h1 id="admin-bp-title" class="admin-sec-title">模拟卷蓝图管理</h1>
    <div class="admin-head-actions">
      <select class="admin-select" aria-label="选择题库" bind:value={selectedBankId}>
        {#each allBanksList as b (b.id)}
          <option value={b.id}>{b.title}</option>
        {/each}
      </select>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={saving || loadingBank || !loadedBank || Boolean(draftBlueprint && poolCheck && !poolCheck.canGenerate)}
        onclick={() => void handleSaveBlueprint()}
      >
        {saving ? '保存中…' : '保存蓝图'}
      </button>
    </div>
  </div>

  {#if loadError}
    <div class="admin-alert is-error" role="alert">{loadError}</div>
  {:else if loadingBank}
    <p class="admin-empty">正在加载题库蓝图与题池…</p>
  {:else if loadedBank}
    <datalist id="admin-exam-tag-list">
      {#each availableExamTags as tg (tg)}
        <option value={tg}></option>
      {/each}
    </datalist>

    <div class="admin-block">
      <div class="admin-bp-meta-grid">
        <label class="admin-field">
          <span class="admin-field-label">蓝图标题</span>
          <input type="text" class="admin-input" bind:value={bpTitle} />
        </label>
        <label class="admin-field">
          <span class="admin-field-label">卷面总分</span>
          <input type="number" min="1" step="1" class="admin-input" bind:value={bpTotalScore} />
        </label>
        <label class="admin-field">
          <span class="admin-field-label">考试时长（分钟）</span>
          <input type="number" min="5" step="5" class="admin-input" bind:value={bpDuration} />
        </label>
      </div>

      <label class="admin-field">
        <span class="admin-field-label">组卷说明（可选）</span>
        <input type="text" class="admin-input" bind:value={bpDescription} />
      </label>
    </div>

    <div class="admin-block">
      <div class="admin-block-head">
        <div>
          <h2 class="admin-block-title">大题配比与实时题池校验</h2>
          <span class="admin-muted">
            当前题库共 {loadedBank.questions.length} 题 · 已配 {poolCheck?.totalRequired ?? 0} 题 ·
            分值合计 <strong>{computedScoreSum}</strong> / {bpTotalScore} 分
            {#if bpSections.length > 0 && computedScoreSum !== bpTotalScore}
              <span class="admin-mistake-num">（总分未对齐）</span>
            {/if}
          </span>
        </div>
        <button type="button" class="btn btn-sm" onclick={addSection}>+ 新增大题</button>
      </div>

      {#if bpSections.length === 0}
        <p class="admin-empty">该题库暂未配置模拟卷蓝图，点击「+ 新增大题」即可创建，保存后清空则关闭模拟卷。</p>
      {:else}
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>大题标题</th>
                <th>题型</th>
                <th>考点标签 (examTag)</th>
                <th>题量</th>
                <th>单题分值</th>
                <th>保序</th>
                <th>题池校验</th>
                <th>排序 / 删除</th>
              </tr>
            </thead>
            <tbody>
              {#each bpSections as sec, idx (sec.id)}
                {@const check = poolCheck?.sections[idx]}
                <tr class:is-row-warn={check && !check.ok}>
                  <td>
                    <input
                      type="text"
                      class="admin-input admin-input-sm"
                      value={sec.title}
                      oninput={(e) => updateSection(idx, { title: e.currentTarget.value })}
                    />
                  </td>
                  <td>
                    <select
                      class="admin-select admin-input-sm"
                      value={sec.type}
                      onchange={(e) =>
                        updateSection(idx, { type: e.currentTarget.value as QuestionType })}
                    >
                      {#each QUESTION_TYPE_BOOK_ORDER as t (t)}
                        <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
                      {/each}
                    </select>
                  </td>
                  <td>
                    <input
                      type="text"
                      class="admin-input admin-input-sm"
                      list="admin-exam-tag-list"
                      placeholder="留空则按题型抽题"
                      value={sec.examTag}
                      oninput={(e) => updateSection(idx, { examTag: e.currentTarget.value })}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min="1"
                      class="admin-input admin-input-num"
                      value={sec.count}
                      oninput={(e) =>
                        updateSection(idx, { count: Math.max(1, Number(e.currentTarget.value) || 1) })}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      step="0.5"
                      class="admin-input admin-input-num"
                      value={sec.scorePerQuestion}
                      oninput={(e) =>
                        updateSection(idx, {
                          scorePerQuestion: Math.max(0, Number(e.currentTarget.value) || 0),
                        })}
                    />
                  </td>
                  <td>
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
                      <span class="admin-pill" class:is-ok={check.ok} class:is-warn={!check.ok}>
                        可用 {check.effectiveAvailable} / 需 {check.required}
                      </span>
                    {/if}
                  </td>
                  <td>
                    <div class="admin-row-ops">
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={idx === 0}
                        aria-label="上移"
                        onclick={() => moveSection(idx, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={idx === bpSections.length - 1}
                        aria-label="下移"
                        onclick={() => moveSection(idx, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        onclick={() => removeSection(idx)}
                      >
                        删
                      </button>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>

        {#if poolCheck && !poolCheck.canGenerate}
          <div class="admin-alert is-error" role="alert">
            题池校验未通过：
            {poolCheck.shortages
              .map((s) => `「${s.title}」需 ${s.required} 题，当前仅 ${s.effectiveAvailable} 题`)
              .join('；')}。
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</section>
