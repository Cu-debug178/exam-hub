<script lang="ts" module>
  export const GUIDE_DISMISSED_STORAGE_KEY = 'exam_hub_v2_guide_dismissed';

  export function shouldAutoShowGuide(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(GUIDE_DISMISSED_STORAGE_KEY) !== '1';
    } catch {
      return false;
    }
  }
</script>

<script lang="ts">
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let confirmBtnEl = $state<HTMLButtonElement | null>(null);
  // Default checked so first-time visitors are not prompted repeatedly after closing.
  let dontShowAgain = $state(true);

  $effect(() => {
    if (open) {
      dontShowAgain = true;
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => confirmBtnEl?.focus());
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  function persistPreference() {
    if (typeof window === 'undefined') return;
    try {
      if (dontShowAgain) {
        window.localStorage.setItem(GUIDE_DISMISSED_STORAGE_KEY, '1');
      } else {
        window.localStorage.removeItem(GUIDE_DISMISSED_STORAGE_KEY);
      }
    } catch {
      // Ignore private-mode storage errors.
    }
  }

  function handleDialogClose() {
    persistPreference();
    if (open) onClose();
  }

  function requestClose() {
    persistPreference();
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-guide-dialog"
  closedby="any"
  aria-labelledby="guideHeading"
  onclose={handleDialogClose}
>
  <div class="eh-guide-body">
    <div class="eh-guide-head">
      <h1 id="guideHeading">使用引导</h1>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={requestClose}>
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

    <ul class="eh-guide-list">
      <li>
        <strong>刷题 · 背题 · 错题</strong>
        <span>刷题即时反馈，背题直出答案并支持单题/全局眼睛显隐，错题集中复习。</span>
      </li>
      <li>
        <strong>题型筛选</strong>
        <span>点击题型按钮循环切换：默认全部 → 高亮仅看 → 删除线排除。</span>
      </li>
      <li>
        <strong>自动掌握与错题</strong>
        <span>连对达到设置次数自动标记掌握，答错或看答案未作答自动记入错题，随时可手动调整。</span>
      </li>
      <li>
        <strong>本组答题卡</strong>
        <span>本组作答记录自动暂存，点击题号可随时回看，整组完成或「再来一组」后清空。</span>
      </li>
      <li>
        <strong>快捷操作</strong>
        <span><code>A–D</code> / <code>1–4</code> 选答案，<code>Enter</code> 提交或下一题，<code>←</code> <code>→</code> 切题，<code>R</code> 看答案，<code>/</code> 搜索，<code>?</code> 查看全部快捷键。</span>
      </li>
    </ul>

    <div class="eh-guide-foot">
      <label class="eh-guide-check" for="ehGuideDontShow">
        <input id="ehGuideDontShow" type="checkbox" bind:checked={dontShowAgain} />
        <span>不再提示</span>
      </label>
      <button
        bind:this={confirmBtnEl}
        type="button"
        class="btn btn-primary"
        onclick={requestClose}
      >
        开始使用
      </button>
    </div>
  </div>
</dialog>
