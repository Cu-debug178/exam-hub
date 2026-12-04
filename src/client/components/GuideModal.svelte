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
  import { formatOptionShortcutRange, formatShortcutKey } from '../lib/shortcuts';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let confirmBtnEl = $state<HTMLButtonElement | null>(null);
  // Default checked so first-time visitors are not prompted repeatedly after closing.
  let dontShowAgain = $state(true);

  let shortcuts = $derived(syncStore.shortcuts);
  let optRangeText = $derived(formatOptionShortcutRange(shortcuts, 4));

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
        <strong>刷题 · 背题 · 错题 · 期末模拟卷</strong>
        <span>刷题即时反馈，背题直出答案支持单题/全局显隐，模拟卷按期末蓝图随机抽题并支持 100 分估分。</span>
      </li>
      <li>
        <strong>顶部「筛选」与「答题卡」</strong>
        <span>按需展开题型三态（默认 / 仅看 / 排除）、期末考点、章节专题与每组题量；点击答题卡题号随时回看。</span>
      </li>
      <li>
        <strong>自动掌握与移出错题</strong>
        <span>连对达到设置次数自动标记掌握并移出错题集，答错或看答案未作答自动记入错题，可在设置中调整。</span>
      </li>
      <li>
        <strong>主键行快捷操作（可在设置中自定义）</strong>
        <span>
          <code>{optRangeText}</code>（兼容 <code>1–4</code>）选答案，<code>{formatShortcutKey(shortcuts.submitOrNext)}</code> 提交/下一题，<code>{formatShortcutKey(shortcuts.prev)}</code> <code>{formatShortcutKey(shortcuts.next)}</code> 切题，<code>{formatShortcutKey(shortcuts.toggleAnswer)}</code> 看答案，<code>{formatShortcutKey(shortcuts.toggleMistake)}</code> 错题，<code>{formatShortcutKey(shortcuts.toggleMastered)}</code> 掌握，<code>{formatShortcutKey(shortcuts.search)}</code> 搜索。
        </span>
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
