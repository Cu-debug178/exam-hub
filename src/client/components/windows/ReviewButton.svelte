<script lang="ts">
  import { openStudyWindow } from '../../lib/platform-adapter';
  import { showToast } from '../../lib/modern-ui';

  let busy = $state(false);
  async function open(event: MouseEvent) {
    const parent = (event.currentTarget as HTMLElement).closest('details');
    if (parent) {
      parent.open = false;
      parent.querySelector('summary')?.focus();
    }
    if (busy) return;
    busy = true;
    try {
      await openStudyWindow();
    } catch {
      showToast('无法打开复习窗口，请稍后重试');
    } finally {
      busy = false;
    }
  }
</script>

<button class="btn btn-sm review-window" type="button" onclick={open} aria-busy={busy}
  aria-label="打开只读复习窗口" title="打开或切回只读复习窗口（随包题库）">
  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
    <rect x="2" y="6" width="12" height="11" rx="2" />
    <path d="M6 6V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2" />
  </svg>
  <span>复习窗口</span>
</button>

<style>
  .review-window { flex: none; min-block-size: 34px; }
  @media (pointer: coarse) { .review-window { min-block-size: 44px; } }
  @media (max-width: 760px) {
    .review-window span { display: none; }
    .review-window { padding-inline: 8px; }
  }
  @media (max-width: 430px) {
    :global(.nav-actions) > .review-window { display: none; }
    :global(.nav-more-menu) .review-window span { display: inline; }
  }
</style>
