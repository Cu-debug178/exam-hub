<script lang="ts" module>
  let cfgInstanceCounter = 0;
</script>

<script lang="ts">
  import type { CfgWidgetSpec } from '../../../shared/types';
  import { layoutCfgSpec, type LaidOutCfgEdge, type LaidOutCfgNode } from '../../lib/widgets';

  interface Props {
    spec: CfgWidgetSpec;
  }

  let { spec }: Props = $props();

  // Unique prefix per mounted widget instance so SVG `<marker>` IDs never collide
  // when multiple questions render together (e.g. Recite mode or Mock Review).
  const uid = `eh-cfg-${++cfgInstanceCounter}`;

  let activePathId = $state<string>('all');
  let hoveredNodeId = $state<string | null>(null);
  let pinnedNodeId = $state<string | null>(null);

  // Reset interactive focus cleanly whenever the diagram spec changes (e.g. switching questions).
  // `activePath` takes priority as the default highlighted path; falls back to `defaultPath` or `'all'`.
  $effect(() => {
    const paths = spec.paths ?? [];
    const requested = spec.activePath ?? spec.defaultPath;
    activePathId =
      requested && requested !== 'all' && paths.some((p) => p.id === requested)
        ? requested
        : 'all';
    hoveredNodeId = null;
    pinnedNodeId = null;
  });

  let layout = $derived(layoutCfgSpec(spec));
  let paths = $derived(spec.paths ?? []);
  let metrics = $derived(spec.metrics ?? []);

  let activePath = $derived(
    activePathId === 'all' ? null : (paths.find((p) => p.id === activePathId) ?? null)
  );

  let activeNodeSet = $derived.by(() => {
    if (!activePath) return null;
    return new Set(activePath.nodes);
  });

  let activeEdgeSet = $derived.by(() => {
    if (!activePath) return null;
    const set = new Set<string>();
    for (let i = 0; i < activePath.nodes.length - 1; i++) {
      set.add(`${activePath.nodes[i]}->${activePath.nodes[i + 1]}`);
    }
    return set;
  });

  let inspectedNodeId = $derived(hoveredNodeId ?? pinnedNodeId);
  let inspectedNode = $derived<LaidOutCfgNode | null>(
    inspectedNodeId ? (layout.nodes.find((n) => n.id === inspectedNodeId) ?? null) : null
  );

  // Paint dimmed edges first and highlighted edges last so active trajectories never sit underneath dimmed crossings.
  let orderedEdges = $derived.by(() => {
    if (!activeEdgeSet) return layout.edges;
    const dimmed: LaidOutCfgEdge[] = [];
    const lit: LaidOutCfgEdge[] = [];
    for (const e of layout.edges) {
      if (activeEdgeSet.has(`${e.from}->${e.to}`)) lit.push(e);
      else dimmed.push(e);
    }
    return [...dimmed, ...lit];
  });

  /**
   * Edge-tag pill width estimated from label text (10.5px bold UI font:
   * CJK glyphs ~10.5px, ASCII ~6px) so long labels like `1→W 写主存`
   * stay inside their pill instead of spilling over the edge line.
   */
  function edgeTagWidth(label: string): number {
    let w = 14;
    for (const ch of label) w += ch.charCodeAt(0) > 0x2e7f ? 10.5 : 6;
    return Math.max(26, Math.ceil(w));
  }

  function isNodeHighlighted(id: string): boolean {
    return activeNodeSet === null || activeNodeSet.has(id);
  }

  function isEdgeHighlighted(edge: LaidOutCfgEdge): boolean {
    return activeEdgeSet === null || activeEdgeSet.has(`${edge.from}->${edge.to}`);
  }

  function markerIdForEdge(edge: LaidOutCfgEdge): string {
    const lit = isEdgeHighlighted(edge);
    if (activeEdgeSet !== null) {
      return lit ? `${uid}-arr-active` : `${uid}-arr-dim`;
    }
    if (edge.tone === 'true') return `${uid}-arr-true`;
    if (edge.tone === 'false') return `${uid}-arr-false`;
    return `${uid}-arr-base`;
  }

  function diamondPoints(node: LaidOutCfgNode): string {
    const hw = node.w / 2;
    const hh = node.h / 2;
    return `${node.x},${node.y - hh} ${node.x + hw},${node.y} ${node.x},${node.y + hh} ${node.x - hw},${node.y}`;
  }

  function handleNodeClick(e: MouseEvent, nodeId: string) {
    e.stopPropagation();
    pinnedNodeId = pinnedNodeId === nodeId ? null : nodeId;
  }

  function handleNodeKeydown(e: KeyboardEvent, nodeId: string) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      pinnedNodeId = pinnedNodeId === nodeId ? null : nodeId;
    }
  }

  function handlePointerEnter(e: PointerEvent, nodeId: string) {
    if (e.pointerType === 'mouse') {
      hoveredNodeId = nodeId;
    }
  }

  function handlePointerLeave(e: PointerEvent, nodeId: string) {
    if (e.pointerType === 'mouse' && hoveredNodeId === nodeId) {
      hoveredNodeId = null;
    }
  }

  let activePathSequence = $derived.by(() => {
    if (!activePath) return '';
    return activePath.sequence || activePath.nodes.join(' → ');
  });
