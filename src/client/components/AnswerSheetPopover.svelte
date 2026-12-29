<script lang="ts">
  import { onMount } from 'svelte';
  import type { QuestionType } from '../../shared/types';
  import type { KnowledgeSelfGrade } from '../lib/knowledge-cards';
  import { QUESTION_TYPE_FULL_LABELS } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import {
    isSubjectiveType,
    normalizeQuestionType,
    quizStore,
    STANDARD_QUESTION_TYPES,
    type SetQuestionOutcome,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    onClose: () => void;
    reciteCards?: Array<{ id: string; sourceIndex: number; grade?: KnowledgeSelfGrade }>;
    onJumpQuestion?: (index: number, qid: string) => void;
    onSubmitMock?: () => void;
    onRedrawMock?: () => void;
  }

  interface DrillSheetGroup {
    type: QuestionType;
    title: string;
    answeredCount: number;
    items: Array<{ qid: string; index: number; outcome: SetQuestionOutcome }>;
  }

  let { onClose, onJumpQuestion, onSubmitMock, onRedrawMock, reciteCards }: Props = $props();

  let scroller: HTMLElement;
  onMount(() => {
    if (quizStore.mode !== 'recite') return;
    // 只滚动答题卡，不让 scrollIntoView 连带改变背题正文的锚点。
    const active = scroller.querySelector<HTMLElement>('[aria-current="step"]');
    if (!active) return;
    const offset = active.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop = offset - (scroller.clientHeight - active.offsetHeight) / 2;
  });

  let summary = $derived(quizStore.setProgressSummary);
  let mockSummary = $derived(quizStore.mockScoreSummary);

  // Group drill/wrong answer sheet items by basic question type while preserving each question's
  // real 1-based position in `currentSet` (works cleanly across all `practiceOrder` modes).
  let drillTypeGroups = $derived.by<DrillSheetGroup[]>(() => {
    if (quizStore.mode === 'mock' || quizStore.mode === 'recite') return [];
    const buckets = new Map<QuestionType, DrillSheetGroup>();
    for (const qType of STANDARD_QUESTION_TYPES) {
      buckets.set(qType, {
        type: qType,
        title: QUESTION_TYPE_FULL_LABELS[qType],
        answeredCount: 0,
        items: [],
      });
    }

    quizStore.currentSet.forEach((item, idx) => {
      const qType = normalizeQuestionType(item.type);
      const outcome = quizStore.getSetQuestionOutcome(item.id);
      const group = buckets.get(qType);
      if (!group) return;
      if (outcome !== 'unanswered') group.answeredCount += 1;
      group.items.push({ qid: item.id, index: idx, outcome });
    });

    return Array.from(buckets.values()).filter((g) => g.items.length > 0);
  });

  function drillOutcomeAria(outcome: SetQuestionOutcome): string {
    if (outcome === 'correct') return '答对';
    if (outcome === 'other') return '答错或待巩固';
    return '未作答';
  }

  function mockItemState(qid: string, type: ReturnType<typeof quizStore.getQuestionById> extends infer Q ? Q extends { type: infer T } ? T : string : string): 'correct' | 'other' | 'answered' | 'unanswered' {
    if (quizStore.mockSubmitted) {
      if (isSubjectiveType(type as never)) {
        const selfScore = quizStore.getMockSelfScore(qid);
        if (selfScore === null) return 'unanswered';
        const item = quizStore.getMockItemByQid(qid);
        return item && selfScore >= item.score ? 'correct' : selfScore > 0 ? 'answered' : 'other';
      }
      return quizStore.mockObjectiveResults[qid] ? 'correct' : 'other';
    }
    return quizStore.isMockQuestionAnswered(qid) ? 'answered' : 'unanswered';
  }

  function handleJump(idx: number, qid: string) {
    if (quizStore.mode === 'recite') {
      onJumpQuestion?.(idx, qid);
      onClose();
      return;
    }

    const ok = quizStore.goToIndex(idx);
    if (!ok && quizStore.isNextLocked) {
      showToast('请先订正全部错误填空后再继续');
      return;
    }
    onJumpQuestion?.(idx, qid);
    onClose();
  }

  function handleNextSet() {
    if (quizStore.isNextLocked) {
      showToast('请先订正全部错误填空后再继续');
      return;
    }
    const res = quizStore.nextSet();
    if (res.notice) showToast(res.notice, 2600);
    onClose();
  }

  function handleClearDrafts() {
    quizStore.clearSetDrafts();
    showToast('已清空本组临时草稿');
    onClose();
  }
</script>

