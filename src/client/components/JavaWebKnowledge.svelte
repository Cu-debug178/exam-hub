<script lang="ts">
  /**
   * JavaWeb 精编知识卡（22 卡）+ 思维导图大纲，挂在使用指南「JavaWeb 知识卡」一节。
   *
   * 与背题页自动知识卡（lib/knowledge-cards.ts 按标签/topic 归组）是两回事：
   * 这里是人工精编的复习提纲——先看卡片回忆要点，再跳代表题或按 topic 刷题验证。
   * 数据由 scripts/generate-javaweb-knowledge.mjs 从 lib/javaweb/ 源文件生成，
   * 随 Guide 懒加载分包，不进首屏、不进 public（公开库无隐藏风险，但没必要占静态目录）。
   *
   * 导图不用 mermaid 渲染：可折叠层级大纲在手机/墨水屏上更可读、天然无障碍，
   * 且零新依赖。mindmap.mmd 源文件留档在 lib/javaweb/，与大纲同一棵树。
   *
   * 视觉：指南正文已是一层 surface，这里只用发丝线分行 + 字重层级，
   * 不再套边框卡片（无嵌套卡片）；按钮复用全局 .btn pill 系统。
   */
  import data from '../lib/javaweb/javaweb-knowledge.json';

  interface PracticeTarget {
    /** 代表题 id：全库开题并定位到该题（代表题 topic 可能与卡片 topic 不同，故不带 topic 筛选） */
    qid?: string;
    /** 按卡片 topic 筛选刷题 */
    topic?: string;
  }

  interface Props {
    onPractice?: (target: PracticeTarget) => void;
  }

  let { onPractice }: Props = $props();

  type Card = (typeof data.cards)[number];
  type OutlineNode = (typeof data.outline)[number];

  let tab = $state<'cards' | 'map'>('cards');
  let topicFilter = $state<string>('全部');
  let expanded = $state<Record<string, boolean>>({});

  const topics = ['全部', ...new Set(data.cards.map((c) => c.topic))];
  let visibleCards = $derived(
    topicFilter === '全部' ? data.cards : data.cards.filter((c) => c.topic === topicFilter)
  );

  function toggleCard(card: Card) {
    expanded[card.id] = !expanded[card.id];
  }
</script>

