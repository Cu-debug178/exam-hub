<script lang="ts">
  import type { QuestionType } from '../../shared/types';
  import { QUESTION_TYPE_LABELS } from '../lib/banks';
  import { markNativeSwitches, showToast } from '../lib/modern-ui';
  import {
    quizStore,
    STANDARD_QUESTION_TYPES,
    type TypeFilterState,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  let topicsExpanded = $state(false);
  let filterPendingApply = $state(false);
  let barEl = $state<HTMLElement | null>(null);

  $effect(() => {
    if (barEl) markNativeSwitches(barEl);
  });

  // Reset pending-apply hint when switching banks or entering recite mode (which updates live).
  $effect(() => {
    const _bankId = quizStore.bank?.id;
    const _mode = quizStore.mode;
    if (_mode === 'recite') {
      filterPendingApply = false;
    }
    void _bankId;
  });

  let topicCounts = $derived.by(() => {
    const map = new Map<string, number>();
    const bank = quizStore.bank;
    if (!bank) return map;
    for (const q of bank.questions) {
      if (quizStore.mode === 'wrong' && !syncStore.isMistake(bank.id, q.id)) continue;
      const t = q.topic.trim();
      if (t) map.set(t, (map.get(t) ?? 0) + 1);
    }
    return map;
  });

  let hasActiveFilter = $derived(
    syncStore.settings.filter.includeTypes.length > 0 ||
      syncStore.settings.filter.excludeTypes.length > 0 ||
      syncStore.settings.filter.topics.length > 0 ||
      syncStore.settings.filter.skipMastered
  );

  let currentQuestionStillEligible = $derived.by(() => {
    const cur = quizStore.currentQuestion;
    if (!cur) return false;
    return quizStore.eligibleQuestions.some((q) => q.id === cur.id);
  });

  function typeStateAriaLabel(type: QuestionType, count: number, state: TypeFilterState): string {
    const label = `${QUESTION_TYPE_LABELS[type]} ${count}`;
    const stateDesc = state === 'include' ? '仅看' : state === 'exclude' ? '已排除' : '全部';
    const nextDesc = state === 'neutral' ? '仅看' : state === 'include' ? '排除' : '全部';
    return `${label}（当前：${stateDesc}，点击切换为${nextDesc}）`;
  }

  function handleCycleType(type: QuestionType) {
    quizStore.cycleTypeFilter(type);
    if (quizStore.mode !== 'recite') {
      filterPendingApply = true;
    }
  }

  function handleToggleTopic(topic: string) {
    quizStore.toggleTopic(topic);
    if (quizStore.mode !== 'recite') {
      filterPendingApply = true;
    }
  }

  function handleClearTopics() {
    quizStore.clearTopics();
    if (quizStore.mode !== 'recite') {
      filterPendingApply = true;
    }
  }

  function handleToggleSkipMastered() {
    quizStore.toggleSkipMastered();
    if (quizStore.mode !== 'recite') {
      filterPendingApply = true;
    }
  }

  function handleResetFilter() {
    quizStore.resetFilter();
    if (quizStore.mode !== 'recite') {
      filterPendingApply = true;
    }
  }

  function applyAndDraw() {
    if (quizStore.isNextLocked) {
      showToast('请先订正当前填空题');
      return;
    }
    quizStore.nextSet();
    filterPendingApply = false;
  }
</script>

<section class="filter-bar" bind:this={barEl} aria-label="题型与专题筛选">
  <div class="filter-tier1">
    <div class="filter-type-group" role="group" aria-label="题型筛选">
      {#each STANDARD_QUESTION_TYPES as qType (qType)}
        {@const triState = quizStore.getTypeFilterState(qType)}
        {@const count = quizStore.typeCounts[qType]}
        {@const accessibleDesc = typeStateAriaLabel(qType, count, triState)}
        <!-- Pure visual tri-state: highlight = include, red + strikethrough + × = exclude; no status text words. -->
        <button
          type="button"
          class="type-tri-btn"
          data-state={triState}
          aria-label={accessibleDesc}
          title={accessibleDesc}
          onclick={() => handleCycleType(qType)}
        >
          {#if triState === 'exclude'}
            <span class="type-tri-x" aria-hidden="true">×</span>
          {/if}
          <span class="type-tri-label">{QUESTION_TYPE_LABELS[qType]}</span>
          <span class="type-tri-count">{count}</span>
        </button>
      {/each}

      {#if quizStore.availableTopics.length > 0}
        <button
          type="button"
          class="btn btn-sm"
          aria-expanded={topicsExpanded}
          onclick={() => (topicsExpanded = !topicsExpanded)}
        >
          <span>专题</span>
          {#if syncStore.settings.filter.topics.length > 0}
            <span class="pill-badge">{syncStore.settings.filter.topics.length}</span>
          {:else}
            <span class="type-tri-count">{quizStore.availableTopics.length}</span>
          {/if}
          <span aria-hidden="true">{topicsExpanded ? '▴' : '▾'}</span>
        </button>
      {/if}

      {#if hasActiveFilter}
        <button type="button" class="btn btn-ghost btn-sm" onclick={handleResetFilter}>
          重置
        </button>
      {/if}
    </div>

    <div class="filter-controls-right">
      <label class="skip-mastered-label" for="ehSkipMasteredSwitch">
        <span>跳过已掌握</span>
        <input
          id="ehSkipMasteredSwitch"
          type="checkbox"
          {...({ switch: '' } as Record<string, string>)}
          class="eh-native-switch"
          checked={syncStore.settings.filter.skipMastered}
          onchange={handleToggleSkipMastered}
        />
      </label>
    </div>
  </div>

  <!-- Tier-2 collapsible topic filter -->
  {#if quizStore.availableTopics.length > 0}
    <div class="eh-fold" class:is-collapsed={!topicsExpanded}>
      <div class="eh-fold-body" inert={!topicsExpanded}>
        <div class="eh-fold-inner">
          <div class="topic-chip-list" role="group" aria-label="专题筛选">
            <button
              type="button"
              class="topic-chip"
              class:active={syncStore.settings.filter.topics.length === 0}
              onclick={handleClearTopics}
            >
              全部
            </button>
            {#each quizStore.availableTopics as topic (topic)}
              {@const active = syncStore.settings.filter.topics.includes(topic)}
              {@const cnt = topicCounts.get(topic) ?? 0}
              <button
                type="button"
                class="topic-chip"
                class:active={active}
                aria-pressed={active}
                onclick={() => handleToggleTopic(topic)}
              >
                {topic} {cnt}
              </button>
            {/each}
          </div>
        </div>
      </div>
    </div>
  {/if}

  <div class="flex flex-wrap items-center justify-between gap-2 text-xs" style="color: var(--text-3);">
    <span>
      共 <strong style="color: var(--text);">{quizStore.eligibleQuestions.length}</strong> 题
      {#if quizStore.mode !== 'recite'}
        · 本轮余 <strong style="color: var(--text);">{quizStore.remainingInCycleCount}</strong> 题
      {/if}
    </span>

    {#if quizStore.mode !== 'recite' && (filterPendingApply || (!currentQuestionStillEligible && quizStore.eligibleQuestions.length > 0))}
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={quizStore.isNextLocked}
        onclick={applyAndDraw}
      >
        按筛选抽一组 ({Math.min(quizStore.batchSize, quizStore.eligibleQuestions.length)})
      </button>
    {/if}
  </div>
</section>
