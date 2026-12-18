<script lang="ts">
  interface Props {
    value: number;
    onChange: (size: number) => void;
    ariaLabelledBy?: string;
  }

  let { value, onChange, ariaLabelledBy }: Props = $props();

  const PRESETS = [
    { value: 10, label: '10' },
    { value: 20, label: '20' },
    { value: 30, label: '30' },
    { value: 50, label: '50' },
    { value: 0, label: '全部' },
  ] as const;

  const PRESET_SET = new Set<number>(PRESETS.map((p) => p.value));

  let isCustomActive = $derived(!PRESET_SET.has(value) && value > 0);
  // Svelte 5 对 type="number" 的 bind:value 会把输入转成 number（空为 null），
  // 草稿必须按 number | null 设计；按 string 写会在 commit 时 .trim() 抛 TypeError，
  // 导致自定义题量永远提交不出去（预设按钮直调 onChange 所以不受影响）。
  let customDraft = $state<number | null>(null);

  $effect(() => {
    customDraft = isCustomActive ? value : null;
  });

  function commitCustom() {
    if (customDraft == null) return;
    if (Number.isFinite(customDraft) && customDraft >= 1) {
      const clamped = Math.min(9999, Math.floor(customDraft));
      customDraft = clamped;
      // 去重：change+blur、Enter+blur 会连续触发两次，只在值变化时上报。
      if (clamped !== value) onChange(clamped);
    } else {
      customDraft = isCustomActive ? value : null;
    }
  }

  function handleCustomKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitCustom();
      (e.currentTarget as HTMLInputElement).blur();
    }
  }
</script>

<div class="batch-size-control" role="group" aria-labelledby={ariaLabelledBy}>
  <div class="batch-preset-row">
    {#each PRESETS as preset (preset.value)}
      <button
        type="button"
        class="batch-chip"
        aria-pressed={value === preset.value}
        onclick={() => onChange(preset.value)}
      >
        {preset.label}
      </button>
    {/each}
    <label class="batch-custom-wrap" class:is-active={isCustomActive}>
      <span class="visually-hidden">自定义每组题量</span>
      <input
        type="number"
        class="batch-custom-input"
        min="1"
        max="9999"
        step="1"
        inputmode="numeric"
        placeholder="自定义"
        bind:value={customDraft}
        onchange={commitCustom}
        onblur={commitCustom}
        onkeydown={handleCustomKeydown}
      />
    </label>
  </div>
</div>
