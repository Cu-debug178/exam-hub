<script lang="ts">
  import { onMount } from 'svelte';
  import { DISPLAY_NAME_MAX_LENGTH, parseDisplayName } from '../../shared/nickname';
  import type { DisplayNameStatus } from '../../shared/types';
  import { showToast } from '../lib/modern-ui';
  import { syncStore } from '../stores/sync.svelte';

  let status = $state<DisplayNameStatus | null>(null);
  let draft = $state('');
  let saving = $state(false);
  let error = $state('');
  const controller = new AbortController();

  // 代次守卫：零点定时刷新/重试的慢响应不得覆盖改名后的新状态（剩余次数回滚会误导再改）。
  let statusSeq = 0;
  async function loadStatus() {
    const seq = ++statusSeq;
    error = '';
    const next = await syncStore.getDisplayNameStatus(controller.signal);
    if (seq !== statusSeq || controller.signal.aborted) return;
    status = next;
    if (!status) error = '暂时无法查询次数';
  }

  onMount(() => {
    void loadStatus();
    return () => controller.abort();
  });

  $effect(() => {
    // 用服务端返回的间隔刷新，设置页开着跨过上海零点也能再改名。
    if (status?.remaining !== 0) return;
    // 下限钳制：异常的非正 resetInMs 不得变成零延迟忙循环重试。
    const timer = setTimeout(loadStatus, Math.max(1000, status.resetInMs));
    return () => clearTimeout(timer);
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!status?.remaining || saving) return;
    const parsed = parseDisplayName(draft);
    if (!parsed.ok || parsed.value === status.displayName) {
      error = parsed.ok ? '新昵称与当前昵称相同' : parsed.error;
      return;
    }
    saving = true;
    error = '';
    statusSeq++; // 失效在途 loadStatus，改名结果为准
    const result = await syncStore.renameDisplayName(parsed.value);
    saving = false;
    if (result.status) status = result.status;
    if (!result.ok) {
      error = result.error;
      return;
    }
    draft = '';
    showToast('昵称已更新');
  }
</script>

<form class="settings-row settings-row-wrap" onsubmit={submit}>
  <div>
    <span class="settings-label">修改名字</span>
    <div class="settings-account-sub" aria-live="polite">
      {#if status}今日剩余 {status.remaining} 次{:else if !error}查询中…{/if}
    </div>
  </div>
  {#if status?.remaining}
    <div class="flex min-w-0 flex-[1_1_14rem] items-center gap-2">
      <input
        bind:value={draft}
        oninput={() => error = ''}
        class="eh-input min-w-0"
        type="text"
        autocomplete="nickname"
        aria-label="新昵称"
        placeholder="新昵称"
        maxlength={DISPLAY_NAME_MAX_LENGTH}
        disabled={saving}
      />
      <button class="btn btn-primary btn-input" type="submit" disabled={saving || !draft.trim()}>
        {saving ? '保存中…' : '保存'}
      </button>
    </div>
  {:else if !status && error}
    <button class="btn btn-sm" type="button" onclick={loadStatus}>重试</button>
  {:else if status && !error}
    <span class="settings-account-sub">明天再来</span>
  {/if}
  {#if error}
    <p class="w-full text-xs text-[var(--red)]" role="alert">{error}</p>
  {/if}
</form>
