<script lang="ts">
  import type { RecallCard, KnowledgeSelfGrade } from '../lib/knowledge-cards';
  import { recallNote } from '../lib/knowledge-cards';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import { formatCorrectAnswerText, QUESTION_TYPE_LABELS } from '../lib/banks';
  import { questionFilterType } from '../lib/question-types';
  import { formatShortcutKey } from '../lib/shortcuts';
  import { quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AiMathText from './AiMathText.svelte';
  import RichText from './RichText.svelte';
  import ReciteIcon from './ReciteIcon.svelte';

  interface Props {
    card: RecallCard;
    ordinal: number;
    active: boolean;
    grade?: KnowledgeSelfGrade;
    onFlip: () => void;
    onOpen: () => void;
    onGrade: (value: 'remember' | 'forgot') => void;
    onActivate: () => void;
  }
  let { card, ordinal, active, grade, onFlip, onOpen, onGrade, onActivate }: Props = $props();
  let q = $derived(card.question);
  let revealed = $derived(quizStore.isReciteAnswerVisible(q.id));
  let answer = $derived(revealed ? formatCorrectAnswerText(q) : '');
  let note = $derived(revealed ? recallNote(q, answer) : '');
  let showContext = $derived(revealed && !note && q.type !== 'short' && q.type !== 'application');
  let choiceText = $derived.by(() => {
    if (!showContext || !q.options || q.type === 'judge') return '';
    const keys = correctOptionKeys(q);
    return q.options.filter((o) => keys.includes(normalizeOptionKey(o.key))).map((o) => o.text).join('、');
  });
  // 题干可能自带交互图。此时将卡面作为分组，保留图解自己的键盘焦点和按钮语义。
  let hasWidget = $derived(((!revealed || showContext) && q.stem.includes('eh-widget')) || answer.includes('eh-widget'));
  let type = $derived(QUESTION_TYPE_LABELS[questionFilterType(q, quizStore.bank?.subjectId)]);
  let title = $derived(card.group.title.endsWith(' / ' + type)
    ? card.group.title.slice(0, -(type.length + 3)) : card.group.title);
  let flipLabel = $derived(revealed ? '看题面' : '看知识点');
  let keys = $derived(syncStore.shortcuts);
  let widgets = $derived(quizStore.getWidgetsForQuestion(q.id));
  let face = $state<HTMLElement>();

  $effect(() => {
    // 两面都很长时，也从新的一面开头读起。
    void revealed;
    if (face) face.scrollTop = 0;
  });

  function flipFromFace(e: MouseEvent | KeyboardEvent) {
    // 交互图解和选中文字有自己的操作，不能顺带把卡翻回去。
    if ((e.target as Element).closest('button, a, input, select, textarea, summary, .eh-gs-widget, .eh-cfg-widget, .eh-code-wrap, .eh-table-wrap')) return;
    if (e instanceof KeyboardEvent) {
      if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
    } else if (!window.getSelection()?.isCollapsed) return;
    onFlip();
  }
</script>

<article
  class="knowledge-card eh-glow-surface"
  class:is-current={active}
  data-grade={grade}
  data-qid={q.id}
  aria-current={active ? 'step' : undefined}
  aria-label={title + '，第 ' + ordinal + ' 张知识卡，原题 ' + (card.sourceIndex + 1)}
  onfocusin={onActivate}
>
  <header class="recall-head">
    <span class="recall-number">{String(ordinal).padStart(2, '0')}</span>
    <span class="recall-title" title={title}>{title}</span>
    {#if title !== type}<span class="recall-type">{type}</span>{/if}
    <button type="button" class="recite-icon" aria-label="打开原题" title={'打开原题 · 第 ' + (card.sourceIndex + 1) + ' 题'} onclick={onOpen}>
      <ReciteIcon name="open" size={16} />
    </button>
  </header>

  {#snippet content()}
    {#key revealed}
      <div class="recall-copy" id={'recall-text-' + q.id}>
        {#if revealed}
          {#if note || showContext}
            <!-- 没有速记和解析的旧题也需要上下文，单看一个选项字母无法复习。 -->
            <RichText text={note || q.stem} {widgets} class="recall-note" />
          {/if}
          {#if answer && (!note || (q.type !== 'short' && q.type !== 'application'))}
            <div class="recall-answer" class:standalone={!note && !showContext}>
              <!-- 判断题的速记可能已纠正原命题。判定只属于原题，不能看作速记的正误。 -->
              <span class="recall-answer-label">原题</span>
              {#if q.type === 'judge' && (answer === '正确' || answer === '错误')}
                <ReciteIcon name={answer === '正确' ? 'check' : 'cross'} size={17} />
                <span class="visually-hidden">{answer}</span>
              {:else}
                <RichText text={choiceText ? answer + ' · ' + choiceText : answer} {widgets} />
              {/if}
            </div>
          {/if}
        {:else}
          <RichText text={q.stem} {widgets} class="recall-note" />
          {#if q.type !== 'judge' && q.options?.length}
            <div class="recall-options">
              {#each q.options as opt (opt.key)}
                <span>{opt.key}</span><span><AiMathText text={opt.text} /></span>
              {/each}
            </div>
          {/if}
        {/if}
      </div>
    {/key}
  {/snippet}

  {#if hasWidget}
    <div class="recall-face quiz-question-content" data-ai-qid={q.id} bind:this={face}
      role="group" aria-label={revealed ? '知识点' : '原题'}>
      {@render content()}
    </div>
  {:else}
    <div class="recall-face quiz-question-content" data-ai-qid={q.id} bind:this={face}
      role="button" tabindex="0" aria-pressed={revealed}
      aria-label={flipLabel} aria-describedby={'recall-text-' + q.id}
      title={flipLabel + ' (' + formatShortcutKey(keys.toggleAnswer) + ')'}
      onclick={flipFromFace} onkeydown={flipFromFace}>
      {@render content()}
    </div>
  {/if}

  <div class="recall-actions" role="group" aria-label="自评">
    <button type="button" class="recite-icon is-forgot" aria-pressed={grade === 'forgot'}
      aria-label="没记住" title={'没记住，记入错题 (' + formatShortcutKey(keys.selfWrong) + ')'} onclick={() => onGrade('forgot')}>
      <ReciteIcon name="cross" size={23} />
    </button>
    <button type="button" class="recite-icon recall-flip" aria-label="翻面" aria-pressed={revealed}
      title={flipLabel + ' (' + formatShortcutKey(keys.toggleAnswer) + ')'} onclick={onFlip}>
      <ReciteIcon name="turn" size={19} />
    </button>
    <button type="button" class="recite-icon is-remember" aria-pressed={grade === 'remember'}
      aria-label="记住了" title={'记住了 (' + formatShortcutKey(keys.selfCorrect) + ')'} onclick={() => onGrade('remember')}>
      <ReciteIcon name="check" size={24} />
    </button>
  </div>
</article>
