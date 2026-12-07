<script lang="ts" module>
  import type { Component } from 'svelte';
  import type { CfgWidgetSpec } from '../../shared/types';

  type CfgComponent = Component<{ spec: CfgWidgetSpec }>;

  // Cache the dynamically imported widget chunk once loaded so switching questions
  // or revisiting diagrams mounts immediately without loading flicker.
  let cachedCfgComp: CfgComponent | null = null;
  let cfgCompPromise: Promise<CfgComponent> | null = null;

  function loadCfgComponent(): Promise<CfgComponent> {
    if (cachedCfgComp) return Promise.resolve(cachedCfgComp);
    if (!cfgCompPromise) {
      cfgCompPromise = import('./widgets/CfgDiagramWidget.svelte').then((mod) => {
        cachedCfgComp = mod.default;
        return mod.default;
      });
    }
    return cfgCompPromise;
  }
</script>

<script lang="ts">
  import type { EhWidgetSpec } from '../../shared/types';

  interface Props {
    spec: EhWidgetSpec | null;
    error?: string | null;
    raw?: string;
  }

  let { spec, error = null, raw = '' }: Props = $props();

  let CfgComp = $state<CfgComponent | null>(cachedCfgComp);
  let loadFailed = $state(false);

  $effect(() => {
    if (spec?.kind !== 'cfg' || CfgComp) return;
    loadFailed = false;
    void loadCfgComponent().then(
      (comp) => {
        CfgComp = comp;
      },
      () => {
        loadFailed = true;
      }
    );
  });
</script>

{#if error}
  <div class="eh-widget-error" role="alert">
    <div class="eh-widget-error-title">交互图解语法有误</div>
    <div class="eh-widget-error-msg">{error}</div>
    {#if raw}
      <details class="eh-widget-error-raw">
        <summary>查看原始 JSON</summary>
        <pre class="eh-code-block"><code>{raw}</code></pre>
      </details>
    {/if}
  </div>
{:else if spec?.kind === 'cfg'}
  {#if CfgComp}
    <CfgComp {spec} />
  {:else if loadFailed}
    <div class="eh-widget-error" role="alert">
      <div class="eh-widget-error-title">交互图解组件加载失败</div>
      <div class="eh-widget-error-msg">请刷新页面后重试</div>
    </div>
  {:else}
    <div class="eh-widget-loading" aria-busy="true">正在加载交互图解…</div>
  {/if}
{/if}
