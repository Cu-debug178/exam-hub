<script lang="ts">
  import type { Question, QuestionType } from '../../../shared/types';
  import {
    createAdminQuestion,
    deleteAdminQuestion,
    searchAdminQuestions,
    updateAdminQuestion,
    type AdminCatalogResponse,
    type AdminQuestionSearchItem,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_BOOK_ORDER, QUESTION_TYPE_FULL_LABELS, QUESTION_TYPE_LABELS } from '../../lib/banks';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import RichText from '../RichText.svelte';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    jumpTarget?: { bankId: string; qid: string; seq: number } | null;
    onMutated: () => Promise<void>;
  }

  let { catalogData, jumpTarget = null, onMutated }: Props = $props();

  let filterBankId = $state('');
  let filterTopic = $state('');
  let filterType = $state('');
  let filterTag = $state('');
  let filterKeyword = $state('');

  let results = $state<AdminQuestionSearchItem[]>([]);
  let totalCount = $state(0);
  let facetTopics = $state<string[]>([]);
  let facetTags = $state<string[]>([]);
  let searching = $state(false);
  let searchError = $state<string | null>(null);

  // Editor modal state
  let editorOpen = $state(false);
  let editorMode = $state<'create' | 'edit'>('edit');
  let editorBankId = $state('');
  let editorOriginalQid = $state('');
  let saving = $state(false);

  let formId = $state('');
  let formType = $state<QuestionType>('single');
  let formTopic = $state('');
  let formExamTag = $state('');
  let formSource = $state('');
  let formTagsText = $state('');
  let formStem = $state('');
  let formOptions = $state<Array<{ key: string; text: string }>>([]);
  let formCorrectAnswer = $state('');
  let formPointsText = $state('');
  let formBrief = $state('');
  let formDetail = $state('');

  let deleteTarget = $state<AdminQuestionSearchItem | null>(null);
  let deleting = $state(false);

  let editorDialogEl = $state<HTMLDialogElement | null>(null);
  let deleteDialogEl = $state<HTMLDialogElement | null>(null);

  let allBanksList = $derived.by(() => {
    const out: Array<{ id: string; title: string }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      for (const b of subj.banks) {
        out.push({ id: b.id, title: `${subj.shortName} · ${b.title}` });
      }
    }
    return out;
  });

  async function runSearch() {
    searching = true;
    searchError = null;
    try {
      const res = await searchAdminQuestions({
        bankId: filterBankId || undefined,
        topic: filterTopic || undefined,
        type: filterType || undefined,
        tag: filterTag || undefined,
        q: filterKeyword.trim() || undefined,
        limit: 80,
      });
      results = res.items;
      totalCount = res.total;
      facetTopics = res.facets.topics;
      facetTags = res.facets.tags;
    } catch (err) {
      searchError = err instanceof Error ? err.message : '检索题目失败';
    } finally {
      searching = false;
    }
  }

  $effect(() => {
    void filterBankId;
    void filterTopic;
    void filterType;
    void filterTag;
    void runSearch();
  });

  // Handle jump from Overview Top 10 Mistakes ("去纠错").
  let lastHandledJumpSeq = 0;
  $effect(() => {
    const target = jumpTarget;
    if (!target || target.seq === lastHandledJumpSeq) return;
    lastHandledJumpSeq = target.seq;
    filterBankId = target.bankId;
    filterTopic = '';
    filterType = '';
    filterTag = '';
    filterKeyword = target.qid;
    void searchAdminQuestions({ bankId: target.bankId, q: target.qid, limit: 20 }).then((res) => {
      results = res.items;
      totalCount = res.total;
      facetTopics = res.facets.topics;
      facetTags = res.facets.tags;
      const exact = res.items.find(
        (it) => it.bankId === target.bankId && it.question.id === target.qid
      );
      if (exact) {
        openEditModal(exact);
      }
    });
  });

  $effect(() => {
    const dlg = editorDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (editorOpen && !dlg.open) openDialog(dlg);
    else if (!editorOpen && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = deleteDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (deleteTarget && !dlg.open) openDialog(dlg);
    else if (!deleteTarget && dlg.open) void closeDialog(dlg);
  });

  function openCreateModal() {
    const defaultBank = filterBankId || allBanksList[0]?.id || '';
    if (!defaultBank) {
      showToast('请先在目录中确保至少存在一个题库');
      return;
    }
    editorMode = 'create';
    editorBankId = defaultBank;
    editorOriginalQid = '';
    formId = `${defaultBank}-${Date.now().toString(36).slice(-4)}`;
    formType = 'single';
    formTopic = filterTopic || facetTopics[0] || '';
    formExamTag = '';
    formSource = '';
    formTagsText = '';
    formStem = '';
    formOptions = [
      { key: 'A', text: '' },
      { key: 'B', text: '' },
      { key: 'C', text: '' },
      { key: 'D', text: '' },
    ];
    formCorrectAnswer = 'A';
    formPointsText = '';
    formBrief = '';
    formDetail = '';
    editorOpen = true;
  }

  function openEditModal(item: AdminQuestionSearchItem) {
    const q = item.question;
    editorMode = 'edit';
    editorBankId = item.bankId;
    editorOriginalQid = q.id;
    formId = q.id;
    formType = q.type;
    formTopic = q.topic ?? '';
    formExamTag = q.examTag ?? '';
    formSource = q.source ?? '';
    formTagsText = (q.tags ?? []).join(', ');
    formStem = q.stem ?? '';
    formOptions = (q.options ?? []).map((o) => ({ key: o.key, text: o.text }));
    formCorrectAnswer = Array.isArray(q.correctAnswer)
      ? q.correctAnswer.join(q.type === 'multi' ? ',' : '\n')
      : String(q.correctAnswer ?? '');
    formPointsText = (q.answerFormats?.points ?? []).join('\n');
    formBrief = q.answerFormats?.brief ?? '';
    formDetail = q.answerFormats?.detail ?? '';
    editorOpen = true;
  }

  function closeEditorModal() {
    editorOpen = false;
    if (editorDialogEl?.open) void closeDialog(editorDialogEl);
  }

  function addOptionRow() {
    const nextLetter = String.fromCharCode(65 + formOptions.length);
    formOptions = [...formOptions, { key: nextLetter, text: '' }];
  }

  function removeOptionRow(idx: number) {
    formOptions = formOptions.filter((_, i) => i !== idx);
  }

  function handleTypeChange(nextType: QuestionType) {
    formType = nextType;
    if (nextType === 'judge' && formOptions.length === 0) {
      formOptions = [
        { key: 'T', text: '正确' },
        { key: 'F', text: '错误' },
      ];
    } else if ((nextType === 'single' || nextType === 'multi') && formOptions.length === 0) {
      formOptions = [
        { key: 'A', text: '' },
        { key: 'B', text: '' },
        { key: 'C', text: '' },
        { key: 'D', text: '' },
      ];
    }
  }

  function buildQuestionFromForm(): Question {
    const tags = formTagsText
      .split(/[,，、;；]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const points = formPointsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    let correctAnswer: string | string[];
    if (formType === 'multi') {
      correctAnswer = formCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    } else if (formType === 'blank') {
      correctAnswer = formCorrectAnswer
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      correctAnswer = formCorrectAnswer.trim();
    }

    const usesOptions = formType === 'single' || formType === 'multi' || formType === 'judge';
    const cleanOptions = usesOptions
      ? formOptions
          .map((o) => ({ key: o.key.trim(), text: o.text.trim() }))
          .filter((o) => o.key.length > 0)
      : [];

    return {
      id: formId.trim(),
      type: formType,
      topic: formTopic.trim(),
      ...(formExamTag.trim() ? { examTag: formExamTag.trim() } : {}),
      ...(formSource.trim() ? { source: formSource.trim() } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      stem: formStem.trim(),
      options: cleanOptions,
      correctAnswer,
      answerFormats: {
        points,
        brief: formBrief.trim(),
        detail: formDetail.trim(),
      },
    };
  }

  async function handleSaveQuestion(e: SubmitEvent) {
    e.preventDefault();
    if (saving || !editorBankId) return;
    const payload = buildQuestionFromForm();
    if (!payload.id || !payload.topic || !payload.stem) {
      showToast('请填写题目 ID、章节和题干');
      return;
    }

    saving = true;
    try {
      if (editorMode === 'create') {
        await createAdminQuestion(editorBankId, payload);
        showToast(`已新增题目 ${payload.id} 并立即生效`);
      } else {
        await updateAdminQuestion(editorBankId, editorOriginalQid, payload);
        showToast(`已保存题目 ${payload.id} 并立即生效`);
      }
      closeEditorModal();
      await Promise.all([runSearch(), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存题目失败', 3400);
    } finally {
      saving = false;
    }
  }

  async function confirmDeleteQuestion() {
    if (!deleteTarget || deleting) return;
    deleting = true;
    const target = deleteTarget;
    try {
      await deleteAdminQuestion(target.bankId, target.question.id);
      deleteTarget = null;
      if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
      showToast(`已删除题目 ${target.question.id}`);
      await Promise.all([runSearch(), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败', 3200);
    } finally {
      deleting = false;
    }
  }

  let previewPoints = $derived(
    formPointsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  let previewTags = $derived(
    formTagsText
      .split(/[,，、;；]/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
</script>

<section class="admin-section" aria-labelledby="admin-questions-title">
  <div class="admin-sec-head">
    <h1 id="admin-questions-title" class="admin-sec-title">单题检索与在线纠错</h1>
    <button type="button" class="btn btn-primary btn-sm" onclick={openCreateModal}>
      + 新增题目
    </button>
  </div>

  <!-- 筛选工具栏 -->
  <form
    class="admin-filter-grid"
    onsubmit={(e) => {
      e.preventDefault();
      void runSearch();
    }}
  >
    <select class="admin-select" aria-label="选择题库" bind:value={filterBankId}>
      <option value="">全部题库</option>
      {#each allBanksList as b (b.id)}
        <option value={b.id}>{b.title}</option>
      {/each}
    </select>

    <select class="admin-select" aria-label="选择章节" bind:value={filterTopic}>
      <option value="">全部章节</option>
      {#each facetTopics as topic (topic)}
        <option value={topic}>{topic}</option>
      {/each}
    </select>

    <select class="admin-select" aria-label="选择题型" bind:value={filterType}>
      <option value="">全部题型</option>
      {#each QUESTION_TYPE_BOOK_ORDER as t (t)}
        <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
      {/each}
    </select>

    <select class="admin-select" aria-label="选择标签" bind:value={filterTag}>
      <option value="">全部标签</option>
      {#each facetTags as tag (tag)}
        <option value={tag}>{tag}</option>
      {/each}
    </select>

    <div class="admin-search-inline">
      <input
        type="search"
        class="admin-input"
        placeholder="按题号 / 题干 / 解析 / 标签搜索…"
        bind:value={filterKeyword}
      />
      <button type="submit" class="btn btn-sm" disabled={searching}>
        {searching ? '检索中…' : '搜索'}
      </button>
    </div>
  </form>

  {#if searchError}
    <div class="admin-alert is-error" role="alert">{searchError}</div>
  {/if}

  <div class="admin-block">
    <div class="admin-block-head">
      <span class="admin-muted">
        共匹配 <strong>{totalCount}</strong> 题（当前展示前 {results.length} 题）
      </span>
    </div>

    {#if results.length === 0}
      <p class="admin-empty">{searching ? '正在检索题库…' : '没有符合条件的题目'}</p>
    {:else}
      <div class="admin-table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>题号 / 题库</th>
              <th>题型</th>
              <th>章节与标签</th>
              <th>题干</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {#each results as item (`${item.bankId}:${item.question.id}`)}
              <tr>
                <td>
                  <div class="admin-cell-strong">{item.question.id}</div>
                  <div class="admin-cell-sub">{item.bankId}</div>
                </td>
                <td>
                  <span class="admin-pill">{QUESTION_TYPE_LABELS[item.question.type]}</span>
                </td>
                <td class="admin-cell-topic">
                  <div>{item.question.topic}</div>
                  {#if item.question.examTag}
                    <div class="admin-cell-sub">考点：{item.question.examTag}</div>
                  {/if}
                  {#if item.question.tags?.length}
                    <div class="admin-mini-tags">
                      {#each item.question.tags as tg (tg)}
                        <span class="admin-mini-tag">{tg}</span>
                      {/each}
                    </div>
                  {/if}
                </td>
                <td class="admin-cell-stem">{item.question.stem.slice(0, 140)}</td>
                <td>
                  <div class="admin-row-ops">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onclick={() => openEditModal(item)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      onclick={() => (deleteTarget = item)}
                    >
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</section>

<!-- 单题编辑 / 新增弹窗（左侧表单 + 右侧 RichText 实时预览图片与代码） -->
<dialog
  bind:this={editorDialogEl}
  class="eh-dialog eh-dialog-admin-editor"
  closedby="any"
  aria-labelledby="qEditorHeading"
  onclose={() => {
    if (editorOpen) editorOpen = false;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="qEditorHeading" class="eh-modal-title">
        {editorMode === 'create' ? '新增题目' : `在线纠错 · ${editorOriginalQid}`}
      </h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeEditorModal}>
        ✕
      </button>
    </div>

    <form class="admin-editor-split" onsubmit={(e) => void handleSaveQuestion(e)}>
      <!-- 左侧表单 -->
      <div class="admin-editor-form">
        <div class="admin-form-row-2">
          <label class="admin-field">
            <span class="admin-field-label">所属题库</span>
            <select
              class="admin-select"
              disabled={editorMode === 'edit'}
              bind:value={editorBankId}
            >
              {#each allBanksList as b (b.id)}
                <option value={b.id}>{b.title}</option>
              {/each}
            </select>
          </label>

          <label class="admin-field">
            <span class="admin-field-label">题目 ID</span>
            <input type="text" class="admin-input" required bind:value={formId} />
          </label>
        </div>

        <div class="admin-form-row-2">
          <label class="admin-field">
            <span class="admin-field-label">题型</span>
            <select
              class="admin-select"
              value={formType}
              onchange={(e) => handleTypeChange(e.currentTarget.value as QuestionType)}
            >
              {#each QUESTION_TYPE_BOOK_ORDER as t (t)}
                <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
              {/each}
            </select>
          </label>

          <label class="admin-field">
            <span class="admin-field-label">期末考点 (examTag)</span>
            <input type="text" class="admin-input" placeholder="如：单选 / 客观高频考点" bind:value={formExamTag} />
          </label>
        </div>

        <label class="admin-field">
          <span class="admin-field-label">章节 / 专题 (topic)</span>
          <input type="text" class="admin-input" required bind:value={formTopic} />
        </label>

        <div class="admin-form-row-2">
          <label class="admin-field">
            <span class="admin-field-label">知识点标签 (tags，逗号分隔)</span>
            <input type="text" class="admin-input" placeholder="缺陷管理, 边界值" bind:value={formTagsText} />
          </label>

          <label class="admin-field">
            <span class="admin-field-label">来源 (source，可选)</span>
            <input type="text" class="admin-input" placeholder="章节测验 / 教材原题" bind:value={formSource} />
          </label>
        </div>

        <label class="admin-field">
          <span class="admin-field-label">题干（支持 Markdown 图片 `![说明](/images/...)` 与代码块）</span>
          <textarea class="admin-textarea" rows="4" required bind:value={formStem}></textarea>
        </label>

        {#if formType === 'single' || formType === 'multi' || formType === 'judge'}
          <div class="admin-field">
            <div class="admin-field-head">
              <span class="admin-field-label">选项</span>
              <button type="button" class="mock-src-link" onclick={addOptionRow}>+ 添加选项</button>
            </div>
            <div class="admin-opt-editor">
              {#each formOptions as opt, idx (idx)}
                <div class="admin-opt-row">
                  <input
                    type="text"
                    class="admin-input admin-opt-key"
                    value={opt.key}
                    oninput={(e) => {
                      const next = [...formOptions];
                      next[idx] = { ...next[idx], key: e.currentTarget.value };
                      formOptions = next;
                    }}
                  />
                  <input
                    type="text"
                    class="admin-input"
                    value={opt.text}
                    placeholder="选项内容"
                    oninput={(e) => {
                      const next = [...formOptions];
                      next[idx] = { ...next[idx], text: e.currentTarget.value };
                      formOptions = next;
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-label="删除选项"
                    onclick={() => removeOptionRow(idx)}
                  >
                    删
                  </button>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        <label class="admin-field">
          <span class="admin-field-label">
            标准答案
            {#if formType === 'multi'}（逗号分隔，如 A,C）{:else if formType === 'blank'}（每空一行）{:else if formType === 'judge'}（T 或 F）{/if}
          </span>
          {#if formType === 'blank'}
            <textarea class="admin-textarea" rows="2" bind:value={formCorrectAnswer}></textarea>
          {:else}
            <input type="text" class="admin-input" bind:value={formCorrectAnswer} />
          {/if}
        </label>

        <label class="admin-field">
          <span class="admin-field-label">分点要点 (points，每行一条)</span>
          <textarea class="admin-textarea" rows="3" bind:value={formPointsText}></textarea>
        </label>

        <label class="admin-field">
          <span class="admin-field-label">核心速记 (brief)</span>
          <input type="text" class="admin-input" bind:value={formBrief} />
        </label>

        <label class="admin-field">
          <span class="admin-field-label">完整解析 (detail，支持图片与代码块)</span>
          <textarea class="admin-textarea" rows="5" bind:value={formDetail}></textarea>
        </label>

        <div class="eh-modal-foot">
          <button type="button" class="btn" onclick={closeEditorModal}>取消</button>
          <button type="submit" class="btn btn-primary" disabled={saving}>
            {saving ? '保存中…' : '保存并立即生效'}
          </button>
        </div>
      </div>

      <!-- 右侧实时 RichText 预览 -->
      <aside class="admin-editor-preview" aria-label="实时预览">
        <div class="admin-preview-label">实时渲染预览（RichText）</div>

        <div class="admin-preview-block">
          <div class="ans-section-label">题干预览</div>
          {#if formStem.trim()}
            <RichText text={formStem} />
          {:else}
            <p class="admin-muted">输入题干后在此实时预览图片与代码块…</p>
          {/if}
        </div>

        {#if previewPoints.length > 0}
          <div class="admin-preview-block">
            <div class="ans-section-label">分点预览</div>
            <ul class="eh-points-list">
              {#each previewPoints as pt, i (i)}
                <li class="eh-point-item">
                  <span class="eh-point-bullet" aria-hidden="true"></span>
                  <div class="min-w-0 flex-1"><RichText text={pt} /></div>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if formDetail.trim()}
          <div class="admin-preview-block">
            <div class="ans-section-label">完整解析预览</div>
            <RichText text={formDetail} />
          </div>
        {/if}

        {#if previewTags.length > 0}
          <div class="admin-preview-block">
            <div class="ans-tags-row">
              {#each previewTags as tg (tg)}
                <span class="ans-tag-chip">{tg}</span>
              {/each}
            </div>
          </div>
        {/if}
      </aside>
    </form>
  </div>
</dialog>

<!-- 删除单题确认弹窗 -->
<dialog
  bind:this={deleteDialogEl}
  class="eh-dialog"
  closedby="any"
  aria-labelledby="delQHeading"
  onclose={() => {
    if (deleteTarget) deleteTarget = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="delQHeading" class="eh-modal-title">删除题目</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={() => {
          deleteTarget = null;
          if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
        }}
      >
        ✕
      </button>
    </div>

    <p class="gen-paper-lead">
      确定从题库 <code>{deleteTarget?.bankId ?? ''}</code> 中永久删除题目 <strong>{deleteTarget?.question.id ?? ''}</strong> 吗？删除前将自动保存一份历史版本快照。
    </p>

    <div class="eh-modal-foot">
      <button
        type="button"
        class="btn"
        onclick={() => {
          deleteTarget = null;
          if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
        }}
      >
        取消
      </button>
      <button
        type="button"
        class="btn btn-danger"
        disabled={deleting}
        onclick={() => void confirmDeleteQuestion()}
      >
        {deleting ? '删除中…' : '确认删除'}
      </button>
    </div>
  </div>
</dialog>
