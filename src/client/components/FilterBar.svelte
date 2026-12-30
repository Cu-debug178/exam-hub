<script lang="ts">
  import type { FilterQuestionType } from '../../shared/types';
  import { QUESTION_TYPE_LABELS } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import { quizStore, type TypeFilterState } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AppleSwitch from './AppleSwitch.svelte';
  import BatchSizeControl from './BatchSizeControl.svelte';

  interface Props {
    onClose?: () => void;
  }

  let { onClose }: Props = $props();

  let topicsExpanded = $state(false);
  let filterDirty = $state(false);

  // Reset pending-draw state when switching banks or entering recite mode (which updates live).
  $effect(() => {
    const _bankId = quizStore.bank?.id;
    const _mode = quizStore.mode;
    if (_mode === 'recite') {
      filterDirty = false;
    }
    void _bankId;
  });

  let topicCounts = $derived.by(() => {
    const map = new Map<string, number>();
    for (const q of quizStore.modeQuestions) {
      const t = q.topic.trim();
      if (t) map.set(t, (map.get(t) ?? 0) + 1);
    }
    return map;
  });

  let selectedExamTags = $derived(syncStore.settings.filter.examTags ?? []);

  let drawPreviewCount = $derived.by(() => {
    const total = quizStore.eligibleQuestions.length;
    if (quizStore.batchSize === 0) return total;
    return Math.min(quizStore.batchSize, total);
  });

  function typeStateAriaLabel(type: FilterQuestionType, count: number, state: TypeFilterState): string {
    const label = `${QUESTION_TYPE_LABELS[type]} ${count}`;
    const stateDesc = state === 'include' ? '仅看' : state === 'exclude' ? '已排除' : '全部';
    const nextDesc = state === 'neutral' ? '仅看' : state === 'include' ? '排除' : '全部';
    return `${label}（当前：${stateDesc}，点击切换为${nextDesc}）`;
  }

  function markDirtyIfDrill() {
    if (quizStore.mode !== 'recite') {
      filterDirty = true;
    }
  }

  function handleCycleType(type: FilterQuestionType) {
    quizStore.cycleTypeFilter(type);
    markDirtyIfDrill();
  }

  function handleToggleExamTag(tag: string) {
    quizStore.toggleExamTag(tag);
    markDirtyIfDrill();
  }

  function handleClearExamTags() {
    quizStore.clearExamTags();
    markDirtyIfDrill();
  }

  function handleToggleTopic(topic: string) {
    quizStore.toggleTopic(topic);
    markDirtyIfDrill();
  }

  function handleClearTopics() {
    quizStore.clearTopics();
    markDirtyIfDrill();
  }

  function handleToggleJudgeFalseOnly() {
    quizStore.setJudgeFalseOnly(!quizStore.filter.judgeFalseOnly);
    markDirtyIfDrill();
  }

  function handleSetSkipMastered(next: boolean) {
    quizStore.setSkipMastered(next);
    markDirtyIfDrill();
  }

  function handleSetShuffleOptions(next: boolean) {
    quizStore.setShuffleOptions(next);
  }

  function handleBatchSizeChange(size: number) {
    quizStore.setBatchSize(size);
    markDirtyIfDrill();
  }

  function handleResetFilter() {
    quizStore.resetFilter();
    markDirtyIfDrill();
  }

  function applyAndDraw() {
    if (quizStore.isNextLocked) {
      showToast('请先订正当前填空题');
      return;
    }
    const res = quizStore.nextSet();
    if (res.notice) showToast(res.notice, 2600);
    filterDirty = false;
    onClose?.();
  }
</script>

