<script lang="ts">
  import VersionConflictDialog from '../components/admin/VersionConflictDialog.svelte';
  import { featureStore } from '../lib/features.svelte';
  import { localLibraryStore } from '../stores/local-library.svelte';
  import type { LocalBook } from '../lib/local-library';
  import { onMount } from 'svelte';
  import {
    cancelSubjectIntentPrefetch,
    computeSubjectStats,
    getSubjectPrimaryBankId,
    pickBookColor,
    prefetchSubjectOnIntent,
    type BankCatalog,
    type CatalogSubject,
  } from '../lib/banks';
  import {
    getModKeyLabel,
    shouldIgnoreCustomContextMenu,
    type ExportContextMenuRequest,
  } from '../lib/export/discoverability';
  import { syncStore } from '../stores/sync.svelte';
  import {
    dropShelfSubject,
    moveShelfSubject,
    sortShelfSubjects,
    toggleShelfPinned,
  } from '../lib/shelf-order';
  import type { ShelfSortMode } from '../../shared/types';
  import { showToast } from '../lib/modern-ui';
  import { fetchAdminCatalog, saveAdminConfig } from '../lib/admin-api';

  // 管理员/授权用户 Shift+左键科目名统一走 data-eh-edit="L2" 与 InlineEditModal。
  let editingSubjectId = $state<string | null>(null);
  let editingName = $state('');
  let renameBase: Awaited<ReturnType<typeof fetchAdminCatalog>> | null = null;
  let renameSaving = $state(false);
  let renameError = $state('');

  async function commitRename(subject: CatalogSubject) {
    const name = editingName.trim();
    if (!renameBase || editingSubjectId !== subject.id || renameSaving) return;
    if (!name || name === subject.name) { editingSubjectId = null; return; }
    renameSaving = true; renameError = '';
    try {
      const { config, configVersion } = renameBase;
      await saveAdminConfig({ ...config, subjectNames: { ...(config.subjectNames ?? {}), [subject.id]: name } }, configVersion);
      subject.name = name;
      editingSubjectId = null;
    } catch (e) {
      if (conflictDialog.show(e)) return;
      renameError = e instanceof Error ? e.message : '保存失败';
    } finally { renameSaving = false; }
  }

  interface Props {
    catalog: BankCatalog | null;
    catalogLoading: boolean;
    catalogError: string | null;
    onRetryCatalog: () => void;
    onOpenSubject: (subjectId: string) => void;
    onOpenLocalBank: (localExamId: string, title: string) => void;
    onOpenSharedFolder: () => void;
    onOpenImport: (placement: 'home' | 'subject' | 'lowWeight', subjectId: string | null) => void;
    onOpenContextMenu?: (req: ExportContextMenuRequest) => void;
  }

  let {
    catalog,
    catalogLoading,
    catalogError,
    onRetryCatalog,
    onOpenSubject,
    onOpenLocalBank,
    onOpenSharedFolder,
    onOpenImport,
    onOpenContextMenu,
  }: Props = $props();

  const homeLocalBooks = $derived(localLibraryStore.forPlacement('home', null));
  const sharedBankCount = $derived(catalog?.sharedBanks?.length ?? 0);
  const IMPORT_HINT_KEY = 'eh-import-guide-seen-v1';
  let showImportHint = $state(
    typeof localStorage !== 'undefined' && localStorage.getItem(IMPORT_HINT_KEY) !== '1'
  );
  function dismissImportHint() {
    showImportHint = false;
    try { localStorage.setItem(IMPORT_HINT_KEY, '1'); } catch { /* ignore */ }
  }
  async function handleRemoveLocalBook(book: LocalBook) {
    if (!confirm(`确定从本机移除「${book.title}」吗？`)) return;
    await localLibraryStore.remove(book.key);
    showToast(`已移除本地题库「${book.title}」`);
  }
  onMount(() => {
    if (!localLibraryStore.loaded) void localLibraryStore.refresh();
  });

  const modKey = getModKeyLabel();

  // 书架动态排序：默认最近刷题在前；自定义/置顶随 filter_json 同步（登录跨设备）。
  const shelfMode = $derived<ShelfSortMode>(syncStore.settings.filter.shelfSortMode ?? 'recent');
  const shelfPinned = $derived(syncStore.settings.filter.shelfPinned ?? []);
  let editingOrder = $state(false);
  let dragSubjectId = $state<string | null>(null);
  // 管理员改名提示只在首次以管理员身份看到时出现一次，之后不再常驻。
  let showAdminHint = $state(
    typeof localStorage !== 'undefined' &&
      localStorage.getItem('eh-admin-rename-hint-seen') !== '1'
  );
  function dismissAdminHint() {
    showAdminHint = false;
    try { localStorage.setItem('eh-admin-rename-hint-seen', '1'); } catch { /* 本机存储不可用时静默 */ }
  }

  // 最近刷题时间：由已同步的题目状态 updatedAt 推导（examId → 科目），不新增 D1 读写。
  const lastActivityAt = $derived.by(() => {
    const examToSubject = new Map<string, string>();
    for (const subject of catalog?.subjects ?? []) {
      for (const bank of subject.banks) examToSubject.set(bank.id, subject.id);
    }
    const map = new Map<string, number>();
    for (const record of Object.values(syncStore.questionStates)) {
      const subjectId = examToSubject.get(record.examId);
      if (!subjectId) continue;
      if (record.updatedAt > (map.get(subjectId) ?? 0)) map.set(subjectId, record.updatedAt);
    }
    return map;
  });

  const orderedSubjects = $derived(
    catalog
      ? sortShelfSubjects(catalog.subjects, {
          mode: shelfMode,
          customOrder: syncStore.settings.filter.shelfOrder ?? [],
          pinned: shelfPinned,
          lastActivityAt,
        })
      : []
  );
  const visibleOrder = $derived(orderedSubjects.map((s) => s.id));

  function applyCustomOrder(order: string[]) {
    // 手动排过即尊重手动顺序：切到 custom 并保存完整可见顺序。
    syncStore.updateFilter({ shelfSortMode: 'custom', shelfOrder: order });
  }
  function moveSubject(subjectId: string, delta: -1 | 1) {
    applyCustomOrder(moveShelfSubject(visibleOrder, subjectId, delta));
  }
  function togglePin(subjectId: string) {
    syncStore.updateFilter({ shelfPinned: toggleShelfPinned(shelfPinned, subjectId) });
  }
  function onDropSubject(e: DragEvent, targetId: string) {
    e.preventDefault();
    if (!dragSubjectId || dragSubjectId === targetId) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const after = e.clientX > rect.left + rect.width / 2;
    applyCustomOrder(dropShelfSubject(visibleOrder, dragSubjectId, targetId, after));
    dragSubjectId = null;
  }

  function handleSubjectContextMenu(
    e: MouseEvent,
    subject: CatalogSubject,
    mistakeCount: number
  ) {
    if (!onOpenContextMenu || shouldIgnoreCustomContextMenu(e)) return;
    e.preventDefault();
    onOpenContextMenu({
      x: e.clientX,
      y: e.clientY,
      label: subject.name,
      overrides: {
        initialBankId: getSubjectPrimaryBankId(subject),
        initialScope: 'bank',
      },
      mistakeCount,
    });
  }
  let conflictDialog: VersionConflictDialog;
