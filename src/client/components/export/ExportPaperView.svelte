<script lang="ts">
  import { parseInlineSegments } from '../../lib/text-blocks';
  import { isSubjectiveType } from '../../lib/question-types';
  import type { ExportIR, ExportQuestionItem, ExportSection } from '../../lib/export/types';
  import ExportRichContent from './ExportRichContent.svelte';

  /**
   * 统一 A4 纸面视图（预览与隐藏 iframe 打印共用同一份 DOM 结构）：
   * - 右侧预览区纯白不透明（不受深色主题/玻璃模糊影响），严格呈现打印实效。
   * - 支持 `maxPreviewItems` 在大题库实时调参时保持流畅，打印挂载时传 `undefined` 输出全量题目。
   */
  interface Props {
    ir: ExportIR;
    /** 仅用于屏幕预览限流（如 50 题），传 undefined 时渲染全部题目（打印必须传 undefined） */
    maxPreviewItems?: number;
    /** 绑定根节点引用，供 `printPaperElements` 直接提取打印 DOM */
    paperEl?: HTMLElement | null;
  }

  let { ir, maxPreviewItems, paperEl = $bindable(null) }: Props = $props();

  let renderedSections = $derived.by<ExportSection[]>(() => {
    if (maxPreviewItems === undefined || ir.flatItems.length <= maxPreviewItems) {
      return ir.sections;
    }
    const out: ExportSection[] = [];
    let remaining = maxPreviewItems;
    for (const sec of ir.sections) {
      if (remaining <= 0) break;
      const sliced = sec.items.slice(0, remaining);
      if (sliced.length > 0) {
        out.push({ ...sec, items: sliced });
        remaining -= sliced.length;
      }
    }
    return out;
  });

  let isTruncated = $derived(
    maxPreviewItems !== undefined && ir.flatItems.length > maxPreviewItems
  );

  function canUseTwoColOptions(item: ExportQuestionItem): boolean {
    if (item.displayOptions.length < 2 || item.displayOptions.length > 4) return false;
    return item.displayOptions.every((o) => o.text.length <= 20 && !o.text.includes('\n'));
  }

  function formatUserStatusLabel(item: ExportQuestionItem): string {
    const u = item.userRecord;
    if (!u) return '';
    const status =
      u.isCorrect === true
        ? '正确'
        : u.isCorrect === false
          ? '有误'
          : u.answered
            ? '已作答'
            : '未作答';
    const scorePart =
      u.earnedScore !== undefined && u.maxScore !== undefined
        ? ` · 得分 ${u.earnedScore}/${u.maxScore}`
        : '';
    return `你的作答：${u.userAnswerText}（${status}${scorePart}）`;
  }
</script>

