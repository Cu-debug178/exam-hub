<script lang="ts" module>
  import type { AiExplainResult } from '../../shared/types';

  export interface AiChatEntry {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    selection?: string;
    streaming?: boolean;
  }

  const MAX_SESSION_CACHE = 30;
  const explainSessionCache = new Map<string, AiExplainResult>();
  const chatSessionCache = new Map<string, AiChatEntry[]>();
  let nextEntryId = 1;

  function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.has(key)) map.delete(key);
    if (map.size >= MAX_SESSION_CACHE) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import type { AiQuotaInfo, Question } from '../../shared/types';
  import {
    AiClientError,
    askAiStream,
    clearCachedAiQuota,
    explainQuestion,
    fetchAiQuota,
    getAiErrorMessage,
    getCachedAiQuota,
    subscribeAiQuota,
    type AiChatMessage,
  } from '../lib/ai-client';
  import { isMotionSuppressed } from '../lib/eink';
  import { syncStore } from '../stores/sync.svelte';
  import RichText from './RichText.svelte';

  interface Props {
    bankId: string;
    question: Question;
    loggedIn?: boolean;
    selection?: string | null;
    selectionSeq?: number;
    /** Collapsed single-row trigger in list views (e.g. Recite mode) until interacted with. */
    compact?: boolean;
    onClearSelection?: () => void;
    onRequireLogin?: () => void;
  }

  let {
    bankId,
    question,
    loggedIn,
    selection = null,
    selectionSeq = 0,
    compact = false,
    onClearSelection,
    onRequireLogin,
  }: Props = $props();

  let isLoggedIn = $derived(loggedIn ?? syncStore.isAuthenticated);
  let questionKey = $derived(`${bankId}:${question.id}`);
  let activeSelection = $derived((selection ?? '').trim());

  let panelEl = $state<HTMLElement | null>(null);
  let inputEl = $state<HTMLTextAreaElement | null>(null);

  let expanded = $state(false);
  let isOpen = $derived(!compact || expanded);

  let explainResult = $state<AiExplainResult | null>(null);
  let explainExpanded = $state(true);
  let explainLoading = $state(false);
  let explainError = $state<string | null>(null);
  let explainQuotaExhausted = $state(false);

  let messages = $state<AiChatEntry[]>([]);
  let inputText = $state('');
  let streaming = $state(false);
  let askError = $state<string | null>(null);
  let askQuotaExhausted = $state(false);

  let quota = $state<AiQuotaInfo | null>(getCachedAiQuota());
  let quotaLoading = $state(false);

  let explainController: AbortController | null = null;
  let askController: AbortController | null = null;
  let handledSelectionSeq = 0;

  function abortInFlight(): void {
    if (explainController) {
      explainController.abort();
      explainController = null;
    }
    if (askController) {
      askController.abort();
      askController = null;
    }
  }

  // Subscribe to shared quota cache and fetch once when logged in.
  $effect(() => {
    const unsubscribe = subscribeAiQuota((next) => {
      quota = next;
    });
    return unsubscribe;
  });

  $effect(() => {
    if (!isLoggedIn) {
      clearCachedAiQuota();
      quota = null;
      return;
    }
    if (!isOpen) return;
    if (getCachedAiQuota()) {
      quota = getCachedAiQuota();
      return;
    }
    quotaLoading = true;
    void fetchAiQuota()
      .then((info) => {
        quota = info;
      })
      .catch(() => {
        // Quota footer degrades silently when offline or unavailable.
      })
      .finally(() => {
        quotaLoading = false;
      });
  });

  // Restore per-question session cache and abort stale requests on question change.
  $effect(() => {
    const key = questionKey;
    abortInFlight();

    const cachedExplain = explainSessionCache.get(key) ?? null;
    const cachedChat = chatSessionCache.get(key) ?? [];

    explainResult = cachedExplain;
    explainExpanded = Boolean(cachedExplain);
    explainLoading = false;
    explainError = null;
    explainQuotaExhausted = false;

    messages = cachedChat.map((m) => ({ ...m, streaming: false }));
    inputText = '';
    streaming = false;
    askError = null;
    askQuotaExhausted = false;

    if (compact) {
      expanded = Boolean(cachedExplain || cachedChat.length > 0);
    }

    return () => {
      abortInFlight();
    };
  });

  // Auto-expand, scroll into view, and focus input whenever Quiz passes a new selection.
  $effect(() => {
    const seq = selectionSeq;
    const text = activeSelection;
    if (seq > 0 && seq !== handledSelectionSeq && text) {
      handledSelectionSeq = seq;
      expanded = true;
      void tick().then(() => {
        panelEl?.scrollIntoView({
          behavior: isMotionSuppressed() ? 'auto' : 'smooth',
          block: 'nearest',
        });
        inputEl?.focus();
      });
    }
  });

  function refreshQuotaSoon(): void {
    if (!isLoggedIn) return;
    void fetchAiQuota({ force: true })
      .then((info) => {
        quota = info;
      })
      .catch(() => {
        // Non-blocking quota refresh.
      });
  }

  function persistMessages(key: string, list: AiChatEntry[]): void {
    const clean = list
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        ...(m.selection ? { selection: m.selection } : {}),
      }));
    if (clean.length > 0) {
      setBounded(chatSessionCache, key, clean);
    } else {
      chatSessionCache.delete(key);
    }
  }

  async function handleExplain(): Promise<void> {
    if (!isLoggedIn) {
      onRequireLogin?.();
      return;
    }
    if (compact && !expanded) {
      expanded = true;
    }
    if (explainResult && !explainLoading) {
      explainExpanded = !explainExpanded;
      return;
    }
    if (explainLoading) return;

    const targetKey = questionKey;
    const targetBankId = bankId;
    const targetQid = question.id;

    explainLoading = true;
    explainExpanded = true;
    explainError = null;
    explainQuotaExhausted = false;

    explainController?.abort();
    const controller = new AbortController();
    explainController = controller;

    try {
      const res = await explainQuestion(targetBankId, targetQid, controller.signal);
      if (controller.signal.aborted || questionKey !== targetKey) return;
      explainResult = res;
      setBounded(explainSessionCache, targetKey, res);
      if (!res.cached) {
        refreshQuotaSoon();
      }
    } catch (err) {
      if (err instanceof AiClientError && err.code === 'aborted') return;
      if (questionKey !== targetKey) return;
      if (err instanceof AiClientError && err.code === 'unauthorized') {
        onRequireLogin?.();
        return;
      }
      if (err instanceof AiClientError && err.code === 'quota') {
        explainQuotaExhausted = true;
        refreshQuotaSoon();
        return;
      }
      explainError = getAiErrorMessage(err);
    } finally {
      if (explainController === controller) explainController = null;
      if (questionKey === targetKey) explainLoading = false;
    }
  }

  async function sendQuestion(promptOverride?: string): Promise<void> {
    if (!isLoggedIn) {
      onRequireLogin?.();
      return;
    }
    if (streaming) return;

    const text = (promptOverride ?? inputText).trim();
    if (!text) return;

    if (compact && !expanded) {
      expanded = true;
    }

    const targetKey = questionKey;
    const targetBankId = bankId;
    const targetQid = question.id;
    const attachedSelection = activeSelection || undefined;

    // Build history: recent 6 turns (up to 11 prior messages + this user message = 12).
    const priorHistory: AiChatMessage[] = messages
      .filter((m) => !m.streaming && m.content.trim().length > 0)
      .slice(-11)
      .map((m) => ({ role: m.role, content: m.content.trim() }));

    const requestMessages: AiChatMessage[] = [...priorHistory, { role: 'user', content: text }];

    const userEntry: AiChatEntry = {
      id: nextEntryId++,
      role: 'user',
      content: text,
      ...(attachedSelection ? { selection: attachedSelection } : {}),
    };
    const assistantId = nextEntryId++;
    const assistantEntry: AiChatEntry = {
      id: assistantId,
      role: 'assistant',
      content: '',
      streaming: true,
    };

    messages = [...messages, userEntry, assistantEntry];
    if (promptOverride === undefined) {
      inputText = '';
    }
    if (attachedSelection) {
      onClearSelection?.();
    }

    askError = null;
    askQuotaExhausted = false;
    streaming = true;

    askController?.abort();
    const controller = new AbortController();
    askController = controller;

    try {
      await askAiStream(
        {
          bankId: targetBankId,
          questionId: targetQid,
          selection: attachedSelection,
          messages: requestMessages,
          signal: controller.signal,
        },
        (delta) => {
          if (questionKey !== targetKey) return;
          messages = messages.map((m) =>
            m.id === assistantId ? { ...m, content: m.content + delta } : m
          );
        }
      );

      if (questionKey !== targetKey) return;
      messages = messages
        .map((m) => (m.id === assistantId ? { ...m, streaming: false } : m))
        .filter((m) => !(m.id === assistantId && !m.content.trim()));
      persistMessages(targetKey, messages);
      refreshQuotaSoon();
    } catch (err) {
      if (questionKey !== targetKey) return;
      if (err instanceof AiClientError && err.code === 'aborted') {
        // Keep partial output if any; remove empty assistant placeholder.
        messages = messages
          .map((m) => (m.id === assistantId ? { ...m, streaming: false } : m))
          .filter((m) => !(m.id === assistantId && !m.content.trim()));
        persistMessages(targetKey, messages);
        return;
      }

      // Remove empty assistant placeholder and restore user draft when nothing streamed.
      const hadPartial = messages.some((m) => m.id === assistantId && m.content.trim().length > 0);
      if (!hadPartial) {
        messages = messages.filter((m) => m.id !== assistantId && m.id !== userEntry.id);
        if (promptOverride === undefined) inputText = text;
      } else {
        messages = messages.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m));
        persistMessages(targetKey, messages);
      }

      if (err instanceof AiClientError && err.code === 'unauthorized') {
        onRequireLogin?.();
        return;
      }
      if (err instanceof AiClientError && err.code === 'quota') {
        askQuotaExhausted = true;
        refreshQuotaSoon();
        return;
      }
      askError = getAiErrorMessage(err);
    } finally {
      if (askController === controller) askController = null;
      if (questionKey === targetKey) streaming = false;
    }
  }

  function handleCancelStream(): void {
    askController?.abort();
  }

  function handleClearChat(): void {
    if (streaming) return;
    messages = [];
    askError = null;
    askQuotaExhausted = false;
    chatSessionCache.delete(questionKey);
  }

  function handleInputKeydown(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendQuestion();
    }
  }

  function handleOpenAskCompact(): void {
    expanded = true;
    void tick().then(() => {
      inputEl?.focus();
    });
  }

  let askRemaining = $derived(quota ? Math.max(0, quota.ask.limit - quota.ask.used) : null);
  let explainRemaining = $derived(
    quota ? Math.max(0, quota.explain.limit - quota.explain.used) : null
  );
  let gradeRemaining = $derived(quota ? Math.max(0, quota.grade.limit - quota.grade.used) : null);
