<script lang="ts">
  import type { StudyMode } from '../../shared/types';
  import type { SettingsSection } from '../components/SettingsModal.svelte';
  import {
    pickBookColor,
    resolveBankTitleFromCatalog,
    STUDY_MODE_LABELS,
    type BankCatalog,
    type CatalogBankEntry,
  } from '../lib/banks';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    catalog: BankCatalog | null;
    catalogLoading: boolean;
    catalogError: string | null;
    onRetryCatalog: () => void;
    onOpenBank: (examId: string, mode?: StudyMode, startQid?: string | null) => void;
    onOpenSettings: (section?: SettingsSection) => void;
  }

  let {
    catalog,
    catalogLoading,
    catalogError,
    onRetryCatalog,
    onOpenBank,
    onOpenSettings,
  }: Props = $props();

  let syncLabel = $derived.by(() => {
    if (!syncStore.isAuthenticated || !syncStore.user) {
      return '本地保存';
    }
    if (syncStore.syncStatus === 'syncing') {
      return '同步中…';
    }
    if (syncStore.syncStatus === 'error') {
      return '同步异常';
    }
    return `已同步 · ${syncStore.user.displayName}`;
  });

  let resumeAnchor = $derived.by(() => {
    const { lastExamId, lastMode, lastQid } = syncStore.settings;
    if (!lastExamId || !catalog) return null;
    // Only show resume shortcut for banks present in the live catalog (ignores retired test banks).
    const inCatalog = catalog.subjects.some((s) => s.banks.some((b) => b.id === lastExamId));
    if (!inCatalog) return null;
    return {
      examId: lastExamId,
      mode: lastMode ?? 'practice',
      qid: lastQid,
      title: resolveBankTitleFromCatalog(lastExamId, catalog),
    };
  });

  function bankProgressPct(bank: CatalogBankEntry): number {
    const total = Math.max(1, bank.questionCount);
    const stats = syncStore.getExamStats(bank.id);
    return Math.min(100, Math.round((stats.answered / total) * 100));
  }
</script>

<main class="page-container" id="main-content">
  <h1 class="visually-hidden">个人学习图书馆书架</h1>

  <div class="sync-bar">
    <div
      class="sync-status"
      class:logged={syncStore.isAuthenticated && syncStore.syncStatus !== 'error'}
      class:syncing={syncStore.syncStatus === 'syncing'}
      class:error={syncStore.syncStatus === 'error'}
    >
      <span class="sync-dot" aria-hidden="true"></span>
      <span>{syncLabel}</span>
      <button
        type="button"
        class="sync-inline-btn"
        onclick={() => onOpenSettings('account')}
      >
        {syncStore.isAuthenticated ? '账号' : '登录'}
      </button>
    </div>
  </div>

  {#if resumeAnchor}
    <button
      type="button"
      class="resume-strip eh-glow-surface"
      onclick={() => onOpenBank(resumeAnchor.examId, resumeAnchor.mode, resumeAnchor.qid)}
    >
      <div class="resume-info">
        <span class="resume-kicker">继续复习</span>
        <span class="resume-title">
          {resumeAnchor.title} · {STUDY_MODE_LABELS[resumeAnchor.mode]}{resumeAnchor.qid
            ? ` · ${resumeAnchor.qid}`
            : ''}
        </span>
      </div>
      <span class="resume-cta">继续 →</span>
    </button>
  {/if}

  {#if catalogLoading && !catalog}
    <p class="py-12 text-center text-sm" style="color: var(--text-3);">正在加载书架…</p>
  {:else if catalogError && !catalog}
    <div class="py-12 text-center">
      <p class="mb-3 text-sm" style="color: var(--red);">{catalogError}</p>
      <button type="button" class="btn btn-primary btn-sm" onclick={onRetryCatalog}>
        重试
      </button>
    </div>
  {:else if catalog}
    {#each catalog.subjects as subject (subject.id)}
      <section class="shelf-group" aria-labelledby={`shelf-${subject.id}`}>
        <div class="shelf-group-head">
          <div class="flex items-baseline gap-2.5">
            <h2 id={`shelf-${subject.id}`} class="shelf-group-title">{subject.name}</h2>
          </div>
          <span class="shelf-sub">{subject.banks.length} 本题库</span>
        </div>

        <div class="bookshelf-grid">
          {#each subject.banks as bank, idx (bank.id)}
            {@const stats = syncStore.getExamStats(bank.id)}
            {@const pct = bankProgressPct(bank)}
            {@const colorName = pickBookColor(idx, bank.color)}
            <div class={`book-slot book-c-${colorName}`}>
              <button
                type="button"
                class="book-cover"
                aria-label={`进入 ${bank.title}`}
                onclick={() => onOpenBank(bank.id, 'practice')}
              >
                {#if bank.id === 'llm-mock-01'}
                  <span class="book-ribbon">权威模拟</span>
                {/if}
                <span class="book-cover-title">{bank.title}</span>
                <span class="book-cover-meta">
                  {bank.questionCount} 题 · 已掌握 {stats.mastered}
                </span>
              </button>

              <div class="book-prog" title={`已做 ${stats.answered}/${bank.questionCount}`}>
                <progress
                  class="eh-progress"
                  max="100"
                  value={pct}
                  aria-label={`${bank.title} 学习进度 ${pct}%`}
                ></progress>
                <span class="book-prog-pct">{pct}%</span>
              </div>

              <div class="book-quick-modes">
                <button
                  type="button"
                  class="book-mode-link"
                  onclick={() => onOpenBank(bank.id, 'practice')}
                >
                  刷题
                </button>
                <button
                  type="button"
                  class="book-mode-link"
                  onclick={() => onOpenBank(bank.id, 'recite')}
                >
                  背题
                </button>
                <button
                  type="button"
                  class="book-mode-link"
                  onclick={() => onOpenBank(bank.id, 'wrong')}
                >
                  错题{stats.mistakes > 0 ? ` ${stats.mistakes}` : ''}
                </button>
                {#if bank.hasExamBlueprint}
                  <button
                    type="button"
                    class="book-mode-link book-mode-link-mock"
                    onclick={() => onOpenBank(bank.id, 'mock')}
                  >
                    期末模拟卷
                  </button>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      </section>
    {/each}
  {/if}
</main>