<div class="popover-panel-inner">
  <div class="popover-head">
    <div class="flex flex-wrap items-baseline gap-2">
      <h2 class="popover-title">
        {#if quizStore.mode === 'mock'}
          模拟卷答题卡
        {:else if quizStore.mode === 'recite'}
          {reciteCards ? '知识卡导航' : '题目导航'}
        {:else}
          本组答题卡
        {/if}
      </h2>

      {#if quizStore.mode === 'mock'}
        <span class="answer-sheet-legend">
          {#if quizStore.mockSubmitted}
            <span class="sheet-stat is-correct">
              总分 {mockSummary.totalScore}/{mockSummary.totalMax}
            </span>
          {:else}
            <span class="sheet-stat is-answered">已答 {mockSummary.answeredCount}</span>
            <span class="sheet-stat is-unanswered">
              未答 {Math.max(0, mockSummary.totalQuestions - mockSummary.answeredCount)}
            </span>
          {/if}
        </span>
      {:else if quizStore.mode !== 'recite'}
        <span class="answer-sheet-legend">
          <span class="sheet-stat is-correct">对 {summary.correct}</span>
          <span class="sheet-stat is-other">错 {summary.other}</span>
          <span class="sheet-stat is-unanswered">余 {summary.unanswered}</span>
        </span>
      {:else}
        <span class="text-xs" style="color: var(--text-3);">共 {quizStore.currentSet.length} {reciteCards ? '张' : '题'}</span>
      {/if}
    </div>

    <button type="button" class="eh-icon-close" aria-label="关闭答题卡" onclick={onClose}>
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

  <div class="popover-scroll" bind:this={scroller}>
    {#if quizStore.currentSet.length === 0}
      <div class="empty-state empty-state--compact">
        <div class="empty-state-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 12h-6l-2 3h-4l-2-3H2" />
            <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
          </svg>
        </div>
        <p class="empty-state-title">当前暂无题目</p>
        <p class="empty-state-hint">当前筛选范围内没有匹配题目，可先放宽筛选条件。</p>
      </div>
    {:else if quizStore.mode === 'mock'}
      <div class="sheet-sections">
        {#each mockSummary.sections as sec (sec.id)}
          <div class="sheet-section-group">
            <div class="sheet-section-head">
              <span class="sheet-section-title">{sec.title}</span>
              <span class="sheet-section-meta">
                {#if quizStore.mockSubmitted}
                  {sec.earnedScore}/{sec.maxScore} 分
                {:else}
                  {sec.answeredCount}/{sec.questionCount} · {sec.maxScore} 分
                {/if}
              </span>
            </div>
            <div class="answer-sheet-grid" role="group" aria-label={sec.title}>
              {#each sec.items as item (item.qid)}
                {@const state = mockItemState(item.qid, item.type)}
                {@const isCurrent =
                  !quizStore.mockSubmitted && item.globalIndex === quizStore.currentIndex}
                <button
                  type="button"
                  class="sheet-num"
                  data-outcome={state}
                  data-current={isCurrent ? 'true' : undefined}
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-label={`第 ${item.globalIndex + 1} 题`}
                  onclick={() => handleJump(item.globalIndex, item.qid)}
                >
                  {item.globalIndex + 1}
                </button>
              {/each}
            </div>
          </div>
        {/each}
      </div>
    {:else if quizStore.mode === 'recite'}
      <div class="answer-sheet-grid" role="group" aria-label={reciteCards ? '知识卡跳转' : '题目跳转'}>
        {#each reciteCards ?? quizStore.currentSet as item, idx (item.id)}
          {@const card = reciteCards?.[idx]}
          {@const source = card?.sourceIndex ?? idx}
          {@const owner = quizStore.getOwnerBankId(item.id)}
          {@const isMistake = syncStore.isMistake(owner, item.id)}
          {@const isMastered = syncStore.isMastered(owner, item.id)}
          {@const outcome = card?.grade === 'remember' ? 'correct' : card?.grade === 'forgot' || isMistake ? 'other' : isMastered ? 'correct' : 'unanswered'}
          <button
            type="button"
            class="sheet-num"
            data-outcome={outcome}
            aria-current={source === quizStore.currentIndex ? 'step' : undefined}
            data-current={source === quizStore.currentIndex}
            title={card ? `原题 ${source + 1}` : undefined}
            aria-label={card ? `跳转到第 ${idx + 1} 张知识卡` : `跳转到第 ${idx + 1} 题`}
            onclick={() => handleJump(source, item.id)}
          >
            {idx + 1}
          </button>
        {/each}
      </div>
    {:else}
      <div class="sheet-sections">
        {#each drillTypeGroups as group (group.type)}
          <div class="sheet-section-group">
            <div class="sheet-section-head">
              <span class="sheet-section-title">{group.title}</span>
              <span class="sheet-section-meta">
                {group.answeredCount}/{group.items.length}
              </span>
            </div>
            <div class="answer-sheet-grid" role="group" aria-label={`${group.title}题号导航`}>
              {#each group.items as entry (entry.qid)}
                {@const isCurrent = entry.index === quizStore.currentIndex}
                <button
                  type="button"
                  class="sheet-num"
                  data-outcome={entry.outcome}
                  data-current={isCurrent ? 'true' : undefined}
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-label={`第 ${entry.index + 1} 题，${group.title}，${drillOutcomeAria(entry.outcome)}`}
                  onclick={() => handleJump(entry.index, entry.qid)}
                >
                  {entry.index + 1}
                </button>
              {/each}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  {#if quizStore.mode === 'mock'}
    <div class="popover-foot popover-foot-split">
      {#if quizStore.hasExamBlueprint}
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => {
            onClose();
            onRedrawMock?.();
          }}
        >
          生成新卷
        </button>
      {/if}
      {#if !quizStore.mockSubmitted}
        <button
          type="button"
          class="btn btn-primary btn-sm"
          onclick={() => {
            onClose();
            onSubmitMock?.();
          }}
        >
          交卷估分
        </button>
      {/if}
    </div>
  {:else if quizStore.mode !== 'recite'}
    <div class="popover-foot popover-foot-split">
      <button type="button" class="btn btn-sm" onclick={handleClearDrafts}>
        清空草稿
      </button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={quizStore.isNextLocked || quizStore.eligibleQuestions.length === 0}
        onclick={handleNextSet}
      >
        再来一组 →
      </button>
    </div>
  {/if}
</div>
