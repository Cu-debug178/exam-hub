<script lang="ts">
  import { isFenluAnswerCorrect } from '../../shared/fenlu';
  import type { Question } from '../../shared/types';
  import { quizStore } from '../stores/quiz.svelte';
  import RichText from './RichText.svelte';

  interface Props {
    question: Question;
    view: 'drill' | 'recite' | 'review';
    reveal?: boolean;
    onkeydown?: (event: KeyboardEvent, index: number) => void;
  }

  let { question, view, reveal = false, onkeydown }: Props = $props();
  let answers = $derived(quizStore.getFenluAnswers(question));
  let review = $derived(view === 'review' ? quizStore.getMockDraft(question.id) : null);
  let graded = $derived(view === 'drill' && quizStore.mode !== 'mock' && quizStore.hasAnswered);
  // 预览只替换显示内容，不写入草稿。判过分的题始终保留学生的代码供对照。
  let peek = $derived(reveal && !graded && quizStore.mode !== 'mock');
</script>

{#snippet blank(index: number)}
  {@const expected = answers?.[index] ?? ''}
  {#if view === 'recite' || peek}
    <span class="fenlu-blank is-reference">{reveal ? expected : '___' + (index + 1) + '___'}</span>
  {:else if view === 'review'}
    {@const value = review?.blankInputs[index] ?? ''}
    {@const correct = isFenluAnswerCorrect(value, expected)}
    <span class="fenlu-blank" class:is-correct={correct} class:is-wrong={!correct}>{value.trim() || '（未作答）'}</span>
  {:else}
    {@const value = quizStore.blankInputs[index] ?? ''}
    {@const wrong = graded && quizStore.wrongBlankIndices.includes(index)}
    <input
      class="fenlu-blank"
      class:is-wrong={wrong}
      class:is-correct={graded && !wrong}
      style:width={Math.min(44, Math.max(6, expected.length + 3, value.length + 3)) + 'ch'}
      placeholder={String(index + 1)}
      aria-label={'第 ' + (index + 1) + ' 空'}
      aria-invalid={wrong}
      autocomplete="off"
      autocapitalize="off"
      spellcheck={false}
      readonly={graded && !quizStore.isNextLocked}
      {value}
      oninput={(e) => quizStore.setBlankInput(index, e.currentTarget.value)}
      onkeydown={(e) => onkeydown?.(e, index)}
    />
  {/if}
{/snippet}

<RichText
  text={question.stem}
  widgets={quizStore.getWidgetsForQuestion(question.id)}
  class={view === 'drill' ? 'drill-stem' : 'q-stem'}
  fenluBlank={answers ? blank : undefined}
/>
