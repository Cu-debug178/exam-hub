<script lang="ts">
  import { parseInlineSegments, parseRichBlocks } from '../lib/text-blocks';
  import WidgetRenderer from './WidgetRenderer.svelte';
  import AiMathText from './AiMathText.svelte';

  /**
   * AI 面板专用的 RichText：块级结构（代码块、表格、图片、粗体、行内代码）与 RichText 完全一致，
   * 只是普通文本片段改由 AiMathText 渲染，从而用 KaTeX 排版公式。
   * 不直接改 RichText，题库正文等其它地方的渲染保持原样。
   */
  interface Props {
    text: string;
    class?: string;
    widgets?: Record<string, unknown>;
  }

  let { text, class: className = '', widgets }: Props = $props();

  let blocks = $derived(parseRichBlocks(text, widgets));
  let failedImages = $state<Record<string, boolean>>({});

  $effect(() => {
    void text;
    failedImages = {};
  });

  function markImageFailed(key: string) {
    if (failedImages[key]) return;
    failedImages = { ...failedImages, [key]: true };
  }
</script>

{#snippet inline(value: string)}
  {#each parseInlineSegments(value) as seg, j (j)}
    {#if seg.kind === 'inlineCode'}<code class="eh-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong><AiMathText text={seg.text} /></strong>{:else}<AiMathText text={seg.text} />{/if}
  {/each}
{/snippet}

<div class={"eh-rich-text " + className.trim()}>
  {#each blocks as block, i (i)}
    {#if block.type === 'code'}
      <div class="eh-code-wrap">
        {#if block.lang}<span class="eh-code-lang" aria-hidden="true">{block.lang}</span>{/if}<pre class="eh-code-block"><code>{block.code}</code></pre>
      </div>
    {:else if block.type === 'widget'}
      <WidgetRenderer spec={block.spec} error={block.error} raw={block.raw} />
    {:else if block.type === 'table'}
      <div class="eh-table-wrap">
        <table class="eh-table">
          <thead>
            <tr>
              {#each block.header as cell, ci (ci)}
                <th style={"text-align: " + (block.aligns[ci] ?? 'left')}>{@render inline(cell)}</th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each block.rows as row, ri (ri)}
              <tr>
                {#each row as cell, ci (ci)}
                  <td style={"text-align: " + (block.aligns[ci] ?? 'left')}>{@render inline(cell)}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if block.type === 'image'}
      {@const imgKey = i + ":" + block.src}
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
      <div class="eh-rich-prose">{@render inline(block.text)}</div>
    {/if}
  {/each}
</div>