</script>

<section
  bind:this={panelEl}
  class="ai-panel"
  class:is-compact={compact && !expanded}
  aria-label="AI 辅导助手"
>
  <div class="ai-panel-head">
    <div class="ai-panel-title-wrap">
      <svg
        class="ai-panel-icon"
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
        <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
      </svg>
      <span class="ai-panel-title">AI 辅导</span>
    </div>

    <div class="ai-panel-actions">
      <button
        type="button"
        class="btn btn-sm"
        disabled={explainLoading}
        aria-expanded={explainResult ? explainExpanded : undefined}
        onclick={() => void handleExplain()}
      >
        {#if explainLoading}
          讲解中…
        {:else if explainResult}
          {explainExpanded ? '收起讲解' : '查看讲解'}
        {:else}
          讲讲这道题
        {/if}
      </button>

      {#if compact && !expanded}
        <button type="button" class="btn btn-ghost btn-sm" onclick={handleOpenAskCompact}>
          提问
        </button>
      {:else if messages.length > 0 && !streaming}
        <button type="button" class="btn btn-ghost btn-sm" onclick={handleClearChat}>
          清空对话
        </button>
      {/if}
    </div>
  </div>

  {#if isOpen}
    <!-- AI 讲解结果 / 骨架屏 -->
    {#if explainLoading}
      <div class="ai-explain-block" aria-busy="true" aria-live="polite">
        <div class="ai-skel-lines" aria-hidden="true">
          <div class="ai-skel-bar is-wide"></div>
          <div class="ai-skel-bar is-mid"></div>
          <div class="ai-skel-bar is-short"></div>
        </div>
        <p class="ai-eink-loading-note">正在生成题目讲解…</p>
      </div>
    {:else if explainQuotaExhausted}
      <p class="ai-notice-line" role="status">今日次数已用完，明天再来</p>
    {:else if explainError}
      <div class="ai-error-row" role="status">
        <span>{explainError}</span>
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => void handleExplain()}>
          重试
        </button>
      </div>
    {:else if explainResult && explainExpanded}
      <div class="ai-explain-block">
        <RichText text={explainResult.text} class="ai-prose" />
      </div>
    {/if}

    <!-- 多轮流式问答区 -->
    {#if messages.length > 0}
      <div class="ai-thread" role="log" aria-live="polite" aria-label="AI 对话记录">
        {#each messages as entry (entry.id)}
          <div class="ai-msg" class:is-user={entry.role === 'user'} class:is-assistant={entry.role === 'assistant'}>
            <div class="ai-msg-role">{entry.role === 'user' ? '我' : 'AI'}</div>
            <div class="ai-msg-body">
              {#if entry.selection}
                <div class="ai-msg-quote" title={entry.selection}>{entry.selection}</div>
              {/if}
              {#if entry.role === 'assistant'}
                {#if entry.streaming}
                  <!-- Stream plain pre-wrap text while tokens arrive so RichText's block cache isn't churned on every delta. -->
                  {#if entry.content}
                    <div class="ai-stream-text">{entry.content}</div>
                  {:else}
                    <div class="ai-thinking-note">思考中…</div>
                  {/if}
                {:else}
                  <RichText text={entry.content} class="ai-prose" />
                {/if}
              {:else}
                <div class="ai-user-text">{entry.content}</div>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}

    {#if askQuotaExhausted}
      <p class="ai-notice-line" role="status">今日次数已用完，明天再来</p>
    {:else if askError}
      <div class="ai-error-row" role="status">
        <span>{askError}</span>
      </div>
    {/if}

    <!-- 选中文本引用条 + 快捷提示词 -->
    {#if activeSelection}
      <div class="ai-quote-chip">
        <div class="ai-quote-copy">
          <span class="ai-quote-label">选中内容</span>
          <span class="ai-quote-text" title={activeSelection}>{activeSelection}</span>
        </div>
        <div class="ai-quote-actions">
          <button
            type="button"
            class="btn btn-sm"
            disabled={streaming}
            onclick={() => void sendQuestion('解释这段话')}
          >
            解释这段话
          </button>
          <button
            type="button"
            class="ai-quote-clear"
            aria-label="清除选中内容"
            title="清除选中内容"
            onclick={() => onClearSelection?.()}
          >
            ×
          </button>
        </div>
      </div>
    {/if}

    <!-- 提问输入行 -->
    <form
      class="ai-composer"
      onsubmit={(e) => {
        e.preventDefault();
        void sendQuestion();
      }}
    >
      <textarea
        bind:this={inputEl}
        class="ai-input"
        rows="1"
        maxlength="4000"
        aria-label="向 AI 提问"
        placeholder={activeSelection ? '针对选中内容输入问题…' : '围绕这道题向 AI 提问…'}
        bind:value={inputText}
        onkeydown={handleInputKeydown}
      ></textarea>

      {#if streaming}
        <button type="button" class="btn btn-sm" onclick={handleCancelStream}>
          停止
        </button>
      {:else}
        <button
          type="submit"
          class="btn btn-primary btn-sm"
          disabled={!inputText.trim()}
        >
          发送
        </button>
      {/if}
    </form>

    <!-- 底部额度行 -->
    <div class="ai-quota-bar">
      {#if !isLoggedIn}
        <span>登录后可使用 AI 讲解与答疑</span>
        <button
          type="button"
          class="ai-quota-link"
          onclick={() => onRequireLogin?.()}
        >
          去登录
        </button>
      {:else if quota}
        <span>
          今日剩余：提问 {askRemaining}/{quota.ask.limit} · 讲解 {explainRemaining}/{quota.explain.limit} · 改卷 {gradeRemaining}/{quota.grade.limit}
        </span>
      {:else if quotaLoading}
        <span>正在读取今日额度…</span>
      {/if}
    </div>
  {/if}
</section>
