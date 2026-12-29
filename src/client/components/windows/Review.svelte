<script lang="ts">
  import { onMount } from 'svelte';
  import type { BankCatalog, CatalogBankEntry, ExamBank } from '../../../shared/types';
  import { normalizeObjectiveQuestions } from '../../../shared/judge';
  import { objectiveAnalysisText } from '../../../shared/option-references';
  import { formatCorrectAnswerText, QUESTION_TYPE_FULL_LABELS } from '../../lib/banks';
  import { bundledJson } from '../../lib/platform-adapter';
  import { attachCursorGlow } from '../../lib/modern-ui';
  import { applyThemeToDom, type AppTheme } from '../../lib/eink';
  import { questionFilterType } from '../../lib/question-types';
  import RichText from '../RichText.svelte';

  let entries = $state.raw<CatalogBankEntry[]>([]);
  let bank = $state.raw<ExamBank | null>(null);
  let selected = $state('');
  let query = $state('');
  let index = $state(0);
  let revealed = $state(false);
  let error = $state(false);
  let loading: AbortController | undefined;
  let theme = $state<AppTheme>(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  $effect(() => applyThemeToDom(theme));
  const questions = $derived.by(() => {
    const all = bank?.questions ?? [];
    const term = query.trim().toLowerCase();
    return term ? all.filter(q => [q.stem, q.topic, q.examTag, q.id].some(s => s?.toLowerCase().includes(term))) : all;
  });
  const current = $derived(questions[index]);

  onMount(() => {
    void loadCatalog();
    const detach = attachCursorGlow();
    return () => { loading?.abort(); detach(); };
  });

  async function loadCatalog() {
    error = false;
    try {
      const catalog = await bundledJson<BankCatalog>('banks/catalog.json');
      // 只接受随包白名单的固定路径。切换失败也不回源、不读主窗口下载缓存。
      entries = catalog?.subjects.flatMap(subject => subject.banks).filter(entry =>
        !entry.requiresActivation && (!entry.loadMode || entry.loadMode === 'static') &&
        /^[A-Za-z0-9_-]{1,64}$/.test(entry.id) && entry.file === '/banks/' + entry.id + '.json'
      ) ?? [];
      if (!entries.length) throw new Error();
      await selectBank(entries[0]);
    } catch { error = true; }
  }

  async function selectBank(entry: CatalogBankEntry) {
    // 快速 A → B → A 时，早先的同名请求也可能最后完成。
    loading?.abort();
    loading = new AbortController();
    const { signal } = loading;
    selected = entry.id;
    error = false;
    bank = null;
    query = '';
    go(0);
    try {
      const data = await bundledJson<ExamBank>(entry.file, signal);
      if (data?.id !== entry.id || !Array.isArray(data.questions)) throw new Error();
      if (!signal.aborted) bank = normalizeObjectiveQuestions(data);
    } catch {
      if (!signal.aborted) error = true;
    }
  }

  function go(next: number) {
    index = next;
    revealed = false;
    window.scrollTo(0, 0);
  }

  function keydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229 ||
        e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !current) return;
    const target = e.target as HTMLElement;
    if (target?.closest?.('input, textarea, select, [contenteditable], .eh-widget')) return;
    if (e.key === 'ArrowLeft' && index > 0) go(index - 1);
    else if (e.key === 'ArrowRight' && index + 1 < questions.length) go(index + 1);
    else if (e.key.toLowerCase() === 'r') revealed = !revealed;
    else return;
    e.preventDefault();
  }
</script>

<svelte:window onkeydown={keydown} />

