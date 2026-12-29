<script lang="ts">
  import type {
    AnnouncementKind,
    AnnouncementLevel,
    AnnouncementRecord,
    AnnouncementStatus,
  } from '../../../shared/types';
  import {
    createAdminAnnouncement,
    deleteAdminAnnouncement,
    fetchAdminAnnouncements,
    repushAdminAnnouncement,
    updateAdminAnnouncement,
    type AdminAnnouncementPayload,
    type AdminCatalogResponse,
  } from '../../lib/admin-api';
  import { ANNOUNCEMENT_LEVEL_LABELS, formatAnnouncementExcerpt } from '../../lib/announcements';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import RichText from '../RichText.svelte';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime } from './admin-utils';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    onMutated: () => Promise<void>;
  }

  let { catalogData, onMutated }: Props = $props();

  type FilterBucket = 'all' | 'live' | 'scheduled' | 'draft' | 'ended';

  let items = $state<AnnouncementRecord[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let serverNow = $state(Date.now());
  let filterBucket = $state<FilterBucket>('all');
  let searchKeyword = $state('');
  let busyRowId = $state<number | null>(null);

  // Editor modal state
  let editorOpen = $state(false);
  let editingId = $state<number | null>(null);
  let saving = $state(false);
  let formErrors = $state<Record<string, string>>({});

  let formTitle = $state('');
  let formContent = $state('');
  let formKind = $state<AnnouncementKind>('banner');
  let formLevel = $state<AnnouncementLevel>('info');
  let formScope = $state('all');
  let formStatus = $state<AnnouncementStatus>('published');
  let formPinned = $state(false);
  let formDismissible = $state(true);
  let formActionLabel = $state('');
  let formActionUrl = $state('');
  let formStartsAtLocal = $state('');
  let formExpiresAtLocal = $state('');
  let formRepush = $state(false);

  let deleteTarget = $state<AnnouncementRecord | null>(null);
  let deleting = $state(false);

  let editorDialogEl = $state<HTMLDialogElement | null>(null);
  let deleteDialogEl = $state<HTMLDialogElement | null>(null);

  const KIND_LABELS: Record<AnnouncementKind, string> = {
    banner: '顶部横幅',
    modal: '重要弹窗',
  };

  const LEVEL_OPTIONS: Array<{ value: AnnouncementLevel; label: string }> = [
    { value: 'info', label: '常规通知（蓝）' },
    { value: 'success', label: '更新上新（绿）' },
    { value: 'warning', label: '考前提醒（琥珀）' },
    { value: 'urgent', label: '紧急更正（红）' },
  ];

  let subjectMap = $derived.by(() => {
    const map = new Map<string, string>();
    for (const s of catalogData?.subjects ?? []) {
      map.set(s.id, s.name);
    }
    return map;
  });

  function formatScopeLabel(scope: string): string {
    if (scope === 'all') return '全站';
    if (scope === 'home') return '仅首页';
    if (scope.startsWith('subject:')) {
      const id = scope.slice('subject:'.length);
      return `科目 · ${subjectMap.get(id) ?? id}`;
    }
    return scope;
  }

  function classifyAnnouncement(
    item: AnnouncementRecord,
    now: number
  ): { bucket: Exclude<FilterBucket, 'all'>; label: string; pillClass: string } {
    if (item.status === 'draft') {
      return { bucket: 'draft', label: '草稿', pillClass: '' };
    }
    if (item.status === 'archived') {
      return { bucket: 'ended', label: '已下线', pillClass: '' };
    }
    if (item.startsAt !== null && item.startsAt > now) {
      return { bucket: 'scheduled', label: '定时待发', pillClass: 'is-primary' };
    }
    if (item.expiresAt !== null && item.expiresAt <= now) {
      return { bucket: 'ended', label: '已过期', pillClass: '' };
    }
    return { bucket: 'live', label: '生效中', pillClass: 'is-ok' };
  }

  function toDatetimeLocalValue(ts: number | null): string {
    if (!ts || !Number.isFinite(ts)) return '';
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fromDatetimeLocalValue(raw: string): number | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }

  // 代次守卫：增删改后刷新与手动刷新竞态时，慢的旧列表不得覆盖新列表（hunt22 未修 1）。
  let listSeq = 0;
  async function loadList() {
    const seq = ++listSeq;
    loading = true;
    loadError = null;
    try {
      const res = await fetchAdminAnnouncements();
      if (seq !== listSeq) return;
      items = res.announcements;
      serverNow = res.serverTime || Date.now();
    } catch (err) {
      if (seq === listSeq) loadError = err instanceof Error ? err.message : '加载通知公告失败';
    } finally {
      if (seq === listSeq) loading = false;
    }
  }

  $effect(() => {
    void loadList();
  });

  $effect(() => {
    const dlg = editorDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (editorOpen && !dlg.open) openDialog(dlg);
    else if (!editorOpen && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = deleteDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (deleteTarget && !dlg.open) openDialog(dlg);
    else if (!deleteTarget && dlg.open) void closeDialog(dlg);
  });

  let bucketCounts = $derived.by(() => {
    const counts: Record<FilterBucket, number> = {
      all: items.length,
      live: 0,
      scheduled: 0,
      draft: 0,
      ended: 0,
    };
    for (const item of items) {
      const st = classifyAnnouncement(item, serverNow);
      counts[st.bucket] += 1;
    }
    return counts;
  });

  let filteredItems = $derived.by(() => {
    const kw = searchKeyword.trim().toLowerCase();
    return items.filter((item) => {
      if (filterBucket !== 'all') {
        const st = classifyAnnouncement(item, serverNow);
        if (st.bucket !== filterBucket) return false;
      }
      if (kw) {
        const hay = `${item.title}\n${item.content}\n${formatScopeLabel(item.targetScope)}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  });

  function openCreateModal() {
    formErrors = {};
    editingId = null;
    formTitle = '';
    formContent = '';
    formKind = 'banner';
    formLevel = 'info';
    formScope = 'all';
    formStatus = 'published';
    formPinned = false;
    formDismissible = true;
    formActionLabel = '';
    formActionUrl = '';
    formStartsAtLocal = '';
    formExpiresAtLocal = '';
    formRepush = false;
    editorOpen = true;
  }

  function openEditModal(item: AnnouncementRecord) {
    formErrors = {};
    editingId = item.id;
    formTitle = item.title;
    formContent = item.content;
    formKind = item.kind;
    formLevel = item.level;
    formScope = item.targetScope || 'all';
    formStatus = item.status;
    formPinned = item.pinned;
    formDismissible = item.dismissible;
    formActionLabel = item.actionLabel ?? '';
    formActionUrl = item.actionUrl ?? '';
    formStartsAtLocal = toDatetimeLocalValue(item.startsAt);
    formExpiresAtLocal = toDatetimeLocalValue(item.expiresAt);
    formRepush = false;
    editorOpen = true;
  }

  function closeEditorModal() {
    editorOpen = false;
    if (editorDialogEl?.open) void closeDialog(editorDialogEl);
  }

  function validateForm(): boolean {
    const errs: Record<string, string> = {};
    if (!formTitle.trim()) errs.title = '请填写公告标题';
    if (!formContent.trim()) errs.content = '请填写公告正文';
    const hasLabel = Boolean(formActionLabel.trim());
    const hasUrl = Boolean(formActionUrl.trim());
    if (hasLabel !== hasUrl) {
      errs.action = '行动按钮文案与链接请成对填写，或同时留空';
    }
    const startsAt = fromDatetimeLocalValue(formStartsAtLocal);
    const expiresAt = fromDatetimeLocalValue(formExpiresAtLocal);
    if (startsAt !== null && expiresAt !== null && expiresAt <= startsAt) {
      errs.schedule = '过期时间必须晚于生效时间';
    }
    formErrors = errs;
    return Object.keys(errs).length === 0;
  }

  async function saveFormInternal() {
    if (saving) return;
    if (!validateForm()) return;

    const payload: AdminAnnouncementPayload = {
      title: formTitle.trim(),
      content: formContent.trim(),
      kind: formKind,
      level: formLevel,
      targetScope: formScope,
      status: formStatus,
      pinned: formPinned,
      dismissible: formKind === 'modal' ? true : formDismissible,
      actionLabel: formActionLabel.trim() || null,
      actionUrl: formActionUrl.trim() || null,
      startsAt: fromDatetimeLocalValue(formStartsAtLocal),
      expiresAt: fromDatetimeLocalValue(formExpiresAtLocal),
      ...(editingId !== null && formRepush ? { repush: true } : {}),
    };

    saving = true;
    try {
      if (editingId === null) {
        await createAdminAnnouncement(payload);
        showToast(formStatus === 'published' ? '公告已发布并即时生效' : '已保存公告草稿');
      } else {
        await updateAdminAnnouncement(editingId, payload);
        showToast(formRepush ? '已更新公告并重新推送给所有用户' : '已保存公告修改');
      }
      closeEditorModal();
      await Promise.all([loadList(), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存公告失败', 3400);
    } finally {
      saving = false;
    }
  }

  function buildPayloadFromRecord(
    item: AnnouncementRecord,
    overrides: Partial<AdminAnnouncementPayload>
  ): AdminAnnouncementPayload {
    return {
      title: item.title,
      content: item.content,
      kind: item.kind,
      level: item.level,
      targetScope: item.targetScope,
      status: item.status,
      pinned: item.pinned,
      dismissible: item.dismissible,
      actionLabel: item.actionLabel,
      actionUrl: item.actionUrl,
      startsAt: item.startsAt,
      expiresAt: item.expiresAt,
      ...overrides,
    };
  }

  async function togglePublishStatus(item: AnnouncementRecord) {
    if (busyRowId !== null) return;
    busyRowId = item.id;
    const nextStatus: AnnouncementStatus = item.status === 'published' ? 'archived' : 'published';
    try {
      await updateAdminAnnouncement(item.id, buildPayloadFromRecord(item, { status: nextStatus }));
      showToast(nextStatus === 'published' ? '公告已重新上线' : '公告已下线归档');
      await Promise.all([loadList(), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '状态切换失败', 3200);
    } finally {
      busyRowId = null;
    }
  }

  async function togglePin(item: AnnouncementRecord) {
    if (busyRowId !== null) return;
    busyRowId = item.id;
    try {
      await updateAdminAnnouncement(item.id, buildPayloadFromRecord(item, { pinned: !item.pinned }));
      showToast(!item.pinned ? '已置顶该公告' : '已取消置顶');
      await loadList();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '置顶操作失败', 3200);
    } finally {
      busyRowId = null;
    }
  }

  async function handleRepush(item: AnnouncementRecord) {
    if (busyRowId !== null) return;
    busyRowId = item.id;
    try {
      const res = await repushAdminAnnouncement(item.id);
      showToast(`已重推公告（v${res.announcement.version}），已读用户将再次收到提醒`, 3200);
      await Promise.all([loadList(), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重推失败', 3200);
    } finally {
      busyRowId = null;
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return;
    deleting = true;
    const target = deleteTarget;
    try {
      await deleteAdminAnnouncement(target.id);
      deleteTarget = null;
      if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
      showToast(`已删除公告「${target.title}」`);
      await Promise.all([loadList(), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除公告失败', 3200);
    } finally {
      deleting = false;
    }
  }

  function handleEditorKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveFormInternal();
    }
  }

  function levelPillClass(level: AnnouncementLevel): string {
    if (level === 'success') return 'is-ok';
    if (level === 'urgent') return 'is-warn';
    if (level === 'warning') return 'is-amber';
    return 'is-primary';
  }
</script>

<section class="adm-page" aria-labelledby="adm-ann-title">
  <header class="adm-page-head">
    <div>
      <h1 id="adm-ann-title" class="adm-page-title">通知与公告</h1>
    </div>
    <div class="adm-head-actions">
      <button type="button" class="adm-btn" disabled={loading} onclick={() => void loadList()}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />
        <span>刷新</span>
      </button>
      <button type="button" class="adm-btn adm-btn-primary" onclick={openCreateModal}>
        <AdminIcon name="plus" size={15} />
        <span>发布通知 / 公告</span>
      </button>
    </div>
  </header>

  {#if loadError}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{loadError}</div>
    </div>
  {/if}

  <div class="adm-toolbar">
    <div class="adm-seg" role="tablist" aria-label="按状态筛选公告">
      <button
        type="button"
        role="tab"
        class="adm-seg-btn"
        class:is-active={filterBucket === 'all'}
        aria-selected={filterBucket === 'all'}
        onclick={() => (filterBucket = 'all')}
      >
        全部 ({bucketCounts.all})
      </button>
      <button
        type="button"
        role="tab"
        class="adm-seg-btn"
        class:is-active={filterBucket === 'live'}
        aria-selected={filterBucket === 'live'}
        onclick={() => (filterBucket = 'live')}
      >
        生效中 ({bucketCounts.live})
      </button>
      <button
        type="button"
        role="tab"
        class="adm-seg-btn"
        class:is-active={filterBucket === 'scheduled'}
        aria-selected={filterBucket === 'scheduled'}
        onclick={() => (filterBucket = 'scheduled')}
      >
        定时 ({bucketCounts.scheduled})
      </button>
      <button
        type="button"
        role="tab"
        class="adm-seg-btn"
        class:is-active={filterBucket === 'draft'}
        aria-selected={filterBucket === 'draft'}
        onclick={() => (filterBucket = 'draft')}
      >
        草稿 ({bucketCounts.draft})
      </button>
      <button
        type="button"
        role="tab"
        class="adm-seg-btn"
        class:is-active={filterBucket === 'ended'}
        aria-selected={filterBucket === 'ended'}
        onclick={() => (filterBucket = 'ended')}
      >
        已下线/过期 ({bucketCounts.ended})
      </button>
    </div>

    <div class="adm-input-wrap adm-toolbar-search">
      <span class="adm-input-lead" aria-hidden="true">
        <AdminIcon name="search" size={15} />
      </span>
      <input
        type="search"
        class="adm-input adm-input-has-lead"
        placeholder="按标题 / 正文 / 投放范围筛选…"
        bind:value={searchKeyword}
      />
    </div>
  </div>

  <div class="adm-section">
    {#if loading && items.length === 0}
      <p class="adm-empty">正在加载通知与公告…</p>
    {:else if filteredItems.length === 0}
      <p class="adm-empty">
        {items.length === 0 ? '暂无通知或公告，点击右上角「发布通知 / 公告」创建第一条。' : '没有符合条件的公告记录'}
      </p>
    {:else}
      <div class="adm-table-wrap">
        <table class="adm-table">
          <thead>
            <tr>
              <th>公告标题与形式</th>
              <th>投放范围</th>
              <th>状态与排期</th>
              <th>更新时间</th>
              <th class="is-end">操作</th>
            </tr>
          </thead>
          <tbody>
            {#each filteredItems as item (item.id)}
              {@const st = classifyAnnouncement(item, serverNow)}
              {@const busy = busyRowId === item.id}
              <tr class:is-row-muted={st.bucket === 'ended' || st.bucket === 'draft'}>
                <td class="adm-cell-stem">
                  <div class="adm-cell-main">
                    {#if item.pinned}
                      <span class="adm-pill is-primary" title="置顶公告">
                        <AdminIcon name="pin" size={11} />
                        <span>置顶</span>
                      </span>
                    {/if}
                    <span class={`adm-pill ${levelPillClass(item.level)}`}>
                      {ANNOUNCEMENT_LEVEL_LABELS[item.level]}
                    </span>
                    <span class="adm-pill">{KIND_LABELS[item.kind]}</span>
                    <span>{item.title}</span>
                  </div>
                  <div class="adm-cell-sub">
                    {formatAnnouncementExcerpt(item.content, 96)}
                  </div>
                </td>
                <td>
                  <div class="adm-cell-main">{formatScopeLabel(item.targetScope)}</div>
                  <div class="adm-cell-sub adm-mono">v{item.version}</div>
                </td>
                <td>
                  <span class={`adm-pill ${st.pillClass}`}>{st.label}</span>
                  {#if item.startsAt || item.expiresAt}
                    <div class="adm-cell-sub">
                      {#if item.startsAt}起 {formatDateTime(item.startsAt)}{/if}
                      {#if item.startsAt && item.expiresAt} · {/if}
                      {#if item.expiresAt}止 {formatDateTime(item.expiresAt)}{/if}
                    </div>
                  {:else}
                    <div class="adm-cell-sub">长期有效</div>
                  {/if}
                </td>
                <td>
                  <div class="adm-cell-sub">{formatDateTime(item.updatedAt)}</div>
                  <div class="adm-cell-sub adm-mono">{item.createdBy}</div>
                </td>
                <td class="is-end">
                  <div class="adm-row-actions">
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      disabled={busy}
                      onclick={() => openEditModal(item)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      disabled={busy}
                      title="版本号 +1 并上线，已关闭的用户将再次看到此通知"
                      onclick={() => void handleRepush(item)}
                    >
                      <AdminIcon name="send" size={12} />
                      <span>重推</span>
                    </button>
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      disabled={busy}
                      onclick={() => void togglePin(item)}
                    >
                      {item.pinned ? '取消置顶' : '置顶'}
                    </button>
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      disabled={busy}
                      onclick={() => void togglePublishStatus(item)}
                    >
                      {item.status === 'published' ? '下线' : '发布'}
                    </button>
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs adm-btn-danger"
                      disabled={busy}
                      onclick={() => (deleteTarget = item)}
                    >
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
</section>

<!-- 新建 / 编辑公告弹窗（左侧表单 + 右侧前台效果实时预览） -->
<dialog
  bind:this={editorDialogEl}
  class="eh-dialog adm-dialog-editor"
  closedby="any"
  aria-labelledby="annEditorHeading"
  onclose={() => {
    if (editorOpen) editorOpen = false;
  }}
  onkeydown={handleEditorKeydown}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <div>
        <h2 id="annEditorHeading" class="eh-modal-title">
          {editingId === null ? '发布通知 / 公告' : `编辑公告 #${editingId}`}
        </h2>
        <span class="adm-cell-sub">按 Ctrl / ⌘ + S 可快捷保存</span>
      </div>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeEditorModal}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <form
      class="adm-editor-split"
      onsubmit={(e) => {
        e.preventDefault();
        void saveFormInternal();
      }}
      novalidate
    >
      <div class="adm-editor-form">
        <label class="adm-field">
          <span class="adm-field-label">公告标题</span>
          <input
            type="text"
            class="adm-input"
            class:is-invalid={Boolean(formErrors.title)}
            placeholder="例如：软测《3.5 白盒测试》已新增交互控制流图"
            maxlength="120"
            required
            bind:value={formTitle}
            oninput={() => {
              if (formErrors.title) formErrors = { ...formErrors, title: '' };
            }}
          />
          {#if formErrors.title}
            <span class="adm-field-err">{formErrors.title}</span>
          {/if}
        </label>

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">展示形式</span>
            <select class="adm-select" bind:value={formKind}>
              <option value="banner">顶部横幅（轻量常驻，不打断刷题）</option>
              <option value="modal">重要弹窗（进入自动弹出一次，必达提醒）</option>
            </select>
          </label>

          <label class="adm-field">
            <span class="adm-field-label">重要级别</span>
            <select class="adm-select" bind:value={formLevel}>
              {#each LEVEL_OPTIONS as opt (opt.value)}
                <option value={opt.value}>{opt.label}</option>
              {/each}
            </select>
          </label>
        </div>

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">投放范围</span>
            <select class="adm-select" bind:value={formScope}>
              <option value="all">全站页面（首页 / 科目 / 刷题）</option>
              <option value="home">仅首页书架</option>
              {#each catalogData?.subjects ?? [] as subj (subj.id)}
                <option value={`subject:${subj.id}`}>定向科目 · {subj.name}</option>
              {/each}
            </select>
          </label>

          <label class="adm-field">
            <span class="adm-field-label">发布状态</span>
            <select class="adm-select" bind:value={formStatus}>
              <option value="published">立即发布（按排期生效）</option>
              <option value="draft">暂存草稿</option>
              <option value="archived">下线归档</option>
            </select>
          </label>
        </div>

        <label class="adm-field">
          <span class="adm-field-label">正文内容（支持 **加粗**、`行内代码` 与换行）</span>
          <textarea
            class="adm-textarea"
            rows="5"
            class:is-invalid={Boolean(formErrors.content)}
            placeholder="填写更新说明、勘误要点或考前提醒…"
            required
            bind:value={formContent}
            oninput={() => {
              if (formErrors.content) formErrors = { ...formErrors, content: '' };
            }}
          ></textarea>
          {#if formErrors.content}
            <span class="adm-field-err">{formErrors.content}</span>
          {/if}
        </label>

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">行动按钮文案（可选）</span>
            <input
              type="text"
              class="adm-input"
              placeholder="如：前往软测题库"
              maxlength="32"
              bind:value={formActionLabel}
              oninput={() => {
                if (formErrors.action) formErrors = { ...formErrors, action: '' };
              }}
            />
          </label>

          <label class="adm-field">
            <span class="adm-field-label">跳转链接（可选，如 /?subject=sqt）</span>
            <input
              type="text"
              class="adm-input adm-mono"
              placeholder="/?subject=sqt 或 https://..."
              maxlength="256"
              bind:value={formActionUrl}
              oninput={() => {
                if (formErrors.action) formErrors = { ...formErrors, action: '' };
              }}
            />
          </label>
        </div>
        {#if formErrors.action}
          <span class="adm-field-err">{formErrors.action}</span>
        {/if}

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">定时生效时间（留空则立即）</span>
            <input
              type="datetime-local"
              class="adm-input"
              bind:value={formStartsAtLocal}
              oninput={() => {
                if (formErrors.schedule) formErrors = { ...formErrors, schedule: '' };
              }}
            />
          </label>

          <label class="adm-field">
            <span class="adm-field-label">自动过期时间（留空则长期）</span>
            <input
              type="datetime-local"
              class="adm-input"
              bind:value={formExpiresAtLocal}
              oninput={() => {
                if (formErrors.schedule) formErrors = { ...formErrors, schedule: '' };
              }}
            />
          </label>
        </div>
        {#if formErrors.schedule}
          <span class="adm-field-err">{formErrors.schedule}</span>
        {/if}

        <div class="adm-ann-switches">
          <label class="adm-switch-row">
            <input type="checkbox" class="adm-switch" bind:checked={formPinned} />
            <span>置顶优先展示</span>
          </label>

          {#if formKind === 'banner'}
            <label class="adm-switch-row">
              <input type="checkbox" class="adm-switch" bind:checked={formDismissible} />
              <span>允许用户关闭横幅</span>
            </label>
          {/if}

          {#if editingId !== null}
            <label class="adm-switch-row">
              <input type="checkbox" class="adm-switch" bind:checked={formRepush} />
              <span>保存并重新推送给已读用户（版本号 +1）</span>
            </label>
          {/if}
        </div>

        <div class="eh-modal-foot">
          <button type="button" class="adm-btn" onclick={closeEditorModal}>取消</button>
          <button type="submit" class="adm-btn adm-btn-primary" disabled={saving}>
            {saving ? '保存中…' : editingId === null ? '发布 / 保存' : '保存修改'}
          </button>
        </div>
      </div>

      <!-- 右侧前台样式实时预览 -->
      <aside class="adm-editor-preview" aria-label="前台效果预览">
        <div class="adm-preview-head">
          <span>前台效果实时预览</span>
          <span class="adm-pill">{KIND_LABELS[formKind]} · {formatScopeLabel(formScope)}</span>
        </div>

        {#if formKind === 'banner'}
          <div class={`eh-ann-banner is-level-${formLevel} is-preview`}>
            <div class="eh-ann-banner-inner">
              <div class="eh-ann-banner-copy">
                <span class={`eh-ann-level-tag is-level-${formLevel}`}>
                  {ANNOUNCEMENT_LEVEL_LABELS[formLevel]}
                </span>
                <strong class="eh-ann-banner-title">
                  {formTitle.trim() || '（在此显示公告标题）'}
                </strong>
                {#if formContent.trim()}
                  <span class="eh-ann-banner-excerpt">
                    {formatAnnouncementExcerpt(formContent, 72)}
                  </span>
                {/if}
              </div>
              <div class="eh-ann-banner-actions">
                {#if formActionLabel.trim()}
                  <span class="btn btn-primary btn-sm">{formActionLabel.trim()}</span>
                {/if}
                {#if formDismissible}
                  <span class="btn btn-ghost btn-sm">关闭</span>
                {/if}
              </div>
            </div>
          </div>

          <div class="adm-preview-block">
            <div class="adm-preview-sub">展开详情内容</div>
            {#if formContent.trim()}
              <RichText text={formContent} />
            {:else}
              <p class="adm-muted">输入正文后在此实时预览排版…</p>
            {/if}
          </div>
        {:else}
          <div class="adm-ann-modal-preview">
            <div class="eh-ann-modal-meta">
              <span class={`eh-ann-level-tag is-level-${formLevel}`}>
                {ANNOUNCEMENT_LEVEL_LABELS[formLevel]}
              </span>
              {#if formPinned}
                <span class="adm-pill is-primary">置顶</span>
              {/if}
            </div>
            <h3 class="eh-ann-modal-title">{formTitle.trim() || '（在此显示弹窗标题）'}</h3>
            <div class="eh-ann-modal-body">
              {#if formContent.trim()}
                <RichText text={formContent} />
              {:else}
                <p class="adm-muted">输入正文后在此实时预览弹窗内容…</p>
              {/if}
            </div>
            <div class="eh-ann-modal-foot">
              {#if formActionLabel.trim()}
                <span class="btn btn-sm">{formActionLabel.trim()}</span>
              {/if}
              <span class="btn btn-primary btn-sm">我知道了</span>
            </div>
          </div>
        {/if}
      </aside>
    </form>
  </div>
</dialog>

<!-- 删除公告确认弹窗 -->
<dialog
  bind:this={deleteDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="delAnnHeading"
  onclose={() => {
    if (deleteTarget) deleteTarget = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="delAnnHeading" class="eh-modal-title">删除公告</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={() => {
          deleteTarget = null;
          if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
        }}
      >
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <p class="adm-dialog-lead">
      确定永久删除公告「<strong>{deleteTarget?.title ?? ''}</strong>」吗？删除后前台将立即不再展示该公告。
    </p>

    <div class="eh-modal-foot">
      <button
        type="button"
        class="adm-btn"
        onclick={() => {
          deleteTarget = null;
          if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
        }}
      >
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        disabled={deleting}
        onclick={() => void confirmDelete()}
      >
        {deleting ? '删除中…' : '确认删除'}
      </button>
    </div>
  </div>
</dialog>
