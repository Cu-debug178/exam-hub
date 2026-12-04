<script lang="ts">
  import type { AnswerFormat, Question, StudyMode } from '../../shared/types';
  import { formatCorrectAnswerText } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import { formatShortcutKey } from '../lib/shortcuts';
  import { isSubjectiveType, normalizeQuestionType, quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import RichText from './RichText.svelte';

  interface Props {
    question: Question;
    mode: StudyMode;
    visible: boolean;
    hasAnswered?: boolean;
    lastSubmissionCorrect?: boolean | null;
    showPeekToggle?: boolean;
  }

  let {
    question,
    mode,
    visible,
    hasAnswered = false,
    lastSubmissionCorrect = null,
    showPeekToggle = true,
  }: Props = $props();

  const FORMAT_TABS: Array<{ value: AnswerFormat; label: string }> = [
    { value: 'points', label: '分点' },
    { value: 'brief', label: '速记' },
    { value: 'detail', label: '详析' },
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

  let qType = $derived(normalizeQuestionType(question.type));
  // Both short-answer and application questions share structured format tabs and answer/analysis partitioning.
  let isSubjective = $derived(isSubjectiveType(qType));
  let activeFormat = $derived<AnswerFormat>(syncStore.settings.answerFormat);
  let refKey = $derived(formatCorrectAnswerText(question).trim());
  let shortcuts = $derived(syncStore.shortcuts);

  let pointsList = $derived(
    (question.answerFormats?.points ?? []).map((p) => p.trim()).filter(Boolean)
  );
  let rawDetail = $derived(question.answerFormats?.detail?.trim() ?? '');
  let briefText = $derived(
    question.answerFormats?.brief?.trim() || pointsList[0] || rawDetail || refKey
  );

  // Objective questions show standard answer + clean analysis without repeating the key.
  let objectiveAnalysis = $derived.by(() => {
    const fromDetail = stripLeadingAnswer(rawDetail, refKey);
    if (fromDetail) return fromDetail;
    if (pointsList.length > 0) {
      const joined = pointsList.join('\n');
      const stripped = stripLeadingAnswer(joined, refKey);
      if (stripped) return stripped;
    }
    return stripLeadingAnswer(question.answerFormats?.brief ?? '', refKey);
  });

  // Subjective questions (`short` / `application`) partition "参考答案" and "解析" cleanly without duplicating identical text.
  let subjectiveRefAnswer = $derived(refKey || rawDetail || pointsList.join('\n'));
  let subjectiveAnalysis = $derived(stripLeadingAnswer(rawDetail, refKey));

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
    syncStore.updateSettings({ answerFormat: format });
  }

  function handleSelfGrade(isCorrect: boolean) {
    const res = quizStore.selfGradeShort(isCorrect);
    if (res.notifyAutoClearedMistake) {
      const n = quizStore.masteryThreshold;
      showToast(`已连对 ${n} 次自动移出错题集，可在设置中调整`, 3200);
    } else if (res.autoMastered) {
      const n = quizStore.masteryThreshold;
      showToast(n > 1 ? `连对 ${n} 次，已自动掌握` : '已自动掌握');
    }
  }
</script>

{#if mode !== 'recite' && mode !== 'mock' && showPeekToggle}
  <div class="mt-4 flex flex-wrap items-center gap-2">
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
    {#if quizStore.hasPeeked && !hasAnswered}
      <span class="text-xs" style="color: var(--amber);">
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
        <div class="flex items-center gap-1" role="group" aria-label="切换答案形式">
          {#each FORMAT_TABS as tab (tab.value)}
            <button
              type="button"
              class="btn btn-sm"
              class:btn-primary={activeFormat === tab.value}
              style="min-block-size: 26px; padding-inline: 9px; font-size: 11.5px;"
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
          <div class="ans-ref-key">{refKey}</div>
        </div>
      {/if}

      {#if objectiveAnalysis}
        <div class="ans-section ans-section-analysis">
          <div class="ans-section-label">解析</div>
          <RichText text={objectiveAnalysis} class="ans-detail-text" />
        </div>
      {/if}
    {:else}
      <!-- 简答 / 应用题：保留分点 / 速记 / 详析切换、等宽代码块排版及参考答案/解析分区 -->
      <div class="ans-section">
        <div class="ans-section-label">参考答案</div>
        {#if activeFormat === 'points'}
          {#if pointsList.length > 0}
            <ul class="eh-points-list">
              {#each pointsList as point, i (i)}
                <li class="eh-point-item">
                  <span class="eh-point-bullet" aria-hidden="true"></span>
                  <div class="min-w-0 flex-1">
                    <RichText text={point} />
                  </div>
                </li>
              {/each}
            </ul>
          {:else}
            <RichText text={subjectiveRefAnswer} class="ans-detail-text" />
          {/if}
        {:else if activeFormat === 'brief'}
          <RichText text={briefText} class="ans-brief-text" />
        {:else}
          <RichText text={subjectiveRefAnswer} class="ans-detail-text" />
        {/if}
      </div>

      {#if subjectiveAnalysis}
        <div class="ans-section ans-section-analysis">
          <div class="ans-section-label">解析</div>
          <RichText text={subjectiveAnalysis} class="ans-detail-text" />
        </div>
      {/if}

      {#if mode !== 'recite' && mode !== 'mock'}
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
    {/if}
  </section>
{:else if mode === 'recite'}
  <div
    class="mt-3 flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs"
    style="border: 1px dashed var(--border-strong); color: var(--text-3);"
  >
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
