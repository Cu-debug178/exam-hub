<script lang="ts">
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();
  let dialogEl = $state<HTMLDialogElement | null>(null);
  let closeBtnEl = $state<HTMLButtonElement | null>(null);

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
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog"
  closedby="any"
  aria-labelledby="kbdModalHeading"
  onclose={() => open && onClose()}
>
  <div class="eh-dialog-inner">
    <div class="flex items-center justify-between gap-2">
      <h1 id="kbdModalHeading" style="margin: 0; font-size: 1rem; font-weight: 750;">桌面快捷键</h1>
      <button bind:this={closeBtnEl} type="button" class="btn btn-sm" onclick={requestClose}>关闭</button>
    </div>

    <div class="kbd-list">
      <div><span>选择选项 (A~D / 判断)</span><span><kbd>A</kbd>-<kbd>D</kbd> / <kbd>1</kbd>-<kbd>4</kbd></span></div>
      <div><span>提交 / 校验填空 / 下一题</span><span><kbd>Enter</kbd></span></div>
      <div><span>下一题 / 上一题</span><span><kbd>J</kbd> <kbd>→</kbd> / <kbd>K</kbd> <kbd>←</kbd></span></div>
      <div><span>查看 / 隐藏答案</span><span><kbd>R</kbd></span></div>
      <div><span>简答判对 / 记错题</span><span><kbd>C</kbd> / <kbd>X</kbd></span></div>
      <div><span>标为掌握 / 加入错题</span><span><kbd>M</kbd> / <kbd>E</kbd></span></div>
      <div><span>全文搜索</span><span><kbd>/</kbd></span></div>
      <div><span>打开 / 关闭此帮助</span><span><kbd>?</kbd></span></div>
    </div>
  </div>
</dialog>
