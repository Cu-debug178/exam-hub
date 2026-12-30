<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import type { Question } from '../../shared/types';
  import { pickBookColor, QUESTION_TYPE_FULL_LABELS } from '../lib/banks';
  import { closeDialog, openDialog } from '../lib/modern-ui';
  import { getExpectedBlanks, isSubjectiveType } from '../lib/question-types';
  import { gradeLocal, ImportError, readLocalFile } from '../lib/local-bank';
  import { addBook, deleteBook, listBooks, loadBook, saveResult, type LocalBook } from '../lib/local-library';

  let books = $state.raw<LocalBook[]>([]);
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let picker: HTMLInputElement;
  let dialog: HTMLDialogElement;
  let heading: HTMLHeadingElement;
  let active = $state.raw<LocalBook>();
  let questions = $state.raw<Question[]>([]);
  let index = $state(0);
  let values = $state<string[]>([]);
  let revealed = $state(false);
  const q = $derived(questions[index]);
  const result = $derived(active?.results[index]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = notice = '';
    try { await action(); }
    catch (err) {
      error = err instanceof ImportError ? err.message : err instanceof DOMException && err.name === 'QuotaExceededError'
        ? '浏览器存储空间不足，请清理后重试' : '无法读写本地题库，请检查文件和浏览器存储权限';
    } finally { busy = false; }
  }

  async function refresh() { books = await listBooks(); }
  onMount(() => { void run(refresh); });

  function importFile() {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    void run(async () => {
      const bank = await readLocalFile(file);
      await addBook(bank);
      await refresh();
      notice = '已导入「' + bank.title + '」，共 ' + bank.questions.length + ' 题';
    });
  }

  function remove(book: LocalBook) {
    if (!confirm('移除「' + book.title + '」及其本地练习进度？')) return;
    void run(async () => { await deleteBook(book.key); await refresh(); });
  }

  async function next(book: LocalBook) {
    index = book.results.length;
    values = questions[index]?.type === 'blank' ? getExpectedBlanks(questions[index]).map(() => '') : [];
    revealed = false;
    await tick();
    heading.focus();
    dialog.scrollTop = 0;
  }

  function start(book: LocalBook) {
    void run(async () => {
      const loaded = await loadBook(book.key);
      questions = loaded.questions;
      active = loaded.book;
      books = books.map(b => b.key === book.key ? loaded.book : b);
      openDialog(dialog);
      await next(loaded.book);
    });
  }

  type LocalOptionStatus = 'correct' | 'wrong' | 'missed' | null;

  function choose(key: string) {
    const normKey = normalizeOptionKey(key);
    if (q.type !== 'multi') values = [normKey];
    else values = values.includes(normKey) ? values.filter(v => v !== normKey) : [...values, normKey];
  }

  function optionStatus(question: Question, optKey: string): LocalOptionStatus {
    if (!revealed) return null;
    const normKey = normalizeOptionKey(optKey);
    const isCorrectOpt = correctOptionKeys(question).includes(normKey);
    const isSelected = values.some((v) => normalizeOptionKey(v) === normKey);

    if (question.type === 'multi') {
      if (isCorrectOpt && isSelected) return 'correct';
      if (isCorrectOpt && !isSelected) return 'missed';
      if (!isCorrectOpt && isSelected) return 'wrong';
      return null;
    }

    if (isCorrectOpt) return 'correct';
    if (isSelected && !isCorrectOpt) return 'wrong';
    return null;
  }

  function optionCssClass(question: Question, optKey: string): string {
    const normKey = normalizeOptionKey(optKey);
    const isSelected = values.some((v) => normalizeOptionKey(v) === normKey);
    if (!revealed) {
      return isSelected ? 'opt-item selected' : 'opt-item';
    }
    const status = optionStatus(question, optKey);
    if (status === 'correct') return 'opt-item is-readonly opt-correct';
    if (status === 'missed') return 'opt-item is-readonly opt-missed';
    if (status === 'wrong') return 'opt-item is-readonly opt-wrong';
    return 'opt-item is-readonly opt-dim';
  }

  function optionStatusLabel(status: LocalOptionStatus): string {
    if (status === 'correct') return '✓ 正确';
    if (status === 'wrong') return '× 错选';
    if (status === 'missed') return '漏选';
    return '';
  }

  function record(correct: boolean | null) {
    const book = active;
    if (!book) return;
    void run(async () => {
      const saved = await saveResult(book.key, book.round ?? 0, index, correct);
      books = books.map(b => b.key === saved.key ? saved : b);
      if (!dialog.open) return;
      active = saved;
      if (correct === null) await next(saved);
      else revealed = true;
    });
  }
</script>

