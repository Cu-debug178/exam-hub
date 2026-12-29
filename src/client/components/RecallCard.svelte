<script lang="ts">
  import type { RecallCard, KnowledgeSelfGrade } from '../lib/knowledge-cards';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import { formatCorrectAnswerText, QUESTION_TYPE_LABELS } from '../lib/banks';
  import { questionFilterType } from '../lib/question-types';
  import { formatShortcutKey } from '../lib/shortcuts';
  import { quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AiMathText from './AiMathText.svelte';
  import RichText from './RichText.svelte';
  import QuestionStem from './QuestionStem.svelte';
  import StudyLabelButton from './StudyLabelButton.svelte';
  import ReciteIcon from './ReciteIcon.svelte';

  interface Props {
    card: RecallCard;
    ordinal: number;
    active: boolean;
    revealed: boolean;
    grade?: KnowledgeSelfGrade;
    onFlip: () => void;
    onLabels: () => void;
    onOpen: () => void;
    onGrade: (value: 'remember' | 'forgot') => void;
    onActivate: () => void;
  }
  let { card, ordinal, active, grade, revealed, onFlip, onLabels, onOpen, onGrade, onActivate }: Props = $props();
  let q = $derived(card.question);
  let fenlu = $derived(!!quizStore.getFenluAnswers(q));
  let points = $derived(q.answerFormats?.points ?? []);
  let detail = $derived(q.answerFormats?.detail?.trim() ?? '');
  let canonical = $derived(revealed ? formatCorrectAnswerText(q) : '');
  let answer = $derived(canonical || (!points.length ? detail || q.answerFormats?.brief : '') || '');
  let analysis = $derived(revealed && syncStore.showAnalysis && detail !== answer ? detail : '');
  let choices = $derived.by(() => {
    if (!revealed || (q.type !== 'single' && q.type !== 'multi')) return [];
    const keys = correctOptionKeys(q);
    return q.options?.filter((o) => keys.includes(normalizeOptionKey(o.key))) ?? [];
  });
  let type = $derived(QUESTION_TYPE_LABELS[questionFilterType(q, quizStore.bank?.subjectId)]);
  let title = $derived(card.group.title.endsWith(' / ' + type)
    ? card.group.title.slice(0, -(type.length + 3)) : card.group.title);
  let flipLabel = $derived(revealed ? '看问题' : '看答案');
  let keys = $derived(syncStore.shortcuts);
  let widgets = $derived(quizStore.getWidgetsForQuestion(q.id));
  let face = $state<HTMLElement>();

  $effect(() => {
    // 两面都很长时，也从新的一面开头读起。
    void revealed;
    if (face) face.scrollTop = 0;
  });

  function flipFromFace(e: MouseEvent) {
    // 交互图解和选中文字有自己的操作，不能顺带把卡翻回去。
    if ((e.target as Element).closest('button, a, input, select, textarea, summary, .eh-gs-widget, .eh-cfg-widget, .eh-code-wrap, .eh-table-wrap')) return;
    if (!window.getSelection()?.isCollapsed) return;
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
    <StudyLabelButton bankId={quizStore.getOwnerBankId(q.id)} qid={q.id} onclick={onLabels} />
    <button type="button" class="recite-icon" aria-label="打开原题" title={'打开原题 · 第 ' + (card.sourceIndex + 1) + ' 题'} onclick={onOpen}>
      <ReciteIcon name="open" size={16} />
    </button>
  </header>

  {#snippet content()}
    {#key revealed}
      <div class="recall-copy" id={'recall-text-' + q.id}>
        {#if revealed}
          {#if fenlu}
            <QuestionStem question={q} view="reference" />
          {:else if q.type === 'judge' && (answer === '正确' || answer === '错误')}
            <div class="recall-answer standalone">
              <ReciteIcon name={answer === '正确' ? 'check' : 'cross'} size={22} />
              <span class="visually-hidden">{answer}</span>
            </div>
          {:else if choices.length}
            <div class="recall-options">
              {#each choices as opt (opt.key)}
                <span>{opt.key}</span><span><AiMathText text={opt.text} /></span>
              {/each}
            </div>
          {:else if q.type === 'blank' && Array.isArray(q.correctAnswer) && q.correctAnswer.length > 1}
            <ol class="recall-code-answers">
              {#each q.correctAnswer as value}<li><RichText text={value} {widgets} /></li>{/each}
            </ol>
          {:else if answer}
            <RichText text={answer} {widgets} />
          {:else if points.length}
            <ul class="recall-code-answers">
              {#each points as point}<li><RichText text={point} {widgets} /></li>{/each}
            </ul>
          {/if}
          {#if analysis}
            <details class="recall-analysis"><summary>解析</summary><RichText text={analysis} {widgets} /></details>
          {/if}
        {:else}
          {#if fenlu}
            <QuestionStem question={q} view="recite" />
          {:else}
            <RichText text={q.stem} {widgets} class="recall-note" />
          {/if}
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

  <!-- 保持卡面语义不变，允许里面的代码、解析和图解各自获焦。卡脚按钮可用键盘翻面。 -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div class="recall-face quiz-question-content" data-ai-qid={q.id} bind:this={face}
    role="group" aria-label={revealed ? '答案' : '问题'} onclick={flipFromFace}>
    {@render content()}
  </div>

  <div class="recall-actions" role="group" aria-label="自评">
    <button type="button" class="recite-icon is-forgot" aria-pressed={grade === 'forgot'}
      aria-label="没记住" title={'没记住，记入错题 (' + formatShortcutKey(keys.selfWrong) + ')'} onclick={() => onGrade('forgot')}>
      <ReciteIcon name="cross" size={23} />
    </button>
    <button type="button" class="recite-icon recall-flip" aria-label="翻面" aria-pressed={revealed} aria-controls={'recall-text-' + q.id}
      title={flipLabel + ' (' + formatShortcutKey(keys.toggleAnswer) + ')'} onclick={onFlip}>
      <ReciteIcon name="turn" size={19} />
    </button>
    <button type="button" class="recite-icon is-remember" aria-pressed={grade === 'remember'}
      aria-label="记住了" title={'记住了 (' + formatShortcutKey(keys.selfCorrect) + ')'} onclick={() => onGrade('remember')}>
      <ReciteIcon name="check" size={24} />
    </button>
  </div>
</article>
