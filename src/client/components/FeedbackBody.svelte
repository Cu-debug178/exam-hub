<script lang="ts">
  import type { FeedbackItem } from '../../shared/types';

  let { item }: { item: FeedbackItem } = $props();
</script>

<p class="whitespace-pre-wrap wrap-anywhere">{item.content}</p>
{#if item.followUp}
  {#each item.followUp.questions as question}
    <p class="text-xs wrap-anywhere" style="color: var(--text-3)">{question}</p>
  {/each}
  <p class="whitespace-pre-wrap wrap-anywhere">{item.followUp.supplement || '未补充'}</p>
{/if}
