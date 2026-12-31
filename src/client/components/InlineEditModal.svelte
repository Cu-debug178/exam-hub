<script lang="ts">
  import type { InlineEditRequest } from '../lib/inline-edit.svelte';
  import { closeDialog, openDialog, showToast, wireDialog } from '../lib/modern-ui';
  import { requestJson } from '../lib/request-json';
  import { siteCopyStore } from '../lib/site-copy.svelte';

  interface Props {
    request: InlineEditRequest | null;
    onClose: () => void;
    onApplied: (req: InlineEditRequest, nextValue: string) => void;
  }

  let { request, onClose, onApplied }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let draft = $state('');
  let reason = $state('');
  let saving = $state(false);
  let error = $state('');

  const LEVEL_BADGES: Record<string, string> = {
    L1: 'L1 题目内容',
    L2: 'L2 目录与元信息',
    L3: 'L3 界面固定文案',
  };

  $effect(() => {
    if (request) {
      draft = request.currentValue;
      reason = '';
      error = '';
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (request && !dlg.open) openDialog(dlg);
    else if (!request && dlg.open) void closeDialog(dlg);
  });

  function parseValueForSubmit(req: InlineEditRequest, raw: string): unknown {
    if (req.field === 'points' || req.field === 'tags') {
      return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    }
    if (req.field === 'correctAnswer') {
      const trimmed = raw.trim();
      if (trimmed.startsWith('[')) {
        return JSON.parse(trimmed) as unknown;
      }
      return trimmed;
    }
    return raw;
  }

  async function handleSubmit(revertToDefault = false) {
    if (!request || saving) return;
    error = '';
    let value: unknown = draft;
    if (!revertToDefault) {
      try {
        value = parseValueForSubmit(request, draft);
      } catch {
        error = 'JSON 数组格式不正确';
        return;
      }
    }
    saving = true;
    try {
      const res = await requestJson<{
        ok: boolean;
        status: 'applied' | 'pending' | 'rejected';
        reason: string;
      }>('/api/edits', {
        method: 'POST',
        body: JSON.stringify({
          level: request.level,
          targetType: request.targetType,
          targetKey: request.targetKey,
          field: request.field,
          value,
          defaultText: request.defaultText,
          revertToDefault,
          reason: reason.trim() || undefined,
        }),
      });
      if (res.status === 'applied') {
        if (request.targetType === 'site_copy') {
          if (revertToDefault) siteCopyStore.removeOverride(request.targetKey);
          else siteCopyStore.setOverride(request.targetKey, draft.trim());
        }
        showToast(revertToDefault ? '已恢复默认文案' : '修改已生效');
        onApplied(request, revertToDefault ? request.defaultText : draft.trim());
        onClose();
      } else if (res.status === 'pending') {
        showToast(`已提交待复核：${res.reason}`, 3800);
        onClose();
      } else {
        error = res.reason || '未通过审核，请调整后再试';
      }
    } catch (err) {
      error = err instanceof Error ? err.message : '提交失败，请稍后重试';
    } finally {
      saving = false;
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog ie-dialog"
  closedby="any"
  aria-labelledby="ie-title"
  onclose={() => { if (request) onClose(); }}
>
  <div class="eh-dialog-inner ie-inner" data-eh-edit="locked">
    <div class="eh-modal-head">
      <div class="ie-head-left">
        <span class="ie-badge">{request ? LEVEL_BADGES[request.level] : ''}</span>
        <h2 id="ie-title" class="eh-modal-title">{request?.label ?? '就地编辑'}</h2>
      </div>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={onClose}>
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
      </button>
    </div>

    {#if request}
      <p class="ie-mode-tip">
        {#if request.mode === 'direct'}
          当前身份拥有直改权限，保存后立即全站生效并写入审计日志（支持一键回滚）。
        {:else}
          提交后将经过<strong>敏感词筛查 + 站内 AI 核验</strong>，确认无误自动上线，存疑将转交管理员复核。
        {/if}
      </p>

      <label class="ie-field">
        <span>修改后内容</span>
        <textarea class="ie-textarea" rows="5" bind:value={draft} disabled={saving}></textarea>
      </label>

      {#if request.mode !== 'direct'}
        <label class="ie-field">
          <span>修改理由（可选，有助于 AI 与管理员快速判断）</span>
          <input type="text" class="ie-input" maxlength="200" placeholder="例如：原答案笔误，应为 B" bind:value={reason} disabled={saving} />
        </label>
      {/if}

      {#if error}
        <p class="ie-error" role="alert">{error}</p>
      {/if}

      <div class="eh-modal-foot">
        {#if request.level === 'L3' && request.targetType === 'site_copy'}
          <button type="button" class="btn btn-ghost" disabled={saving} onclick={() => void handleSubmit(true)}>
            恢复默认
          </button>
        {/if}
        <button type="button" class="btn" disabled={saving} onclick={onClose}>取消</button>
        <button type="button" class="btn btn-primary" disabled={saving} onclick={() => void handleSubmit(false)}>
          {saving ? '处理中…' : request.mode === 'direct' ? '立即保存' : '提交审核'}
        </button>
      </div>
    {/if}
  </div>
</dialog>

<style>
  @layer pages {
    .ie-inner { display: flex; flex-direction: column; gap: 12px; }
    .ie-head-left { display: flex; align-items: center; gap: 8px; min-inline-size: 0; }
    .ie-badge { font-size: 0.72rem; font-weight: 700; padding: 3px 8px; border-radius: 999px; background: var(--primary-surface); color: var(--primary); white-space: nowrap; }
    .ie-mode-tip { margin: 0; font-size: 0.82rem; color: var(--text-2); line-height: 1.5; }
    .ie-field { display: flex; flex-direction: column; gap: 5px; font-size: 0.82rem; color: var(--text-2); }
    .ie-textarea, .ie-input { inline-size: 100%; padding: 9px 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); color: var(--text); font: inherit; font-size: 0.9rem; }
    .ie-error { margin: 0; font-size: 0.84rem; color: var(--red); }
  }
</style>
