<script lang="ts" module>
  let staticCfgCounter = 0;
</script>

<script lang="ts">
  import type { EhWidgetSpec } from '../../../shared/types';
  import {
    layoutCfgSpec,
    resolveGridStepperInitialStep,
    type LaidOutCfgNode,
  } from '../../lib/widgets';

  /**
   * 面向 A4 纸面预览与原生矢量打印的静态 `eh-widget` 渲染器：
   * - 不依赖交互状态与懒加载子组件，确保同步输出可供打印 iframe 立即捕获的纯净矢量 SVG 与表格。
   */
  interface Props {
    spec: EhWidgetSpec | null;
    error?: string | null;
  }

  let { spec, error = null }: Props = $props();

  const uid = `exp-cfg-${++staticCfgCounter}`;

  let cfgLayout = $derived(spec?.kind === 'cfg' ? layoutCfgSpec(spec) : null);

  function diamondPoints(node: LaidOutCfgNode): string {
    const hw = node.w / 2;
    const hh = node.h / 2;
    return `${node.x},${node.y - hh} ${node.x + hw},${node.y} ${node.x},${node.y + hh} ${node.x - hw},${node.y}`;
  }

  function edgeTagWidth(label: string): number {
    let w = 14;
    for (const ch of label) w += ch.charCodeAt(0) > 0x2e7f ? 10 : 6;
    return Math.max(24, Math.ceil(w));
  }
</script>

{#if error || !spec}
  <div class="exp-static-widget">
    <div class="exp-static-widget-title">交互图解（{error || '无法解析'}）</div>
  </div>
{:else if spec.kind === 'cfg' && cfgLayout}
  <div class="exp-static-widget exp-cfg-static">
    <div class="exp-static-widget-title">
      {spec.title || '程序控制流图'}
      {#if spec.metrics && spec.metrics.length > 0}
        <span style="font-weight: 400; color: #555; margin-left: 6pt;">
          {spec.metrics.map((m) => `${m.label}=${m.value}`).join(' · ')}
        </span>
      {/if}
    </div>

    <svg
      viewBox={`0 0 ${cfgLayout.width} ${cfgLayout.height}`}
      width={cfgLayout.width}
      height={cfgLayout.height}
      role="img"
      aria-label={spec.title || '控制流图'}
    >
      <defs>
        <marker
          id={`${uid}-arr`}
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#222222" />
        </marker>
      </defs>

      {#each cfgLayout.edges as edge, ei (ei)}
        <g>
          <path
            d={edge.pathD}
            fill="none"
            stroke="#222222"
            stroke-width="1.6"
            marker-end={`url(#${uid}-arr)`}
          />
          {#if edge.label}
            {@const tw = edgeTagWidth(edge.label)}
            <rect
              x={edge.labelX - tw / 2}
              y={edge.labelY - 9}
              width={tw}
              height="18"
              rx="4"
              fill="#ffffff"
              stroke="#444444"
              stroke-width="0.9"
            />
            <text
              x={edge.labelX}
              y={edge.labelY + 3.5}
              text-anchor="middle"
              font-size="10"
              font-weight="600"
              fill="#111111"
            >
              {edge.label}
            </text>
          {/if}
        </g>
      {/each}

      {#each cfgLayout.nodes as node (node.id)}
        <g>
          {#if node.shape === 'diamond'}
            <polygon
              points={diamondPoints(node)}
              fill="#ffffff"
              stroke="#111111"
              stroke-width="1.6"
            />
            <text
              x={node.x}
              y={node.y - 3}
              text-anchor="middle"
              font-size="10"
              font-weight="700"
              fill="#111111"
            >
              {node.id}
            </text>
            <text
              x={node.x}
              y={node.y + 10}
              text-anchor="middle"
              font-size="10.5"
              fill="#111111"
            >
              {node.label}
            </text>
          {:else}
            <rect
              x={node.x - node.w / 2}
              y={node.y - node.h / 2}
              width={node.w}
              height={node.h}
              rx="8"
              fill="#ffffff"
              stroke="#111111"
              stroke-width="1.5"
            />
            <text
              x={node.x}
              y={node.y + 4}
              text-anchor="middle"
              font-size="11"
              font-weight="600"
              fill="#111111"
            >
              {node.id === node.label ? node.label : `${node.id}. ${node.label}`}
            </text>
          {/if}
        </g>
      {/each}
    </svg>

    {#if spec.paths && spec.paths.length > 0}
      <div style="margin-top: 5pt; font-size: 8.5pt; color: #333;">
        {#each spec.paths as p (p.id)}
          <div>
            <strong>{p.label}</strong>{p.subtitle ? `（${p.subtitle}）` : ''}：{p.sequence || p.nodes.join(' → ')}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{:else if spec.kind === 'grid-stepper'}
  {@const activeMode =
    (spec.activeMode && spec.modes.find((m) => m.id === spec.activeMode)) || spec.modes[0]}
  {#if activeMode}
    {@const activeIdx = resolveGridStepperInitialStep(activeMode, spec.activeStep)}
    <div class="exp-static-widget">
      <div class="exp-static-widget-title">
        {spec.title || '分步图解'}{spec.modes.length > 1 ? ` · ${activeMode.label}` : ''}
      </div>
      {#if activeMode.summary}
        <div style="font-size: 8.5pt; color: #444; margin-bottom: 4pt;">{activeMode.summary}</div>
      {/if}
      <div class="exp-table-wrap">
        <table class="exp-table">
          <thead>
            <tr>
              {#each activeMode.columns as col (col.id)}
                <th>{col.title}</th>
              {/each}
            </tr>
          </thead>
          <tbody>
            <tr>
              {#each activeMode.columns as col (col.id)}
                <td>
                  {#each col.cells as cell (cell.id)}
                    <div>
                      <strong>{cell.title}</strong>{#if cell.sub} <span style="color:#555;">({cell.sub})</span>{/if}
                    </div>
                  {/each}
                </td>
              {/each}
            </tr>
          </tbody>
        </table>
      </div>
      {#if activeMode.steps.length > 0}
        <div style="margin-top: 4pt; font-size: 8.5pt; color: #333;">
          {#each activeMode.steps as st, idx (idx)}
            <div>
              <strong>{idx === activeIdx ? '▶ ' : `${idx + 1}. `}{st.label}</strong>{st.desc ? `：${st.desc}` : ''}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
{/if}
