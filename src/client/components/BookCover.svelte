<script lang="ts">
  import type { BookEdition } from '../lib/book-editions';
  import BookPlate from './BookPlate.svelte';

  interface Props {
    title: string;
    total: number;
    edition: BookEdition;
    pinned?: boolean;
    decorative?: boolean;
    isRenaming?: boolean;
    editingName?: string;
    renameSaving?: boolean;
    renameError?: string;
    onEditingNameChange?: (name: string) => void;
    onCommitRename?: () => void;
    onCancelRename?: () => void;
  }

  let {
    title,
    total,
    edition,
    pinned = false,
    decorative = false,
    isRenaming = false,
    editingName = '',
    renameSaving = false,
    renameError = '',
    onEditingNameChange,
    onCommitRename,
    onCancelRename,
  }: Props = $props();

  const titleSizeClass = $derived.by(() => {
    const len = Array.from(title.trim()).length;
    if (len >= 12) return 'is-long';
    if (len >= 7) return 'is-medium';
    return '';
  });
</script>

<span class="bk-binding eh-glow-surface" aria-hidden={decorative ? 'true' : undefined}>
  <span class="bk-cover-head">
    <span class="bk-cover-top-strip">
      {#if pinned && !isRenaming}
        <span class="bk-pin-mark" aria-label={decorative ? undefined : '已置顶'}>置顶</span>
      {/if}
    </span>
    <span class="bk-cover-rule-top" aria-hidden="true"></span>
    <span class="bk-cover-title-slot">
      {#if isRenaming}
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="bk-cover-rename"
          type="text"
          value={editingName}
          maxlength="60"
          autofocus
          disabled={renameSaving}
          oninput={(e) => onEditingNameChange?.((e.currentTarget as HTMLInputElement).value)}
          onpointerdown={(e) => e.stopPropagation()}
          onclick={(e) => e.stopPropagation()}
          onkeydown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') onCommitRename?.();
            if (e.key === 'Escape') onCancelRename?.();
          }}
          onblur={() => onCommitRename?.()}
          aria-label="科目显示名"
        />
        {#if renameError}
          <span class="bk-cover-error">{renameError}</span>
        {/if}
      {:else}
        <span class={`bk-cover-title ${titleSizeClass}`}>{title}</span>
      {/if}
    </span>
  </span>

  <span class="bk-cover-plate" aria-hidden="true">
    <BookPlate plate={edition.plate} />
  </span>

  <span class="bk-cover-foot">
    <span class="bk-cover-rule-bottom" aria-hidden="true"></span>
    <span class="bk-cover-count">{total} 题</span>
  </span>
</span>
