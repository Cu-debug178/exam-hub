<script lang="ts">
  import { onMount } from 'svelte';
  import {
    cancelSubjectIntentPrefetch,
    getSubjectPrimaryBankId,
    prefetchSubjectOnIntent,
    QUESTION_TYPE_BOOK_ORDER,
    QUESTION_TYPE_LABELS,
    type CatalogSubject,
    type ProgressStats,
  } from '../lib/banks';
  import {
    editionStyleVars,
    type BookEdition,
    type SubjectResumeAnchor,
  } from '../lib/book-editions';
  import type { FilterQuestionType, StudyMode } from '../../shared/types';
  import BookCover from './BookCover.svelte';
  import BookPlate from './BookPlate.svelte';

  interface Props {
    subject: CatalogSubject;
    edition: BookEdition;
    stats: ProgressStats;
    resumeAnchor?: SubjectResumeAnchor | null;
    pinned?: boolean;
    onClose: () => void;
    onOpenSubject: (subjectId: string) => void;
    onStartPractice: (bankId: string, mode?: StudyMode, startQid?: string | null) => void;
    onStartTypePractice: (bankId: string, type: FilterQuestionType) => void;
  }

  let {
    subject,
    edition,
    stats,
    resumeAnchor = null,
    pinned = false,
    onClose,
    onOpenSubject,
    onStartPractice,
    onStartTypePractice,
  }: Props = $props();

  let headingEl = $state<HTMLHeadingElement | null>(null);

  const primaryBankId = $derived(getSubjectPrimaryBankId(subject));
  const undoneCount = $derived(Math.max(0, stats.total - stats.answered));
  const accuracyText = $derived(
    stats.answered > 0 ? `${Math.round((stats.correct / stats.answered) * 100)}%` : '—'
  );

  // Aggregate question type counts across primary (non-lowWeight) banks in canonical shelf order.
  const typeBreakdown = $derived.by(() => {
    const mainBanks = subject.banks.filter((b) => !b.lowWeight);
    const sourceBanks = mainBanks.length > 0 ? mainBanks : subject.banks;
    const totals = new Map<FilterQuestionType, number>();
    for (const bank of sourceBanks) {
      if (!bank.typeCounts) continue;
      for (const qType of QUESTION_TYPE_BOOK_ORDER) {
        const count = bank.typeCounts[qType] ?? 0;
        if (count > 0) {
          totals.set(qType, (totals.get(qType) ?? 0) + count);
        }
      }
    }
    const items: Array<{ type: FilterQuestionType; label: string; count: number }> = [];
    for (const qType of QUESTION_TYPE_BOOK_ORDER) {
      const count = totals.get(qType) ?? 0;
      if (count > 0) {
        items.push({ type: qType, label: QUESTION_TYPE_LABELS[qType], count });
      }
    }
    return items;
  });

  function hasBlockingOverlay(): boolean {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('dialog[open]')) return true;
    try {
      if (document.querySelector('.eh-popover-panel:is(:popover-open, .eh-popover-open)')) {
        return true;
      }
    } catch {
      if (document.querySelector('.eh-popover-panel.eh-popover-open')) return true;
    }
    return false;
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (hasBlockingOverlay()) return;
    e.preventDefault();
    onClose();
  }

  function handlePrimaryStart() {
    if (resumeAnchor) {
      onStartPractice(resumeAnchor.examId, resumeAnchor.mode, resumeAnchor.qid);
      return;
    }
    if (primaryBankId) {
      onStartPractice(primaryBankId, 'practice', null);
    }
  }

  onMount(() => {
    headingEl?.focus({ preventScroll: true });
    prefetchSubjectOnIntent(subject, 'hover');
    return () => {
      cancelSubjectIntentPrefetch(subject);
    };
  });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div
  class="bk-spread-wrap"
  style={editionStyleVars(edition)}
  data-plate={edition.plate}
  data-subject-id={subject.id}
