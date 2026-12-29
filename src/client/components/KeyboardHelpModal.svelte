<script lang="ts">
  import { getModKeyLabel } from '../lib/export/discoverability';
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';
  import { formatOptionShortcutRange, formatShortcutKey } from '../lib/shortcuts';
  import { isWindowsApp } from '../lib/platform-adapter';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    open: boolean;
    onClose: () => void;
    onCustomize?: () => void;
  }

  let { open, onClose, onCustomize }: Props = $props();
  let dialogEl = $state<HTMLDialogElement | null>(null);
  let closeBtnEl = $state<HTMLButtonElement | null>(null);

  const modKey = getModKeyLabel();
  let s = $derived(syncStore.shortcuts);

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => closeBtnEl?.focus());
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  function handleCustomize() {
    requestClose();
    if (onCustomize) {
      queueMicrotask(() => onCustomize());
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog"
  closedby="any"
  aria-labelledby="kbdModalHeading"
  onclose={() => open && onClose()}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="kbdModalHeading" class="eh-modal-title">桌面快捷键</h2>
      <div class="flex items-center gap-2">
        {#if onCustomize}
          <button type="button" class="btn btn-sm" onclick={handleCustomize}>自定义</button>
        {/if}
        <button
          bind:this={closeBtnEl}
          type="button"
          class="eh-icon-close"
          aria-label="关闭"
          onclick={requestClose}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              d="M6 6l12 12M18 6L6 18"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            />
          </svg>
        </button>
      </div>
    </div>

    <div class="kbd-list">
      <div>
        <span>选择选项（前 4 项 / 顺延）</span>
        <span>
          <kbd>{formatOptionShortcutRange(s, 4)}</kbd>
          / <kbd>{formatShortcutKey(s.opt5)}</kbd> <kbd>{formatShortcutKey(s.opt6)}</kbd>
          / <kbd>1–4</kbd>
        </span>
      </div>
      <div>
        <span>提交 / 校验填空 / 下一题</span>
        <span><kbd>{formatShortcutKey(s.submitOrNext)}</kbd></span>
      </div>
      <div>
        <span>上一题 / 下一题</span>
        <span><kbd>{formatShortcutKey(s.prev)}</kbd> / <kbd>{formatShortcutKey(s.next)}</kbd></span>
      </div>
      <div>
        <span>查看 / 隐藏答案</span>
        <span><kbd>{formatShortcutKey(s.toggleAnswer)}</kbd></span>
      </div>
      <div>
        <span>加入错题 / 标为掌握</span>
        <span><kbd>{formatShortcutKey(s.toggleMistake)}</kbd> / <kbd>{formatShortcutKey(s.toggleMastered)}</kbd></span>
      </div>
      <div>
        <span>主观题自评：答对 / 没记住</span>
        <span><kbd>{formatShortcutKey(s.selfCorrect)}</kbd> / <kbd>{formatShortcutKey(s.selfWrong)}</kbd></span>
      </div>
      <div>
        <span>全文搜索</span>
        <span><kbd>{formatShortcutKey(s.search)}</kbd></span>
      </div>
      {#if isWindowsApp()}
        <div>
          <span>学习页专注模式</span>
          <span>{#if !Object.values(s).includes('F8')}<kbd>F8</kbd> 切换 · {/if}<kbd>Esc</kbd> 退出</span>
        </div>
      {/if}
      <div>
        <span>命令面板（搜索 / 导出）</span>
        <span><kbd>{modKey}</kbd> + <kbd>K</kbd></span>
      </div>
      <div>
        <span>导出试题 / 错题 / 模拟卷</span>
        <span><kbd>Shift</kbd> + <kbd>E</kbd></span>
      </div>
      <div>
        <span>快速导出 PDF / 打印</span>
        <span><kbd>{modKey}</kbd> + <kbd>P</kbd></span>
      </div>
      <div>
        <span>打开 / 关闭此帮助</span>
        <span><kbd>{formatShortcutKey(s.help)}</kbd></span>
      </div>
    </div>
  </div>
</dialog>
