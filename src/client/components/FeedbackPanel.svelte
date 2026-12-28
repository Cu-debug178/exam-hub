<script lang="ts">
  import { tick } from 'svelte';
  import {
    FEEDBACK_LIMITS, FEEDBACK_TYPES,
    type FeedbackContext, type FeedbackInput, type FeedbackResult, type FeedbackType,
  } from '../../shared/types';
  import { STUDY_MODE_LABELS } from '../lib/banks';
  import { requestJson } from '../lib/platform-adapter';
  import FeedbackHistory from './FeedbackHistory.svelte';

  interface Props {
    context: FeedbackContext;
    unread: boolean;
    onSeen: (timestamp: number) => void;
  }

  let { context, unread, onSeen }: Props = $props();
  let mine = $state(false);
  let type = $state<FeedbackType>('bug');
  let title = $state('');
  let content = $state('');
  let followUp = $state<{ input: FeedbackInput; questions: string[] } | null>(null);
  let supplement = $state('');
  let submitting = $state(false);
  let error = $state('');
  let submittedId = $state<number | null>(null);
  let supplementEl = $state<HTMLTextAreaElement>();
  let mineButton = $state<HTMLButtonElement>();

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (submitting || !title.trim() || !content.trim()) return;
    submitting = true;
    error = '';
    // 追问按原文和上下文匹配。首轮省略 supplement，只有主动跳过时才发空串。
    const input: FeedbackInput = followUp
      ? { ...followUp.input, supplement: supplement.trim() }
      : { type, title: title.trim(), content: content.trim(), context };
    try {
      const result = await requestJson<FeedbackResult>('/api/feedback', {
        method: 'POST', body: JSON.stringify(input),
      });
      if (result.needsFollowUp) {
        followUp = { input, questions: result.questions };
      } else {
        submittedId = result.id;
        followUp = null;
        title = content = supplement = '';
        type = 'bug';
        mine = true;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : '提交失败，请重试';
    } finally {
      submitting = false;
    }
    await tick();
    if (!error) (mine ? mineButton : supplementEl)?.focus();
  }
</script>

<div class="eh-auth-tabs my-0 shrink-0" role="group" aria-label="反馈">
  <button type="button" class="eh-auth-tab" class:active={!mine} aria-pressed={!mine}
    onclick={() => { mine = false; submittedId = null; }}>反馈问题</button>
  <button type="button" class="eh-auth-tab" class:active={mine} aria-pressed={mine}
    bind:this={mineButton} disabled={submitting} onclick={() => (mine = true)}>
    我的反馈
    {#if unread}
      <span class="eh-ann-unread-dot inline-block align-middle" aria-hidden="true"></span>
      <span class="visually-hidden">有新进展</span>
    {/if}
  </button>
</div>

{#if mine}
  {#if submittedId}
    <p role="status" class="text-sm font-semibold" style="color: var(--green)">反馈 #{submittedId} 已提交</p>
  {/if}
  <FeedbackHistory {onSeen} />
{:else}
  <form class="flex shrink-0 flex-col gap-3" onsubmit={submit}>
    {#if followUp}
      <div class="flex items-center justify-between gap-3">
        <h4 class="settings-label">AI 追问</h4>
        <button type="button" class="btn btn-ghost btn-sm" disabled={submitting}
          onclick={() => { followUp = null; error = ''; }}>返回修改</button>
      </div>
      <div id="feedbackQuestions" class="space-y-1 text-sm wrap-anywhere" aria-live="polite">
        {#each followUp.questions as question}
          <p>{question}</p>
        {/each}
      </div>
      <div class="settings-field">
        <label for="feedbackSupplement">补充说明</label>
        <textarea id="feedbackSupplement" class="eh-input resize-y" rows="4"
          bind:this={supplementEl} bind:value={supplement} disabled={submitting}
          aria-describedby="feedbackQuestions" maxlength={FEEDBACK_LIMITS.supplement}></textarea>
      </div>
    {:else}
      <div class="settings-field">
        <label for="feedbackType">反馈类型</label>
        <select id="feedbackType" class="eh-input" bind:value={type} disabled={submitting}>
          {#each Object.entries(FEEDBACK_TYPES) as [key, label]}
            <option value={key}>{label}</option>
          {/each}
        </select>
      </div>
      <div class="settings-field">
        <label for="feedbackTitle">标题</label>
        <input id="feedbackTitle" class="eh-input" bind:value={title} required
          disabled={submitting} maxlength={FEEDBACK_LIMITS.title} placeholder="一句话概括问题或建议" />
      </div>
      <div class="settings-field">
        <label for="feedbackContent">内容</label>
        <textarea id="feedbackContent" class="eh-input resize-y" rows="4" required
          bind:value={content} disabled={submitting} maxlength={FEEDBACK_LIMITS.content}
          placeholder={type === 'question_error' ? '哪里有误？你认为应该怎么改？' : '描述具体情况和你期望的结果'}></textarea>
      </div>
      {#if context.mode || context.subjectId}
        <p class="text-xs wrap-anywhere" style="color: var(--text-3)">
          已关联 {context.mode ? STUDY_MODE_LABELS[context.mode] : '科目'} · {context.bankId ?? context.subjectId}
          {#if context.questionId} · 题号 {context.questionId}{/if}
        </p>
      {/if}
    {/if}
    {#if error}
      <p class="text-sm wrap-anywhere" role="alert" style="color: var(--red)">{error}</p>
    {/if}
    <div class="flex items-center justify-between gap-2">
      <span class="text-xs tabular-nums" style="color: var(--text-3)">
        {followUp ? supplement.length : content.length} / {followUp ? FEEDBACK_LIMITS.supplement : FEEDBACK_LIMITS.content}
      </span>
      <button type="submit" class="btn btn-primary" disabled={submitting || !title.trim() || !content.trim()}>
        {submitting ? '提交中…' : !followUp ? '提交反馈' : supplement.trim() ? '补充并提交' : '跳过并提交'}
      </button>
    </div>
  </form>
{/if}