</script>

<VersionConflictDialog bind:this={conflictDialog} />

<!-- 极简首页书架：仅展示考试科目实体书本及其下方进度条，剔除一切冗余浮条与模式胶囊 -->
<main class="page-container page-home" id="main-content">
  <h1 class="visually-hidden">个人学习图书馆书架</h1>

  {#if catalogLoading && !catalog}
    <div class="bookshelf-grid home-shelf-grid" aria-busy="true" aria-label="正在加载书架">
      {#each Array(6) as _, i (i)}
        <div class="book-slot book-skeleton">
          <div class="book-cover-skeleton"></div>
          <div class="book-prog-skeleton"></div>
        </div>
      {/each}
    </div>
    <p class="bookshelf-loading-eink-note" role="status">正在加载书架…</p>
  {:else if catalogError && !catalog}
    <div class="empty-state">
      <div class="empty-state-icon is-error" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      </div>
      <p class="empty-state-title">书架加载失败</p>
      <p class="empty-state-hint">{catalogError}</p>
      <button type="button" class="btn btn-primary btn-sm" onclick={onRetryCatalog}>
        重新加载
      </button>
    </div>
  {:else if catalog}
    <section class="home-shelf-section" aria-label="考试科目书架">
      {#if syncStore.isAdmin && showAdminHint}
        <p class="home-admin-hint">管理员：Shift+点击任意文字或书名可就地修改；审核与权限策略在后台「共创与策略」页调整。
          <button type="button" class="shelf-hint-close" onclick={dismissAdminHint}>知道了</button>
        </p>
      {/if}
      {#if featureStore.flags.local_import_enabled && showImportHint}
        <p class="home-admin-hint">新功能：书架末尾虚框「+」可导入本地题库（支持提示词 / 站内 AI 自动整理），勾选共享可进入「共享题库」文件夹。
          <button type="button" class="shelf-hint-close" onclick={dismissImportHint}>知道了</button>
        </p>
      {/if}
      {#if shelfMode === 'custom'}
        <div class="shelf-sort-bar">
          <button type="button" class="shelf-edit-btn" aria-pressed={editingOrder} onclick={() => (editingOrder = !editingOrder)}>
            {editingOrder ? '完成' : '编辑顺序'}
          </button>
        </div>
      {/if}
      <div class="bookshelf-grid home-shelf-grid">
        {#each orderedSubjects as subject, idx (subject.id)}
          {@const stats = computeSubjectStats(subject, (id) => syncStore.getExamStats(id))}
          {@const colorName = pickBookColor(idx)}
          <div
            class={`book-slot book-stagger book-c-${colorName}`}
            role="listitem"
            class:is-dragging={dragSubjectId === subject.id}
            style={`--stagger-i: ${idx};`}
            draggable={editingOrder}
            ondragstart={() => (dragSubjectId = subject.id)}
            ondragend={() => (dragSubjectId = null)}
            ondragover={(e) => { if (editingOrder) e.preventDefault(); }}
            ondrop={(e) => onDropSubject(e, subject.id)}
          >
            <button
              type="button"
              class="book-cover book-cover-subject"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
              }}
              onpointerleave={() => cancelSubjectIntentPrefetch(subject)}
              onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
              onfocus={() => prefetchSubjectOnIntent(subject, 'hover')}
              onblur={() => cancelSubjectIntentPrefetch(subject)}
              onclick={() => onOpenSubject(subject.id)}
              data-eh-edit="L2"
              data-eh-target-type="subject"
              data-eh-target-key={subject.id}
              data-eh-field="name"
              data-eh-label="修改科目名称"
              data-eh-default={subject.name}
              oncontextmenu={(e) => handleSubjectContextMenu(e, subject, stats.mistakes)}
            >
              <span class="book-cover-rule" aria-hidden="true"></span>
              {#if editingSubjectId === subject.id}
                <!-- svelte-ignore a11y_autofocus -->
                <input
                  class="book-cover-rename"
                  bind:value={editingName}
                  maxlength="60"
                  autofocus
                  disabled={renameSaving}
                  onclick={(e) => e.stopPropagation()}
                  onkeydown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') commitRename(subject);
                    if (e.key === 'Escape') editingSubjectId = null;
                  }}
                  onblur={() => commitRename(subject)}
                  aria-label="科目显示名"
                />
                {#if renameError}<span class="book-cover-meta">{renameError}</span>{/if}
              {:else}
                <span
                  class="book-cover-title"
                  data-eh-edit="L2"
                  data-eh-target-type="subject"
                  data-eh-target-key={subject.id}
                  data-eh-field="name"
                  data-eh-label="修改科目名称"
                  data-eh-default={subject.name}
                >{subject.name}</span>
              {/if}
              <span class="book-cover-meta">
                {stats.total} 题
              </span>
              <span class="visually-hidden">，学习进度 {stats.pct}%</span>
            </button>

            <div class="book-prog" title={`已做 ${stats.answered}/${stats.total}（${stats.pct}%）`}>
              <progress
                class="eh-progress"
                max="100"
                value={stats.pct}
                aria-label={`${subject.name} 学习进度 ${stats.pct}%`}
              ></progress>
              <span class="book-prog-pct">{stats.pct}%</span>
            </div>
            {#if editingOrder}
              <div class="shelf-edit-row">
                <button type="button" aria-label={`${subject.name} 前移`} disabled={idx === 0} onclick={() => moveSubject(subject.id, -1)}>←</button>
                <button type="button" aria-label={`${subject.name} ${shelfPinned.includes(subject.id) ? '取消置顶' : '置顶'}`} aria-pressed={shelfPinned.includes(subject.id)} onclick={() => togglePin(subject.id)}>
                  {shelfPinned.includes(subject.id) ? '已置顶' : '置顶'}
                </button>
                <button type="button" aria-label={`${subject.name} 后移`} disabled={idx === orderedSubjects.length - 1} onclick={() => moveSubject(subject.id, 1)}>→</button>
              </div>
            {:else if shelfPinned.includes(subject.id) && shelfMode !== 'default'}
              <span class="shelf-pinned-badge" aria-label="已置顶">置顶</span>
            {/if}
          </div>
        {/each}

        {#each homeLocalBooks as lbook, lIdx (lbook.key)}
          <div class={`book-slot book-stagger book-c-${pickBookColor(orderedSubjects.length + lIdx)}`} style={`--stagger-i: ${Math.min(orderedSubjects.length + lIdx, 12)};`}>
            <button
              type="button"
              class="book-cover book-cover-subject"
              onclick={() => onOpenLocalBank(localLibraryStore.examIdFor(lbook), lbook.title)}
            >
              <span class="book-ribbon">{lbook.sharedBankId ? '本地 · 已共享' : '本地'}</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{lbook.title}</span>
              <span class="book-cover-meta">{lbook.count} 题</span>
            </button>
            <button
              type="button"
              class="book-delete-btn"
              aria-label={`移除 ${lbook.title}`}
              title="移除本地题库"
              onclick={() => void handleRemoveLocalBook(lbook)}
            >×</button>
          </div>
        {/each}

        {#if featureStore.flags.shared_banks_enabled}
          <div class="book-slot book-stagger book-c-teal" style={`--stagger-i: ${Math.min(orderedSubjects.length + homeLocalBooks.length, 12)};`}>
            <button type="button" class="book-cover book-cover-subject" onclick={onOpenSharedFolder}>
              <span class="book-ribbon">文件夹</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">共享题库</span>
              <span class="book-cover-meta">{sharedBankCount} 本</span>
            </button>
          </div>
        {/if}

        {#if featureStore.flags.local_import_enabled}
          <div class="book-slot book-stagger" style={`--stagger-i: ${Math.min(orderedSubjects.length + homeLocalBooks.length + 1, 12)};`}>
            <button
              type="button"
              class="book-cover book-cover-create eh-glow-surface"
              onclick={() => onOpenImport('home', null)}
            >
              <span class="book-create-plus" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="22" height="22">
                  <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
                </svg>
              </span>
              <span class="book-cover-title">添加题库</span>
              <span class="book-cover-meta">本地导入 / AI 整理</span>
            </button>
          </div>
        {/if}
      </div>
    </section>
  {/if}

  {#if catalog}
    <footer class="eh-subtle-footer" aria-label="快捷操作提示">
      <span>按 <kbd>Shift</kbd>+<kbd>E</kbd> 或 <kbd>{modKey}</kbd>+<kbd>K</kbd> 导出试卷 · 右键书本快速导出 · <kbd>?</kbd> 快捷键</span>
    </footer>
  {/if}
</main>
