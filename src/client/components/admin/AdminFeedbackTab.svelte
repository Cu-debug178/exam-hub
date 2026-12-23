<script lang="ts">
  import {
    FEEDBACK_LIMITS, FEEDBACK_STATUSES, FEEDBACK_TYPES,
    type AdminFeedbackItem, type AdminFeedbackSummary, type FeedbackPage,
    type FeedbackStatus, type FeedbackType,
  } from '../../../shared/types';
  import { fetchAdminFeedback, fetchAdminFeedbackDetail, updateAdminFeedback } from '../../lib/admin-api';
  import { closeDialog, openDialog, showToast } from '../../lib/modern-ui';
  import FeedbackBody from '../FeedbackBody.svelte';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime, MODE_DISPLAY_LABELS } from './admin-utils';

  let type = $state<FeedbackType | ''>('');
  let status = $state<FeedbackStatus | ''>('');
  let page = $state(1);
  let refresh = $state(0);
  let list = $state<FeedbackPage<AdminFeedbackSummary> | null>(null);
  let listError = $state('');
  let loading = $derived(!list && !listError);

  let dialog: HTMLDialogElement;
  let selectedId = $state<number | null>(null);
  let detail = $state<AdminFeedbackItem | null>(null);
  let nextStatus = $state<FeedbackStatus>('pending');
  let reply = $state('');
  let detailError = $state('');
  let saving = $state(false);
  let changed = $derived(detail && (nextStatus !== detail.status || reply.trim() !== detail.reply));

  $effect(() => {
    void refresh;
    const controller = new AbortController();
    const { signal } = controller;
    list = null;
    listError = '';
    // 快速切换筛选时，上一页可能比新结果更晚返回。
    void fetchAdminFeedback(type, status, page, signal).then((data) => {
      if (signal.aborted) return;
      // 更新状态后，当前筛选的最后一页可能正好变空。
      if (page > 1 && !data.items.length) page--;
      else list = data;
    }).catch((err) => {
      if (!signal.aborted) listError = err instanceof Error ? err.message : '加载反馈失败';
    });
    return () => controller.abort();
  });

  $effect(() => {
    if (selectedId === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    detail = null;
    detailError = '';
    openDialog(dialog);
    void fetchAdminFeedbackDetail(selectedId, signal).then(({ item }) => {
      if (signal.aborted) return;
      detail = item;
      nextStatus = item.status;
      reply = item.reply;
    }).catch((err) => {
      if (!signal.aborted) detailError = err instanceof Error ? err.message : '加载反馈详情失败';
    });
    return () => controller.abort();
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!detail || !changed || saving) return;
    saving = true;
    detailError = '';
    try {
      // 只写改过的字段，单独改状态时保留其他管理员刚保存的回复。
      await updateAdminFeedback(detail.id, {
        status: nextStatus === detail.status ? undefined : nextStatus,
        reply: reply.trim() === detail.reply ? undefined : reply.trim(),
      });
      await closeDialog(dialog);
      refresh++;
      showToast('反馈已保存');
    } catch (err) {
      detailError = err instanceof Error ? err.message : '保存失败，请重试';
    } finally {
      saving = false;
    }
  }
</script>

<section class="adm-page" aria-labelledby="admFeedbackTitle">
  <header class="adm-page-head">
    <h1 id="admFeedbackTitle" class="adm-page-title">反馈</h1>
    <div class="adm-toolbar">
      <select class="adm-select w-auto" aria-label="筛选反馈类型" bind:value={type} onchange={() => (page = 1)}>
        <option value="">全部类型</option>
        {#each Object.entries(FEEDBACK_TYPES) as [key, label]}
          <option value={key}>{label}</option>
        {/each}
      </select>
      <select class="adm-select w-auto" aria-label="筛选反馈状态" bind:value={status} onchange={() => (page = 1)}>
        <option value="">全部状态</option>
        {#each Object.entries(FEEDBACK_STATUSES) as [key, label]}
          <option value={key}>{label}</option>
        {/each}
      </select>
      <button type="button" class="adm-btn" disabled={loading} onclick={() => refresh++}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />刷新
      </button>
    </div>
  </header>

  {#if listError}
    <p class="adm-banner is-error" role="alert">{listError}</p>
  {:else if !list}
    <p class="adm-empty" role="status">加载中…</p>
  {:else if !list.items.length}
    <p class="adm-empty">暂无符合条件的反馈</p>
  {:else}
    <div class="adm-table-wrap">
      <table class="adm-table">
        <thead>
          <tr><th>反馈内容</th><th>状态</th><th class="is-end">操作</th></tr>
        </thead>
        <tbody>
          {#each list.items as item (item.id)}
            <tr>
              <td class="wrap-anywhere">
                <div class="font-semibold">{item.title}</div>
                <div class="adm-cell-sub">
                  #{item.id} · {FEEDBACK_TYPES[item.type]} · {item.nickname} · {formatDateTime(item.createdAt)}
                  {#if item.similarCount > 1} · 同类共 {item.similarCount} 条{/if}
                </div>
              </td>
              <td>
                <span class="adm-pill" class:is-primary={item.status === 'reviewing'}
                  class:is-ok={item.status === 'done' || item.status === 'accepted'}
                  class:is-amber={item.status === 'pending'}>{FEEDBACK_STATUSES[item.status]}</span>
              </td>
              <td class="is-end">
                <button type="button" class="adm-btn adm-btn-xs" onclick={() => (selectedId = item.id)}>
                  详情<span class="visually-hidden"> #{item.id}</span>
                </button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if page > 1 || list.hasMore}
      <div class="adm-pager-foot">
        <button type="button" class="adm-btn adm-btn-sm" disabled={page === 1} onclick={() => page--}>上一页</button>
        <span class="adm-pager-info">第 {page} 页</span>
        <button type="button" class="adm-btn adm-btn-sm" disabled={!list.hasMore} onclick={() => page++}>下一页</button>
      </div>
    {/if}
  {/if}
</section>

<dialog bind:this={dialog} class="eh-dialog eh-dialog-wide adm-dialog" closedby={saving ? 'none' : 'any'}
  aria-labelledby="admFeedbackDetailTitle" onclose={() => (selectedId = null)}>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 class="eh-modal-title" id="admFeedbackDetailTitle">反馈详情 #{selectedId}</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" disabled={saving} onclick={() => closeDialog(dialog)}>
        <AdminIcon name="x" />
      </button>
    </div>
    {#if detail}
      {@const context = detail.context}
      <div class="space-y-2 text-sm wrap-anywhere">
        <h3 class="font-semibold">{detail.title}</h3>
        <p class="adm-muted">
          {FEEDBACK_TYPES[detail.type]} · {detail.nickname}（#{detail.userId}）· {formatDateTime(detail.createdAt)} 提交
          {#if detail.updatedAt > detail.createdAt} · {formatDateTime(detail.updatedAt)} 更新{/if}
          {#if detail.aiType} · AI 分类 {FEEDBACK_TYPES[detail.aiType]}{/if}
        </p>
        <FeedbackBody item={detail} />
        <p class="adm-muted">
          页面 {context.page}
          {#if context.mode} · {MODE_DISPLAY_LABELS[context.mode]}{/if}
          {#if context.subjectId} · 科目 {context.subjectId}{/if}
          {#if context.bankId} · 题库 {context.bankId}{/if}
          {#if context.questionId} · 题号 {context.questionId}{/if}
        </p>
        {#if context.ua}<p class="adm-cell-sub">{context.ua}</p>{/if}
      </div>
      <form class="adm-section mt-5" onsubmit={save}>
        <label class="adm-field">
          <span class="adm-field-label">处理状态</span>
          <select class="adm-select" disabled={saving} bind:value={nextStatus}>
            {#each Object.entries(FEEDBACK_STATUSES) as [key, label]}
              <option value={key}>{label}</option>
            {/each}
          </select>
        </label>
        <label class="adm-field">
          <span class="adm-field-label">管理员回复</span>
          <textarea class="adm-textarea" rows="4" maxlength={FEEDBACK_LIMITS.reply}
            placeholder="选填，保存后用户可见" disabled={saving} bind:value={reply}></textarea>
        </label>
        <div class="adm-section-head">
          <span class="adm-muted">{reply.length} / {FEEDBACK_LIMITS.reply}</span>
          <button type="submit" class="adm-btn adm-btn-primary" disabled={saving || !changed}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    {:else if !detailError}
      <p class="adm-empty" role="status">正在加载详情…</p>
    {/if}
    {#if detailError}
      <p class="adm-field-err wrap-anywhere" role="alert">{detailError}</p>
    {/if}
  </div>
</dialog>
