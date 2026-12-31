<script lang="ts">
  import { GUIDE_DISMISSED_STORAGE_KEY } from '../lib/guide-preference';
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
      <h2 id="guideHeading">使用引导</h2>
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
        <span>背题可左右切题，点知识卡翻面，✓ 记住，× 记入错题。模拟卷支持 100 分估分。</span>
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
          <code>{optRangeText}</code>（兼容 <code>1–6</code>）选答案，<code>{formatShortcutKey(shortcuts.submitOrNext)}</code> 提交/下一题，<code>{formatShortcutKey(shortcuts.prev)}</code> <code>{formatShortcutKey(shortcuts.next)}</code> 切题，<code>{formatShortcutKey(shortcuts.toggleAnswer)}</code> 翻面 / 看答案，<code>{formatShortcutKey(shortcuts.toggleMistake)}</code> 错题，<code>{formatShortcutKey(shortcuts.toggleMastered)}</code> 掌握，<code>{formatShortcutKey(shortcuts.search)}</code> 搜索。首次按错题/掌握键只会提示、不会落账，再按一次才执行。
        </span>
      </li>
      <li>
        <strong>书架「+」本地导入与共享题库文件夹</strong>
        <span>各级书架末尾虚框「+」可导入本地 JSON、复制规范提示词或调用站内 AI 自动整理；默认仅保存在本机浏览器，勾选共享经审核后进入「共享题库」文件夹。</span>
      </li>
      <li>
        <strong>Shift + 鼠标左键 全站分级编辑与纠错</strong>
        <span>按住 <code>Shift</code> + 左键点击题干、选项、答案或解析即可提交纠错（经敏感词筛选与站内 AI 核验上线）；超级管理员可直接在后台「共创与策略」调整审核与权限策略。</span>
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