<div class="popover-panel-inner">
  <div class="popover-head">
    <div class="flex items-baseline gap-2">
      <h2 class="popover-title">筛选</h2>
      <span class="text-xs" style="color: var(--text-3);">
        共 <strong style="color: var(--text);">{quizStore.eligibleQuestions.length}</strong> 题
        {#if quizStore.mode !== 'recite'}
          · 余 {quizStore.remainingInCycleCount}
        {/if}
      </span>
    </div>
    <div class="flex items-center gap-1.5">
      {#if quizStore.activeFilterCount > 0}
        <button type="button" class="btn btn-ghost btn-sm" onclick={handleResetFilter}>
          重置
        </button>
      {/if}
      {#if onClose}
        <button type="button" class="eh-icon-close" aria-label="关闭筛选" onclick={onClose}>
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
      {/if}
    </div>
  </div>

  <div class="popover-scroll">
    <!-- ① 标准题型三态标签（视觉自解释：默认 / 高亮仅看 / 红线×排除） -->
    <div class="filter-section">
      <div class="filter-section-label">题型</div>
      <div class="filter-type-group" role="group" aria-label="题型筛选">
        {#each quizStore.availableFilterTypes as qType (qType)}
          {@const triState = quizStore.getTypeFilterState(qType)}
          {@const count = quizStore.typeCounts[qType]}
          {@const accessibleDesc = typeStateAriaLabel(qType, count, triState)}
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
      </div>
      {#if quizStore.judgeFalseCount > 0 || quizStore.filter.judgeFalseOnly}
        <div class="topic-chip-list" role="group" aria-label="判断题答案筛选" style="margin-top: 8px;">
          <button
            type="button"
            class="topic-chip"
            class:active={quizStore.filter.judgeFalseOnly}
            aria-pressed={Boolean(quizStore.filter.judgeFalseOnly)}
            title="只看标准答案为「错」的判断题"
            onclick={handleToggleJudgeFalseOnly}
          >
            判断题·只看答案错 {quizStore.judgeFalseCount}
          </button>
        </div>
      {/if}
    </div>

    <!-- ② 期末考点（examTag）独立筛选区 -->
    {#if quizStore.availableExamTags.length > 0}
      <div class="filter-section">
        <div class="filter-section-head">
          <span class="filter-section-label">期末考点</span>
          {#if selectedExamTags.length > 0}
            <button type="button" class="filter-inline-clear" onclick={handleClearExamTags}>
              清除 ({selectedExamTags.length})
            </button>
          {/if}
        </div>
        <div class="topic-chip-list" role="group" aria-label="期末考点筛选">
          <button
            type="button"
            class="topic-chip"
            class:active={selectedExamTags.length === 0}
            onclick={handleClearExamTags}
          >
            全部
          </button>
          {#each quizStore.availableExamTags as tag (tag)}
            {@const active = selectedExamTags.includes(tag)}
            {@const cnt = quizStore.examTagCounts.get(tag) ?? 0}
            <button
              type="button"
              class="topic-chip"
              class:active={active}
              aria-pressed={active}
              onclick={() => handleToggleExamTag(tag)}
            >
              {tag} {cnt}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <!-- ③ 可折叠章节专题 -->
    {#if quizStore.availableTopics.length > 0}
      <div class="filter-section filter-section-fold">
        <button
          type="button"
          class="filter-collapse-trigger"
          aria-expanded={topicsExpanded}
          onclick={() => (topicsExpanded = !topicsExpanded)}
        >
          <span class="filter-section-label">
            章节专题
            {#if syncStore.settings.filter.topics.length > 0}
              <span class="pill-badge">{syncStore.settings.filter.topics.length}</span>
            {:else}
              <span class="type-tri-count">{quizStore.availableTopics.length}</span>
            {/if}
          </span>
          <span aria-hidden="true" class="text-xs" style="color: var(--text-3);">
            {topicsExpanded ? '收起 ▴' : '展开 ▾'}
          </span>
        </button>

        <div class="eh-fold" class:is-collapsed={!topicsExpanded}>
          <div class="eh-fold-body" inert={!topicsExpanded}>
            <div class="eh-fold-inner">
              <div class="topic-chip-list" role="group" aria-label="章节专题筛选">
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
      </div>
    {/if}

    <!-- ④ 每组题量（10 / 20 / 30 / 50 / 全部 / 自定义） -->
    {#if quizStore.mode !== 'recite'}
      <div class="filter-section">
        <div class="filter-section-label" id="ehFilterBatchLabel">每组题量</div>
        <BatchSizeControl
          value={quizStore.batchSize}
          ariaLabelledBy="ehFilterBatchLabel"
          onChange={handleBatchSizeChange}
        />
      </div>
    {/if}

    <!-- ⑤ 跳过已掌握开关 -->
    <div class="filter-section filter-switch-row">
      <label class="skip-mastered-label" for="ehSkipMasteredSwitch">
        <span>跳过已掌握</span>
      </label>
      <AppleSwitch
        id="ehSkipMasteredSwitch"
        checked={syncStore.settings.filter.skipMastered}
        onChange={handleSetSkipMastered}
      />
    </div>

    <!-- ⑥ 打乱选项顺序开关（作答模式即时生效） -->
    {#if quizStore.mode !== 'recite'}
      <div class="filter-section filter-switch-row">
        <label class="skip-mastered-label" for="ehFilterShuffleOptionsSwitch">
          <span>打乱选项顺序</span>
        </label>
        <AppleSwitch
          id="ehFilterShuffleOptionsSwitch"
          checked={syncStore.shuffleOptions}
          onChange={handleSetShuffleOptions}
        />
      </div>
    {/if}
  </div>

  {#if quizStore.mode !== 'recite'}
    <div class="popover-foot">
      <button
        type="button"
        class="btn btn-primary w-full"
        disabled={quizStore.isNextLocked || quizStore.eligibleQuestions.length === 0}
        onclick={applyAndDraw}
      >
        {filterDirty ? `按筛选抽一组 (${drawPreviewCount})` : `换一组 (${drawPreviewCount})`}
      </button>
    </div>
  {/if}
</div>
