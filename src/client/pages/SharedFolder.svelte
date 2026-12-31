<script lang="ts">
  import { onMount } from 'svelte';
  import type { CatalogSubject, SharedBankSummary } from '../../shared/types';
  import { pickBookColor } from '../lib/banks';
  import { showToast } from '../lib/modern-ui';
  import { requestJson } from '../lib/request-json';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    subjects: CatalogSubject[];
    onOpenBank: (bankId: string, subjectId: string) => void;
    onOpenImport: () => void;
    onBack: () => void;
  }

  let { subjects, onOpenBank, onOpenImport, onBack }: Props = $props();

  let banks = $state<SharedBankSummary[]>([]);
  let mine = $state<SharedBankSummary[]>([]);
  let loading = $state(true);
  let error = $state('');
  let subjectFilter = $state<string>('all');
  let search = $state('');

  const STATUS_LABELS: Record<string, string> = {
    pending: '审核中',
    published: '已上架',
    rejected: '未通过',
    hidden: '已下架',
  };

  async function load() {
    loading = true;
    error = '';
    try {
      const res = await requestJson<{ banks: SharedBankSummary[]; mine: SharedBankSummary[]; enabled: boolean }>(
        '/api/shared-banks'
      );
      banks = res.banks ?? [];
      mine = res.mine ?? [];
    } catch (err) {
      error = err instanceof Error ? err.message : '加载共享题库失败';
    } finally {
      loading = false;
    }
  }

  onMount(() => { void load(); });

  const filtered = $derived.by(() => {
    const kw = search.trim().toLowerCase();
    return banks.filter((b) => {
      if (subjectFilter !== 'all' && (b.subjectId || '__none__') !== subjectFilter) return false;
      if (kw && !b.sharedTitle.toLowerCase().includes(kw) && !b.contributorName.toLowerCase().includes(kw)) return false;
      return true;
    });
  });

  function subjectName(id: string): string {
    if (!id) return '通用';
    return subjects.find((s) => s.id === id)?.shortName || subjects.find((s) => s.id === id)?.name || id;
  }

  async function handleDelete(item: SharedBankSummary) {
    if (!confirm(`确定删除共享题库「${item.sharedTitle}」吗？`)) return;
    try {
      await requestJson(`/api/shared-banks/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      showToast('已删除共享题库');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败');
    }
  }
</script>

<main class="page-container page-subject" id="main-content">
  <header class="subject-hero">
    <div class="subject-hero-top">
      <div>
        <h1 class="subject-hero-title">共享题库</h1>
        <p class="shared-sub">同学们自愿共享并通过审核的题库，与官方主库隔离存放；Shift + 左键可参与纠错。</p>
      </div>
      <div class="subject-hero-actions">
        <button type="button" class="btn btn-sm" onclick={onBack}>← 返回书架</button>
        <button type="button" class="btn btn-primary btn-sm" onclick={onOpenImport}>+ 导入并共享</button>
      </div>
    </div>

    <div class="shared-toolbar">
      <div class="shared-pills" role="group" aria-label="按科目筛选">
        <button type="button" class="bank-switch-pill" class:is-active={subjectFilter === 'all'} onclick={() => (subjectFilter = 'all')}>
          全部 ({banks.length})
        </button>
        <button type="button" class="bank-switch-pill" class:is-active={subjectFilter === '__none__'} onclick={() => (subjectFilter = '__none__')}>
          通用
        </button>
        {#each subjects as s (s.id)}
          <button type="button" class="bank-switch-pill" class:is-active={subjectFilter === s.id} onclick={() => (subjectFilter = s.id)}>
            {s.shortName || s.name}
          </button>
        {/each}
      </div>
      <input type="search" class="shared-search" placeholder="搜索共享书名或贡献者…" bind:value={search} />
    </div>
  </header>

  {#if loading}
    <p class="shared-empty" role="status">正在加载共享题库…</p>
  {:else if error}
    <p class="shared-empty is-error" role="alert">{error}</p>
  {:else if filtered.length === 0}
    <div class="empty-state">
      <p class="empty-state-title">暂无匹配的共享题库</p>
      <p class="empty-state-hint">点击「导入并共享」上传你的第一本共享题库吧。</p>
      <button type="button" class="btn btn-primary btn-sm" onclick={onOpenImport}>+ 导入并共享</button>
    </div>
  {:else}
    <section class="shelf-group" aria-label="已上架共享题库">
      <div class="bookshelf-grid">
        {#each filtered as bank, idx (bank.id)}
          {@const colorName = pickBookColor(idx)}
          <div class={`book-slot book-stagger book-c-${colorName}`} style={`--stagger-i: ${idx};`}>
            <button
              type="button"
              class="book-cover"
              data-eh-edit="L2"
              data-eh-target-type="shared_bank"
              data-eh-target-key={bank.id}
              data-eh-field="sharedTitle"
              data-eh-default={bank.sharedTitle}
              onclick={() => onOpenBank(bank.id, bank.subjectId || bank.id)}
            >
              <span class="book-ribbon">共享 · {subjectName(bank.subjectId)}</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{bank.sharedTitle}</span>
              <span class="book-cover-meta">{bank.questionCount} 题 · {bank.contributorName}</span>
            </button>
            {#if syncStore.user?.id === bank.contributorUserId || syncStore.isSuperAdmin}
              <button type="button" class="book-delete-btn" aria-label={`删除 ${bank.sharedTitle}`} title="删除" onclick={() => void handleDelete(bank)}>
                ×
              </button>
            {/if}
          </div>
        {/each}
      </div>
    </section>
  {/if}

  {#if mine.some((m) => m.status !== 'published')}
    <section class="shelf-group" aria-label="我的投稿状态">
      <div class="shelf-group-head">
        <h2 class="shelf-group-title">我的待审 / 未通过投稿</h2>
      </div>
      <ul class="shared-mine-list">
        {#each mine.filter((m) => m.status !== 'published') as item (item.id)}
          <li class="shared-mine-row">
            <div>
              <strong>{item.sharedTitle}</strong>
              <span class="shared-mine-meta">{STATUS_LABELS[item.status] ?? item.status} · {item.questionCount} 题</span>
              {#if item.reviewNote}<p class="shared-mine-note">{item.reviewNote}</p>{/if}
            </div>
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => void handleDelete(item)}>删除</button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</main>

<style>
  @layer pages {
    .shared-sub { margin: 4px 0 0; font-size: 0.86rem; color: var(--text-2); }
    .shared-toolbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; margin-block-start: 14px; }
    .shared-pills { display: flex; flex-wrap: wrap; gap: 6px; }
    .shared-search { padding: 7px 12px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--text); font: inherit; font-size: 0.84rem; min-inline-size: 200px; }
    .shared-empty { color: var(--text-2); padding: 24px 0; }
    .shared-empty.is-error { color: var(--red); }
    .shared-mine-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .shared-mine-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 14px; background: var(--surface); }
    .shared-mine-meta { margin-inline-start: 8px; font-size: 0.8rem; color: var(--text-2); }
    .shared-mine-note { margin: 4px 0 0; font-size: 0.8rem; color: var(--text-3); }
  }
</style>
