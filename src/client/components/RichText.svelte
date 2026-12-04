<script lang="ts">
  import { parseInlineSegments, parseRichBlocks } from '../lib/text-blocks';

  interface Props {
    text: string;
    class?: string;
  }

  let { text, class: className = '' }: Props = $props();

  let blocks = $derived(parseRichBlocks(text));
</script>

<div class={`eh-rich-text ${className}`.trim()}>
  {#each blocks as block, i (i)}
    {#if block.kind === 'code'}
      <div class="eh-code-wrap">
        {#if block.lang}
          <span class="eh-code-lang" aria-hidden="true">{block.lang}</span>
        {/if}
        <pre class="eh-code-block"><code>{block.code}</code></pre>
      </div>
    {:else}
      <div class="eh-rich-prose">
        {#each parseInlineSegments(block.text) as seg, j (j)}
          {#if seg.kind === 'inlineCode'}<code class="eh-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong>{seg.text}</strong>{:else}{seg.text}{/if}
        {/each}
      </div>
    {/if}
  {/each}
</div>
