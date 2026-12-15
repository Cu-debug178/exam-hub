<script lang="ts">
  import type { AnswerFormat, Question, StudyMode } from '../../shared/types';
  import { formatCorrectAnswerText, resolveDisplayedCorrectAnswer } from '../lib/banks';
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

  function stripLeadingAnswer(detail: string, answerText: string): string {
    const cleanDetail = detail.trim();
    const cleanAns = answerText.trim();
    if (!cleanDetail) return '';
    if (!cleanAns) return cleanDetail;
    if (cleanDetail === cleanAns) return '';
    if (cleanDetail.startsWith(cleanAns)) {
      return cleanDetail.slice(cleanAns.length).replace(/^[\s:：。；;—–-]+/, '').trim();
    }
    return cleanDetail;
  }


  // 选项打乱后，解析里「选C/选项B/C项」等字母引用按显示顺序重映射，
  // 避免解析说的字母和屏幕上对不上。只替换明确的选项引用，不动寄存器名等。
  function remapOptionRefs(text: string): string {
    if (!text || !displayOptions || displayOptions.length === 0) return text;
    const map = new Map(displayOptions.map((o) => [o.originKey, o.displayKey]));
    if ([...map].every(([k, v]) => k === v)) return text;
    const swap = (letter: string) => map.get(letter) ?? letter;
    return text
      .replace(/(故选|应选|选|选项|答案为|答案是|答案)([A-D])(?![A-Za-z])/g, (_, pre, l) => pre + swap(l))
      .replace(/(?<![A-Za-z])([A-D])项/g, (_, l) => swap(l) + '项');
  }

  let qType = $derived(normalizeQuestionType(question.type));
  // Both short-answer and application questions share the 分点/速记/完整 toggle.
  let isSubjective = $derived(isSubjectiveType(qType));
  // Gate subscription on `isSubjective` so toggling formats never invalidates objective cards.
  let activeFormat = $derived<AnswerFormat>(isSubjective ? syncStore.answerFormat : 'points');
  let shortcuts = $derived(syncStore.shortcuts);

  // Skip answer parsing, widget extraction, and overlap deduplication while the answer box is
  // collapsed (default in Recite mode & unanswered Practice mode) to eliminate mode-switch jank.
  let originalRefKey = $derived(visible ? formatCorrectAnswerText(question).trim() : '');
  let resolvedAnswer = $derived(
    visible
      ? resolveDisplayedCorrectAnswer(question, displayOptions)
      : { displayText: '', originalText: '', isRemapped: false }
  );
  let refKey = $derived(resolvedAnswer.displayText);

  let pointsList = $derived(
    visible ? (question.answerFormats?.points ?? []).map((p) => remapOptionRefs(p.trim())).filter(Boolean) : []
  );
  let rawDetail = $derived(visible ? (question.answerFormats?.detail?.trim() ?? '') : '');
  let briefText = $derived(
    visible
      ? remapOptionRefs(question.answerFormats?.brief?.trim() ?? '') || pointsList[0] || rawDetail || originalRefKey
      : ''
  );
  let effectiveWidgets = $derived(
    visible ? (widgets ?? quizStore.getWidgetsForQuestion(question.id)) : undefined
  );
  let detailWidgets = $derived(
    visible && isSubjective ? extractWidgetSpecs(rawDetail, effectiveWidgets) : []
  );
  let pointsAlreadyHasWidget = $derived(
    visible && isSubjective && pointsList.some((p) => p.includes('eh-widget'))
  );
  let briefWidgetOpen = $state(false);

  $effect(() => {
    void question.id;
    briefWidgetOpen = false;
  });

  // Objective questions show standard answer + clean analysis without repeating the key.
  // Strip against `originalRefKey` because bank explanations were authored with canonical letters.
  let objectiveAnalysis = $derived.by(() => {
    if (!visible || isSubjective) return '';
    const fromDetail = stripLeadingAnswer(rawDetail, originalRefKey);
    if (fromDetail) return remapOptionRefs(fromDetail);
    if (pointsList.length > 0) {
      const joined = pointsList.join('\n');
      const stripped = stripLeadingAnswer(joined, originalRefKey);
      if (stripped) return stripped;
    }
    return stripLeadingAnswer(remapOptionRefs(question.answerFormats?.brief ?? ''), originalRefKey);
  });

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
    if (qType === 'application') return '应用题解析';
    return isSubjective ? '简答解析' : '答案与解析';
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

