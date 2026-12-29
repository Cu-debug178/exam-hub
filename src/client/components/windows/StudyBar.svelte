<script lang="ts">
  import { onMount } from 'svelte';
  import { quizStore } from '../../stores/quiz.svelte';
  import ReviewButton from './ReviewButton.svelte';

  let { focused, toggle, shortcut }: {
    focused: boolean;
    toggle: () => void;
    shortcut: boolean;
  } = $props();

  const key = 'eh-windows-compact-stats';
  function initialExpanded() {
    try { return localStorage.getItem(key) !== '1'; } catch { return true; }
  }
  let expanded = $state(initialExpanded());
  let active = $state(false);
  let pulse = $state(0);
  const mock = $derived(quizStore.mode === 'mock');
  const recite = $derived(quizStore.mode === 'recite');
  const summary = $derived(quizStore.setProgressSummary);
  const elapsed = $derived.by(() => {
    // 刷新读数即可，暂停、切组和断点恢复统一由题组时钟负责。
    void pulse;
    const seconds = Math.floor(quizStore.elapsedMs / 1000);
    const fields = [Math.floor(seconds / 60) % 60, seconds % 60];
    if (seconds >= 3600) fields.unshift(Math.floor(seconds / 3600));
    return fields.map(n => String(n).padStart(2, '0')).join(':');
  });

  onMount(() => {
    function setActive(value: boolean) {
      active = value;
      quizStore.setTimerVisible(value);
    }
    const sync = () => setActive(!document.hidden && document.hasFocus());
    const stop = () => setActive(false);
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', stop);
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', stop);
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('pageshow', sync);
      document.removeEventListener('visibilitychange', sync);
      stop();
    };
  });

  $effect(() => {
    if (!active || !expanded || quizStore.paused || (mock && quizStore.mockSubmitted)) return;
    const timer = window.setInterval(() => pulse++, 1000);
    return () => clearInterval(timer);
  });

  function toggleStats() {
    expanded = !expanded;
    try { localStorage.setItem(key, expanded ? '0' : '1'); } catch { /* 仅保留本次选择 */ }
  }
</script>

<nav class="study-bar" id="windows-study" tabindex="-1" class:focused aria-label="桌面学习">
  <div class="study-inner">
    <button type="button" class="btn btn-sm stats" aria-expanded={expanded} aria-controls="windows-stats"
      onclick={toggleStats} title={expanded ? '收起本组统计' : '展开本组统计'}>
      <svg width="15" height="15" viewBox="0 0 20 20" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <path d="M4 16v-5m6 5V4m6 12V8" />
      </svg>
      <span class:visually-hidden={expanded}>{expanded ? '收起本组统计' : '本组统计'}</span>
      <span id="windows-stats" hidden={!expanded}>
        {#if expanded}
          {#if mock}
            <span>已答 <b>{quizStore.mockScoreSummary.answeredCount}</b></span>
            {#if quizStore.mockSubmitted}<span>得分 <b>{quizStore.mockScoreSummary.totalScore}</b></span>{/if}
          {:else if recite}
            <span>本组 <b>{summary.total}</b> 题</span>
          {:else}
            <span>正确 <b>{summary.correct}</b></span>
            <span>已答 <b>{summary.answered}</b></span>
          {/if}
          {#if !mock || !quizStore.mockSubmitted}
            <span><span class="time-label">{mock ? '本次用时' : '用时'}</span> <b>{elapsed}</b></span>
          {/if}
        {/if}
      </span>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <path d={expanded ? 'M6 3l5 5-5 5' : 'M10 3L5 8l5 5'} />
      </svg>
    </button>
    {#if !mock && (expanded || quizStore.paused)}
      <button type="button" class="btn btn-sm pause" aria-label={quizStore.paused ? '继续计时' : '暂停计时'}
        title={quizStore.paused ? '继续计时' : '暂停计时'} onclick={() => quizStore.setTimerPaused(!quizStore.paused)}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d={quizStore.paused ? 'M4 2L14 8L4 14Z' : 'M3 2H6V14H3ZM10 2H13V14H10Z'} />
        </svg>
      </button>
    {/if}
    <div class="study-tools">
      {#if !focused}<ReviewButton />{/if}
      <button type="button" class="btn btn-sm focus" class:btn-primary={focused} onclick={toggle}
        aria-pressed={focused} aria-label={focused ? '退出专注模式' : '进入专注模式'}
        aria-keyshortcuts={focused ? (shortcut ? 'F8 Escape' : 'Escape') : shortcut ? 'F8' : undefined}
        title={focused ? '退出专注模式（Esc）' : shortcut ? '进入专注模式（F8）' : '进入专注模式'}>
        {focused ? '退出专注' : '专注'}
        {#if shortcut || focused}<kbd>{focused ? 'Esc' : 'F8'}</kbd>{/if}
      </button>
    </div>
  </div>
</nav>

<style>
  :global(.windows-focused) { min-block-size: 100dvh; }
  :global(.windows-focused :is(.ai-explain-trigger, .ai-mobile-trigger, .eh-subtle-footer)) { display: none; }
  .study-bar { background: var(--bg); padding-inline: var(--gutter-inline); }
  .study-bar.focused { position: sticky; top: 0; z-index: 40; border-bottom: 1px solid var(--border); }
  .study-inner, .study-tools, #windows-stats:not([hidden]) { display: flex; align-items: center; gap: 8px; }
  .study-inner { max-width: var(--reading-max); margin-inline: auto; padding-block: 8px; }
  .study-tools { margin-inline-start: auto; }
  .study-inner .btn { min-block-size: 34px; }
  @media (pointer: coarse) { .study-inner .btn { min-block-size: 44px; } }
  .stats { font-variant-numeric: tabular-nums; color: var(--text-2); border-radius: var(--radius-pill); }
  .stats span { line-height: 1.5; }
  #windows-stats > span { white-space: nowrap; }
  #windows-stats > span + span { padding-inline-start: 8px; border-inline-start: 1px solid var(--border); }
  .stats b { color: var(--text); }
  .stats svg { color: var(--primary); }
  .pause { padding-inline: 10px; }
  .focus kbd { font: inherit; font-size: 11px; background: none; color: inherit; box-shadow: none; border: 0; padding: 0; }
  @media (max-width: 560px) {
    .study-inner, .study-tools, #windows-stats:not([hidden]) { gap: 5px; }
    .study-bar { padding-inline: 8px; }
    .study-inner .btn { padding-inline: 8px; font-size: 12px; }
    .focus kbd, .stats svg:first-child { display: none; }
    #windows-stats > span + span { padding-inline-start: 5px; }
  }
  @media (max-width: 430px) {
    .time-label { position: absolute; clip-path: inset(50%); }
    .study-inner .stats { white-space: normal; min-width: 0; }
    #windows-stats:not([hidden]) { flex-wrap: wrap; justify-content: center; gap: 0 6px; }
  }
  :global(html[data-eink="on"]) .study-bar { background: #fff; color: #000; border-color: #000; }
  :global(html[data-eink="on"]) .stats { border-radius: 4px; }
  @media (forced-colors: active) { .study-bar.focused { border-color: CanvasText; } }
</style>