>
  <div class="bk-spread" role="region" aria-label={`${subject.name} 学习概览`}>
    <div class="bk-frontispiece" aria-hidden="true">
      <div class="bk-frontispiece-top">
        <strong
          class="bk-frontispiece-title"
          data-admin-edit="subject"
          data-admin-subject={subject.id}
          data-admin-name={subject.name}
        >
          {subject.name}
        </strong>
        {#if subject.description}
          <p class="bk-frontispiece-desc">{subject.description}</p>
        {/if}
        <span class="bk-frontispiece-count">{stats.total} 题</span>
      </div>
      <div class="bk-frontispiece-print">
        <BookPlate plate={edition.plate} />
      </div>
    </div>

    <section class="bk-stats-page">
      <div class="bk-running-head">
        <h2
          class="bk-running-title"
          data-admin-edit="subject"
          data-admin-subject={subject.id}
          data-admin-name={subject.name}
          tabindex="-1"
          bind:this={headingEl}
        >
          {subject.name}
        </h2>
        <button type="button" class="bk-close-btn" onclick={onClose}>
          合上书 <span aria-hidden="true">×</span>
        </button>
      </div>

      <div class="bk-spread-prog">
        <div class="bk-spread-prog-head">
          <span>已做 {stats.answered} / {stats.total} 题（{stats.pct}%）</span>
        </div>
        <progress
          class="eh-progress"
          max="100"
          value={stats.pct}
          aria-label={`${subject.name} 学习进度 ${stats.pct}%`}
        ></progress>
      </div>

      <dl class="bk-stat-grid">
        <div class="bk-stat-cell">
          <dt>正确率</dt>
          <dd>{accuracyText}</dd>
        </div>
        <div class="bk-stat-cell">
          <dt>已掌握</dt>
          <dd>{stats.mastered} 题</dd>
        </div>
        <div class="bk-stat-cell" class:is-alert={stats.mistakes > 0}>
          <dt>待消错题</dt>
          <dd>{stats.mistakes} 题</dd>
        </div>
        <div class="bk-stat-cell">
          <dt>未做新题</dt>
          <dd>{undoneCount} 题</dd>
        </div>
      </dl>

      {#if typeBreakdown.length > 0 && primaryBankId}
        <div class="bk-type-section">
          <div class="bk-type-chips" role="group" aria-label="按题型直达练习">
            {#each typeBreakdown as item (item.type)}
              <button
                type="button"
                class="bk-type-chip"
                onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
                onclick={() => onStartTypePractice(primaryBankId, item.type)}
              >
                <span>{item.label}</span>
                <span class="bk-type-count">{item.count}</span>
              </button>
            {/each}
          </div>
        </div>
      {/if}

      <div class="bk-spread-actions">
        <button
          type="button"
          class="btn btn-primary bk-spread-primary"
          disabled={!resumeAnchor && !primaryBankId}
          onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
          onclick={handlePrimaryStart}
        >
          {resumeAnchor ? '继续刷题' : '开始刷题'} <span aria-hidden="true">→</span>
        </button>

        <div class="bk-spread-secondary">
          <button
            type="button"
            class="btn btn-sm"
            onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
            onclick={() => onOpenSubject(subject.id)}
          >
            科目书架
          </button>

          {#if primaryBankId && stats.mistakes > 0}
            <button
              type="button"
              class="btn btn-sm"
              onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
              onclick={() => onStartPractice(primaryBankId, 'wrong', null)}
            >
              刷错题
            </button>
          {/if}

          {#if primaryBankId}
            <button
              type="button"
              class="btn btn-sm"
              onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
              onclick={() => onStartPractice(primaryBankId, 'recite', null)}
            >
              背题
            </button>
          {/if}

          {#if primaryBankId && undoneCount > 0}
            <button
              type="button"
              class="btn btn-sm"
              onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
              onclick={() => onStartPractice(primaryBankId, 'undone', null)}
            >
              未做
            </button>
          {/if}
        </div>
      </div>

      <div class="bk-spread-leaf" aria-hidden="true">
        <BookCover
          title={subject.name}
          total={stats.total}
          {edition}
          {pinned}
          decorative={true}
        />
      </div>
    </section>
  </div>
</div>
