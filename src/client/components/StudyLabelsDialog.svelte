<script lang="ts">
  import { untrack } from 'svelte';
  import { normalizeStudyLabelName } from '../../shared/study-labels';
  import { closeDialog, openDialog } from '../lib/modern-ui';
  import { studyLabelStore } from '../stores/study-labels.svelte';

  let { bankId, qid, focusSearch, onClose }: { bankId: string; qid: string; focusSearch: boolean; onClose: () => void } = $props();
  let dialog = $state<HTMLDialogElement | null>(null);
  let search = $state<HTMLInputElement>();
  let query = $state('');
  let busy = $state(false);
  let error = $state('');
  const owner = untrack(() => studyLabelStore.owner);
  let selected = $derived(studyLabelStore.labelIdsFor(bankId, qid));
  let name = $derived(normalizeStudyLabelName(query));
  let needle = $derived((name ?? query.normalize('NFKC').trim()).toLowerCase());
  let labels = $derived(studyLabelStore.data.labels.filter((label) => label.name.toLowerCase().includes(needle)).sort(
    (a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) || a.name.localeCompare(b.name, 'zh-CN')
  ));
  let exact = $derived(labels.find((label) => label.name.toLowerCase() === needle));

  $effect(() => {
    if (studyLabelStore.owner !== owner) { onClose(); return; }
    if (dialog) {
      openDialog(dialog);
      // 键盘入口可立即输入，触屏入口默认停在关闭按钮，方便直接选择现有标签。
      if (focusSearch) search?.focus({ preventScroll: true });
    }
  });

  function toggle(labelId: string) {
    error = studyLabelStore.setLink({ labelId, bankId, qid }, !selected.has(labelId)) ? '' : '未保存，请重试';
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!name || busy) return;
    error = '';
    busy = true;
    try {
      const saved = exact
        ? selected.has(exact.id) || studyLabelStore.setLink({ labelId: exact.id, bankId, qid }, true)
        : await studyLabelStore.add(name, bankId, qid);
      if (saved) query = '';
      else error = '未保存，请重试';
    } catch {
      error = '未保存，请重试';
    } finally {
      busy = false;
    }
  }
</script>

<dialog bind:this={dialog} class="eh-dialog study-label-dialog" closedby="any" aria-labelledby="study-label-heading" onclose={onClose}>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 class="eh-modal-title" id="study-label-heading">题库标签</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={() => void closeDialog(dialog)}>
        <span aria-hidden="true">×</span>
      </button>
    </div>
    <form class="study-label-form" onsubmit={submit}>
      <input type="text" class="eh-input" aria-label="搜索或新建标签" placeholder="搜索或新建" bind:this={search} bind:value={query}
        maxlength="48" autocomplete="off" oninput={() => (error = '')} />
      <button type="submit" class="btn study-label-add" disabled={!name || busy || (!!exact && selected.has(exact.id))}
        aria-label={exact ? '添加到本题' : '新建标签并添加到本题'} title={exact ? '添加到本题' : '新建标签并添加到本题'}>
        <span aria-hidden="true">+</span>
      </button>
    </form>
    {#if labels.length}
      <ul class="study-label-list" aria-label="已保存的标签">
        {#each labels as label (label.id)}
          <li>
            <button type="button" class="study-label-row" aria-pressed={selected.has(label.id)} onclick={() => toggle(label.id)}>
              <span>{label.name}</span><span aria-hidden="true">{selected.has(label.id) ? '✓' : '+'}</span>
            </button>
          </li>
        {/each}
      </ul>
    {:else if !query}
      <p class="study-label-hint">暂无标签</p>
    {/if}
    {#if error || (query.trim() && !name) || studyLabelStore.storageError || studyLabelStore.syncError}
      <div class="study-label-hint" role="status">
        {error || (query.trim() && !name ? '请输入 1–24 个有效字符' : studyLabelStore.storageError ? '浏览器未能保存标签' : '暂未同步')}
        {#if studyLabelStore.syncError}
          <button type="button" class="btn btn-sm" onclick={() => void studyLabelStore.refresh({ force: true })}>重试</button>
        {/if}
      </div>
    {/if}
  </div>
</dialog>
