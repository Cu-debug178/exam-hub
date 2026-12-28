<script lang="ts">
  import { parseInlineSegments, parseRichBlocks } from '../lib/text-blocks';
  import AiMathText from './AiMathText.svelte';
  import WidgetRenderer from './WidgetRenderer.svelte';

  interface Props {
    text: string;
    class?: string;
    readOnly?: boolean;
    /** Optional bank-level widget dictionary (`bank.widgets`) for resolving `{ "use": key }` blocks. */
    widgets?: Record<string, unknown>;
  }

  let { text, class: className = '', widgets, readOnly = false }: Props = $props();

  let blocks = $derived(parseRichBlocks(text, widgets));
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

{#snippet prose(value: string)}
  {#if /\$|\\[([]/.test(value)}<AiMathText text={value} />{:else}{value}{/if}
{/snippet}

{#snippet inline(value: string)}
  {#each parseInlineSegments(value) as seg, j (j)}
    {#if seg.kind === 'inlineCode'}<code class="eh-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong>{@render prose(seg.text)}</strong>{:else}{@render prose(seg.text)}{/if}
  {/each}
{/snippet}

<div class={`eh-rich-text ${className}`.trim()}>
  {#each blocks as block, i (i)}
    {#if block.type === 'code'}
      <div class="eh-code-wrap">
        {#if block.lang}<span class="eh-code-lang" aria-hidden="true">{block.lang}</span>{/if}<pre class="eh-code-block"><code>{block.code}</code></pre>
      </div>
    {:else if block.type === 'widget'}
      {#if !block.spec}
        <div class="eh-widget-loading">图解暂不可用</div>
      {:else if readOnly}
        <!-- 选项本身是按钮，避免把交互图的控制按钮嵌入其中。 -->
        {@const spec = block.spec}
        <strong>{spec.title || (spec.kind === 'cfg' ? '控制流图' : '步骤图')}</strong>
        {#if spec.kind === 'cfg'}
          {@const labels = new Map(spec.nodes.map(node => [node.id, node.label]))}
          {#each spec.edges as edge, index (index)}
            <div>{labels.get(edge.from)} → {labels.get(edge.to)} {edge.label ?? ''}</div>
          {:else}
            {spec.nodes.map(node => node.label).join('、')}
          {/each}
        {:else}
          {#each spec.modes as mode (mode.id)}
            <div>{mode.label} · {mode.steps.map(step => step.label).join(' → ')}</div>
          {/each}
        {/if}
      {:else}
        <WidgetRenderer spec={block.spec} />
      {/if}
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
