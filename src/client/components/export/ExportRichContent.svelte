<script lang="ts">
  import { parseInlineSegments, parseRichBlocks } from '../../lib/text-blocks';
  import ExportStaticWidget from './ExportStaticWidget.svelte';

  /**
   * 纸面专用安全富文本渲染器：
   * 复用核心 `parseRichBlocks` / `parseInlineSegments`，无 `{@html}` 风险，
   * 静态渲染表格、代码块、图片与 `eh-widget`，同时适配预览缩放与原生打印。
   */
  interface Props {
    text: string;
    widgets?: Record<string, unknown>;
  }

  let { text, widgets }: Props = $props();

  let blocks = $derived(parseRichBlocks(text, widgets));
</script>

{#each blocks as block, i (i)}
  {#if block.kind === 'code'}
    <div class="exp-code-wrap">
      {#if block.lang}<span class="exp-code-lang">{block.lang}</span>{/if}
      <pre class="exp-code-block"><code>{block.code}</code></pre>
    </div>
  {:else if block.kind === 'table'}
    <div class="exp-table-wrap">
      <table class="exp-table">
        <thead>
          <tr>
            {#each block.header as cell, ci (ci)}
              <th style={`text-align: ${block.aligns[ci] ?? 'left'}`}>
                {#each parseInlineSegments(cell) as seg, j (j)}
                  {#if seg.kind === 'inlineCode'}<code class="exp-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong>{seg.text}</strong>{:else}{seg.text}{/if}
                {/each}
              </th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each block.rows as row, ri (ri)}
            <tr>
              {#each row as cell, ci (ci)}
                <td style={`text-align: ${block.aligns[ci] ?? 'left'}`}>
                  {#each parseInlineSegments(cell) as seg, j (j)}
                    {#if seg.kind === 'inlineCode'}<code class="exp-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong>{seg.text}</strong>{:else}{seg.text}{/if}
                  {/each}
                </td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if block.kind === 'image'}
    <figure class="exp-figure">
      <img src={block.src} alt={block.alt || '题目配图'} />
      {#if block.alt}
        <figcaption class="exp-figcaption">{block.alt}</figcaption>
      {/if}
    </figure>
  {:else if block.kind === 'widget'}
    <ExportStaticWidget spec={block.spec} error={block.error ? '图解暂不可用' : null} />
  {:else}
    <div class="exp-prose">
      {#each parseInlineSegments(block.text) as seg, j (j)}
        {#if seg.kind === 'inlineCode'}<code class="exp-inline-code">{seg.code}</code>{:else if seg.kind === 'bold'}<strong>{seg.text}</strong>{:else}{seg.text}{/if}
      {/each}
    </div>
  {/if}
{/each}
