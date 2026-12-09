<script lang="ts">
  import type { Question } from '../../shared/types';
  import { QUESTION_TYPE_FULL_LABELS } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import {
    getExpectedBlanks,
    isSubjectiveType,
    normalizeQuestionType,
    quizStore,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AnswerBox from './AnswerBox.svelte';
  import RichText from './RichText.svelte';

  interface Props {
    onRedraw: () => void;
    flashQid?: string | null;
  }

  let { onRedraw, flashQid = null }: Props = $props();

  type ReviewFilter = 'all' | 'subjective' | 'wrong';
  let reviewFilter = $state<ReviewFilter>('all');

  let summary = $derived(quizStore.mockScoreSummary);
  let blueprint = $derived(quizStore.examBlueprint);

  let visibleItems = $derived.by(() => {
    return quizStore.mockPaper.filter((item) => {
      if (reviewFilter === 'subjective') {
        return isSubjectiveType(item.type);
      }
      if (reviewFilter === 'wrong') {
        if (isSubjectiveType(item.type)) {
          const self = quizStore.getMockSelfScore(item.qid);
          return self === null || self < item.score;
        }
        return !quizStore.mockObjectiveResults[item.qid];
      }
      return true;
    });
  });

  function optionReviewClass(question: Question, optKey: string, selected: string[]): string {
    const qType = normalizeQuestionType(question.type);
    const normKey = optKey.trim().toUpperCase();
    const expectedList = Array.isArray(question.correctAnswer)
      ? question.correctAnswer.map((k) => String(k).trim().toUpperCase())
      : [String(question.correctAnswer ?? '').trim().toUpperCase()];
    const isCorrectOpt = expectedList.includes(normKey);
    const isSelected = selected.includes(normKey);

    if (qType === 'multi') {
      if (isCorrectOpt && isSelected) return 'opt-item is-readonly opt-correct';
      if (isCorrectOpt && !isSelected) return 'opt-item is-readonly opt-missed';
      if (!isCorrectOpt && isSelected) return 'opt-item is-readonly opt-wrong';
      return 'opt-item is-readonly opt-dim';
    }

    if (isCorrectOpt) return 'opt-item is-readonly opt-correct';
    if (isSelected && !isCorrectOpt) return 'opt-item is-readonly opt-wrong';
    return 'opt-item is-readonly opt-dim';
  }

  function handleToggleMistake(qid: string) {
    const next = quizStore.toggleMistake(qid);
    showToast(next ? '已加入错题' : '已移出错题');
  }

  function handleToggleMastered(qid: string) {
    const next = quizStore.toggleMastered(qid);
    showToast(next ? '已标为掌握' : '已取消掌握');
  }

  function halfScore(max: number): number {
    return Math.round((max / 2) * 2) / 2;
  }

  function handleCustomScoreInput(qid: string, max: number, raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) {
      quizStore.clearMockSelfScore(qid);
      return;
    }
    const parsed = Number.parseFloat(trimmed);
    if (Number.isFinite(parsed)) {
      quizStore.setMockSelfScore(qid, Math.max(0, Math.min(max, parsed)));
    }
  }
</script>

