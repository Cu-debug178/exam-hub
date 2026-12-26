<script lang="ts" generics="T">
  import type { Snippet } from 'svelte';
  import { openDialog } from '../lib/modern-ui';

  let { load, label, onBack, onClose, children }: {
    load: () => Promise<{ default: T }>;
    label: string;
    onBack?: () => void;
    onClose?: () => void;
    children: Snippet<[T]>;
  } = $props();

  let attempt = $state(0);
</script>

{#snippet status(failed: boolean)}
  <div class="empty-state" class:empty-state--compact={onClose}>
    {#if failed}
      <p role="alert" class="empty-state-title">{label}加载失败</p>
      <button type="button" class="btn btn-primary btn-sm" onclick={() => attempt++}>重试</button>
    {:else}
      <p role="status" class="empty-state-title">正在加载{label}…</p>
    {/if}
    {#if onClose}
      <button type="button" class="btn btn-sm" onclick={onClose}>关闭</button>
    {:else if onBack}
      <button type="button" class="btn btn-sm" onclick={onBack}>返回书架</button>
    {/if}
  </div>
{/snippet}

{#snippet placeholder(failed: boolean)}
  {#if onClose}
    <dialog class="eh-dialog" closedby="any" aria-label={label} {@attach openDialog} onclose={onClose}>
      {@render status(failed)}
    </dialog>
  {:else}
    <main class="page-container" id="main-content">{@render status(failed)}</main>
  {/if}
{/snippet}

<!-- 每次重试重新调用 import。离开当前分支后，晚到的模块不会挂载或建立连接。 -->
{#key attempt}
  {#await load().then((m) => m.default)}
    {@render placeholder(false)}
  {:then View}
    {@render children(View)}
  {:catch}
    {@render placeholder(true)}
  {/await}
{/key}
