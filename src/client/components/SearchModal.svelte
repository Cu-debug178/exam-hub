<script lang="ts">
  import type { ExamBank, Question } from '../../shared/types';
  import { displayAnswerFormats } from '../../shared/option-references';
  import { QUESTION_TYPE_LABELS, resolveDisplayedCorrectAnswer } from '../lib/banks';
  import type { ExportOpenOverrides } from '../lib/export/discoverability';
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';
  import { questionFilterType, quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    open: boolean;
    bank: ExamBank | null;
    onClose: () => void;
    onSelectQuestion: (qid: string) => void;
    onOpenExport?: (overrides?: ExportOpenOverrides) => void;
  }

  interface SearchHit {
    question: Question;
    matchedFields: string[];
    snippet: string;
  }

  interface SearchIndexEntry {
    question: Question;
    stemLower: string;
    optsText: string;
    optsLower: string;
    pointsText: string;
    pointsLower: string;
    detailParts: string;
    detailLower: string;
    topicLower: string;
    examTagLower: string;
  }

  interface TextSegment {
    text: string;
    match: boolean;
  }

  let { open, bank, onClose, onSelectQuestion, onOpenExport }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let rawQuery = $state('');
  let debouncedQuery = $state('');
  let indexActivated = $state(false);

  $effect(() => {
    if (open && !indexActivated) {
      indexActivated = true;
    }
  });

  // 150ms debounced full-text filtering across memory-resident bank questions.
  $effect(() => {
    const current = rawQuery;
    if (!current.trim()) {
      debouncedQuery = '';
      return;
    }
    const timer = setTimeout(() => {
      debouncedQuery = current.trim().slice(0, 100);
    }, 150);
    return () => clearTimeout(timer);
  });

  // Synchronize native `<dialog>` top-layer state with `open` prop.
  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => inputEl?.focus());
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  function handleDialogClose() {
    if (open) onClose();
  }

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  function buildSnippet(text: string, needleLower: string): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const idx = clean.toLowerCase().indexOf(needleLower);
    if (idx < 0) return clean.slice(0, 90);
    const start = Math.max(0, idx - 26);
    const end = Math.min(clean.length, idx + needleLower.length + 54);
    return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '');
  }

  function splitHighlightSegments(text: string, keyword: string): TextSegment[] {
    if (!keyword) return [{ text, match: false }];
    const needle = keyword.toLowerCase();
    if (!needle) return [{ text, match: false }];
    // 个别字符小写后长度变化（如 İ→i̇），小写串下标不能直接切原文。
    // 逐码点小写并记录每个小写码元对应的原文起止位置，再映射回原文切片。
    let lower = '';
    const origStart: number[] = [];
    const origEnd: number[] = [];
    let pos = 0;
    for (const ch of text) {
      const piece = ch.toLowerCase();
      for (let k = 0; k < piece.length; k++) {
        origStart.push(pos);
        origEnd.push(pos + ch.length);
      }
      lower += piece;
      pos += ch.length;
    }
    const out: TextSegment[] = [];
    let cursor = 0;
    let origCursor = 0;

    while (cursor < lower.length) {
      const idx = lower.indexOf(needle, cursor);
      if (idx === -1) break;
      const matchStart = origStart[idx];
      const matchEnd = origEnd[idx + needle.length - 1];
      if (matchEnd <= origCursor) {
        cursor = idx + needle.length;
        continue;
      }
      if (matchStart > origCursor) {
        out.push({ text: text.slice(origCursor, matchStart), match: false });
      }
      out.push({ text: text.slice(matchStart, matchEnd), match: true });
      origCursor = matchEnd;
      cursor = idx + needle.length;
    }
    if (origCursor < text.length) {
      out.push({ text: text.slice(origCursor), match: false });
    }

    return out.length ? out : [{ text, match: false }];
  }

  // Build a pre-lowercased search index lazily on first open so queries avoid per-keystroke
  // string joining and `.toLowerCase()` allocations across all bank questions.
  let searchIndex = $derived.by<SearchIndexEntry[]>(() => {
    if (!bank || !indexActivated) return [];
    return bank.questions.map((q) => {
      const options = quizStore.getDisplayOptions(q);
      const formats = displayAnswerFormats(q.answerFormats, options);
      const optsText = options.map((o) => `${o.displayKey}. ${o.text}`).join(' / ');
      const pointsText = (formats?.points ?? []).join(' ');
      const detailParts = [
        formats?.brief ?? '',
        formats?.detail ?? '',
        q.type === 'single' || q.type === 'multi'
          ? resolveDisplayedCorrectAnswer(q, options).displayText
          : Array.isArray(q.correctAnswer) ? q.correctAnswer.join(' ') : String(q.correctAnswer ?? ''),
      ]
        .filter(Boolean)
        .join(' ');

      return {
        question: q,
        stemLower: q.stem.toLowerCase(),
        optsText,
        optsLower: optsText.toLowerCase(),
        pointsText,
        pointsLower: pointsText.toLowerCase(),
        detailParts,
        detailLower: detailParts.toLowerCase(),
        topicLower: q.topic ? q.topic.toLowerCase() : '',
        examTagLower: q.examTag ? q.examTag.toLowerCase() : '',
      };
    });
  });

  let searchResults = $derived.by<SearchHit[]>(() => {
    if (!bank || !debouncedQuery) return [];
    const kw = debouncedQuery.toLowerCase();
    const hits: SearchHit[] = [];

    for (const entry of searchIndex) {
      const q = entry.question;
      const matchedFields: string[] = [];
      let firstSnippet = '';

      if (entry.stemLower.includes(kw)) {
        matchedFields.push('题干');
        firstSnippet = buildSnippet(q.stem, kw);
      }

      if (entry.optsLower && entry.optsLower.includes(kw)) {
        matchedFields.push('选项');
        if (!firstSnippet) firstSnippet = buildSnippet(entry.optsText, kw);
      }

      if (entry.pointsLower && entry.pointsLower.includes(kw)) {
        matchedFields.push('分点答案');
        if (!firstSnippet) firstSnippet = buildSnippet(entry.pointsText, kw);
      }

      if (entry.detailLower && entry.detailLower.includes(kw)) {
        matchedFields.push('解析');
        if (!firstSnippet) firstSnippet = buildSnippet(entry.detailParts, kw);
      }

      if (entry.topicLower && entry.topicLower.includes(kw)) {
        matchedFields.push('专题');
        if (!firstSnippet) firstSnippet = `专题：${q.topic}`;
      }

      if (entry.examTagLower && entry.examTagLower.includes(kw)) {
        matchedFields.push('考点');
        if (!firstSnippet) firstSnippet = `考点：${q.examTag}`;
      }

      if (matchedFields.length > 0) {
        hits.push({
          question: q,
          matchedFields,
          snippet: firstSnippet || buildSnippet(q.stem, kw),
        });
      }
      if (hits.length >= 60) break;
    }

    return hits;
  });

  const EXPORT_CMD_RE = /(导出|打印|export|pdf|word|docx|markdown|md|anki|apkg|tsv|txt|试卷)/i;

  let matchedExportCommand = $derived.by(() => {
    if (!onOpenExport || !debouncedQuery) return null;
    const q = debouncedQuery.trim();
    if (!EXPORT_CMD_RE.test(q)) return null;
    const lower = q.toLowerCase();
    if (lower.includes('word') || lower.includes('docx')) {
      return {
        label: '导出当前题库为 Word (.docx)',
        overrides: { initialFormat: 'docx' as const },
      };
    }
    if (lower.includes('pdf') || lower.includes('打印')) {
      return {
        label: '导出当前题库为 PDF / 打印',
        overrides: { initialFormat: 'print-pdf' as const },
      };
    }
    if (lower.includes('apkg')) {
      return {
        label: '导出当前题库为 Anki 牌组 (.apkg)',
        overrides: { initialFormat: 'anki-apkg' as const },
      };
    }
    if (lower.includes('anki') || lower.includes('tsv')) {
      return {
        label: '导出当前题库为 Anki 卡片 (.tsv / .apkg)',
        overrides: { initialFormat: 'anki-tsv' as const },
      };
    }
    if (lower.includes('markdown') || lower === 'md') {
      return {
        label: '导出当前题库为 Markdown (.md)',
        overrides: { initialFormat: 'markdown' as const },
      };
    }
    return {
      label: '打开导出窗口（PDF / Word / Markdown / Anki）',
      overrides: undefined,
    };
  });

  function pickQuestion(qid: string) {
    onSelectQuestion(qid);
    requestClose();
  }

  function triggerExportFromSearch() {
    const cmd = matchedExportCommand;
    if (!cmd || !onOpenExport) return;
    requestClose();
    setTimeout(() => onOpenExport(cmd.overrides), 180);
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-dialog-wide"
  closedby="any"
  aria-labelledby="searchModalHeading"
  onclose={handleDialogClose}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="searchModalHeading" class="eh-modal-title">
        全文检索 · {bank?.title ?? '题库'}
      </h2>
      <button type="button" class="eh-icon-close" aria-label="关闭搜索" onclick={requestClose}>
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            d="M6 6l12 12M18 6L6 18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </div>

    <div class="flex items-center gap-2">
      <input
        bind:this={inputEl}
        bind:value={rawQuery}
        type="search"
        enterkeyhint="search"
        autocapitalize="none"
        autocorrect="off"
        class="eh-input"
        maxlength="100"
        placeholder="搜索题干、选项、答案或专题…"
        aria-label="搜索题库全文"
      />
      {#if rawQuery}
        <button type="button" class="btn btn-input" onclick={() => (rawQuery = '')}>清空</button>
      {/if}
    </div>

    <div class="mt-2 flex items-center justify-between text-xs" style="color: var(--text-3);">
      {#if !debouncedQuery}
        <span>共 {bank?.questions.length ?? 0} 题可供检索</span>
      {:else}
        <span>命中 {searchResults.length}{searchResults.length >= 60 ? '+' : ''} 条结果</span>
      {/if}
    </div>

    {#if debouncedQuery}
      <div class="search-results-list" role="list" aria-label="搜索结果">
        {#if matchedExportCommand}
          <button
            type="button"
            class="search-hit eh-search-cmd-hit"
            onclick={triggerExportFromSearch}
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <span class="q-type-pill">快捷命令</span>
                <span class="text-sm font-semibold" style="color: var(--text);">
                  {matchedExportCommand.label}
                </span>
              </div>
              <kbd class="eh-ctx-kbd">Shift+E</kbd>
            </div>
          </button>
        {/if}
        {#if searchResults.length === 0 && !matchedExportCommand}
          <div class="empty-state empty-state--compact">
            <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg></div>
            <p class="empty-state-title">未找到包含「{debouncedQuery.length > 40 ? debouncedQuery.slice(0, 40) + '…' : debouncedQuery}」的题目</p>
            <p class="empty-state-hint">换个关键词试试，或者只输入题干、选项里的一两个字。</p>
            <button type="button" class="btn btn-primary" onclick={() => (rawQuery = '')}>
              清空搜索
            </button>
          </div>
        {:else}
          {#each searchResults as hit (hit.question.id)}
            {@const q = hit.question}
            {@const qType = questionFilterType(q, bank?.subjectId)}
            {@const isMistake = bank ? syncStore.isMistake(bank.id, q.id) : false}
            {@const isMastered = bank ? syncStore.isMastered(bank.id, q.id) : false}
            <button
              type="button"
              class="search-hit"
              onclick={() => pickQuestion(q.id)}
            >
              <div class="flex flex-wrap items-center gap-2 text-xs" style="color: var(--text-3);">
                <span class="q-type-pill">{QUESTION_TYPE_LABELS[qType]}</span>
                {#if q.topic}
                  <span class="q-topic-tag">
                    {#each splitHighlightSegments(q.topic, debouncedQuery) as seg}
                      {#if seg.match}<mark class="eh-search-mark">{seg.text}</mark>{:else}{seg.text}{/if}
                    {/each}
                  </span>
                {/if}
                <span>命中：{hit.matchedFields.join('、')}</span>
                {#if isMistake}
                  <span style="color: var(--red); font-weight: 700;">错题</span>
                {/if}
                {#if isMastered}
                  <span style="color: var(--green); font-weight: 700;">已掌握</span>
                {/if}
              </div>

              <div class="text-sm font-semibold leading-relaxed" style="color: var(--text);">
                {#each splitHighlightSegments(q.stem, debouncedQuery) as seg}
                  {#if seg.match}<mark class="eh-search-mark">{seg.text}</mark>{:else}{seg.text}{/if}
                {/each}
              </div>

              {#if !hit.matchedFields.includes('题干') && hit.snippet}
                <div class="text-xs leading-relaxed" style="color: var(--text-2);">
                  {#each splitHighlightSegments(hit.snippet, debouncedQuery) as seg}
                    {#if seg.match}<mark class="eh-search-mark">{seg.text}</mark>{:else}{seg.text}{/if}
                  {/each}
                </div>
              {/if}
            </button>
          {/each}
        {/if}
      </div>
    {/if}
  </div>
</dialog>
