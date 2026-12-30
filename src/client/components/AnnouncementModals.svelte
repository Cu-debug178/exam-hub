<script lang="ts">
  import type { AnnouncementRecord } from '../../shared/types';
  import { ANNOUNCEMENT_LEVEL_LABELS, isAnnouncementSeen, type SeenAnnouncementMap } from '../lib/announcements';
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';
  import RichText from './RichText.svelte';

  interface Props {
    /** Highest-priority unseen modal notice to present automatically (null when none or suppressed). */
    activeModal: AnnouncementRecord | null;
    /** Whether the Notice Center dialog (all active notices) is open. */
    centerOpen: boolean;
    /** Optional specific announcement ID to highlight at top inside Notice Center. */
    focusAnnouncementId?: number | null;
    /** All active published announcements for the Notice Center list. */
    allAnnouncements: AnnouncementRecord[];
    seenMap: SeenAnnouncementMap;
    onAcknowledge: (item: AnnouncementRecord) => void;
    onAcknowledgeAll: () => void;
    onCloseCenter: () => void;
    onTriggerAction: (item: AnnouncementRecord) => void;
  }

  let {
    activeModal,
    centerOpen,
    focusAnnouncementId = null,
    allAnnouncements,
    seenMap,
    onAcknowledge,
    onAcknowledgeAll,
    onCloseCenter,
    onTriggerAction,
  }: Props = $props();

  let modalDialogEl = $state<HTMLDialogElement | null>(null);
  let centerDialogEl = $state<HTMLDialogElement | null>(null);
  // Keep a snapshot while the modal is closing so content doesn't vanish mid-exit transition.
  let displayedModal = $state<AnnouncementRecord | null>(null);

  $effect(() => {
    if (activeModal) {
      displayedModal = activeModal;
    }
  });

  $effect(() => {
    const dlg = modalDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (activeModal && !dlg.open) {
      openDialog(dlg);
    } else if (!activeModal && dlg.open) {
      void closeDialog(dlg);
    }
  });

  $effect(() => {
    const dlg = centerDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (centerOpen && !dlg.open) {
      openDialog(dlg);
    } else if (!centerOpen && dlg.open) {
      void closeDialog(dlg);
    }
  });

  let orderedCenterItems = $derived.by(() => {
    if (!focusAnnouncementId) return allAnnouncements;
    const hit = allAnnouncements.find((a) => a.id === focusAnnouncementId);
    if (!hit) return allAnnouncements;
    return [hit, ...allAnnouncements.filter((a) => a.id !== focusAnnouncementId)];
  });

  let hasUnreadInCenter = $derived(
    allAnnouncements.some((item) => !isAnnouncementSeen(item, seenMap))
  );

  function formatNoticeTime(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function acknowledgeActiveModal() {
    if (activeModal) {
      onAcknowledge(activeModal);
    }
  }
</script>

<!-- 重要弹窗通知：进入站点自动展示一次，点击「我知道了」记录已读版本 -->
<dialog
  bind:this={modalDialogEl}
  class="eh-dialog eh-ann-dialog"
  data-admin-allow-shift-edit="true"
  closedby="any"
  aria-labelledby="ehAnnModalTitle"
  onclose={() => {
    if (activeModal) onAcknowledge(activeModal);
  }}
>
  {#if displayedModal}
    {@const item = displayedModal}
    <div class="eh-dialog-inner">
      <div class="eh-modal-head">
        <div class="eh-ann-modal-meta">
          <span class={`eh-ann-level-tag is-level-${item.level}`}>
            {ANNOUNCEMENT_LEVEL_LABELS[item.level]}
          </span>
          {#if item.pinned}
            <span class="eh-ann-pin-chip">置顶</span>
          {/if}
          <span class="eh-ann-time">{formatNoticeTime(item.updatedAt)}</span>
        </div>
        <button
          type="button"
          class="eh-icon-close"
          aria-label="关闭通知"
          onclick={acknowledgeActiveModal}
        >
          ×
        </button>
      </div>

      <div data-admin-edit="announcement" data-admin-ann-id={item.id}>
        <h2 id="ehAnnModalTitle" class="eh-ann-modal-title">{item.title}</h2>

        <div class="eh-ann-modal-body">
          <RichText text={item.content} />
        </div>
      </div>

      <div class="eh-modal-foot">
        {#if item.actionLabel && item.actionUrl}
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => {
              onAcknowledge(item);
              onTriggerAction(item);
            }}
          >
            {item.actionLabel}
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-primary btn-sm"
          onclick={acknowledgeActiveModal}
        >
          我知道了
        </button>
      </div>
    </div>
  {/if}
</dialog>

<!-- 公告中心：随时回看当前全部生效的通知与公告 -->
<dialog
  bind:this={centerDialogEl}
  class="eh-dialog eh-ann-center-dialog"
  data-admin-allow-shift-edit="true"
  closedby="any"
  aria-labelledby="ehAnnCenterTitle"
  onclose={() => {
    if (centerOpen) onCloseCenter();
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <div class="eh-ann-center-head">
        <h2 id="ehAnnCenterTitle" class="eh-modal-title">站点通知与公告</h2>
        {#if hasUnreadInCenter}
          <button
            type="button"
            class="eh-ann-readall-btn"
            onclick={onAcknowledgeAll}
          >
            全部标为已读
          </button>
        {/if}
      </div>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={onCloseCenter}>
        ×
      </button>
    </div>

    {#if orderedCenterItems.length === 0}
      <div class="empty-state empty-state--compact">
        <div class="empty-state-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
        </div>
        <p class="empty-state-title">当前暂无公告</p>
        <p class="empty-state-hint">有题库更新或重要提醒时会显示在这里。</p>
      </div>
    {:else}
      <div class="eh-ann-list">
        {#each orderedCenterItems as item (item.id)}
          {@const unread = !isAnnouncementSeen(item, seenMap)}
          <article
            class="eh-ann-item"
            class:is-focused={focusAnnouncementId === item.id}
            class:is-unread={unread}
            data-admin-edit="announcement"
            data-admin-ann-id={item.id}
          >
            <div class="eh-ann-item-head">
              <div class="eh-ann-modal-meta">
                {#if unread}
                  <span class="eh-ann-unread-dot" aria-label="未读"></span>
                {/if}
                <span class={`eh-ann-level-tag is-level-${item.level}`}>
                  {ANNOUNCEMENT_LEVEL_LABELS[item.level]}
                </span>
                {#if item.pinned}
                  <span class="eh-ann-pin-chip">置顶</span>
                {/if}
                <span class="eh-ann-time">{formatNoticeTime(item.updatedAt)}</span>
              </div>
              {#if unread}
                <button
                  type="button"
                  class="eh-ann-mark-btn"
                  onclick={() => onAcknowledge(item)}
                >
                  标为已读
                </button>
              {/if}
            </div>

            <h3 class="eh-ann-item-title">{item.title}</h3>
            <div class="eh-ann-item-body">
              <RichText text={item.content} />
            </div>

            {#if item.actionLabel && item.actionUrl}
              <div class="eh-ann-item-foot">
                <button
                  type="button"
                  class="btn btn-sm"
                  onclick={() => {
                    onAcknowledge(item);
                    onCloseCenter();
                    onTriggerAction(item);
                  }}
                >
                  {item.actionLabel}
                </button>
              </div>
            {/if}
          </article>
        {/each}
      </div>
    {/if}
  </div>
</dialog>
