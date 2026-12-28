<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { CatalogBankEntry, FilterQuestionType, StudyMode } from '../../shared/types';
  import { QUESTION_TYPE_BOOK_ORDER, QUESTION_TYPE_LABELS } from '../lib/banks';

  interface Props {
    children: Snippet;
    subjectName: string;
    bank?: CatalogBankEntry | null;
    types?: { type: FilterQuestionType; count: number }[];
    undone: number;
    mistakes: number;
    onOpenFullBank: (bankId: string, mode?: StudyMode) => void;
    onOpenTypeBook: (bankId: string, type: FilterQuestionType) => void;
  }
  let { children, subjectName, bank, types, undone, mistakes, onOpenFullBank, onOpenTypeBook }: Props = $props();
  let expanded = $state(false);
  const choices = $derived(types ?? QUESTION_TYPE_BOOK_ORDER.map(type => ({
    type, count: bank?.typeCounts?.[type] ?? 0,
  })).filter(item => item.count > 0));
</script>

<div class="shelf-heading">
  {@render children()}
  {#if bank}
    <button class="toggle" type="button" aria-expanded={expanded} onclick={() => expanded = !expanded}>
      <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none" aria-hidden="true">
        <path d="M3 7h4m5 0h9M3 17h9m5 0h4"/><circle cx="9.5" cy="7" r="2.5"/><circle cx="14.5" cy="17" r="2.5"/>
      </svg>筛选
    </button>
  {/if}
</div>
{#if expanded && bank}
  {@const id = bank.id}
  <div class="shelf-filter">
    <h3>{subjectName} · 按题型筛选</h3>
    <button type="button" class="all" onclick={() => onOpenFullBank(id)}>全量题库 {bank.questionCount}</button>
    {#each choices as item (item.type)}
      <button type="button" onclick={() => onOpenTypeBook(id, item.type)}>{QUESTION_TYPE_LABELS[item.type]} {item.count}</button>
    {/each}
    <button type="button" onclick={() => onOpenFullBank(id, 'undone')}>未做过的题 {undone}</button>
    <button type="button" onclick={() => onOpenFullBank(id, 'wrong')}>错题本 {mistakes}</button>
  </div>
{/if}

<style>
  .shelf-heading, .shelf-filter { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
  .shelf-filter { background: var(--surface); border-radius: 17px; padding: 16px; gap: 8px; }
  h3 { width: 100%; font-size: 14px; font-weight: 650; }
  button {
    min-height: 44px; padding: 0 15px; border: 1px solid var(--border); border-radius: 999px;
    background: var(--surface); color: var(--text); font-size: 13px; font-weight: 600;
    font-variant-numeric: tabular-nums; cursor: pointer;
  }
  .toggle { margin-left: auto; display: flex; align-items: center; gap: 6px; }
  button:hover, button[aria-expanded="true"] { border-color: var(--primary); color: var(--primary); }
  .all, .all:hover { background: var(--primary); color: var(--on-primary); }
  :global(html[data-eink="on"]) button { border-color: currentColor; }
</style>