<header class="topbar">
  <div class="topbar-inner">
    <h1>只读复习</h1>
    <select aria-label="随包题库" value={selected} disabled={!entries.length}
      onchange={e => void selectBank(entries[e.currentTarget.selectedIndex])}>
      {#each entries as entry (entry.id)}
        <option value={entry.id}>{entry.title}</option>
      {/each}
    </select>
    <button class="btn btn-sm" type="button" title="切换复习窗口主题"
      onclick={() => theme = theme === 'light' ? 'dark' : theme === 'dark' ? 'eink' : 'light'}>
      {theme === 'light' ? '浅色' : theme === 'dark' ? '深色' : '墨水'}
    </button>
  </div>
</header>
<main class="review-main">
  <p class="scope">仅随包公开题库 · 不登录、不保存进度</p>
  {#if error}
    <p role="alert">无法读取随包题库</p>
    <button type="button" class="btn" onclick={() => void loadCatalog()}>重新加载</button>
  {:else if bank}
    <input type="search" aria-label="搜索题干、章节或题号" placeholder="搜索题干、章节或题号" value={query}
      oninput={e => { query = e.currentTarget.value; go(0); }} />
    {#if current}
      <div class="meta" role="status">
        <span>{QUESTION_TYPE_FULL_LABELS[questionFilterType(current)]} · {current.topic || current.examTag || bank.title}</span>
        <b>{index + 1} / {questions.length}</b>
      </div>
      <RichText text={current.stem} widgets={bank.widgets} class="drill-stem" />
      {#each current.options ?? [] as option}
        <div class="choice"><b>{option.key}</b><RichText text={option.text} widgets={bank.widgets} readOnly /></div>
      {/each}
      {#if revealed}
        {@const answer = formatCorrectAnswerText(current)}
        {@const analysis = objectiveAnalysisText(current.answerFormats, answer)}
        <section aria-label="参考答案">
          <h2>参考答案</h2>
          <RichText text={answer || analysis} widgets={bank.widgets} />
          {#if answer && analysis && analysis !== answer}
            <h2>解析</h2>
            <RichText text={analysis} widgets={bank.widgets} />
          {/if}
        </section>
      {/if}
    {:else}
      <p role="status">没有匹配的题目</p>
    {/if}
  {:else}
    <p role="status">正在加载随包题库…</p>
  {/if}
</main>
{#if current}
  <footer class="drill-bottombar">
    <nav aria-label="复习操作">
      <button class="btn" type="button" disabled={!index} onclick={() => go(index - 1)} aria-keyshortcuts="ArrowLeft" title="上一题（←）">上一题</button>
      <button class="btn btn-primary" type="button" aria-expanded={revealed} aria-keyshortcuts="R" title="显示或隐藏答案（R）"
        onclick={() => revealed = !revealed}>{revealed ? '隐藏答案' : '查看答案'}</button>
      <button class="btn" type="button" disabled={index + 1 >= questions.length} onclick={() => go(index + 1)} aria-keyshortcuts="ArrowRight" title="下一题（→）">下一题</button>
    </nav>
  </footer>
{/if}

<style>
  :global(#app:has(> .review-main)) { display: flex; flex-direction: column; min-height: 100dvh; }
  main { flex: 1; }
  main, .topbar-inner, nav { max-inline-size: var(--reading-max); margin-inline: auto; padding-inline: var(--gutter-inline); }
  .topbar-inner, nav, .meta, .choice { display: flex; align-items: center; gap: 10px; flex-wrap: nowrap; }
  nav, .meta { justify-content: space-between; }
  nav .btn { flex: 1; padding-inline: 6px; }
  h1, h2 { font-size: 1rem; flex: none; }
  .topbar-inner .btn { flex: none; }
  input, select { min-width: 0; width: 100%; border: 1px solid var(--border); padding: 8px 12px; color: var(--text); background: var(--surface); border-radius: 13px; }
  main { padding-block: 12px 90px; overflow-wrap: anywhere; }
  .scope, .meta { font-size: 13px; color: var(--text-2); margin-bottom: 12px; }
  .meta b { white-space: nowrap; }
  .meta, h2 { margin-top: 18px; }
  .choice { align-items: start; padding-block: 10px; border-bottom: 1px solid var(--border); }
  .choice b { min-width: 20px; }
  .choice :global(.eh-rich-text) { min-width: 0; }
  :global(html[data-eink="on"]) :is(select, input) { color: #000; border-color: #000; background: #fff; border-radius: 4px; }
  @media (forced-colors: active) { input, select { border-color: CanvasText; } }
</style>
