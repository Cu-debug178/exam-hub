<script lang="ts">
  import type { GridStepperMode, GridStepperWidgetSpec } from '../../../shared/types';
  import { resolveGridStepperInitialStep } from '../../lib/widgets';

  interface Props {
    spec: GridStepperWidgetSpec;
  }

  let { spec }: Props = $props();

  let activeModeId = $state<string>('');
  let stepIndex = $state<number>(0);

  // Reset mode and initial step cleanly whenever the spec changes (e.g. next question or `use` override).
  $effect(() => {
    const modes = spec.modes;
    const matchedMode =
      spec.activeMode && modes.some((m) => m.id === spec.activeMode)
        ? modes.find((m) => m.id === spec.activeMode)!
        : modes[0];
    activeModeId = matchedMode?.id ?? '';
    stepIndex = matchedMode ? resolveGridStepperInitialStep(matchedMode, spec.activeStep) : 0;
  });

  let currentMode = $derived<GridStepperMode>(
    spec.modes.find((m) => m.id === activeModeId) ?? spec.modes[0]
  );

  let steps = $derived(currentMode?.steps ?? []);
  let safeStepIndex = $derived(
    steps.length > 0 ? Math.max(0, Math.min(steps.length - 1, stepIndex)) : 0
  );
  let currentStep = $derived(steps[safeStepIndex] ?? null);

  let activeCellSet = $derived.by(() => new Set(currentStep?.activeCells ?? []));

  // Precompute cellId -> matching step indices so clicking any cell jumps directly to its step.
  let cellToStepsMap = $derived.by(() => {
    const map = new Map<string, number[]>();
    steps.forEach((st, idx) => {
      for (const cellId of st.activeCells) {
        const arr = map.get(cellId) ?? [];
        arr.push(idx);
        map.set(cellId, arr);
      }
    });
    return map;
  });

  let colToFirstStepMap = $derived.by(() => {
    const map = new Map<string, number>();
    steps.forEach((st, idx) => {
      if (st.activeCol && !map.has(st.activeCol)) {
        map.set(st.activeCol, idx);
      }
    });
    return map;
  });

  function selectMode(modeId: string) {
    if (modeId === activeModeId) return;
    activeModeId = modeId;
    stepIndex = 0;
  }

  function prevStep() {
    if (safeStepIndex > 0) {
      stepIndex = safeStepIndex - 1;
    }
  }

  function nextStep() {
    if (safeStepIndex < steps.length - 1) {
      stepIndex = safeStepIndex + 1;
    }
  }

  function findStepIndexForCell(cellId: string, colId: string): number | null {
    const cellMatches = cellToStepsMap.get(cellId);
    if (cellMatches && cellMatches.length > 0) {
      // If multiple steps reference the same cell, cycle to the next occurrence after current step.
      const nextAfterCurrent = cellMatches.find((idx) => idx > safeStepIndex);
      return nextAfterCurrent !== undefined ? nextAfterCurrent : cellMatches[0];
    }
    const colFallback = colToFirstStepMap.get(colId);
    return colFallback !== undefined ? colFallback : null;
  }

  function handleCellClick(cellId: string, colId: string) {
    const target = findStepIndexForCell(cellId, colId);
    if (target !== null) {
      stepIndex = target;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      // Prevent Quiz.svelte's global window ArrowLeft/ArrowRight listener from switching questions.
      e.stopPropagation();
      prevStep();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      nextStep();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<figure
  class="eh-gs-widget"
  tabindex="0"
  aria-label={spec.title || '分步网格交互图解'}
  onkeydown={handleKeydown}
>
  {#if spec.title}
    <div class="eh-gs-top">
      <div class="eh-gs-title">{spec.title}</div>
      {#if steps.length > 1}
        <span class="eh-gs-kbd-hint" aria-hidden="true">← / → 步进</span>
      {/if}
    </div>
  {/if}

  {#if currentMode}
    <div class="eh-gs-stage">
      <div
        class="eh-gs-columns"
        style={`--gs-col-count: ${Math.min(6, Math.max(1, currentMode.columns.length))};`}
        role="group"
        aria-label={`${currentMode.label}模块网格`}
      >
        {#each currentMode.columns as col (col.id)}
          {@const isColActive = currentStep?.activeCol === col.id}
          <div class="eh-gs-col" class:is-active={isColActive}>
            <div class="eh-gs-col-head">{col.title}</div>
            <div class="eh-gs-cells">
              {#each col.cells as cell (cell.id)}
                {@const isCellActive = activeCellSet.has(cell.id)}
                {@const jumpIdx = findStepIndexForCell(cell.id, col.id)}
                <button
                  type="button"
                  class="eh-gs-cell"
                  class:is-active={isCellActive}
                  class:is-jumpable={jumpIdx !== null}
                  aria-pressed={isCellActive}
                  title={jumpIdx !== null
                    ? `点击跳转到步骤 ${jumpIdx + 1}：${steps[jumpIdx]?.label ?? ''}`
                    : cell.title}
                  onclick={() => handleCellClick(cell.id, col.id)}
                >
                  <span class="eh-gs-cell-title">{cell.title}</span>
                  {#if cell.sub}
                    <span class="eh-gs-cell-sub">{cell.sub}</span>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
        {/each}
      </div>

      {#if currentMode.summary}
        <p class="eh-gs-summary">{currentMode.summary}</p>
      {/if}
    </div>

    <div class="eh-gs-foot">
      {#if spec.modes.length > 1}
        <div class="eh-gs-mode-bar" role="tablist" aria-label="切换编址或演示模式">
          {#each spec.modes as mode (mode.id)}
            <button
              type="button"
              role="tab"
              class="eh-gs-mode-btn"
              class:is-active={currentMode.id === mode.id}
              aria-selected={currentMode.id === mode.id}
              onclick={() => selectMode(mode.id)}
            >
              {mode.label}
            </button>
          {/each}
        </div>
      {/if}

      {#if currentStep}
        <div class="eh-gs-stepper" role="group" aria-label="步骤控制">
          <button
            type="button"
            class="eh-gs-step-btn"
            disabled={safeStepIndex <= 0}
            onclick={prevStep}
          >
            ← 上一步
          </button>

          <div class="eh-gs-step-status" role="status" aria-live="polite">
            <span class="eh-gs-step-idx">步骤 {safeStepIndex + 1}/{steps.length}</span>
            <span class="eh-gs-step-sep" aria-hidden="true">·</span>
            <strong class="eh-gs-step-label">{currentStep.label}</strong>
          </div>

          <button
            type="button"
            class="eh-gs-step-btn"
            disabled={safeStepIndex >= steps.length - 1}
            onclick={nextStep}
          >
            下一步 →
          </button>
        </div>

        {#if currentStep.desc}
          <div class="eh-gs-desc" aria-live="polite">{currentStep.desc}</div>
        {/if}
      {/if}
    </div>
  {/if}
</figure>
