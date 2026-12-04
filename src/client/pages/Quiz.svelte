<script lang="ts">
  import type { Question, StudyMode } from '../../shared/types';
  import AnswerBox from '../components/AnswerBox.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import KeyboardHelpModal from '../components/KeyboardHelpModal.svelte';
  import SearchModal from '../components/SearchModal.svelte';
  import { QUESTION_TYPE_FULL_LABELS, STUDY_MODE_LABELS } from '../lib/banks';
  import { refreshSegmentedControls, showToast } from '../lib/modern-ui';
  import {
    getExpectedBlanks,
    normalizeQuestionType,
    quizStore,
    type SetQuestionOutcome,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    loading: boolean;
    loadError: string | null;
    onBackHome: () => void;
    onRetryLoad: () => void;
  }

  let { loading, loadError, onBackHome, onRetryLoad }: Props = $props();

  let searchOpen = $state(false);
  let kbdOpen = $state(false);
  let sheetExpanded = $state(true);
  let flashQid = $state<string | null>(null);
  let stageEl = $state<HTMLElement | null>(null);
  let modeSwitchEl = $state<HTMLElement | null>(null);

  const MODE_TABS: Array<{ id: StudyMode; label: string }> = [
    { id: 'practice', label: '刷题' },
    { id: 'recite', label: '背题' },
    { id: 'wrong', label: '错题' },
  ];

  $effect(() => {
    const _mode = quizStore.mode;
    if (modeSwitchEl) {
      queueMicrotask(() => refreshSegmentedControls(modeSwitchEl ?? undefined));
    }
    void _mode;
  });

  // Scroll drill stage back to top on question switch.
  $effect(() => {
    const _qid = quizStore.currentQuestion?.id;
    if (quizStore.mode !== 'recite' && stageEl) {
      stageEl.scrollTop = 0;
    }
    void _qid;
  });

  function notifyAutoMastered(autoMastered?: boolean) {
    if (!autoMastered) return;
    const n = quizStore.masteryThreshold;
    showToast(n > 1 ? `连对 ${n} 次，已自动掌握` : '已自动掌握');
  }

  function handleModeSwitch(nextMode: StudyMode) {
    if (quizStore.isNextLocked && nextMode !== quizStore.mode) {
      showToast('已记入错题并切换模式');
    }
    quizStore.setMode(nextMode);
  }

  function handleModeKeydown(e: KeyboardEvent, currentIdx: number) {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % MODE_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + MODE_TABS.length) % MODE_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = MODE_TABS.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      handleModeSwitch(MODE_TABS[nextIdx].id);
      const btns = modeSwitchEl?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      btns?.[nextIdx]?.focus();
    }
  }

  function jumpToQuestionFromSearch(qid: string) {
    quizStore.goToQuestion(qid);
    if (quizStore.mode === 'recite') {
      flashQid = qid;
      requestAnimationFrame(() => {
        const target = document.getElementById(`q-${qid}`);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
      setTimeout(() => {
        if (flashQid === qid) flashQid = null;
      }, 1200);
    }
  }

  function handleAnswerSheetJump(idx: number) {
    const ok = quizStore.goToIndex(idx);
    if (!ok && quizStore.isNextLocked) {
      showToast('请先订正全部错误填空后再继续');
    }
  }

  function outcomeAriaText(outcome: SetQuestionOutcome): string {
    if (outcome === 'correct') return '答对';
    if (outcome === 'other') return '答错或待巩固';
    return '未作答';
  }

  function optionCssClass(
    question: Question,
    optKey: string,
    isReadonly = false,
    answerShown = false
  ): string {
    const qType = normalizeQuestionType(question.type);
    const normKey = optKey.trim().toUpperCase();
    const expectedList = Array.isArray(question.correctAnswer)
      ? question.correctAnswer.map((k) => String(k).trim().toUpperCase())
      : [String(question.correctAnswer ?? '').trim().toUpperCase()];
    const isCorrectOpt = expectedList.includes(normKey);

    if (isReadonly) {
      if (!answerShown) return 'opt-item is-readonly';
      return isCorrectOpt ? 'opt-item is-readonly opt-correct' : 'opt-item is-readonly opt-dim';
    }

    const isSelected = quizStore.selectedOptions.includes(normKey);
    const revealColors = quizStore.hasAnswered || quizStore.isAnswerVisible;
    if (!revealColors) {
      return isSelected ? 'opt-item selected' : 'opt-item';
    }

    if (qType === 'multi') {
      if (isCorrectOpt && isSelected) return 'opt-item opt-correct';
      if (isCorrectOpt && !isSelected) return 'opt-item opt-missed';
      if (!isCorrectOpt && isSelected) return 'opt-item opt-wrong';
      return 'opt-item';
    }

    if (isCorrectOpt) return 'opt-item opt-correct';
    if (isSelected && !isCorrectOpt) return 'opt-item opt-wrong';
    return 'opt-item';
  }

  function handleOptionClick(optKey: string) {
    const res = quizStore.selectOption(optKey);
    notifyAutoMastered(res?.autoMastered);
  }

  function handleSubmitMulti() {
    const res = quizStore.submitMultiAnswer();
    notifyAutoMastered(res.autoMastered);
  }

  function handleSubmitBlank() {
    const res = quizStore.submitBlankAnswer();
    if (!res.ok) {
      showToast('存在错误空位，已记入错题并锁定下一题');
    } else if (quizStore.blankFailedOnce) {
      showToast('订正通过，已解锁下一题');
    } else {
      notifyAutoMastered(res.autoMastered);
    }
  }

  function handleNextAction() {
    if (quizStore.isNextLocked) {
      showToast('请先订正全部错误填空后再继续');
      return;
    }
    if (quizStore.canGoNext) {
      quizStore.nextQuestion();
    } else {
      const res = quizStore.nextSet();
      if (res.notice) showToast(res.notice, 2600);
    }
  }

  function handlePrevAction() {
    quizStore.prevQuestion();
  }

  function handleToggleMistake(qid?: string) {
    const next = quizStore.toggleMistake(qid);
    showToast(next ? '已加入错题' : '已移出错题');
  }

  function handleToggleMastered(qid?: string) {
    const next = quizStore.toggleMastered(qid);
    showToast(next ? '已标为掌握' : '已取消掌握');
  }

  function handleBlankKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (
        quizStore.hasAnswered &&
        quizStore.lastSubmissionCorrect === true &&
        !quizStore.isNextLocked
      ) {
        handleNextAction();
      } else {
        handleSubmitBlank();
      }
    }
  }

  function resolveOptionByShortcut(q: Question, upperKey: string): string | null {
    const opts = q.options ?? [];
    if (!opts.length) return null;
    const numMap: Record<string, number> = { '1': 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5 };
    if (upperKey in numMap) {
      return opts[numMap[upperKey]]?.key ?? null;
    }
    const direct = opts.find((o) => o.key.trim().toUpperCase() === upperKey);
    if (direct) return direct.key;

    // Support A/B or T/F transparently for Judge questions regardless of underlying key letters.
    if (normalizeQuestionType(q.type) === 'judge') {
      if (upperKey === 'A' || upperKey === 'T') return opts[0]?.key ?? null;
      if (upperKey === 'B' || upperKey === 'F') return opts[1]?.key ?? null;
    }
    const letterIdxMap: Record<string, number> = { A: 0, B: 1, C: 2, D: 3 };
    if (upperKey in letterIdxMap) {
      return opts[letterIdxMap[upperKey]]?.key ?? null;
    }
    return null;
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;

    const target = e.target as HTMLElement | null;
    const isTyping =
      target !== null && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
    const openDialog = document.querySelector('dialog[open]');

    // Ctrl/Cmd + K opens search from anywhere when no other modal is open.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      if (!openDialog && quizStore.bank) {
        e.preventDefault();
        searchOpen = true;
      }
      return;
    }

    if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
      if (isTyping) return;
      if (openDialog && !kbdOpen) return;
      e.preventDefault();
      kbdOpen = !kbdOpen;
      return;
    }

    if (openDialog) return;
    if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === '/') {
      if (quizStore.bank) {
        e.preventDefault();
        searchOpen = true;
      }
      return;
    }

    if (quizStore.mode === 'recite') return;
    const q = quizStore.currentQuestion;
    if (!q) return;

    const k = e.key.toUpperCase();
    const qType = normalizeQuestionType(q.type);

    // 1-4 / A-D select options before answer reveal.
    if (
      !quizStore.hasAnswered &&
      !quizStore.isAnswerVisible &&
      (qType === 'single' || qType === 'multi' || qType === 'judge')
    ) {
      const optKey = resolveOptionByShortcut(q, k);
      if (optKey) {
        e.preventDefault();
        handleOptionClick(optKey);
        return;
      }
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      if (qType === 'multi' && !quizStore.hasAnswered) {
        if (quizStore.selectedOptions.length > 0) {
          handleSubmitMulti();
        } else {
          showToast('请至少选择一个选项');
        }
        return;
      }
      if (qType === 'blank' && (!quizStore.hasAnswered || quizStore.isNextLocked)) {
        handleSubmitBlank();
        return;
      }
      if (qType === 'short' && !quizStore.isAnswerVisible && !quizStore.hasAnswered) {
        quizStore.showAnswer();
        return;
      }
      handleNextAction();
      return;
    }

    if (e.key === 'ArrowRight' || k === 'J') {
      e.preventDefault();
      handleNextAction();
      return;
    }

    if (e.key === 'ArrowLeft' || k === 'K') {
      e.preventDefault();
      handlePrevAction();
      return;
    }

    if (k === 'R') {
      e.preventDefault();
      quizStore.toggleAnswerVisibility();
      return;
    }

    if (k === 'C') {
      e.preventDefault();
      const res = quizStore.gradeCurrentResult(true);
      if (res) {
        if (res.autoMastered) {
          notifyAutoMastered(true);
        } else {
          showToast('已判对');
        }
      }
      return;
    }

    if (k === 'X') {
      e.preventDefault();
      const res = quizStore.gradeCurrentResult(false);
      if (res) {
        showToast('已记入错题');
      }
      return;
    }

    if (k === 'M') {
      e.preventDefault();
      handleToggleMastered();
      return;
    }

    if (k === 'E') {
      e.preventDefault();
      handleToggleMistake();
    }
  }

  let progressValue = $derived(
    quizStore.currentSet.length > 0 ? quizStore.currentIndex + 1 : 0
  );
  let progressMax = $derived(Math.max(1, quizStore.currentSet.length));
  let summary = $derived(quizStore.setProgressSummary);
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="quiz-shell" id="main-content">
  <!-- 题库内模式切换与搜索条 -->
  <div class="border-b" style="border-color: var(--border); background: var(--surface);">
    <div class="quiz-top-strip flex flex-wrap items-center justify-between gap-2.5 py-2.5">
      <div class="flex min-w-0 items-center gap-2">
        <button type="button" class="btn btn-sm" onclick={onBackHome}>← 书架</button>
        <span
          class="truncate text-sm font-semibold"
          style="color: var(--text-2); max-inline-size: min(46vw, 320px);"
          title={quizStore.bank?.title ?? ''}
        >
          {quizStore.bank?.title ?? '加载中'}
        </span>
      </div>

      <div
        bind:this={modeSwitchEl}
        class="mode-switch"
        role="tablist"
        aria-label="学习模式"
      >
        {#each MODE_TABS as tab, idx (tab.id)}
          <button
            type="button"
            class="mode-btn"
            class:active={quizStore.mode === tab.id}
            role="tab"
            aria-selected={quizStore.mode === tab.id}
            tabindex={quizStore.mode === tab.id ? 0 : -1}
            onclick={() => handleModeSwitch(tab.id)}
            onkeydown={(e) => handleModeKeydown(e, idx)}
          >
            {tab.label}
          </button>
        {/each}
      </div>

      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="btn btn-sm"
          title="搜索 (/)"
          disabled={!quizStore.bank}
          onclick={() => (searchOpen = true)}
        >
          搜索
        </button>
        {#if quizStore.mode !== 'recite'}
          <button
            type="button"
            class="btn btn-sm"
            disabled={!quizStore.bank || quizStore.eligibleQuestions.length === 0 || quizStore.isNextLocked}
            onclick={() => {
              const res = quizStore.nextSet();
              if (res.notice) showToast(res.notice, 2600);
            }}
          >
            再来一组
          </button>
        {/if}
      </div>
    </div>
  </div>

  {#if loading}
    <div class="flex flex-1 items-center justify-center p-12 text-sm" style="color: var(--text-3);">
      正在加载题库…
    </div>
  {:else if loadError}
    <div class="empty-state">
      <p style="color: var(--red);">{loadError}</p>
      <div class="flex justify-center gap-2">
        <button type="button" class="btn" onclick={onBackHome}>返回书架</button>
        <button type="button" class="btn btn-primary" onclick={onRetryLoad}>重试</button>
      </div>
    </div>
  {:else if quizStore.bank}
    <div class="quiz-top-strip">
      <FilterBar />
    </div>

    {#if quizStore.mode === 'recite'}
      <!-- ==================== 背题模式：无答题框，单题与全局眼睛显隐 ==================== -->
      <section class="recite-container" aria-label="背题列表">
        <div class="recite-toolbar">
          <div class="text-sm font-semibold" style="color: var(--text-2);">
            共 {quizStore.currentSet.length} 题
          </div>

          <button
            type="button"
            class="btn btn-sm"
            class:btn-primary={quizStore.reciteAllRevealed}
            aria-pressed={quizStore.reciteAllRevealed}
            onclick={() => quizStore.toggleReciteAllRevealed()}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path
                d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              />
              <circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="2" />
              {#if !quizStore.reciteAllRevealed}
                <path
                  d="M4 20L20 4"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              {/if}
            </svg>
            <span>{quizStore.reciteAllRevealed ? '隐藏全部' : '显示全部'}</span>
          </button>
        </div>

        {#if quizStore.currentSet.length === 0}
          <div class="empty-state">
            <p class="mb-4 text-sm">当前筛选下暂无题目</p>
            <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>
              重置筛选
            </button>
          </div>
        {:else}
          {#each quizStore.currentSet as q, idx (q.id)}
            {@const qType = normalizeQuestionType(q.type)}
            {@const isAnsVisible = quizStore.isReciteAnswerVisible(q.id)}
            {@const isMistake = syncStore.isMistake(quizStore.bank.id, q.id)}
            {@const isMastered = syncStore.isMastered(quizStore.bank.id, q.id)}

            <article
              id={`q-${q.id}`}
              class="q-item"
              class:jump-flash={flashQid === q.id}
            >
              <div class="q-head">
                <div class="q-meta">
                  <span class="q-num">{idx + 1}.</span>
                  <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
                  {#if q.topic}
                    <span class="q-topic-tag">{q.topic}</span>
                  {/if}
                  <button
                    type="button"
                    class="tag-eye"
                    aria-pressed={isAnsVisible}
                    aria-label={isAnsVisible ? '隐藏本题答案' : '显示本题答案'}
                    title={isAnsVisible ? '隐藏本题答案' : '显示本题答案'}
                    onclick={() => quizStore.toggleReciteAnswerVisible(q.id)}
                  >
                    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                      <path
                        d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                      />
                      <circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="2" />
                      {#if !isAnsVisible}
                        <path
                          d="M4 20L20 4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                        />
                      {/if}
                    </svg>
                  </button>
                </div>

                <div class="q-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    class:btn-active-mistake={isMistake}
                    aria-pressed={isMistake}
                    aria-label={isMistake ? '错题（已标记，点击取消）' : '错题（点击标记）'}
                    onclick={() => handleToggleMistake(q.id)}
                  >
                    错题
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    class:btn-active-mastered={isMastered}
                    aria-pressed={isMastered}
                    aria-label={isMastered ? '掌握（已掌握，点击取消）' : '掌握（点击标记）'}
                    onclick={() => handleToggleMastered(q.id)}
                  >
                    掌握
                  </button>
                </div>
              </div>

              <div class="q-stem">{q.stem}</div>

              {#if q.options && q.options.length > 0}
                <div
                  class="opt-list"
                  class:is-multi={qType === 'multi'}
                  class:tf-grid={qType === 'judge'}
                >
                  {#each q.options as opt (opt.key)}
                    <div class={optionCssClass(q, opt.key, true, isAnsVisible)}>
                      <span class="opt-key">{opt.key}</span>
                      <span class="opt-text">{opt.text}</span>
                    </div>
                  {/each}
                </div>
              {/if}

              <AnswerBox
                question={q}
                mode="recite"
                visible={isAnsVisible}
                showPeekToggle={false}
              />
            </article>
          {/each}
        {/if}
      </section>
    {:else}
      <!-- ==================== 刷题模式 / 错题模式（单题聚焦 + 本组答题卡） ==================== -->
      <progress
        class="eh-progress drill-progress"
        max={progressMax}
        value={progressValue}
        aria-label="本组进度"
      ></progress>

      <div class="drill-stage" bind:this={stageEl}>
        <div class="drill-inner">
          {#if quizStore.cycleResetNotice}
            <div class="cycle-notice-bar" role="status">
              <span>{quizStore.cycleResetNotice}</span>
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => quizStore.clearCycleNotice()}
              >
                知道了
              </button>
            </div>
          {/if}

          {#if quizStore.currentSet.length > 0}
            <!-- 本组答题卡：单层平铺分隔线，无卡片嵌套 -->
            <section class="answer-sheet" aria-label="本组答题卡">
              <div class="answer-sheet-head">
                <div class="answer-sheet-meta">
                  <span class="answer-sheet-title">本组答题卡</span>
                  <span class="answer-sheet-legend" aria-label={`答对 ${summary.correct}，错题或待巩固 ${summary.other}，未做 ${summary.unanswered}`}>
                    <span class="sheet-stat is-correct">对 {summary.correct}</span>
                    <span class="sheet-stat is-other">错 {summary.other}</span>
                    <span class="sheet-stat is-unanswered">余 {summary.unanswered}</span>
                  </span>
                </div>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  aria-expanded={sheetExpanded}
                  onclick={() => (sheetExpanded = !sheetExpanded)}
                >
                  {sheetExpanded ? '收起' : '展开'}
                </button>
              </div>

              {#if sheetExpanded}
                <div class="answer-sheet-grid" role="group" aria-label="跳题导航">
                  {#each quizStore.currentSet as item, idx (item.id)}
                    {@const outcome = quizStore.getSetQuestionOutcome(item.id)}
                    {@const isCurrent = idx === quizStore.currentIndex}
                    <button
                      type="button"
                      class="sheet-num"
                      data-outcome={outcome}
                      data-current={isCurrent ? 'true' : undefined}
                      aria-current={isCurrent ? 'step' : undefined}
                      aria-label={`第 ${idx + 1} 题，${outcomeAriaText(outcome)}`}
                      onclick={() => handleAnswerSheetJump(idx)}
                    >
                      {idx + 1}
                    </button>
                  {/each}
                </div>
              {/if}
            </section>
          {/if}

          {#if !quizStore.currentQuestion}
            <section class="empty-state">
              {#if quizStore.mode === 'wrong'}
                <p class="mb-4 text-sm">暂无符合条件的错题</p>
                <div class="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    class="btn btn-primary"
                    onclick={() => handleModeSwitch('practice')}
                  >
                    去刷题
                  </button>
                  <button type="button" class="btn" onclick={() => quizStore.resetFilter()}>
                    重置筛选
                  </button>
                </div>
              {:else}
                <p class="mb-4 text-sm">当前筛选下暂无题目</p>
                <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>
                  重置筛选
                </button>
              {/if}
            </section>
          {:else}
            {@const q = quizStore.currentQuestion}
            {@const qType = normalizeQuestionType(q.type)}

            <div class="drill-subbar">
              <div class="drill-meta-left">
                <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[qType]}</span>
                {#if q.topic}
                  <span class="q-topic-tag">{q.topic}</span>
                {/if}
                <span class="text-xs" style="color: var(--text-3);">
                  {STUDY_MODE_LABELS[quizStore.mode]} · {q.id}
                </span>
                {#if quizStore.currentIsMistake}
                  <span class="pill-badge">错题</span>
                {/if}
                {#if quizStore.currentIsMastered}
                  <span class="pill-badge-mastered">已掌握</span>
                {/if}
              </div>
              <span class="drill-count">
                {quizStore.currentIndex + 1} / {quizStore.currentSet.length}
              </span>
            </div>

            <div class="drill-stem">{q.stem}</div>

            <!-- 答题交互区：按题型分支 -->
            {#if qType === 'single' || qType === 'judge'}
              <div
                class="opt-list"
                class:tf-grid={qType === 'judge' && (q.options?.length ?? 0) === 2}
              >
                {#each q.options ?? [] as opt (opt.key)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.key)}
                    class:is-readonly={quizStore.hasAnswered}
                    onclick={() => handleOptionClick(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text">{opt.text}</span>
                  </button>
                {/each}
              </div>
            {:else if qType === 'multi'}
              <div class="opt-list is-multi">
                {#each q.options ?? [] as opt (opt.key)}
                  <button
                    type="button"
                    class={optionCssClass(q, opt.key)}
                    class:is-readonly={quizStore.hasAnswered}
                    onclick={() => handleOptionClick(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text">{opt.text}</span>
                  </button>
                {/each}
              </div>
              {#if !quizStore.hasAnswered}
                <div class="mt-3 flex justify-end">
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={quizStore.selectedOptions.length === 0}
                    onclick={handleSubmitMulti}
                  >
                    提交多选 ({quizStore.selectedOptions.length})
                  </button>
                </div>
              {/if}
            {:else if qType === 'blank'}
              {@const blanks = getExpectedBlanks(q)}
              <div class="flex flex-col gap-3">
                {#each blanks as _, bIdx (bIdx)}
                  {@const isWrongBlank = quizStore.wrongBlankIndices.includes(bIdx)}
                  {@const isRightBlank =
                    quizStore.hasAnswered && !quizStore.wrongBlankIndices.includes(bIdx)}
                  <div>
                    <label
                      for={`blank-input-${q.id}-${bIdx}`}
                      class="mb-1 block text-xs font-semibold"
                      style="color: var(--text-2);"
                    >
                      第 {bIdx + 1} 空
                    </label>
                    <input
                      id={`blank-input-${q.id}-${bIdx}`}
                      type="text"
                      class="blank-input"
                      class:is-wrong={isWrongBlank}
                      class:is-correct={isRightBlank}
                      value={quizStore.blankInputs[bIdx] ?? ''}
                      placeholder={`输入第 ${bIdx + 1} 空`}
                      oninput={(e) => quizStore.setBlankInput(bIdx, e.currentTarget.value)}
                      onkeydown={handleBlankKeydown}
                    />
                  </div>
                {/each}

                <div class="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    class="btn btn-primary"
                    title="核对填空 (Enter)"
                    onclick={handleSubmitBlank}
                  >
                    核对填空
                  </button>
                </div>

                {#if quizStore.isNextLocked}
                  <div class="blank-lock-banner" role="alert">
                    第 {quizStore.wrongBlankIndices.map((i) => i + 1).join('、')} 空有误，请全部订正后再继续
                  </div>
                {:else if quizStore.hasAnswered && quizStore.lastSubmissionCorrect === true && quizStore.blankFailedOnce}
                  <div class="blank-pass-banner" role="status">
                    订正通过，已解锁下一题
                  </div>
                {/if}
              </div>
            {:else}
              <div>
                <textarea
                  class="essay-input"
                  value={quizStore.shortDraft}
                  placeholder="在此默写要点…"
                  oninput={(e) => quizStore.setShortDraft(e.currentTarget.value)}
                ></textarea>
              </div>
            {/if}

            <AnswerBox
              question={q}
              mode={quizStore.mode}
              visible={quizStore.isAnswerVisible}
              hasAnswered={quizStore.hasAnswered}
              lastSubmissionCorrect={quizStore.lastSubmissionCorrect}
            />

            {#if summary.completed}
              <div class="set-complete-strip" role="status">
                <span>
                  本组已完成 · 答对 <strong>{summary.correct}</strong> / {summary.total}
                </span>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    class="btn btn-sm"
                    onclick={() => {
                      quizStore.clearSetDrafts();
                      showToast('已清空本组临时草稿');
                    }}
                  >
                    清空草稿
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    onclick={() => {
                      const res = quizStore.nextSet();
                      if (res.notice) showToast(res.notice, 2600);
                    }}
                  >
                    再来一组 →
                  </button>
                </div>
              </div>
            {:else if quizStore.currentIndex === quizStore.currentSet.length - 1 && !quizStore.isNextLocked}
              <div class="set-complete-strip">
                <span>本组最后一题（本轮余 {quizStore.remainingInCycleCount} 题）</span>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  onclick={() => {
                    const res = quizStore.nextSet();
                    if (res.notice) showToast(res.notice, 2600);
                  }}
                >
                  再来一组 →
                </button>
              </div>
            {/if}
          {/if}
        </div>
      </div>

      <!-- 桌面与移动端共用的底部触控操作栏 -->
      <footer class="drill-bottombar" aria-label="刷题操作栏">
        <div class="drill-bottombar-inner">
          <div class="drill-group">
            <button
              type="button"
              class="btn"
              disabled={!quizStore.canGoPrev}
              onclick={handlePrevAction}
            >
              上一题
            </button>
            <button
              type="button"
              class="btn"
              class:btn-accent={quizStore.isAnswerVisible}
              aria-pressed={quizStore.isAnswerVisible}
              disabled={!quizStore.currentQuestion}
              onclick={() => quizStore.toggleAnswerVisibility()}
            >
              {quizStore.isAnswerVisible ? '隐藏答案' : '看答案'}
            </button>
          </div>

          <div class="drill-group">
            <button
              type="button"
              class="btn"
              class:btn-active-mistake={quizStore.currentIsMistake}
              aria-pressed={quizStore.currentIsMistake}
              aria-label={quizStore.currentIsMistake ? '错题（已标记，点击取消）' : '错题（点击标记）'}
              disabled={!quizStore.currentQuestion}
              onclick={() => handleToggleMistake()}
            >
              错题
            </button>
            <button
              type="button"
              class="btn"
              class:btn-active-mastered={quizStore.currentIsMastered}
              aria-pressed={quizStore.currentIsMastered}
              aria-label={quizStore.currentIsMastered ? '掌握（已掌握，点击取消）' : '掌握（点击标记）'}
              disabled={!quizStore.currentQuestion}
              onclick={() => handleToggleMastered()}
            >
              掌握
            </button>
            <button
              type="button"
              class="btn btn-primary"
              style="min-inline-size: 92px;"
              disabled={!quizStore.currentQuestion || quizStore.isNextLocked}
              onclick={handleNextAction}
            >
              {#if quizStore.isNextLocked}
                先订正填空
              {:else if quizStore.canGoNext}
                下一题 →
              {:else}
                再来一组 →
              {/if}
            </button>
          </div>
        </div>
      </footer>
    {/if}
  {/if}
</div>

<SearchModal
  open={searchOpen}
  bank={quizStore.bank}
  onClose={() => (searchOpen = false)}
  onSelectQuestion={jumpToQuestionFromSearch}
/>

<KeyboardHelpModal open={kbdOpen} onClose={() => (kbdOpen = false)} />
