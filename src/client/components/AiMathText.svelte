<script lang="ts">
  import { onMount } from 'svelte';
  import { formatAiMathText } from '../lib/ai-math-text';
  import {
    fallbackMathText,
    getLoadedKatex,
    hasAiMath,
    loadKatex,
    onKatexLoaded,
    renderKatex,
    splitAiMathSegments,
  } from '../lib/ai-math-render';

  interface Props {
    text: string;
  }

  let { text }: Props = $props();

  let segments = $derived(splitAiMathSegments(text));
  let needsKatex = $derived(hasAiMath(segments));
  let katex = $state(getLoadedKatex());

  onMount(() => {
    const off = onKatexLoaded((k) => {
      katex = k;
    });
    if (needsKatex && !katex) void loadKatex();
    return off;
  });

  $effect(() => {
    if (needsKatex && !katex) void loadKatex();
  });
</script>

{#each segments as seg, i (i)}{#if seg.kind === 'math'}{@const html = renderKatex(katex, seg.tex, seg.display)}{#if html !== null}<span class={seg.display ? 'ai-math ai-math-display' : 'ai-math ai-math-inline'}>{@html html}</span>{:else}{fallbackMathText(seg)}{/if}{:else}{formatAiMathText(seg.text)}{/if}{/each}