<section class="recite-container mock-review-container" aria-label="期末模拟卷估分与解析">
  <!-- 单层估分总览区（零卡片嵌套） -->
  <div class="mock-score-hero">
    <div class="mock-score-top">
      <div>
        <div class="mock-score-kicker">
          {quizStore.activeMockPaperTitle
            ? `${quizStore.activeMockPaperTitle} · ${blueprint?.title ?? '期末模拟卷'}`
            : (blueprint?.title ?? '期末模拟卷')}
        </div>
        <div class="mock-score-total" aria-live="polite">
          <strong>{summary.totalScore}</strong>
          <span>/ {summary.totalMax} 分</span>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="btn btn-primary btn-sm" onclick={onRedraw}>
          再生成一套
        </button>
      </div>
    </div>

    <div class="mock-score-breakdown">
      <div class="mock-stat-cell">
        <span class="mock-stat-label">客观题自动判分</span>
        <span class="mock-stat-val">
          {summary.objectiveScore} / {summary.objectiveMax} 分
          <small>（对 {summary.objectiveCorrectCount}/{summary.objectiveTotalCount}）</small>
        </span>
      </div>
      <div class="mock-stat-cell">
        <span class="mock-stat-label">主观 / 应用题自评</span>
        <span class="mock-stat-val">
          {summary.subjectiveScore} / {summary.subjectiveMax} 分
          <small>（已评 {summary.gradedSubjectiveCount}/{summary.totalSubjectiveCount}）</small>
        </span>
      </div>
    </div>

    <div class="mock-sec-summary-list" aria-label="各大题得分明细">
      {#each summary.sections as sec (sec.id)}
        <div class="mock-sec-summary-row">
          <span class="truncate">{sec.title}</span>
          <span class="mock-sec-summary-score">
            {sec.earnedScore} / {sec.maxScore} 分
          </span>
        </div>
      {/each}
    </div>
  </div>

  <!-- 筛选条：全部 / 主观题自评 / 客观错题与未满分 -->
  <div class="recite-toolbar">
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="核对筛选">
      <button
        type="button"
        class="btn btn-sm"
        class:btn-primary={reviewFilter === 'all'}
        aria-pressed={reviewFilter === 'all'}
        onclick={() => (reviewFilter = 'all')}
      >
        全部 ({summary.totalQuestions})
      </button>
      <button
        type="button"
        class="btn btn-sm"
        class:btn-primary={reviewFilter === 'subjective'}
        aria-pressed={reviewFilter === 'subjective'}
        onclick={() => (reviewFilter = 'subjective')}
      >
        主观 / 应用自评 ({summary.gradedSubjectiveCount}/{summary.totalSubjectiveCount})
      </button>
      <button
        type="button"
        class="btn btn-sm"
        class:btn-primary={reviewFilter === 'wrong'}
        aria-pressed={reviewFilter === 'wrong'}
        onclick={() => (reviewFilter = 'wrong')}
      >
        错题与待评 ({summary.objectiveWrongCount +
          (summary.totalSubjectiveCount - summary.gradedSubjectiveCount)})
      </button>
    </div>

    <span class="text-xs" style="color: var(--text-3);">
      共显示 {visibleItems.length} 题
    </span>
  </div>

  {#if visibleItems.length === 0}
    <div class="empty-state">
      <p class="text-sm">该筛选下暂无题目</p>
    </div>
  {:else}
    {#each visibleItems as item, listIdx (item.qid)}
      {@const q = quizStore.getQuestionById(item.qid)}
      {#if q}
        {@const prevItem = listIdx > 0 ? visibleItems[listIdx - 1] : null}
        {@const showSectionBanner = !prevItem || prevItem.sectionId !== item.sectionId}
        {@const qType = normalizeQuestionType(q.type)}
        {@const subj = isSubjectiveType(qType)}
        {@const draft = quizStore.getMockDraft(q.id)}
        {@const isObjOk = !subj ? Boolean(quizStore.mockObjectiveResults[q.id]) : null}
        {@const selfScore = subj ? quizStore.getMockSelfScore(q.id) : null}
        {@const ownerBankId = quizStore.getOwnerBankId(q.id)}
        {@const isMistake = ownerBankId ? syncStore.isMistake(ownerBankId, q.id) : false}
        {@const isMastered = ownerBankId ? syncStore.isMastered(ownerBankId, q.id) : false}

        {#if showSectionBanner}
          <div class="mock-section-banner">
            <span>{item.sectionTitle}</span>
            <span>每题 {item.score} 分</span>
          </div>
        {/if}

        <article
          id={`mock-q-${q.id}`}
          class="q-item"
          class:jump-flash={flashQid === q.id}
        >
          <div class="q-head">
            <div class="q-meta">
              <span class="q-num">{item.globalIndex + 1}.</span>
              <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
              <span class="mock-score-pill">{item.score} 分</span>
              {#if q.topic}
                <span class="q-topic-tag">{q.topic}</span>
              {/if}
              {#if !subj}
                <span class={isObjOk ? 'pill-badge-mastered' : 'pill-badge'}>
                  {isObjOk ? `+${item.score} 分` : '0 分'}
                </span>
              {:else if selfScore !== null}
                <span class="pill-badge-mastered">自评 {selfScore} 分</span>
              {:else}
                <span class="pill-badge">待自评</span>
              {/if}
            </div>

            <div class="q-actions">
              <button
                type="button"
                class="btn btn-sm"
                class:btn-active-mistake={isMistake}
                aria-pressed={isMistake}
                onclick={() => handleToggleMistake(q.id)}
              >
                错题
              </button>
              <button
                type="button"
                class="btn btn-sm"
                class:btn-active-mastered={isMastered}
                aria-pressed={isMastered}
                onclick={() => handleToggleMastered(q.id)}
              >
                掌握
              </button>
            </div>
          </div>

          <RichText text={q.stem} widgets={quizStore.getWidgetsForQuestion(q.id)} class="q-stem" />

          {#if q.options && q.options.length > 0}
            <div
              class="opt-list"
              class:is-multi={qType === 'multi'}
              class:tf-grid={qType === 'judge'}
            >
              {#each q.options as opt (opt.key)}
                <div class={optionReviewClass(q, opt.key, draft?.selectedOptions ?? [])}>
                  <span class="opt-key">{opt.key}</span>
                  <span class="opt-text">{opt.text}</span>
                </div>
              {/each}
            </div>
          {:else if qType === 'blank'}
            {@const blanks = getExpectedBlanks(q)}
            <div class="mt-2 flex flex-col gap-1.5 text-sm">
              {#each blanks as _, bIdx (bIdx)}
                <div style="color: var(--text-2);">
                  第 {bIdx + 1} 空作答：<strong>{draft?.blankInputs[bIdx]?.trim() || '（未作答）'}</strong>
                </div>
              {/each}
            </div>
          {:else if draft?.shortDraft?.trim()}
            <div class="mock-user-draft">
              <span class="ans-section-label">我的作答要点</span>
              <div class="ans-detail-text">{draft.shortDraft}</div>
            </div>
          {/if}

          <AnswerBox
            question={q}
            mode="mock"
            visible={true}
            hasAnswered={true}
            lastSubmissionCorrect={isObjOk}
            showPeekToggle={false}
            widgets={quizStore.getWidgetsForQuestion(q.id)}
          />

          {#if subj}
            <div class="mock-self-grade-bar" role="group" aria-label={`第 ${item.globalIndex + 1} 题自评打分`}>
              <span class="mock-self-grade-label">本题自评（满分 {item.score} 分）</span>
              <div class="mock-self-grade-controls">
                <button
                  type="button"
                  class="btn btn-sm"
                  class:btn-primary={selfScore === 0}
                  aria-pressed={selfScore === 0}
                  onclick={() => quizStore.setMockSelfScore(q.id, 0)}
                >
                  0 分
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  class:btn-primary={selfScore === halfScore(item.score)}
                  aria-pressed={selfScore === halfScore(item.score)}
                  onclick={() => quizStore.setMockSelfScore(q.id, halfScore(item.score))}
                >
                  一半 ({halfScore(item.score)})
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  class:btn-primary={selfScore === item.score}
                  aria-pressed={selfScore === item.score}
                  onclick={() => quizStore.setMockSelfScore(q.id, item.score)}
                >
                  满分 ({item.score})
                </button>
                <label class="mock-score-input-wrap">
                  <span class="visually-hidden">自定义得分</span>
                  <input
                    type="number"
                    class="batch-custom-input"
                    min="0"
                    max={item.score}
                    step="0.5"
                    inputmode="decimal"
                    placeholder="得分"
                    value={selfScore ?? ''}
                    onchange={(e) => handleCustomScoreInput(q.id, item.score, e.currentTarget.value)}
                  />
                </label>
              </div>
            </div>
          {/if}
        </article>
      {/if}
    {/each}
  {/if}
</section>