<section class="local-shelf" aria-label="本地题库">
  <div class="flex flex-wrap items-center gap-3">
    <h2 class="eh-modal-title">本地题库</h2>
    <input hidden type="file" accept=".json,application/json" aria-label="选择题库文件" bind:this={picker} onchange={importFile} />
    <button class="btn btn-primary btn-sm" disabled={busy} onclick={() => picker.click()}>导入 JSON</button>
    <a class="btn btn-ghost btn-sm" href="/local-bank-example.json" download>下载示例</a>
  </div>
  <p class="hint">仅保存在当前浏览器，清除站点数据会删除题库和进度。每个文件最多 5 MiB、3,000 题。</p>
  {#if error && !active}<p class="error" role="alert">{error}</p>{/if}
  <p role="status">{notice}</p>
  {#if books.length}
    <div class="bookshelf-grid home-shelf-grid">
      {#each books as book, i (book.key)}
        <div class={'book-slot book-c-' + pickBookColor(i)}>
          <button class="book-cover book-cover-subject" disabled={busy} onclick={() => start(book)}>
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">{book.title}</span>
            <span class="book-cover-meta">已做 {book.results.length} / {book.count} 题</span>
          </button>
          <button class="btn btn-ghost btn-sm" disabled={busy} aria-label={'移除' + book.title} onclick={() => remove(book)}>移除</button>
        </div>
      {/each}
    </div>
  {/if}
</section>

<dialog class="eh-dialog eh-dialog-wide" bind:this={dialog} aria-labelledby="local-title"
  oncancel={event => { if (busy) event.preventDefault(); }}
  onclose={() => { active = undefined; questions = []; error = ''; void run(refresh); }}>
  <div class="eh-dialog-inner local-practice">
    <div class="eh-modal-head">
      <h2 class="eh-modal-title" id="local-title" tabindex="-1" bind:this={heading}>{active?.title}</h2>
      <button class="btn btn-sm" disabled={busy} onclick={() => closeDialog(dialog)}>返回书架</button>
    </div>
    {#if active && q}
      {@const subjective = isSubjectiveType(q.type)}
      <p class="hint">第 {index + 1} / {active.count} 题 · {QUESTION_TYPE_FULL_LABELS[q.type]} {q.topic}</p>
      <!-- 导入文本不交给富文本、公式、图片或小组件解析器。 -->
      <h3 class="whitespace-pre-wrap">{q.stem}</h3>
      {#if q.options}
        <div
          class="opt-list"
          class:is-multi={q.type === 'multi'}
          class:tf-grid={q.type === 'judge' && q.options.length === 2}
        >
          {#each q.options as opt (opt.key)}
            {@const status = optionStatus(q, opt.key)}
            {@const isSelected = values.some((v) => normalizeOptionKey(v) === normalizeOptionKey(opt.key))}
            <button
              type="button"
              class={optionCssClass(q, opt.key)}
              aria-pressed={isSelected}
              disabled={busy || revealed}
              onclick={() => choose(opt.key)}
            >
              <span class="opt-key">{opt.key}</span>
              <span class="opt-text">{opt.text}</span>
              {#if status}
                <span class="opt-status-mark">{optionStatusLabel(status)}</span>
              {/if}
            </button>
          {/each}
        </div>
      {:else if q.type === 'blank'}
        {#each values as _, i (i)}
          <input class="blank-input" aria-label={'第 ' + (i + 1) + ' 空'} placeholder={'第 ' + (i + 1) + ' 空'}
            disabled={busy || revealed} bind:value={values[i]} />
        {/each}
      {/if}
      {#if revealed}
        {@const answer = getExpectedBlanks(q).join("、")}
        <div class="feedback" role="status">
          {#if result !== undefined}<strong class:error={!result}>{result ? '回答正确' : '回答错误'}</strong>{/if}
          {#if answer}<p>参考答案：{answer}</p>{/if}
          {#each q.answerFormats.points as point, i (i)}<p>・{point}</p>{/each}
          {#if q.answerFormats.brief}<p>{q.answerFormats.brief}</p>{/if}
          {#if q.answerFormats.detail}<p>{q.answerFormats.detail}</p>{/if}
        </div>
      {/if}
      <div class="eh-modal-foot">
        {#if result !== undefined}
          <button class="btn btn-primary" disabled={busy} onclick={() => active && next(active)}>{index + 1 === active.count ? '查看结果' : '下一题'}</button>
        {:else if subjective && revealed}
          <button class="btn" disabled={busy} onclick={() => record(false)}>答错了</button>
          <button class="btn btn-primary" disabled={busy} onclick={() => record(true)}>答对了</button>
        {:else if subjective}
          <button class="btn btn-primary" onclick={() => revealed = true}>查看参考答案</button>
        {:else}
          <button class="btn btn-primary" disabled={busy || !values.length || values.some(v => !v.trim())}
            onclick={() => record(gradeLocal(q, values))}>提交答案</button>
        {/if}
      </div>
    {:else if active}
      <p role="status">练习完成，答对 {active.results.filter(Boolean).length} / {active.count} 题</p>
      <button class="btn btn-primary" disabled={busy} onclick={() => record(null)}>重新练习</button>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>
</dialog>

<style>
  .local-shelf { margin-block-start: 2rem; border-block-start: 1px solid var(--border); padding-block: 1.25rem; }
  .local-shelf, .local-practice { overflow-wrap: anywhere; }
  .hint { color: var(--text-2); font-size: .875rem; margin-block: .6rem; }
  .error { color: var(--red); }
  .bookshelf-grid { margin-block-start: 1.25rem; }
  .local-practice h3, .feedback { margin-block: 1rem; }
  .feedback { white-space: pre-wrap; }
  .blank-input { display: block; width: 100%; margin-block: .5rem; }
  .eh-modal-head button { flex-shrink: 0; }
</style>
