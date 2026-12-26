<script lang="ts">
  import { closeDialog, openDialog } from '../../lib/modern-ui';

  let dialog: HTMLDialogElement;
  let target = $state('题库');
  let savedCount = $state(0);

  // 题目 ID 重复等业务错误也用 409，只有版本冲突才提供放弃草稿的操作。
  export function show(error: unknown, alreadySaved = 0): boolean {
    if (!(error instanceof Error) || !('status' in error) || error.status !== 409 || !('code' in error) ||
        (error.code !== 'bank_version_conflict' && error.code !== 'config_version_conflict')) return false;
    target = error.code === 'config_version_conflict' ? '配置' : '题库';
    savedCount = alreadySaved;
    openDialog(dialog);
    return true;
  }
</script>

<dialog bind:this={dialog} class="eh-dialog" aria-label="版本冲突">
  <div class="eh-dialog-inner">
    <h2 class="eh-modal-title">{target}版本冲突</h2>
    <p>
      {#if savedCount}其他题库已保存 {savedCount} 题。{/if}
      当前{target}已更新，本次修改未保存。草稿仍在本页，重新加载会丢弃未保存的修改。
    </p>
    <div class="eh-modal-foot">
      <button type="button" class="btn btn-primary" onclick={() => void closeDialog(dialog)}>保留草稿</button>
      <button type="button" class="btn btn-ghost" onclick={() => window.location.reload()}>放弃并重新加载</button>
    </div>
  </div>
</dialog>
