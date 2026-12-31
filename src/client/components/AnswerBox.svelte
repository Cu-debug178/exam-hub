<script lang="ts">
  import type { AnswerFormat, Question, StudyMode } from '../../shared/types';
  import { displayAnswerFormats, objectiveAnalysisText, stripLeadingAnswer } from '../../shared/option-references';
  import { resolveDisplayedCorrectAnswer } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import { formatShortcutKey } from '../lib/shortcuts';
  import { extractWidgetSpecs, stripWidgetBlocks } from '../lib/widgets';
  import {
    isSubjectiveType,
    normalizeQuestionType,
    quizStore,
    type DisplayOption,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import RichText from './RichText.svelte';
  import QuestionStem from './QuestionStem.svelte';
  import WidgetRenderer from './WidgetRenderer.svelte';

  interface Props {
    question: Question;
    mode: StudyMode;
    visible: boolean;
    hasAnswered?: boolean;
    lastSubmissionCorrect?: boolean | null;
    showPeekToggle?: boolean;
    widgets?: Record<string, unknown>;
    displayOptions?: readonly DisplayOption[];
  }

  let {
    question,
    mode,
    visible,
    hasAnswered = false,
    lastSubmissionCorrect = null,
    showPeekToggle = true,
    widgets,
    displayOptions,
  }: Props = $props();

  const FORMAT_TABS: Array<{ value: AnswerFormat; label: string }> = [
    { value: 'points', label: '分点' },
    { value: 'brief', label: '速记' },
    { value: 'detail', label: '完整' },
  ];

  let qType = $derived(normalizeQuestionType(question.type));
  let fenlu = $derived(!!quizStore.getFenluReferenceAnswers(question));
  let currentBankId = $derived(quizStore.bank?.id ?? '');
  let safeMode = $derived(currentBankId.startsWith('local_') || currentBankId.startsWith('sh_'));
  let editTargetType = $derived(
    currentBankId.startsWith('sh_') ? 'shared_question' : currentBankId.startsWith('local_') ? '' : 'question'
  );
  let editTargetKey = $derived(editTargetType ? `${quizStore.getOwnerBankId(question.id)}:${question.id}` : '');
  // Both short-answer and application questions share the 分点/速记/完整 toggle.
  let isSubjective = $derived(isSubjectiveType(qType));
  let showAnalysis = $derived(syncStore.showAnalysis);
  // Gate subscription on `isSubjective` so toggling formats never invalidates objective cards.
  let activeFormat = $derived<AnswerFormat>(isSubjective ? syncStore.answerFormat : 'points');
  let shortcuts = $derived(syncStore.shortcuts);

  // Skip answer parsing, widget extraction, and overlap deduplication while the answer box is
  // collapsed (default in Recite mode & unanswered Practice mode) to eliminate mode-switch jank.
  let resolvedAnswer = $derived(
    visible
      ? resolveDisplayedCorrectAnswer(question, displayOptions)
      : { displayText: '', originalText: '', isRemapped: false }
  );
  let refKey = $derived(resolvedAnswer.displayText);
  let originalRefKey = $derived(resolvedAnswer.originalText);
  let formats = $derived(visible ? displayAnswerFormats(question.answerFormats, displayOptions ?? []) : null);

  let pointsList = $derived(
    visible ? (formats?.points ?? []).map((p) => p.trim()).filter(Boolean) : []
  );
  let rawDetail = $derived(visible ? (formats?.detail?.trim() ?? '') : '');
  let briefText = $derived(
    visible
      ? formats?.brief?.trim() || pointsList[0] || rawDetail || originalRefKey
      : ''
  );
  let effectiveWidgets = $derived(
    visible ? (widgets ?? quizStore.getWidgetsForQuestion(question.id)) : undefined
  );
  let detailWidgets = $derived(
    visible && isSubjective && showAnalysis ? extractWidgetSpecs(rawDetail, effectiveWidgets) : []
  );
  let pointsAlreadyHasWidget = $derived(
    visible && isSubjective && pointsList.some((p) => p.includes('eh-widget'))
  );
  let briefWidgetOpen = $state(false);

  $effect(() => {
    void question.id;
    briefWidgetOpen = false;
  });

  let objectiveAnalysis = $derived(
    showAnalysis && formats && !isSubjective ? objectiveAnalysisText(formats, refKey) : ''
  );

  function normalizeForOverlap(text: string): string {
    return text
      .replace(/\*\*/g, '')
      .replace(/[一二三四五六七八九十]+[、.．]/g, '')
      .replace(/[\s，。、：:；;（）()「」""''\-—–·\d.]+/g, '')
      .toLowerCase();
  }

  function isSubstantiallyDuplicated(refText: string, detailText: string): boolean {
    // Strip declarative widget JSON before comparing prose overlap so diagram specs don't skew similarity.
    const a = normalizeForOverlap(stripWidgetBlocks(refText));
    const b = normalizeForOverlap(stripWidgetBlocks(detailText));
    if (!a || !b) return false;
    if (a === b || b.includes(a) || a.includes(b)) return true;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (shorter.length < 16) return false;
    // Compare 6-char shingles to catch formatted multi-line versions of the same answer.
    let hits = 0;
    const step = Math.max(4, Math.floor(shorter.length / 10));
    let total = 0;
    for (let i = 0; i + 6 <= shorter.length; i += step) {
      total += 1;
      if (longer.includes(shorter.slice(i, i + 6))) hits += 1;
    }
    return total > 0 && hits / total >= 0.65;
  }

  // Subjective questions (`short` / `application`):
  // When `detail` is a formatted version of `refKey`, render the structured `detail` once to avoid
  // printing the same answer twice; when they differ genuinely (e.g. concise key + analysis), keep both sections.
  let subjectiveContent = $derived.by(() => {
    if (!visible || !isSubjective) return { primary: '', analysis: '' };
    const cleanRef = originalRefKey;
    const cleanDetail = rawDetail;
    const fallbackPoints = pointsList.join('\n');

    // 有的题把唯一的完整答案放在 detail，隐藏补充解析时仍要保留可用的作答依据。
    if (!showAnalysis) {
      return { primary: cleanRef || fallbackPoints || formats?.brief || cleanDetail, analysis: '' };
    }

    if (cleanDetail && (!cleanRef || isSubstantiallyDuplicated(cleanRef, cleanDetail))) {
      return { primary: cleanDetail, analysis: '' };
    }
    return {
      primary: cleanRef || cleanDetail || fallbackPoints,
      analysis: stripLeadingAnswer(cleanDetail, cleanRef),
    };
  });

  let questionTags = $derived(
    visible ? (question.tags ?? []).map((t) => t.trim()).filter(Boolean) : []
  );
  let questionSource = $derived(visible ? (question.source ?? '').trim() : '');

  let boxTone = $derived.by<'ok' | 'wrong' | 'neutral'>(() => {
    if (mode === 'recite') return 'ok';
    if (lastSubmissionCorrect === true) return 'ok';
    if (lastSubmissionCorrect === false) return 'wrong';
    return 'neutral';
  });

  let boxTitle = $derived.by(() => {
    if (mode !== 'recite') {
      if (lastSubmissionCorrect === true) return '回答正确';
      if (lastSubmissionCorrect === false) return '回答有误';
    }
    if (isSubjective) return '参考答案';
    return '标准答案';
  });

  function switchFormat(format: AnswerFormat) {
    if (activeFormat === format) return;
    syncStore.updateSettings({ answerFormat: format });
  }

  function handleSelfGrade(isCorrect: boolean) {
    const res = quizStore.selfGradeShort(isCorrect);
    if (res.notifyAutoClearedMistake) {
      const n = quizStore.masteryThreshold;
      showToast(`已连对 ${n} 次，自动移出错题并加入已掌握，可在设置中调整`, 3200);
    } else if (res.autoMastered) {
      const n = quizStore.masteryThreshold;
      showToast(n > 1 ? `连对 ${n} 次，已自动掌握` : '已自动掌握');
    }
  }
</script>

{#if mode !== 'recite' && mode !== 'mock' && (showPeekToggle || (quizStore.hasPeeked && !hasAnswered))}
  <div class="mt-3 flex flex-wrap items-center gap-2">
    {#if showPeekToggle}
      <button
        type="button"
        class="btn btn-sm"
        class:btn-accent={visible}
        aria-pressed={visible}
        title={`查看或隐藏答案 (${formatShortcutKey(shortcuts.toggleAnswer)})`}
        onclick={() => quizStore.toggleAnswerVisibility()}
      >
        {visible ? '隐藏答案' : '查看答案'}
      </button>
    {/if}
    {#if quizStore.hasPeeked && !hasAnswered}
      <span class="peek-mistake-hint" role="note">
        未作答查看，切题后记入错题
      </span>
    {/if}
  </div>
{/if}

{#if visible && fenlu}
  {#if mode !== 'recite' && (hasAnswered || mode === 'mock')}
    <details class="fenlu-reference">
      <summary>参考代码</summary>
      <QuestionStem {question} view="reference" />
    </details>
  {/if}
  {#if showAnalysis && rawDetail}
    <section class="ans-section ans-section-analysis" aria-label="解析">
      <RichText text={rawDetail} widgets={effectiveWidgets} class="ans-detail-text" />
    </section>
  {/if}
{:else if visible}
  <section
    class="ans-box"
    class:wrong={boxTone === 'wrong'}
    class:neutral={boxTone === 'neutral'}
    aria-label={showAnalysis ? '答案与解析' : '答案'}
  >
    <div class="ans-head">
      <div class="ans-title">
        {#if mode !== 'recite' && lastSubmissionCorrect !== null}
          <span aria-hidden="true">{lastSubmissionCorrect ? '✓' : '✕'}</span>
          <span class="visually-hidden">{boxTitle}</span>
        {:else}
          {boxTitle}
        {/if}
      </div>

      {#if isSubjective}
        <div class="ans-format-toggle" role="group" aria-label="切换答案形式">
          {#each FORMAT_TABS as tab (tab.value)}
            <button
              type="button"
              class="ans-format-btn"
              class:is-active={activeFormat === tab.value}
              aria-pressed={activeFormat === tab.value}
              onclick={() => switchFormat(tab.value)}
            >
              {tab.label}
            </button>
          {/each}
        </div>
      {/if}
    </div>

    {#if !isSubjective}
      <!-- 客观题（单选 / 多选 / 判断 / 填空）：统一展示标准答案 + 解析 -->
      {#if refKey}
        <div
          class="ans-section"
          data-eh-edit={editTargetType ? 'L1' : undefined}
          data-eh-target-type={editTargetType || undefined}
          data-eh-target-key={editTargetKey || undefined}
          data-eh-field={editTargetType ? 'correctAnswer' : undefined}
          data-eh-label="修改标准答案"
          data-eh-default={editTargetType ? (Array.isArray(question.correctAnswer) ? JSON.stringify(question.correctAnswer) : question.correctAnswer) : undefined}
        >
          {#if mode !== 'recite' && lastSubmissionCorrect !== null}
            <div class="ans-section-label">标准答案</div>
          {/if}
          <div class="ans-ref-row">
            <div class="ans-ref-key">{refKey}</div>
            {#if resolvedAnswer.isRemapped}
              <span class="ans-orig-key">原选项 {resolvedAnswer.originalText}</span>
            {/if}
          </div>
        </div>
      {/if}

      {#if objectiveAnalysis}
        <div
          class="ans-section ans-section-analysis"
          data-eh-edit={editTargetType ? 'L1' : undefined}
          data-eh-target-type={editTargetType || undefined}
          data-eh-target-key={editTargetKey || undefined}
          data-eh-field={editTargetType ? 'detail' : undefined}
          data-eh-label="修改解析"
          data-eh-default={editTargetType ? (question.answerFormats?.detail ?? '') : undefined}
        >
          <div class="ans-section-label">解析</div>
          <RichText text={objectiveAnalysis} widgets={effectiveWidgets} {safeMode} class="ans-detail-text" />
        </div>
      {/if}
    {:else if activeFormat === 'points'}
      <!-- 简答 / 应用题 · 分点模式：只渲染提炼后的得分要点，避免下方重复堆砌整段原文 -->
      <div
        class="ans-section"
        data-eh-edit={editTargetType ? 'L1' : undefined}
        data-eh-target-type={editTargetType || undefined}
        data-eh-target-key={editTargetKey || undefined}
        data-eh-field={editTargetType ? 'points' : undefined}
        data-eh-label="修改分点要点"
        data-eh-default={editTargetType ? (question.answerFormats?.points ?? []).join('\n') : undefined}
      >
        <div class="ans-section-label">分点要点</div>
        {#if pointsList.length > 0}
          <ul class="eh-points-list">
            {#each pointsList as point, i (i)}
              <li class="eh-point-item">
                <span class="eh-point-bullet" aria-hidden="true"></span>
                <div class="min-w-0 flex-1">
                  <RichText text={point} widgets={effectiveWidgets} {safeMode} />
                </div>
              </li>
            {/each}
          </ul>
        {:else}
          <RichText text={subjectiveContent.primary} widgets={effectiveWidgets} {safeMode} class="ans-detail-text" />
        {/if}
      </div>

      {#if detailWidgets.length > 0 && !pointsAlreadyHasWidget}
        <div class="ans-section ans-section-analysis">
          <div class="ans-section-label">交互图解</div>
          {#each detailWidgets as widgetSpec, idx (idx)}
            <WidgetRenderer spec={widgetSpec} />
          {/each}
        </div>
      {/if}
    {:else if activeFormat === 'brief'}
      <!-- 简答 / 应用题 · 速记模式：仅保留高密度核心速记；含交互图解时支持按需展开 -->
      <div
        class="ans-section"
        data-eh-edit={editTargetType ? 'L1' : undefined}
        data-eh-target-type={editTargetType || undefined}
        data-eh-target-key={editTargetKey || undefined}
        data-eh-field={editTargetType ? 'brief' : undefined}
        data-eh-label="修改核心速记"
        data-eh-default={editTargetType ? (question.answerFormats?.brief ?? '') : undefined}
      >
        <div class="ans-section-label">核心速记</div>
        <RichText text={briefText} widgets={effectiveWidgets} {safeMode} class="ans-brief-text" />
      </div>

      {#if detailWidgets.length > 0}
        <div class="mt-2">
          <button
            type="button"
            class="btn btn-sm"
            aria-expanded={briefWidgetOpen}
            onclick={() => (briefWidgetOpen = !briefWidgetOpen)}
          >
            {briefWidgetOpen ? '收起交互图解' : '展开交互图解'}
          </button>
        </div>
        {#if briefWidgetOpen}
          <div class="ans-section ans-section-analysis">
            {#each detailWidgets as widgetSpec, idx (idx)}
              <WidgetRenderer spec={widgetSpec} />
            {/each}
          </div>
        {/if}
      {/if}
    {:else}
      <!-- 简答 / 应用题 · 完整模式：展示原题完整作答，并去重避免与标准答案重复堆砌 -->
      <div
        class="ans-section"
        data-eh-edit={editTargetType ? 'L1' : undefined}
        data-eh-target-type={editTargetType || undefined}
        data-eh-target-key={editTargetKey || undefined}
        data-eh-field={editTargetType ? 'detail' : undefined}
        data-eh-label="修改完整答案"
        data-eh-default={editTargetType ? (question.answerFormats?.detail ?? '') : undefined}
      >
        <div class="ans-section-label">完整答案</div>
        <RichText text={subjectiveContent.primary} widgets={effectiveWidgets} {safeMode} class="ans-detail-text" />
      </div>

      {#if subjectiveContent.analysis}
        <div class="ans-section ans-section-analysis">
          <div class="ans-section-label">补充解析</div>
          <RichText text={subjectiveContent.analysis} widgets={effectiveWidgets} {safeMode} class="ans-detail-text" />
        </div>
      {/if}
    {/if}

    {#if showAnalysis && (questionTags.length > 0 || questionSource)}
      <div class="ans-meta-footer">
        {#if questionTags.length > 0}
          <div class="ans-tags-row" aria-label="知识点标签">
            {#each questionTags as tag (tag)}
              <span class="ans-tag-chip">{tag}</span>
            {/each}
          </div>
        {/if}
        {#if questionSource}
          <div class="ans-source-text">来源：{questionSource}</div>
        {/if}
      </div>
    {/if}

    {#if isSubjective && !fenlu && mode !== 'recite' && mode !== 'mock'}
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn btn-sm"
          class:btn-active-mastered={hasAnswered && lastSubmissionCorrect === true}
          aria-pressed={hasAnswered && lastSubmissionCorrect === true}
          title={`答对 (${formatShortcutKey(shortcuts.selfCorrect)})`}
          onclick={() => handleSelfGrade(true)}
        >
          <span aria-hidden="true">✓</span><span class="visually-hidden">答对</span>
        </button>
        <button
          type="button"
          class="btn btn-sm"
          class:btn-active-mistake={hasAnswered && lastSubmissionCorrect === false}
          aria-pressed={hasAnswered && lastSubmissionCorrect === false}
          title={`没记住，记入错题 (${formatShortcutKey(shortcuts.selfWrong)})`}
          onclick={() => handleSelfGrade(false)}
        >
          <span aria-hidden="true">✕</span><span class="visually-hidden">没记住</span>
        </button>
      </div>
    {/if}
  </section>
{/if}