{#snippet answerContent(item: ExportQuestionItem, showNumberPrefix: boolean)}
  {@const isSubj = isSubjectiveType(item.type)}
  {@const opts = ir.options}

  {#if opts.includeUserRecord && item.userRecord}
    <div
      class="exp-user-rec"
      class:is-ok={item.userRecord.isCorrect === true}
      class:is-wrong={item.userRecord.isCorrect === false}
    >
      {#if showNumberPrefix}<strong>{item.index}. </strong>{/if}{formatUserStatusLabel(item)}
    </div>
  {/if}

  {#if !isSubj}
    <div class="exp-ans-key-line">
      {#if showNumberPrefix && !(opts.includeUserRecord && item.userRecord)}<span>{item.index}. </span>{/if}
      标准答案：{item.answerText}
      {#if item.isAnswerRemapped}
        <span class="exp-ans-orig">（原选项 {item.originalAnswerText}）</span>
      {/if}
    </div>
    {#if opts.includeAnalysis && item.analysis}
      <div class="exp-ans-analysis">
        <strong>解析：</strong>
        <ExportRichContent text={item.analysis} widgets={item.widgets} />
      </div>
    {/if}
  {:else}
    {#if opts.answerFormat === 'points' && item.points.length > 0}
      <div class="exp-ans-key-line">
        {#if showNumberPrefix && !(opts.includeUserRecord && item.userRecord)}<span>{item.index}. </span>{/if}
        分点要点：
      </div>
      <ul class="exp-points-ul">
        {#each item.points as pt, pi (pi)}
          <li><ExportRichContent text={pt} widgets={item.widgets} /></li>
        {/each}
      </ul>
    {:else if opts.answerFormat === 'brief' && item.brief}
      <div class="exp-ans-key-line">
        {#if showNumberPrefix && !(opts.includeUserRecord && item.userRecord)}<span>{item.index}. </span>{/if}
        核心速记：
      </div>
      <ExportRichContent text={item.brief} widgets={item.widgets} />
    {:else}
      <div class="exp-ans-key-line">
        {#if showNumberPrefix && !(opts.includeUserRecord && item.userRecord)}<span>{item.index}. </span>{/if}
        参考答案：
      </div>
      <ExportRichContent
        text={item.detail || item.answerText || item.points.join('\n')}
        widgets={item.widgets}
      />
    {/if}

    {#if opts.includeAnalysis && opts.answerFormat !== 'detail' && item.analysis && item.analysis !== item.brief}
      <div class="exp-ans-analysis" style="margin-top: 4pt;">
        <strong>补充解析：</strong>
        <ExportRichContent text={item.analysis} widgets={item.widgets} />
      </div>
    {/if}
  {/if}

  {#if opts.includeMeta}
    {@const metas = [
      item.examTag ? `考点：${item.examTag}` : '',
      item.topic ? `章节：${item.topic}` : '',
      item.tags.length > 0 ? `标签：${item.tags.join(' / ')}` : '',
      item.source ? `来源：${item.source}` : '',
    ].filter(Boolean)}
    {#if metas.length > 0}
      <div class="exp-meta-line">{metas.join(' · ')}</div>
    {/if}
  {/if}
{/snippet}

<article
  bind:this={paperEl}
  class="exp-paper"
  class:is-compact={ir.options.fontSize === 'compact'}
  class:is-large={ir.options.fontSize === 'large'}
>
  <header class="exp-paper-header">
    <h1 class="exp-paper-title">{ir.meta.title}</h1>
    <p class="exp-paper-sub">
      {[
        ir.meta.subtitle,
        `共 ${ir.meta.totalQuestions} 题`,
        ir.meta.totalScore ? `满分 ${ir.meta.totalScore} 分` : '',
        ir.meta.durationMinutes ? `限时 ${ir.meta.durationMinutes} 分钟` : '',
        ir.meta.shuffled || ir.meta.shuffledOptions ? `种子 ${ir.meta.seed}` : '',
        ir.meta.dateStamp,
      ]
        .filter(Boolean)
        .join(' · ')}
    </p>

    {#if ir.options.showHeaderInfoLine}
      <div class="exp-paper-info-line">
        <span>姓名：____________</span>
        <span>学号：________________</span>
        <span>班级：____________</span>
        <span>得分：________</span>
      </div>
    {/if}

    {#if ir.options.includeUserRecord && ir.meta.userScoreSummary}
      {@const s = ir.meta.userScoreSummary}
      <div class="exp-paper-score-strip">
        {#if s.submitted}
          <strong>模考成绩：{s.totalScore} / {s.totalMax} 分</strong>
          （客观题 {s.objectiveScore} 分 · 主观题自评 {s.subjectiveScore} 分）
        {:else}
          <strong>当前作答进度：</strong>已答 {s.answeredCount} / {ir.meta.totalQuestions} 题
        {/if}
      </div>
    {/if}
  </header>

  {#each renderedSections as sec (sec.id)}
    <section class="exp-section">
      <h2 class="exp-sec-title">
        <span>{sec.title}</span>
        <span class="exp-sec-meta">
          {#if sec.totalScore}
            （共 {sec.items.length} 题，每题 {sec.scorePerQuestion ?? ''} 分，共 {sec.totalScore} 分）
          {:else}
            （共 {sec.items.length} 题）
          {/if}
        </span>
      </h2>

      <div class="exp-q-list">
        {#each sec.items as item (item.id + '-' + item.index)}
          <div class="exp-q-card">
            <div class="exp-q-head">
              <span class="exp-q-num">{item.index}.</span>
              <span class="exp-q-badge">{item.typeLabel}</span>
              {#if item.score !== undefined}
                <span class="exp-q-score">（{item.score} 分）</span>
              {/if}
              {#if ir.options.includeMeta && item.examTag}
                <span class="exp-q-badge">{item.examTag}</span>
              {/if}
              {#if ir.options.includeUserRecord && item.userRecord?.isMistake}
                <span class="exp-q-badge" style="border-color: #b91c1c; color: #b91c1c;">错题</span>
              {/if}
            </div>

            <div class="exp-q-stem">
              <ExportRichContent text={item.stem} widgets={item.widgets} />
            </div>

            {#if item.displayOptions.length > 0}
              <ul class="exp-opts" class:is-two-col={canUseTwoColOptions(item)}>
                {#each item.displayOptions as opt (opt.displayKey + '-' + opt.originKey)}
                  <li class="exp-opt-row">
                    <span class="exp-opt-key">{opt.displayKey}.</span>
                    <span>
                      {#each parseInlineSegments(opt.text) as seg, si (si)}
                        {#if seg.kind === 'inlineCode'}<code class="exp-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong>{seg.text}</strong>{:else}{seg.text}{/if}
                      {/each}
                    </span>
                  </li>
                {/each}
              </ul>
            {:else if item.type === 'blank' && ir.options.answerPlacement !== 'inline'}
              <div class="exp-blank-space">
                答：{Array.from({ length: Math.max(1, item.blankCount) }, (_, i) => `(${i + 1}) ______________`).join('　')}
              </div>
            {:else if isSubjectiveType(item.type) && ir.options.answerPlacement !== 'inline'}
              <div
                class="exp-essay-space"
                class:is-application={item.type === 'application'}
              >
                答：
              </div>
            {/if}

            {#if ir.options.answerPlacement === 'inline'}
              <div class="exp-ans-inline">
                {@render answerContent(item, false)}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    </section>
  {/each}

  {#if ir.options.answerPlacement === 'end' && renderedSections.length > 0}
    <section class="exp-section exp-answer-sheet-break">
      <div class="exp-paper-header" style="margin-top: 6pt;">
        <h2 class="exp-paper-title" style="font-size: 14pt;">{ir.meta.title} · 参考答案与解析</h2>
        {#if ir.meta.shuffled || ir.meta.shuffledOptions}
          <p class="exp-paper-sub">对应随机种子：{ir.meta.seed}（选项打乱后的答案已自动重映射）</p>
        {/if}
      </div>

      {#each renderedSections as sec (sec.id + '-ans')}
        <h3 class="exp-sec-title" style="font-size: 11pt;">{sec.title}</h3>
        {#each sec.items as item (item.id + '-ans-' + item.index)}
          <div class="exp-answer-end-item">
            {@render answerContent(item, true)}
          </div>
        {/each}
      {/each}
    </section>
  {/if}

  {#if isTruncated}
    <div
      style="margin-top: 12pt; padding: 8pt; text-align: center; border: 0.8pt dashed #999; font-size: 9pt; color: #555;"
    >
      预览已截断至前 {maxPreviewItems} 题（共 {ir.flatItems.length} 题），实际打印/导出将包含全部题目
    </div>
  {/if}

  <footer class="exp-paper-footer">
    <span>Exam Hub 个人学习图书馆</span>
    <span>
      {ir.meta.dateStamp}{ir.meta.shuffled || ir.meta.shuffledOptions ? ` · 种子 ${ir.meta.seed}` : ''}
    </span>
  </footer>
</article>
