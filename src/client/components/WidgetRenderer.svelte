<script lang="ts" module>
  import type { Component } from 'svelte';
  import type { CfgWidgetSpec, GridStepperWidgetSpec } from '../../shared/types';

  type CfgComponent = Component<{ spec: CfgWidgetSpec }>;
  type GridStepperComponent = Component<{ spec: GridStepperWidgetSpec }>;

  // Cache dynamically imported widget chunks once loaded so switching questions
  // or revisiting diagrams mounts immediately without loading flicker.
  let cachedCfgComp: CfgComponent | null = null;
  let cfgCompPromise: Promise<CfgComponent> | null = null;

  let cachedGridStepperComp: GridStepperComponent | null = null;
  let gridStepperCompPromise: Promise<GridStepperComponent> | null = null;

  function loadCfgComponent(): Promise<CfgComponent> {
    if (cachedCfgComp) return Promise.resolve(cachedCfgComp);
    if (!cfgCompPromise) {
      cfgCompPromise = import('./widgets/CfgDiagramWidget.svelte').then(
        (mod) => {
          cachedCfgComp = mod.default;
          return mod.default;
        },
        (err) => {
          // chunk 加载失败（弱网/部署切换）不能把 rejected Promise 永久缓存，
          // 否则之后每道题都直接失败、永不重试，只能刷新页面。
          cfgCompPromise = null;
          throw err;
        }
      );
    }
    return cfgCompPromise;
  }

  function loadGridStepperComponent(): Promise<GridStepperComponent> {
    if (cachedGridStepperComp) return Promise.resolve(cachedGridStepperComp);
    if (!gridStepperCompPromise) {
      gridStepperCompPromise = import('./widgets/GridStepperWidget.svelte').then(
        (mod) => {
          cachedGridStepperComp = mod.default;
          return mod.default;
        },
        (err) => {
          gridStepperCompPromise = null;
          throw err;
        }
      );
    }
    return gridStepperCompPromise;
  }
</script>

<script lang="ts">
  import type { EhWidgetSpec } from '../../shared/types';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    spec: EhWidgetSpec | null;
    error?: string | null;
    raw?: string;
  }

  let { spec, error = null, raw = '' }: Props = $props();

  let CfgComp = $state<CfgComponent | null>(cachedCfgComp);
  let GridStepperComp = $state<GridStepperComponent | null>(cachedGridStepperComp);
  let loadFailed = $state(false);

  $effect(() => {
    if (!spec) return;
    if (spec.kind === 'cfg' && !CfgComp) {
      loadFailed = false;
      void loadCfgComponent().then(
        (comp) => {
          CfgComp = comp;
        },
        () => {
          loadFailed = true;
        }
      );
    } else if (spec.kind === 'grid-stepper' && !GridStepperComp) {
      loadFailed = false;
      void loadGridStepperComponent().then(
        (comp) => {
          GridStepperComp = comp;
        },
        () => {
          loadFailed = true;
        }
      );
    }
  });
</script>

{#if !syncStore.widgetsEnabled}
  <div class="eh-widget-loading">可视化交互图已关闭，可在设置「外观与阅读」中开启</div>
{:else if error}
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
{:else if spec?.kind === 'grid-stepper'}
  {#if GridStepperComp}
    <GridStepperComp {spec} />
  {:else if loadFailed}
    <div class="eh-widget-error" role="alert">
      <div class="eh-widget-error-title">交互图解组件加载失败</div>
      <div class="eh-widget-error-msg">请刷新页面后重试</div>
    </div>
  {:else}
    <div class="eh-widget-loading" aria-busy="true">正在加载交互图解…</div>
  {/if}
{/if}
