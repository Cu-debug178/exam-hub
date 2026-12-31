<script lang="ts">
  import { isFenluAnswerCorrect } from '../../shared/fenlu';
  import type { Question } from '../../shared/types';
  import { quizStore } from '../stores/quiz.svelte';
  import RichText from './RichText.svelte';

  interface Props {
    question: Question;
    view: 'drill' | 'recite' | 'review' | 'reference';
    reveal?: boolean;
    onkeydown?: (event: KeyboardEvent, index: number) => void;
  }

  let { question, view, reveal = false, onkeydown }: Props = $props();
  let answers = $derived(view === 'reference'
    ? quizStore.getFenluReferenceAnswers(question)
    : quizStore.getFenluAnswers(question));
  let review = $derived(view === 'review' ? quizStore.getMockDraft(question.id) : null);
  let graded = $derived(view === 'drill' && quizStore.mode !== 'mock' && quizStore.hasAnswered);
  // 预览只替换显示内容，不写入草稿。判过分的题始终保留学生的代码供对照。
  let peek = $derived(reveal && !graded && quizStore.mode !== 'mock');
  let currentBankId = $derived(quizStore.bank?.id ?? '');
  let safeMode = $derived(
    currentBankId.startsWith('local_') || currentBankId.startsWith('sh_')
  );
  let editTargetType = $derived(
    currentBankId.startsWith('sh_') ? 'shared_question' : currentBankId.startsWith('local_') ? '' : 'question'
  );
</script>

{#snippet blank(index: number)}
  {@const expected = answers?.[index] ?? ''}
  {#if view === 'reference' || view === 'recite' || peek}
    <span class="fenlu-blank is-reference">{view === 'reference' || reveal ? expected.replace(/[;；]/g, '或') : '___' + (index + 1) + '___'}</span>
  {:else if view === 'review'}
    {@const value = review?.blankInputs[index] ?? ''}
    {@const correct = isFenluAnswerCorrect(value, expected)}
    <span class="fenlu-blank" class:is-correct={correct} class:is-wrong={!correct}>{value.trim() || '（未作答）'}</span><span class="fenlu-mark" role="img" aria-label={correct ? '正确' : '错误'}>{correct ? '✓' : '×'}</span>
  {:else}
    {@const value = quizStore.blankInputs[index] ?? ''}
    {@const wrong = graded && quizStore.wrongBlankIndices.includes(index)}
    {@const correct = graded && !wrong}
    <input
      type="text"
      class="fenlu-blank"
      class:is-wrong={wrong}
      class:is-correct={correct}
      style:width={Math.min(44, Math.max(9, value.length + 3)) + 'ch'}
      placeholder={String(index + 1)}
      aria-label={'第 ' + (index + 1) + ' 空' + (graded ? (wrong ? '，错误' : '，正确') : '')}
      aria-invalid={wrong}
      autocomplete="off"
      autocapitalize="off"
      spellcheck={false}
      readonly={correct}
      {value}
      oninput={(e) => quizStore.setBlankInput(index, e.currentTarget.value)}
      onkeydown={(e) => onkeydown?.(e, index)}
    />{#if graded}<span class="fenlu-mark" aria-hidden="true">{correct ? '✓' : '×'}</span>{/if}
  {/if}
{/snippet}

<div
  class="quiz-question-content"
  data-eh-edit={editTargetType ? 'L1' : undefined}
  data-eh-target-type={editTargetType || undefined}
  data-eh-target-key={editTargetType ? `${quizStore.getOwnerBankId(question.id)}:${question.id}` : undefined}
  data-eh-field={editTargetType ? 'stem' : undefined}
  data-eh-label="修改题干"
  data-eh-default={editTargetType ? question.stem : undefined}
>
  <RichText
    text={question.stem}
    widgets={quizStore.getWidgetsForQuestion(question.id)}
    {safeMode}
    class={view === 'drill' ? 'drill-stem' : 'q-stem'}
    fenluBlank={answers ? blank : undefined}
  />
</div>
