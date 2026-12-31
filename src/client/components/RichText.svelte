<script lang="ts">
  import type { Snippet } from 'svelte';
  import { FENLU_BLANK } from '../../shared/fenlu';
  import { parseInlineSegments, parseRichBlocks } from '../lib/text-blocks';
  import WidgetRenderer from './WidgetRenderer.svelte';

  interface Props {
    text: string;
    fenluBlank?: Snippet<[index: number]>;
    class?: string;
    /** Optional bank-level widget dictionary (`bank.widgets`) for resolving `{ "use": key }` blocks. */
    widgets?: Record<string, unknown>;
    /** Restricts external http(s) images and interactive widgets for untrusted local/shared banks. */
    safeMode?: boolean;
  }

  let { text, fenluBlank, class: className = '', widgets, safeMode = false }: Props = $props();

  let blocks = $derived(parseRichBlocks(text, widgets, { safeMode }));
  let failedImages = $state<Record<string, boolean>>({});

  // Clear image load error flags whenever the rendered text updates (e.g. live admin preview or next question).
  $effect(() => {
    void text;
    failedImages = {};
  });

  function markImageFailed(key: string) {
    if (failedImages[key]) return;
    failedImages = { ...failedImages, [key]: true };
  }
</script>

{#snippet content(value: string)}
  {#if fenluBlank && value.includes('______')}
    {#each value.split(FENLU_BLANK) as part, i (i)}{#if i % 2}{@render fenluBlank(Number(part) - 1)}{:else}{part}{/if}{/each}
  {:else}{value}{/if}
{/snippet}

{#snippet inline(value: string)}
  {#each parseInlineSegments(value) as seg, j (j)}
    {#if seg.kind === 'inlineCode'}<code class="eh-inline-code">{@render content(seg.code)}</code>{:else if seg.kind === 'bold'}<strong>{@render content(seg.text)}</strong>{:else}{@render content(seg.text)}{/if}
  {/each}
{/snippet}

<div class={`eh-rich-text ${className}`.trim()}>
  {#each blocks as block, i (i)}
    {#if block.type === 'code'}
      <div class="eh-code-wrap">
        {#if block.lang}<span class="eh-code-lang" aria-hidden="true">{block.lang}</span>{/if}<pre class="eh-code-block"><code>{@render content(block.code)}</code></pre>
      </div>
    {:else if block.type === 'widget'}
      <WidgetRenderer spec={block.spec} error={block.error} raw={block.raw} />
    {:else if block.type === 'table'}
      <div class="eh-table-wrap">
        <table class="eh-table">
          <thead>
            <tr>
              {#each block.header as cell, ci (ci)}
                <th style={`text-align: ${block.aligns[ci] ?? 'left'}`}>
                  {@render inline(cell)}
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each block.rows as row, ri (ri)}
              <tr>
                {#each row as cell, ci (ci)}
                  <td style={`text-align: ${block.aligns[ci] ?? 'left'}`}>
                    {@render inline(cell)}
                  </td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if block.type === 'image'}
      {@const imgKey = `${i}:${block.src}`}
      {#if failedImages[imgKey]}
        <div class="eh-rich-img-fallback" role="img" aria-label={block.alt || '配图加载失败'}>
          <span class="eh-rich-img-fallback-title">配图加载失败：{block.alt || '未命名配图'}</span>
          <span class="eh-rich-img-fallback-src">{block.src}</span>
        </div>
      {:else}
        <figure class="eh-rich-figure">
          <img
            src={block.src}
            alt={block.alt}
            loading="lazy"
            class="eh-rich-img max-w-full h-auto rounded-lg my-3"
            onerror={() => markImageFailed(imgKey)}
          />
          {#if block.alt}
            <figcaption class="eh-rich-figcaption">{block.alt}</figcaption>
          {/if}
        </figure>
      {/if}
    {:else}
      <div class="eh-rich-prose">
        {@render inline(block.text)}
      </div>
    {/if}
  {/each}
</div>