{#if visible}
  <section
    class="ans-box"
    class:wrong={boxTone === 'wrong'}
    class:neutral={boxTone === 'neutral'}
    aria-label="答案与解析"
  >
    <div class="ans-head">
      <div class="ans-title">{boxTitle}</div>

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
        <div class="ans-section">
          <div class="ans-section-label">标准答案</div>
          <div class="ans-ref-row">
            <div class="ans-ref-key">{refKey}</div>
            {#if resolvedAnswer.isRemapped}
              <span class="ans-orig-key">原选项 {resolvedAnswer.originalText}</span>
            {/if}
          </div>
        </div>
      {/if}

      {#if objectiveAnalysis}
        <div class="ans-section ans-section-analysis">
          <div class="ans-section-label">解析</div>
          <RichText text={objectiveAnalysis} widgets={effectiveWidgets} class="ans-detail-text" />
        </div>
      {/if}
    {:else if activeFormat === 'points'}
      <!-- 简答 / 应用题 · 分点模式：只渲染提炼后的得分要点，避免下方重复堆砌整段原文 -->
      <div class="ans-section">
        <div class="ans-section-label">分点要点</div>
        {#if pointsList.length > 0}
          <ul class="eh-points-list">
            {#each pointsList as point, i (i)}
              <li class="eh-point-item">
                <span class="eh-point-bullet" aria-hidden="true"></span>
                <div class="min-w-0 flex-1">
                  <RichText text={point} widgets={effectiveWidgets} />
                </div>
              </li>
            {/each}
          </ul>
        {:else}
          <RichText text={subjectiveContent.primary} widgets={effectiveWidgets} class="ans-detail-text" />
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
      <div class="ans-section">
        <div class="ans-section-label">核心速记</div>
        <RichText text={briefText} widgets={effectiveWidgets} class="ans-brief-text" />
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
      <div class="ans-section">
        <div class="ans-section-label">完整答案</div>
        <RichText text={subjectiveContent.primary} widgets={effectiveWidgets} class="ans-detail-text" />
      </div>

      {#if subjectiveContent.analysis}
        <div class="ans-section ans-section-analysis">
          <div class="ans-section-label">补充解析</div>
          <RichText text={subjectiveContent.analysis} widgets={effectiveWidgets} class="ans-detail-text" />
        </div>
      {/if}
    {/if}

    {#if questionTags.length > 0 || questionSource}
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

    {#if isSubjective && mode !== 'recite' && mode !== 'mock'}
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn btn-sm"
          class:btn-active-mastered={hasAnswered && lastSubmissionCorrect === true}
          aria-pressed={hasAnswered && lastSubmissionCorrect === true}
          title={`答对 (${formatShortcutKey(shortcuts.selfCorrect)})`}
          onclick={() => handleSelfGrade(true)}
        >
          答对
        </button>
        <button
          type="button"
          class="btn btn-sm"
          class:btn-active-mistake={hasAnswered && lastSubmissionCorrect === false}
          aria-pressed={hasAnswered && lastSubmissionCorrect === false}
          title={`没记住，记入错题 (${formatShortcutKey(shortcuts.selfWrong)})`}
          onclick={() => handleSelfGrade(false)}
        >
          没记住
        </button>
      </div>
    {/if}
  </section>
{:else if mode === 'recite'}
  <div class="ans-hidden-placeholder">
    <span>答案已隐藏</span>
    <button
      type="button"
      class="btn btn-sm"
      onclick={() => quizStore.toggleReciteAnswerVisible(question.id)}
    >
      显示答案
    </button>
  </div>
{/if}
