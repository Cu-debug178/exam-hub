<script lang="ts">
  import { studyLabelStore } from '../stores/study-labels.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import { formatShortcutKey } from '../lib/shortcuts';

  let { bankId, qid, onclick }: {
    bankId: string;
    qid: string;
    onclick: () => void;
  } = $props();
  let count = $derived(studyLabelStore.labelIdsFor(bankId, qid).size);
  let label = $derived(count ? '题库标签，已选 ' + count + ' 个' : '题库标签');
</script>

<button type="button" class="recite-icon study-label-trigger"
  data-tagged={count > 0} aria-label={label} aria-haspopup="dialog"
  title={label + ' (' + formatShortcutKey(syncStore.shortcuts.questionLabels) + ')'}
  disabled={studyLabelStore.owner === null} {onclick}>
  <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
    <path d="M20.3 13.5 13.5 20.3a2 2 0 0 1-2.8 0L3 12.6V3h9.6l7.7 7.7a2 2 0 0 1 0 2.8Z" />
    <circle cx="7.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
  </svg>
  {#if count}<span class="study-label-count" aria-hidden="true">{count}</span>{/if}
</button>
