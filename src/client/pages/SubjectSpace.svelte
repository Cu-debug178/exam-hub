<script lang="ts">
  import type { ExamBank, QuestionType, StudyMode } from '../../shared/types';
  import {
    AUTHORITATIVE_MOCK_ID,
    computeBankTypeStats,
    computeSubjectStats,
    loadExamBankById,
    pickBookColor,
    QUESTION_TYPE_BOOK_COLORS,
    QUESTION_TYPE_BOOK_ORDER,
    QUESTION_TYPE_FULL_LABELS,
    type CatalogBankEntry,
    type CatalogSubject,
    type ProgressStats,
  } from '../lib/banks';
  import { closeDialog, openDialog, showToast, wireDialog } from '../lib/modern-ui';
  import {
    getMockPaperAnsweredCount,
    getMockPaperProgressPct,
    mockPaperStore,
    type SavedMockPaper,
  } from '../stores/mock-papers.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    subject: CatalogSubject;
    onOpenFullBank: (bankId: string, mode?: StudyMode) => void;
    onOpenTypeBook: (bankId: string, type: QuestionType) => void;
    onGenerateMockPaper: (bankId: string) => void;
    onOpenSavedMockPaper: (paper: SavedMockPaper) => void;
    onResumeLast: (examId: string, mode: StudyMode, qid: string | null) => void;
  }

  let {
    subject,
    onOpenFullBank,
    onOpenTypeBook,
    onGenerateMockPaper,
    onOpenSavedMockPaper,
    onResumeLast,
  }: Props = $props();

  let loadedPrimaryBank = $state<ExamBank | null>(null);
  let generating = $state(false);
  let previewOpen = $state(false);
  let deleteTarget = $state<SavedMockPaper | null>(null);

  let previewDialogEl = $state<HTMLDialogElement | null>(null);
  let deleteDialogEl = $state<HTMLDialogElement | null>(null);

  // Authoritative mock bank (if present) stays #1 per product rules; primary full bank is the main pool.
  let authoritativeMockBank = $derived<CatalogBankEntry | null>(
    subject.banks.find((b) => b.id === AUTHORITATIVE_MOCK_ID) ?? null
  );
  let primaryBankEntry = $derived<CatalogBankEntry | null>(
    subject.banks.find((b) => b.id !== AUTHORITATIVE_MOCK_ID) ?? subject.banks[0] ?? null
  );

  // Lazily load the static bank JSON once so each question-type book displays real per-type progress
  // and the mock generator dialog shows accurate blueprint section breakdowns.
  $effect(() => {
    const target = primaryBankEntry;
    if (!target) {
      loadedPrimaryBank = null;
      return;
    }
    let cancelled = false;
    void loadExamBankById(target.id)
      .then((bank) => {
        if (!cancelled) loadedPrimaryBank = bank;
      })
      .catch(() => {
        // Catalog metadata still renders all type books without layout shift even if offline.
      });
    return () => {
      cancelled = true;
    };
  });

  // Wire & sync Blueprint Preview native <dialog>
  $effect(() => {
    const dlg = previewDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (previewOpen && !dlg.open) {
      openDialog(dlg);
    } else if (!previewOpen && dlg.open) {
      void closeDialog(dlg);
    }
  });

  // Wire & sync Delete Confirmation native <dialog>
  $effect(() => {
    const dlg = deleteDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (deleteTarget && !dlg.open) {
      openDialog(dlg);
    } else if (!deleteTarget && dlg.open) {
      void closeDialog(dlg);
    }
  });

  let subjectStats = $derived(
    computeSubjectStats(subject, (id) => syncStore.getExamStats(id))
  );

  let primaryStats = $derived.by<ProgressStats>(() => {
    const entry = primaryBankEntry;
    if (!entry) return { total: 0, answered: 0, correct: 0, mistakes: 0, mastered: 0, pct: 0 };
    const s = syncStore.getExamStats(entry.id);
    const total = Math.max(1, entry.questionCount);
    const answered = Math.min(entry.questionCount, s.answered);
    return {
      total: entry.questionCount,
      answered,
      correct: s.correct,
      mistakes: s.mistakes,
      mastered: s.mastered,
      pct: Math.min(100, Math.round((answered / total) * 100)),
    };
  });

  let perTypeStats = $derived.by(() => {
    if (!loadedPrimaryBank || loadedPrimaryBank.id !== primaryBankEntry?.id) return null;
    return computeBankTypeStats(loadedPrimaryBank, (examId, qid) =>
      syncStore.getQuestionState(examId, qid)
    );
  });

  // Build ordered per-type book descriptors from catalog metadata (immediate, zero CLS) + live stats.
  let typeBooks = $derived.by(() => {
    const entry = primaryBankEntry;
    if (!entry) return [] as Array<{ type: QuestionType; title: string; count: number; answered: number; pct: number; color: string }>;
    const list: Array<{
      type: QuestionType;
      title: string;
      count: number;
      answered: number;
      pct: number;
      color: string;
    }> = [];

    for (const qType of QUESTION_TYPE_BOOK_ORDER) {
      const live = perTypeStats?.[qType];
      const count = live ? live.total : (entry.typeCounts?.[qType] ?? 0);
      if (count <= 0) continue;
      list.push({
        type: qType,
        title: QUESTION_TYPE_FULL_LABELS[qType],
        count,
        answered: live?.answered ?? 0,
        pct: live?.pct ?? 0,
        color: QUESTION_TYPE_BOOK_COLORS[qType],
      });
    }
    return list;
  });

  let hasBlueprint = $derived(
    Boolean(
      primaryBankEntry?.hasExamBlueprint ||
        (loadedPrimaryBank?.examBlueprint && loadedPrimaryBank.examBlueprint.sections.length > 0)
    )
  );

  let blueprint = $derived(loadedPrimaryBank?.examBlueprint ?? null);

  let blueprintQuestionCount = $derived.by(() => {
    if (!blueprint) return 0;
    return blueprint.sections.reduce((acc, s) => acc + s.count, 0);
  });

  let savedPapers = $derived(mockPaperStore.listBySubject(subject.id));

  let subjectResumeAnchor = $derived.by(() => {
    const { lastExamId, lastMode, lastQid } = syncStore.settings;
    if (!lastExamId) return null;
    const belongs = subject.banks.some((b) => b.id === lastExamId);
    if (!belongs) return null;
    return {
      examId: lastExamId,
      mode: lastMode ?? 'practice',
      qid: lastQid,
    };
  });

  function formatShortTime(ts: number): string {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const min = String(d.getMinutes()).padStart(2, '0');
      return `${mm}/${dd} ${hh}:${min}`;
    } catch {
      return '';
    }
  }

  async function handleOpenMockPreview() {
    if (!primaryBankEntry) return;
    if (!loadedPrimaryBank || loadedPrimaryBank.id !== primaryBankEntry.id) {
      try {
        loadedPrimaryBank = await loadExamBankById(primaryBankEntry.id);
      } catch {
        showToast('题库加载失败，请重试');
        return;
      }
    }
    if (!loadedPrimaryBank?.examBlueprint?.sections.length) {
      showToast('当前题库暂未配置模拟卷蓝图');
      return;
    }
    previewOpen = true;
  }

  function handleConfirmGenerate() {
    if (!primaryBankEntry || generating) return;
    generating = true;
    previewOpen = false;
    if (previewDialogEl?.open) {
      void closeDialog(previewDialogEl);
    }
    onGenerateMockPaper(primaryBankEntry.id);
    generating = false;
  }

  function confirmDeletePaper() {
    if (!deleteTarget) return;
    const title = deleteTarget.title;
    mockPaperStore.remove(deleteTarget.id);
    deleteTarget = null;
    if (deleteDialogEl?.open) {
      void closeDialog(deleteDialogEl);
    }
    showToast(`已删除「${title}」`);
  }

  function requestClosePreview() {
    if (previewDialogEl?.open) void closeDialog(previewDialogEl);
    else previewOpen = false;
  }

  function requestCloseDelete() {
    if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
    else deleteTarget = null;
  }