{#snippet outlineNodes(nodes: OutlineNode[], depth: number)}
  <ul class="jw-outline" class:jw-outline-root={depth === 0}>
    {#each nodes as node (node.text)}
      <li>
        {#if node.children.length}
          <details open={depth < 2}>
            <summary>{node.text}</summary>
            {@render outlineNodes(node.children, depth + 1)}
          </details>
        {:else}
          <span class="jw-leaf">{node.text}</span>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<div class="jw">
  <div class="jw-tabs" role="tablist" aria-label="JavaWeb 知识卡与思维导图">
    <button
      type="button"
      role="tab"
      aria-selected={tab === 'cards'}
      class="btn btn-sm"
      class:jw-tab-on={tab === 'cards'}
      onclick={() => (tab = 'cards')}
    >知识卡 · {data.cards.length}</button>
    <button
      type="button"
      role="tab"
      aria-selected={tab === 'map'}
      class="btn btn-sm"
      class:jw-tab-on={tab === 'map'}
      onclick={() => (tab = 'map')}
    >思维导图</button>
  </div>

  {#if tab === 'cards'}
    <div class="jw-topics" aria-label="按章节筛选知识卡">
      {#each topics as topic (topic)}
        <button
          type="button"
          class="btn btn-sm btn-ghost"
          aria-pressed={topicFilter === topic}
          class:jw-chip-on={topicFilter === topic}
          onclick={() => (topicFilter = topic)}
        >{topic}</button>
      {/each}
    </div>

    <div class="jw-cards">
      {#each visibleCards as card (card.id)}
        <article class="jw-card">
          <button
            type="button"
            class="jw-card-head"
            aria-expanded={Boolean(expanded[card.id])}
            onclick={() => toggleCard(card)}
          >
            <span class="jw-card-title">{card.title}</span>
            <span class="jw-card-meta">{card.topic} · 权重 {card.weight}</span>
            <span class="jw-card-chevron" aria-hidden="true">{expanded[card.id] ? '收起' : '展开'}</span>
          </button>
          <p class="jw-brief">{card.brief}</p>

          {#if expanded[card.id]}
            <div class="jw-detail">
              <p>{card.detail}</p>
              <ul class="jw-points">
                {#each card.points as point (point)}
                  <li>{point}</li>
                {/each}
              </ul>
              {#if card.pitfalls.length}
                <p class="jw-pitfalls"><strong>易错</strong>{card.pitfalls.join('；')}</p>
              {/if}
              <p class="jw-hook"><strong>钩子</strong>{card.hook}</p>
            </div>
          {/if}

          {#if onPractice}
            <div class="jw-actions">
              {#if card.representativeQuestionIds.length}
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  onclick={() => onPractice({ qid: card.representativeQuestionIds[0] })}
                >做代表题</button>
              {/if}
              <button
                type="button"
                class="btn btn-sm"
                onclick={() => onPractice({ topic: card.topic })}
              >按「{card.topic}」刷题</button>
            </div>
          {/if}
        </article>
      {/each}
    </div>
  {:else}
    <p class="jw-map-note">按题量配比排的复习树：MyBatis 3 : Spring 3 : MVC 2 : JavaWeb 1.5 : SSM 0.5。点标题折叠/展开。</p>
    {@render outlineNodes(data.outline, 0)}
  {/if}
</div>

<style>
  @layer components {
    .jw { margin-top: 18px; }

    .jw-tabs { display: flex; gap: 8px; flex-wrap: wrap; }
    .jw-tab-on, .jw-chip-on {
      color: var(--primary-hover);
      background: var(--primary-surface);
      font-weight: 700;
    }

    .jw-topics {
      display: flex; gap: 6px; flex-wrap: wrap;
      margin-top: 14px;
    }

    /* 发丝线分行，不套边框卡片：指南正文已是唯一一层 surface。 */
    .jw-card { padding-block: 16px; border-top: 1px solid var(--border); }
    .jw-cards { margin-top: 6px; }

    .jw-card-head {
      display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap;
      width: 100%; padding: 0; border: 0; background: none;
      color: var(--text); text-align: start; cursor: pointer;
      font: inherit;
    }
    .jw-card-head:active { transform: scale(0.995); }
    .jw-card-title { font-size: 1rem; font-weight: 700; }
    .jw-card-meta { font-size: 0.8125rem; color: var(--text-3); font-variant-numeric: tabular-nums; }
    .jw-card-chevron { margin-inline-start: auto; font-size: 0.8125rem; color: var(--primary-hover); font-weight: 600; }

    .jw-brief { margin-top: 6px; }
    .jw-detail { margin-top: 10px; display: grid; gap: 10px; }
    .jw-points { list-style: disc; padding-inline-start: 1.2em; display: grid; gap: 6px; }
    .jw-points li::marker { color: var(--primary); }
    .jw-pitfalls strong, .jw-hook strong {
      margin-inline-end: 8px; color: var(--primary-hover); font-weight: 700;
    }

    .jw-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }

    .jw-map-note { margin-top: 14px; color: var(--text-2); }
    .jw-outline {
      list-style: none; margin: 4px 0 0; padding-inline-start: 1.1em;
      border-inline-start: 1px solid var(--border);
    }
    .jw-outline-root { padding-inline-start: 0; border-inline-start: 0; margin-top: 10px; }
    .jw-outline li { margin-top: 6px; }
    .jw-outline summary {
      cursor: pointer; font-weight: 650; color: var(--text);
      padding-block: 2px;
    }
    .jw-outline-root > li > details > summary { font-size: 1rem; }
    .jw-leaf { color: var(--text-2); }

    @media (hover: hover) and (pointer: fine) {
      .jw-card-head:hover .jw-card-title { color: var(--primary-hover); }
      .jw-outline summary:hover { color: var(--primary-hover); }
    }
  }

  @layer overrides {
    :global(html[data-eink="on"]) .jw-tab-on,
    :global(html[data-eink="on"]) .jw-chip-on { background: #fff; color: #000; outline: 1px solid #000; }
    :global(html[data-eink="on"]) .jw-card { border-top-color: #000; }
    :global(html[data-eink="on"]) .jw-card-head:active { transform: none; }

    @media (forced-colors: active) {
      .jw-card { border-top: 1px solid CanvasText; }
      .jw-tab-on, .jw-chip-on { outline: 1px solid CanvasText; }
    }
  }
</style>