</script>

<figure class="eh-cfg-widget" aria-label={spec.title || '控制流图交互图解'}>
  {#if spec.title || metrics.length > 0}
    <div class="eh-cfg-top">
      {#if spec.title}
        <div class="eh-cfg-title">{spec.title}</div>
      {/if}
      {#if metrics.length > 0}
        <div class="eh-cfg-metrics" role="list" aria-label="控制流图指标">
          {#each metrics as m, i (i)}
            <span class="eh-cfg-metric" class:is-accent={Boolean(m.accent)} role="listitem">
              {#if m.label}
                <span class="eh-cfg-metric-k">{m.label}</span>
                <span class="eh-cfg-metric-eq" aria-hidden="true">=</span>
              {/if}
              <strong class="eh-cfg-metric-v">{m.value}</strong>
            </span>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="eh-cfg-canvas-wrap"
    onclick={() => {
      if (pinnedNodeId) pinnedNodeId = null;
    }}
  >
    <svg
      class="eh-cfg-svg"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      style={`max-inline-size: ${layout.width}px;`}
      role="img"
      aria-label={spec.title ? `${spec.title}，共 ${layout.nodes.length} 个节点、${layout.edges.length} 条有向边` : '控制流图'}
    >
      <defs>
        <marker
          id={`${uid}-arr-base`}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="eh-cfg-arrow-base" />
        </marker>
        <marker
          id={`${uid}-arr-true`}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="eh-cfg-arrow-true" />
        </marker>
        <marker
          id={`${uid}-arr-false`}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="eh-cfg-arrow-false" />
        </marker>
        <marker
          id={`${uid}-arr-active`}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="eh-cfg-arrow-active" />
        </marker>
        <marker
          id={`${uid}-arr-dim`}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="eh-cfg-arrow-dim" />
        </marker>
      </defs>

      <!-- Directed edges: paths first, then every label tag on a top layer so
           no edge line can draw across another edge's label text. -->
      <g class="eh-cfg-edges">
        {#each orderedEdges as edge (edge.key)}
          {@const lit = isEdgeHighlighted(edge)}
          {@const filtering = activeEdgeSet !== null}
          <g
            class="eh-cfg-edge"
            class:is-lit={filtering && lit}
            class:is-dim={filtering && !lit}
            class:is-true={!filtering && edge.tone === 'true'}
            class:is-false={!filtering && edge.tone === 'false'}
          >
            <path
              d={edge.pathD}
              fill="none"
              marker-end={`url(#${markerIdForEdge(edge)})`}
              class="eh-cfg-edge-path"
            />
          </g>
        {/each}
        {#each orderedEdges as edge (edge.key)}
          {#if edge.label}
            {@const lit = isEdgeHighlighted(edge)}
            {@const filtering = activeEdgeSet !== null}
            {@const tagW = edgeTagWidth(edge.label)}
            <g
              class="eh-cfg-edge"
              class:is-lit={filtering && lit}
              class:is-dim={filtering && !lit}
              class:is-true={!filtering && edge.tone === 'true'}
              class:is-false={!filtering && edge.tone === 'false'}
            >
              <g class="eh-cfg-edge-tag" transform={`translate(${edge.labelX.toFixed(1)}, ${edge.labelY.toFixed(1)})`}>
                <!-- Opaque underlay: state tints are translucent in dark theme,
                     so without this the edge line would show through the pill. -->
                <rect x={-tagW / 2} y="-9.5" width={tagW} height="19" rx="9.5" class="eh-cfg-edge-tag-under" />
                <rect x={-tagW / 2} y="-9.5" width={tagW} height="19" rx="9.5" class="eh-cfg-edge-tag-bg" />
                <text x="0" y="0.5" text-anchor="middle" dominant-baseline="central" class="eh-cfg-edge-tag-txt">
                  {edge.label}
                </text>
              </g>
            </g>
          {/if}
        {/each}
      </g>

      <!-- Graph nodes -->
      <g class="eh-cfg-nodes">
        {#each layout.nodes as node (node.id)}
          {@const lit = isNodeHighlighted(node.id)}
          {@const filtering = activeNodeSet !== null}
          {@const isSelected = inspectedNodeId === node.id}
          {@const badgeW = Math.max(20, node.id.length * 7.2 + 9)}
          <g
            class="eh-cfg-node"
            class:is-diamond={node.shape === 'diamond'}
            class:is-lit={filtering && lit}
            class:is-dim={filtering && !lit}
            class:is-selected={isSelected}
            role="button"
            tabindex="0"
            aria-pressed={pinnedNodeId === node.id}
            aria-label={`第 ${node.id} 行${node.shape === 'diamond' ? '判定节点' : '语句节点'}：${node.code}`}
            onclick={(e) => handleNodeClick(e, node.id)}
            onkeydown={(e) => handleNodeKeydown(e, node.id)}
            onpointerenter={(e) => handlePointerEnter(e, node.id)}
            onpointerleave={(e) => handlePointerLeave(e, node.id)}
            onfocus={() => {
              hoveredNodeId = node.id;
            }}
            onblur={() => {
              if (hoveredNodeId === node.id) hoveredNodeId = null;
            }}
          >
            {#if node.shape === 'diamond'}
              <polygon points={diamondPoints(node)} class="eh-cfg-shape" />
              <!-- Keep the top diamond apex unobstructed for incoming arrows; place line number inside the upper wedge -->
              <text
                x={node.x}
                y={node.y - 11.5}
                text-anchor="middle"
                dominant-baseline="central"
                class="eh-cfg-diamond-id"
              >
                L{node.id}
              </text>
              <text
                x={node.x}
                y={node.y + 5}
                text-anchor="middle"
                dominant-baseline="central"
                class="eh-cfg-label"
              >
                {node.label}
              </text>
            {:else}
              <rect
                x={node.x - node.w / 2}
                y={node.y - node.h / 2}
                width={node.w}
                height={node.h}
                rx="9"
                class="eh-cfg-shape"
              />
              <rect
                x={node.x - node.w / 2 + 6}
                y={node.y - 10}
                width={badgeW}
                height="20"
                rx="6"
                class="eh-cfg-id-bg"
              />
              <text
                x={node.x - node.w / 2 + 6 + badgeW / 2}
                y={node.y + 0.5}
                text-anchor="middle"
                dominant-baseline="central"
                class="eh-cfg-id-txt"
              >
                {node.id}
              </text>
              <text
                x={node.x - node.w / 2 + 12 + badgeW + (node.w - badgeW - 18) / 2}
                y={node.y + 0.5}
                text-anchor="middle"
                dominant-baseline="central"
                class="eh-cfg-label"
              >
                {node.label}
              </text>
            {/if}
          </g>
        {/each}
      </g>
    </svg>
  </div>

  <!-- Fixed-height code inspector strip: hover (desktop) or tap/click (mobile & desktop) -->
  <div class="eh-cfg-inspector" class:is-active={Boolean(inspectedNode)} aria-live="polite">
    {#if inspectedNode}
      <div class="eh-cfg-inspector-meta">
        <span class="eh-cfg-line-badge">第 {inspectedNode.id} 行</span>
        <span class="eh-cfg-kind-tag">
          {inspectedNode.shape === 'diamond' ? '判定节点' : '语句节点'}
        </span>
        {#if pinnedNodeId === inspectedNode.id}
          <button
            type="button"
            class="eh-cfg-unpin-btn"
            onclick={() => (pinnedNodeId = null)}
          >
            取消锁定
          </button>
        {/if}
      </div>
      <code class="eh-cfg-inspector-code">{inspectedNode.code}</code>
    {:else}
      <span class="eh-cfg-inspector-placeholder">
        悬停或点击任意节点，查看对应完整 {spec.codeLang || 'Java'} 代码
      </span>
    {/if}
  </div>

  <!-- Bottom path switcher & selected path sequence / condition readout -->
  {#if paths.length > 0}
    <div class="eh-cfg-foot">
      <div class="eh-cfg-path-bar" role="group" aria-label="切换独立基本路径">
        <button
          type="button"
          class="eh-cfg-path-btn"
          class:is-active={activePathId === 'all'}
          aria-pressed={activePathId === 'all'}
          onclick={() => (activePathId = 'all')}
        >
          全部显示
        </button>
        {#each paths as p (p.id)}
          <button
            type="button"
            class="eh-cfg-path-btn"
            class:is-active={activePathId === p.id}
            aria-pressed={activePathId === p.id}
            onclick={() => (activePathId = p.id)}
          >
            {p.label}
          </button>
        {/each}
      </div>

      {#if activePath}
        <div class="eh-cfg-path-detail" role="status" aria-live="polite">
          <div class="eh-cfg-path-seq-row">
            <span class="eh-cfg-path-name">
              {activePath.label}{#if activePath.subtitle}（{activePath.subtitle}）{/if}
            </span>
            <code class="eh-cfg-path-seq">{activePathSequence}</code>
          </div>
          {#if activePath.condition}
            <div class="eh-cfg-path-cond">
              <span class="eh-cfg-path-cond-k">触发条件：</span>{activePath.condition}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</figure>