</script>

<main class="page-container page-subject" id="main-content">
  <!-- 科目顶部精炼信息头（零嵌套卡片，纯粹排版层级与留白） -->
  <header class="subject-hero">
    <div class="subject-hero-top">
      <h1 class="subject-hero-title">{subject.name}</h1>

      <div class="subject-hero-actions">
        {#if subjectResumeAnchor && subjectResumeAnchor.mode !== 'mock'}
          <button
            type="button"
            class="btn btn-sm"
            onclick={() =>
              onResumeLast(
                subjectResumeAnchor.examId,
                subjectResumeAnchor.mode,
                subjectResumeAnchor.qid
              )}
          >
            继续上次 →
          </button>
        {/if}
        {#if primaryBankEntry && subjectStats.mistakes > 0}
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => onOpenFullBank(primaryBankEntry.id, 'wrong')}
          >
            错题本 <span class="pill-badge">{subjectStats.mistakes}</span>
          </button>
        {/if}
      </div>
    </div>

    <div class="subject-metrics" aria-label="科目学习概览">
      <span class="subject-metric">
        总进度 <strong>{subjectStats.pct}%</strong>
      </span>
      <span class="subject-metric">
        已做 <strong>{subjectStats.answered}</strong> / {subjectStats.total}
      </span>
      <span class="subject-metric">
        已掌握 <strong class="is-green">{subjectStats.mastered}</strong>
      </span>
    </div>
  </header>

  <!-- 书架一：全量题库（首位） + 每个题型独立成书 -->
  <section class="shelf-group" aria-labelledby="shelf-banks-heading">
    <div class="shelf-group-head">
      <h2 id="shelf-banks-heading" class="shelf-group-title">题库书架</h2>
      <span class="shelf-sub">{1 + typeBooks.length + (authoritativeMockBank ? 1 : 0)} 本</span>
    </div>

    <div class="bookshelf-grid">
      {#if authoritativeMockBank}
        {@const authStats = syncStore.getExamStats(authoritativeMockBank.id)}
        {@const authPct = Math.min(
          100,
          Math.round((authStats.answered / Math.max(1, authoritativeMockBank.questionCount)) * 100)
        )}
        <div class="book-slot book-stagger book-c-ochre" style="--stagger-i: 0;">
          <button
            type="button"
            class="book-cover"
            onclick={() => onOpenFullBank(authoritativeMockBank.id, 'practice')}
          >
            <span class="book-ribbon">权威模拟</span>
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">{authoritativeMockBank.title}</span>
            <span class="book-cover-meta">{authoritativeMockBank.questionCount} 题</span>
            <span class="visually-hidden">，进度 {authPct}%</span>
          </button>
          <div class="book-prog" title={`已做 ${authStats.answered}/${authoritativeMockBank.questionCount}`}>
            <progress
              class="eh-progress"
              max="100"
              value={authPct}
              aria-label={`${authoritativeMockBank.title} 进度 ${authPct}%`}
            ></progress>
            <span class="book-prog-pct">{authPct}%</span>
          </div>
        </div>
      {/if}

      {#if primaryBankEntry}
        <!-- 第一本：全量题库 -->
        <div
          class="book-slot book-stagger book-c-sage"
          style={`--stagger-i: ${authoritativeMockBank ? 1 : 0};`}
        >
          <button
            type="button"
            class="book-cover"
            onclick={() => onOpenFullBank(primaryBankEntry.id, 'practice')}
          >
            <span class="book-ribbon">全量</span>
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">全量题库</span>
            <span class="book-cover-meta">
              {primaryBankEntry.questionCount} 题 · 已掌握 {primaryStats.mastered}
            </span>
            <span class="visually-hidden">，进度 {primaryStats.pct}%</span>
          </button>
          <div class="book-prog" title={`已做 ${primaryStats.answered}/${primaryStats.total}`}>
            <progress
              class="eh-progress"
              max="100"
              value={primaryStats.pct}
              aria-label={`全量题库 进度 ${primaryStats.pct}%`}
            ></progress>
            <span class="book-prog-pct">{primaryStats.pct}%</span>
          </div>
        </div>

        <!-- 每个题型单独成书 -->
        {#each typeBooks as tb, idx (tb.type)}
          <div
            class={`book-slot book-stagger book-c-${tb.color}`}
            style={`--stagger-i: ${idx + (authoritativeMockBank ? 2 : 1)};`}
          >
            <button
              type="button"
              class="book-cover"
              onclick={() => onOpenTypeBook(primaryBankEntry.id, tb.type)}
            >
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{tb.title}</span>
              <span class="book-cover-meta">{tb.count} 题</span>
              <span class="visually-hidden">，进度 {tb.pct}%</span>
            </button>
            <div class="book-prog" title={`已做 ${tb.answered}/${tb.count}`}>
              <progress
                class="eh-progress"
                max="100"
                value={tb.pct}
                aria-label={`${tb.title} 进度 ${tb.pct}%`}
              ></progress>
              <span class="book-prog-pct">{tb.pct}%</span>
            </div>
          </div>
        {/each}
      {/if}
    </div>
  </section>

  <!-- 书架二：生成模拟卷 + 历次生成的模拟卷书本 -->
  {#if hasBlueprint && primaryBankEntry}
    <section class="shelf-group" aria-labelledby="shelf-mock-heading">
      <div class="shelf-group-head">
        <h2 id="shelf-mock-heading" class="shelf-group-title">期末模拟卷</h2>
        <span class="shelf-sub">
          {#if savedPapers.length > 0}
            已生成 {savedPapers.length} 套
          {:else if blueprint}
            {blueprint.totalScore} 分 · {blueprint.durationMinutes} 分钟
          {:else}
            按期末配比随机组卷
          {/if}
        </span>
      </div>

      <div class="bookshelf-grid">
        <!-- 首位：生成模拟卷书本槽 -->
        <div class="book-slot book-stagger" style="--stagger-i: 0;">
          <button
            type="button"
            class="book-cover book-cover-create eh-glow-surface"
            onclick={() => void handleOpenMockPreview()}
          >
            <span class="book-create-plus" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22">
                <path
                  d="M12 5v14M5 12h14"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              </svg>
            </span>
            <span class="book-cover-title">生成模拟卷</span>
            <span class="book-cover-meta">
              {#if blueprint}
                {blueprintQuestionCount} 题 · 满分 {blueprint.totalScore} 分
              {:else}
                按真题配比随机组卷
              {/if}
            </span>
          </button>
          <div class="book-create-caption">点击预览题型配比并组卷</div>
        </div>

        <!-- 每次生成的模拟卷均以独立书本呈现 -->
        {#each savedPapers as paper, idx (paper.id)}
          {@const answered = getMockPaperAnsweredCount(paper)}
          {@const pct = getMockPaperProgressPct(paper)}
          {@const colorName = pickBookColor(idx + 1, idx % 2 === 0 ? 'ochre' : 'plum')}
          <div
            class={`book-slot book-slot-mock book-stagger book-c-${colorName}`}
            style={`--stagger-i: ${idx + 1};`}
          >
            <button
              type="button"
              class="book-cover"
              onclick={() => onOpenSavedMockPaper(paper)}
            >
              <span class="book-ribbon">
                {#if paper.submitted}
                  {paper.totalScore} 分
                {:else if answered > 0}
                  进行中
                {:else}
                  新试卷
                {/if}
              </span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{paper.title}</span>
              <span class="book-cover-meta">
                {formatShortTime(paper.createdAt)} · {paper.items.length} 题
              </span>
              <span class="visually-hidden">
                ，{paper.submitted ? `已交卷 ${paper.totalScore} 分` : `已答 ${answered}/${paper.items.length} 题`}
              </span>
            </button>

            <button
              type="button"
              class="book-delete-btn"
              aria-label={`删除 ${paper.title}`}
              title={`删除 ${paper.title}`}
              onclick={() => (deleteTarget = paper)}
            >
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path
                  d="M6 6l12 12M18 6L6 18"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                />
              </svg>
            </button>

            <div
              class="book-prog"
              title={paper.submitted
                ? `得分 ${paper.totalScore}/${paper.totalMax}`
                : `已答 ${answered}/${paper.items.length}`}
            >
              <progress
                class="eh-progress"
                max="100"
                value={pct}
                aria-label={`${paper.title} ${paper.submitted ? `得分率 ${pct}%` : `作答进度 ${pct}%`}`}
              ></progress>
              <span class="book-prog-pct">
                {paper.submitted ? `${paper.totalScore}分` : `${pct}%`}
              </span>
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}
</main>

<!-- 生成模拟卷蓝图预览弹窗 -->
<dialog
  bind:this={previewDialogEl}
  class="eh-dialog"
  closedby="any"
  aria-labelledby="genMockHeading"
  onclose={() => {
    if (previewOpen) previewOpen = false;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="genMockHeading" class="eh-modal-title">生成期末模拟卷</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={requestClosePreview}
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <path
            d="M6 6l12 12M18 6L6 18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </div>

    {#if blueprint}
      <p class="gen-paper-lead">
        {blueprint.title} · 满分 {blueprint.totalScore} 分 · 限时 {blueprint.durationMinutes} 分钟
      </p>

      <ul class="gen-paper-sections">
        {#each blueprint.sections as sec (sec.id)}
          <li>
            <span class="truncate">{sec.title}</span>
            <span class="gen-paper-sec-score">
              {sec.count} 题 × {sec.scorePerQuestion} 分
            </span>
          </li>
        {/each}
      </ul>

      <p class="gen-paper-meta">
        共 {blueprintQuestionCount} 题，生成后自动保存在当前科目书架中，随时可继续作答或复盘估分。
      </p>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="btn" onclick={requestClosePreview}>取消</button>
      <button
        type="button"
        class="btn btn-primary"
        disabled={generating || !blueprint}
        onclick={handleConfirmGenerate}
      >
        {generating ? '生成中…' : '生成并开始'}
      </button>
    </div>
  </div>
</dialog>

<!-- 删除已生成模拟卷确认弹窗 -->
<dialog
  bind:this={deleteDialogEl}
  class="eh-dialog"
  closedby="any"
  aria-labelledby="deleteMockHeading"
  onclose={() => {
    if (deleteTarget) deleteTarget = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="deleteMockHeading" class="eh-modal-title">删除模拟卷</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={requestCloseDelete}
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <path
            d="M6 6l12 12M18 6L6 18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </div>

    <p class="gen-paper-lead">
      确定删除「<strong>{deleteTarget?.title ?? ''}</strong>」吗？该试卷的本地作答记录将被移除，已同步的错题与掌握记录不受影响。
    </p>

    <div class="eh-modal-foot">
      <button type="button" class="btn" onclick={requestCloseDelete}>取消</button>
      <button type="button" class="btn btn-danger" onclick={confirmDeletePaper}>删除</button>
    </div>
  </div>
</dialog>
