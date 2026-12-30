<script lang="ts">
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import type { AiGradeResult, Question } from '../../shared/types';
  import {
    AiClientError,
    fetchAiQuota,
    getAiErrorMessage,
    gradeAnswer,
  } from '../lib/ai-client';
  import { QUESTION_TYPE_FULL_LABELS } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import {
    getExpectedBlanks,
    normalizeQuestionType,
    quizStore,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AnswerBox from './AnswerBox.svelte';
  import QuestionStem from './QuestionStem.svelte';

  interface Props {
    adminBankId?: string;
    onRedraw: () => void;
    flashQid?: string | null;
    onRequireLogin?: () => void;
  }

  let { adminBankId = '', onRedraw, flashQid = null, onRequireLogin }: Props = $props();

  type ReviewFilter = 'all' | 'subjective' | 'wrong';
  let reviewFilter = $state<ReviewFilter>('all');

  interface AiGradeState {
    loading: boolean;
    result: AiGradeResult | null;
    error: string | null;
    quotaExhausted: boolean;
  }

  let aiGrades = $state<Record<string, AiGradeState>>({});
  const activeGradeControllers = new Map<string, AbortController>();

  function abortAllGrades() {
    for (const ctrl of activeGradeControllers.values()) {
      ctrl.abort();
    }
    activeGradeControllers.clear();
  }

  // Clear per-paper AI grading results when switching to a different mock paper.
  $effect(() => {
    const _paperId = quizStore.activeMockPaperId;
    void _paperId;
    abortAllGrades();
    aiGrades = {};
    return () => {
      abortAllGrades();
    };
  });

  function setAiGradeState(qid: string, next: AiGradeState) {
    aiGrades = { ...aiGrades, [qid]: next };
  }

  async function handleAiGrade(
    bankId: string,
    qid: string,
    answer: string,
    maxScore: number
  ) {
    if (!syncStore.isAuthenticated) {
      onRequireLogin?.();
      return;
    }
    const cleanAnswer = answer.trim();
    if (!cleanAnswer || !bankId) return;

    const prev = aiGrades[qid];
    if (prev?.loading) return;

    activeGradeControllers.get(qid)?.abort();
    const controller = new AbortController();
    activeGradeControllers.set(qid, controller);

    const paperId = quizStore.activeMockPaperId;
    setAiGradeState(qid, {
      loading: true,
      result: prev?.result ?? null,
      error: null,
      quotaExhausted: false,
    });

    try {
      const result = await gradeAnswer({
        bankId,
        questionId: qid,
        answer: cleanAnswer,
        maxScore,
        signal: controller.signal,
      });
      if (controller.signal.aborted || quizStore.activeMockPaperId !== paperId) return;
      setAiGradeState(qid, {
        loading: false,
        result,
        error: null,
        quotaExhausted: false,
      });
      void fetchAiQuota({ force: true }).catch(() => {});
    } catch (err) {
      if (err instanceof AiClientError && err.code === 'aborted') return;
      if (quizStore.activeMockPaperId !== paperId) return;
      if (err instanceof AiClientError && err.code === 'unauthorized') {
        setAiGradeState(qid, {
          loading: false,
          result: prev?.result ?? null,
          error: null,
          quotaExhausted: false,
        });
        onRequireLogin?.();
        return;
      }
      if (err instanceof AiClientError && err.code === 'quota') {
        setAiGradeState(qid, {
          loading: false,
          result: prev?.result ?? null,
          error: null,
          quotaExhausted: true,
        });
        void fetchAiQuota({ force: true }).catch(() => {});
        return;
      }
      setAiGradeState(qid, {
        loading: false,
        result: prev?.result ?? null,
        error: getAiErrorMessage(err),
        quotaExhausted: false,
      });
    } finally {
      if (activeGradeControllers.get(qid) === controller) {
        activeGradeControllers.delete(qid);
      }
    }
  }

  let summary = $derived(quizStore.mockScoreSummary);
  let blueprint = $derived(quizStore.examBlueprint);

  let visibleItems = $derived.by(() => {
    return quizStore.mockPaper.filter((item) => {
      if (reviewFilter === 'subjective') {
        return quizStore.isMockSubjective(item.qid);
      }
      if (reviewFilter === 'wrong') {
        if (quizStore.isMockSubjective(item.qid)) {
          const self = quizStore.getMockSelfScore(item.qid);
          return self === null || self < item.score;
        }
        return !quizStore.mockObjectiveResults[item.qid];
      }
      return true;
    });
  });

  type ReviewOptionStatus = 'correct' | 'wrong' | 'missed' | null;

  function optionReviewStatus(
    question: Question,
    optKey: string,
    selected: string[]
  ): ReviewOptionStatus {
    const qType = normalizeQuestionType(question.type);
    const normKey = normalizeOptionKey(optKey);
    const isCorrectOpt = correctOptionKeys(question).includes(normKey);
    const isSelected = selected.some((k) => normalizeOptionKey(k) === normKey);

    if (qType === 'multi') {
      if (isCorrectOpt && isSelected) return 'correct';
      if (isCorrectOpt && !isSelected) return 'missed';
      if (!isCorrectOpt && isSelected) return 'wrong';
      return null;
    }

    if (isCorrectOpt) return 'correct';
    if (isSelected && !isCorrectOpt) return 'wrong';
    return null;
  }

  function optionReviewClass(question: Question, optKey: string, selected: string[]): string {
    const status = optionReviewStatus(question, optKey, selected);
    if (status === 'correct') return 'opt-item is-readonly opt-correct';
    if (status === 'missed') return 'opt-item is-readonly opt-missed';
    if (status === 'wrong') return 'opt-item is-readonly opt-wrong';
    return 'opt-item is-readonly opt-dim';
  }

  function optionStatusLabel(status: ReviewOptionStatus): string {
    if (status === 'correct') return '✓ 正确';
    if (status === 'wrong') return '× 错选';
    if (status === 'missed') return '漏选';
    return '';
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

<section class="recite-container mock-review-container" aria-label={syncStore.showAnalysis ? '期末模拟卷估分与解析' : '期末模拟卷估分'}>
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

      {#if quizStore.hasExamBlueprint}
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="btn btn-primary btn-sm" onclick={onRedraw}>
            再生成一套
          </button>
        </div>
      {/if}
    </div>

    <div class="mock-score-breakdown">
      <div class="mock-stat-cell">
        <span class="mock-stat-label">客观题自动判分</span>
        <span class="mock-stat-val">
          {summary.objectiveScore} / {summary.objectiveMax} 分
          <small>（对 {summary.objectiveCorrectCount}/{summary.objectiveTotalCount}）</small>
        </span>
      </div>
      {#if summary.totalSubjectiveCount > 0}
        <div class="mock-stat-cell">
          <span class="mock-stat-label">主观 / 应用题自评</span>
          <span class="mock-stat-val">
            {summary.subjectiveScore} / {summary.subjectiveMax} 分
            <small>（已评 {summary.gradedSubjectiveCount}/{summary.totalSubjectiveCount}）</small>
          </span>
        </div>
      {/if}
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
      {#if summary.totalSubjectiveCount > 0}
        <button
          type="button"
          class="btn btn-sm"
          class:btn-primary={reviewFilter === 'subjective'}
          aria-pressed={reviewFilter === 'subjective'}
          onclick={() => (reviewFilter = 'subjective')}
        >
          主观 / 应用自评 ({summary.gradedSubjectiveCount}/{summary.totalSubjectiveCount})
        </button>
      {/if}
      <button
        type="button"
        class="btn btn-sm"
        class:btn-primary={reviewFilter === 'wrong'}
        aria-pressed={reviewFilter === 'wrong'}
        onclick={() => (reviewFilter = 'wrong')}
      >
        {summary.totalSubjectiveCount ? '错题与待评' : '错题'} ({summary.objectiveWrongCount +
          (summary.totalSubjectiveCount - summary.gradedSubjectiveCount)})
      </button>
    </div>

    <span class="text-xs" style="color: var(--text-3);">
      共显示 {visibleItems.length} 题
    </span>
  </div>

  {#if visibleItems.length === 0}
    <div class="empty-state empty-state--compact">
      <div class="empty-state-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
          <path d="m9 11 3 3L22 4" />
        </svg>
      </div>
      {#if reviewFilter === 'wrong'}
        <p class="empty-state-title">暂无错题与待评题目</p>
        <p class="empty-state-hint">{summary.totalSubjectiveCount ? '客观题已全部答对，主观题也已完成自评。' : '客观题已全部答对。'}</p>
      {:else if reviewFilter === 'subjective'}
        <p class="empty-state-title">本卷无主观或应用题</p>
        <p class="empty-state-hint">当前模拟卷均为客观题，系统已自动完成批改。</p>
      {:else}
        <p class="empty-state-title">该筛选下暂无题目</p>
        <p class="empty-state-hint">切换筛选可回看全卷。</p>
      {/if}
      {#if reviewFilter !== 'all'}
        <button type="button" class="btn btn-primary btn-sm" onclick={() => (reviewFilter = 'all')}>
          查看全部题目
        </button>
      {/if}
    </div>
  {:else}
    {#each visibleItems as item, listIdx (item.qid)}
      {@const q = quizStore.getQuestionById(item.qid)}
      {#if q}
        {@const prevItem = listIdx > 0 ? visibleItems[listIdx - 1] : null}
        {@const showSectionBanner = !prevItem || prevItem.sectionId !== item.sectionId}
        {@const qType = quizStore.getFenluReferenceAnswers(q) ? 'fenlu' : normalizeQuestionType(q.type)}
        {@const subj = quizStore.isMockSubjective(q.id)}
        {@const draft = quizStore.getMockDraft(q.id)}
        {@const earned = Math.round(item.score * (quizStore.mockObjectiveFractions[q.id] ?? 0) * 10) / 10}
        {@const isObjOk = !subj ? Boolean(quizStore.mockObjectiveResults[q.id]) : null}
        {@const selfScore = subj ? quizStore.getMockSelfScore(q.id) : null}
        {@const ownerBankId = item.sourceBankId || quizStore.getOwnerBankId(q.id) || adminBankId || quizStore.bank?.id || ''}
        {@const userAnswer = draft?.shortDraft?.trim() ?? ''}
        {@const aiState = subj ? aiGrades[q.id] : undefined}
        {@const isMistake = ownerBankId ? syncStore.isMistake(ownerBankId, q.id) : false}
        {@const isMastered = ownerBankId ? syncStore.isMastered(ownerBankId, q.id) : false}
        {@const displayedOptions = quizStore.getDisplayOptions(q)}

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
            <div
              class="q-meta"
              data-admin-edit="question"
              data-admin-bank={ownerBankId}
              data-admin-qid={q.id}
              data-admin-field="meta"
            >
              <span class="q-num">{item.globalIndex + 1}.</span>
              <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
              <span class="mock-score-pill">{item.score} 分</span>
              {#if q.topic}
                <span class="q-topic-tag">{q.topic}</span>
              {/if}
              {#if !subj}
                <span class={isObjOk ? 'pill-badge-mastered' : 'pill-badge'}>
                  {isObjOk ? `+${item.score} 分` : earned + ' 分'}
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

          <div
            data-admin-edit="question"
            data-admin-bank={ownerBankId}
            data-admin-qid={q.id}
            data-admin-field="stem"
          >
            <QuestionStem question={q} view="review" />
          </div>

          {#if displayedOptions.length > 0}
            <div
              class="opt-list"
              class:is-multi={qType === 'multi'}
              class:tf-grid={qType === 'judge'}
            >
              {#each displayedOptions as opt (opt.originKey)}
                {@const status = optionReviewStatus(q, opt.originKey, draft?.selectedOptions ?? [])}
                <div
                  class={optionReviewClass(q, opt.originKey, draft?.selectedOptions ?? [])}
                  data-admin-edit="question"
                  data-admin-bank={ownerBankId}
                  data-admin-qid={q.id}
                  data-admin-field="option"
                  data-admin-opt-key={opt.originKey}
                >
                  <span class="opt-key">{opt.displayKey}</span>
                  <span class="opt-text">{opt.text}</span>
                  {#if status}
                    <span class="opt-status-mark">{optionStatusLabel(status)}</span>
                  {/if}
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
            displayOptions={displayedOptions}
            adminBankId={ownerBankId}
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

                <span class="mock-grade-sep" aria-hidden="true"></span>

                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={!userAnswer || Boolean(aiState?.loading)}
                  title={!userAnswer ? '请先在作答区填写答案后再使用 AI 改卷' : '使用 AI 参考评分'}
                  onclick={() => void handleAiGrade(ownerBankId, q.id, userAnswer, item.score)}
                >
                  {#if aiState?.loading}
                    AI 改卷中…
                  {:else if aiState?.result}
                    重新改卷
                  {:else}
                    AI 改卷
                  {/if}
                </button>
                {#if !userAnswer}
                  <span class="mock-ai-empty-hint">请先作答</span>
                {/if}
              </div>
            </div>

            {#if aiState?.loading}
              <div class="mock-ai-grade-panel" aria-busy="true" aria-live="polite">
                <div class="ai-skel-lines" aria-hidden="true">
                  <div class="ai-skel-bar is-short"></div>
                  <div class="ai-skel-bar is-wide"></div>
                  <div class="ai-skel-bar is-mid"></div>
                </div>
                <p class="ai-eink-loading-note">AI 正在改卷…</p>
              </div>
            {:else if aiState?.quotaExhausted}
              <div class="mock-ai-grade-panel" role="status">
                <p class="ai-notice-line">今日次数已用完，明天再来</p>
              </div>
            {:else if aiState?.error}
              <div class="mock-ai-grade-panel" role="status">
                <div class="ai-error-row">
                  <span>{aiState.error}</span>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={!userAnswer}
                    onclick={() => void handleAiGrade(ownerBankId, q.id, userAnswer, item.score)}
                  >
                    重试
                  </button>
                </div>
              </div>
            {:else if aiState?.result}
              {@const grade = aiState.result}
              <div class="mock-ai-grade-panel" aria-label="AI 改卷参考结果">
                <div class="mock-ai-grade-head">
                  <div class="mock-ai-grade-score-group">
                    <span class="mock-ai-grade-tag">AI 参考分</span>
                    <strong class="mock-ai-grade-score">
                      {grade.score} / {grade.maxScore} 分
                    </strong>
                    <span class="mock-ai-grade-note">仅供参考，不自动覆盖自评</span>
                  </div>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    onclick={() => {
                      quizStore.setMockSelfScore(q.id, grade.score);
                      showToast(`已填入自评 ${grade.score} 分`);
                    }}
                  >
                    填入自评
                  </button>
                </div>

                {#if grade.deductions.length > 0}
                  <ul class="mock-ai-deductions">
                    {#each grade.deductions as d, idx (idx)}
                      <li class="mock-ai-deduction-item">
                        <span class="mock-ai-deduction-point">{d.point}</span>
                        <span class="mock-ai-deduction-reason">{d.reason}</span>
                      </li>
                    {/each}
                  </ul>
                {/if}

                {#if grade.comment}
                  <p class="mock-ai-comment">{grade.comment}</p>
                {/if}
              </div>
            {/if}
          {/if}
        </article>
      {/if}
    {/each}
  {/if}
</section>
