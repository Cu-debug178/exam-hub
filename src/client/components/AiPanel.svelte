<script lang="ts" module>
  import type { AiExplainResult } from '../../shared/types';

  export interface AiChatEntry {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    selection?: string;
    streaming?: boolean;
    /** Distinguishes structured `/api/ai/explain` replies from multi-turn chat turns. */
    kind?: 'chat' | 'explain';
    loading?: boolean;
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
    /** Optional question index badge (used in Recite list mode to identify active card). */
    questionLabel?: string;
    open: boolean;
    loggedIn?: boolean;
    selection?: string | null;
    selectionSeq?: number;
    /** Top/bottom clearance on >=768px so the right drawer stays strictly between topbar and bottombar. */
    topOffset?: number;
    bottomOffset?: number;
    onToggle?: () => void;
    onClose?: () => void;
    onClearSelection?: () => void;
    onRequireLogin?: () => void;
  }

  let {
    bankId,
    question,
    questionLabel,
    open,
    loggedIn,
    selection = null,
    selectionSeq = 0,
    topOffset = 56,
    bottomOffset = 0,
    onToggle,
    onClose,
    onClearSelection,
    onRequireLogin,
  }: Props = $props();

  let isLoggedIn = $derived(loggedIn ?? syncStore.isAuthenticated);
  let questionKey = $derived(`${bankId}:${question.id}`);
  let activeSelection = $derived((selection ?? '').trim());

  let drawerEl = $state<HTMLElement | null>(null);
  let headEl = $state<HTMLElement | null>(null);
  let bodyEl = $state<HTMLElement | null>(null);
  let inputEl = $state<HTMLTextAreaElement | null>(null);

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

  // Mobile (<768px) pull-down-to-dismiss state on the bottom sheet grabber/header.
  let sheetDragY = $state(0);
  let sheetDragging = $state(false);
  let dragPointerId: number | null = null;
  let dragStartY = 0;
  let dragStartTime = 0;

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

  function scrollThreadToBottom(force = false): void {
    const el = bodyEl;
    if (!el) return;
    if (!force) {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceFromBottom > 120) return;
    }
    el.scrollTo({
      top: el.scrollHeight,
      behavior: isMotionSuppressed() ? 'auto' : 'smooth',
    });
  }

  function resizeInput(): void {
    const el = inputEl;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }

  // Subscribe to shared quota cache.
  $effect(() => {
    const unsubscribe = subscribeAiQuota((next) => {
      quota = next;
    });
    return unsubscribe;
  });

  // Fetch quota lazily only when logged in and drawer is open.
  $effect(() => {
    if (!isLoggedIn) {
      clearCachedAiQuota();
      quota = null;
      return;
    }
    if (!open) return;
    const cached = getCachedAiQuota();
    if (cached) {
      quota = cached;
      return;
    }
    quotaLoading = true;
    void fetchAiQuota()
      .then((info) => {
        quota = info;
      })
      .catch(() => {
        // Quota line degrades silently when offline or unavailable.
      })
      .finally(() => {
        quotaLoading = false;
      });
  });

  // Restore per-question session cache and abort stale requests on question change.
  $effect(() => {
    const key = questionKey;
    abortInFlight();

    const cachedChat = chatSessionCache.get(key) ?? [];

    explainLoading = false;
    explainError = null;
    explainQuotaExhausted = false;

    messages = cachedChat
      .filter((m) => !m.loading && m.content.trim().length > 0)
      .map((m) => ({ ...m, streaming: false, loading: false }));
    inputText = '';
    streaming = false;
    askError = null;
    askQuotaExhausted = false;

    void tick().then(() => {
      resizeInput();
      if (bodyEl) bodyEl.scrollTop = bodyEl.scrollHeight;
    });

    return () => {
      abortInFlight();
    };
  });

  // Reset mobile drag offset whenever drawer closes or viewport changes.
  $effect(() => {
    if (!open) {
      sheetDragY = 0;
      sheetDragging = false;
      dragPointerId = null;
      // If focus remained inside the drawer while closing, blur it before `inert` takes over.
      if (typeof document !== 'undefined' && drawerEl?.contains(document.activeElement)) {
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
    }
  });

  // Attach mobile pull-down gesture listeners directly to the header container so the
  // heading/buttons inside keep clean landmark semantics without redundant static roles.
  $effect(() => {
    const el = headEl;
    if (!el) return;
    el.addEventListener('pointerdown', handleSheetPointerDown);
    el.addEventListener('pointermove', handleSheetPointerMove);
    el.addEventListener('pointerup', handleSheetPointerEnd);
    el.addEventListener('pointercancel', handleSheetPointerEnd);
    return () => {
      el.removeEventListener('pointerdown', handleSheetPointerDown);
      el.removeEventListener('pointermove', handleSheetPointerMove);
      el.removeEventListener('pointerup', handleSheetPointerEnd);
      el.removeEventListener('pointercancel', handleSheetPointerEnd);
    };
  });

  // Focus input whenever Quiz routes a newly selected excerpt to the open drawer.
  $effect(() => {
    const seq = selectionSeq;
    const text = activeSelection;
    if (open && seq > 0 && seq !== handledSelectionSeq && text) {
      handledSelectionSeq = seq;
      void tick().then(() => {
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
      .filter((m) => !m.loading && m.content.trim().length > 0)
      .map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        ...(m.selection ? { selection: m.selection } : {}),
        ...(m.kind ? { kind: m.kind } : {}),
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
    if (explainLoading) return;

    const targetKey = questionKey;
    const targetBankId = bankId;
    const targetQid = question.id;

    // Cache hit: reuse session explanation without spending quota or firing a network request.
    const cachedExplain = explainSessionCache.get(targetKey);
    if (cachedExplain) {
      explainError = null;
      explainQuotaExhausted = false;
      const existing = messages.find((m) => m.kind === 'explain' && !m.loading && m.content.trim());
      if (existing) {
        await tick();
        const existingEl = bodyEl?.querySelector<HTMLElement>(`[data-ai-msg-id="${existing.id}"]`);
        existingEl?.scrollIntoView({
          behavior: isMotionSuppressed() ? 'auto' : 'smooth',
          block: 'start',
        });
        return;
      }
      const entry: AiChatEntry = {
        id: nextEntryId++,
        role: 'assistant',
        kind: 'explain',
        content: cachedExplain.text,
      };
      messages = [...messages, entry];
      persistMessages(targetKey, messages);
      await tick();
      scrollThreadToBottom(true);
      return;
    }

    explainLoading = true;
    explainError = null;
    explainQuotaExhausted = false;

    const placeholderId = nextEntryId++;
    messages = [
      ...messages,
      {
        id: placeholderId,
        role: 'assistant',
        kind: 'explain',
        content: '',
        loading: true,
      },
    ];
    await tick();
    scrollThreadToBottom(true);

    explainController?.abort();
    const controller = new AbortController();
    explainController = controller;

    try {
      const res = await explainQuestion(targetBankId, targetQid, controller.signal);
      if (controller.signal.aborted || questionKey !== targetKey) return;
      setBounded(explainSessionCache, targetKey, res);
      messages = messages.map((m) =>
        m.id === placeholderId ? { ...m, content: res.text, loading: false } : m
      );
      persistMessages(targetKey, messages);
      if (!res.cached) {
        refreshQuotaSoon();
      }
      await tick();
      scrollThreadToBottom(true);
    } catch (err) {
      if (questionKey === targetKey) {
        messages = messages.filter((m) => m.id !== placeholderId);
      }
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

    const targetKey = questionKey;
    const targetBankId = bankId;
    const targetQid = question.id;
    const attachedSelection = activeSelection || undefined;

    // Preserve `/api/ai/ask` request semantics: send only multi-turn chat turns (up to 11 prior + this user turn = 12).
    // Structured `/api/ai/explain` entries stay excluded so long explanations or assistant-first turns never trigger 400s.
    const priorHistory: AiChatMessage[] = messages
      .filter((m) => !m.streaming && !m.loading && m.kind !== 'explain' && m.content.trim().length > 0)
      .slice(-11)
      .map((m) => ({ role: m.role, content: m.content.trim() }));

    const requestMessages: AiChatMessage[] = [...priorHistory, { role: 'user', content: text }];

    const userEntry: AiChatEntry = {
      id: nextEntryId++,
      role: 'user',
      kind: 'chat',
      content: text,
      ...(attachedSelection ? { selection: attachedSelection } : {}),
    };
    const assistantId = nextEntryId++;
    const assistantEntry: AiChatEntry = {
      id: assistantId,
      role: 'assistant',
      kind: 'chat',
      content: '',
      streaming: true,
    };

    messages = [...messages, userEntry, assistantEntry];
    if (promptOverride === undefined) {
      inputText = '';
      void tick().then(resizeInput);
    }
    if (attachedSelection) {
      onClearSelection?.();
    }

    askError = null;
    askQuotaExhausted = false;
    streaming = true;

    await tick();
    scrollThreadToBottom(true);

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
          void tick().then(() => scrollThreadToBottom(false));
        }
      );

      if (questionKey !== targetKey) return;
      messages = messages
        .map((m) => (m.id === assistantId ? { ...m, streaming: false } : m))
        .filter((m) => !(m.id === assistantId && !m.content.trim()));
      persistMessages(targetKey, messages);
      refreshQuotaSoon();
      await tick();
      scrollThreadToBottom(false);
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
        if (promptOverride === undefined) {
          inputText = text;
          void tick().then(resizeInput);
        }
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
    if (streaming || explainLoading) return;
    messages = [];
    askError = null;
    askQuotaExhausted = false;
    explainError = null;
    explainQuotaExhausted = false;
    chatSessionCache.delete(questionKey);
  }

  function handleInputKeydown(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendQuestion();
    }
  }

  // Mobile bottom-sheet pull-down gesture on grabber / header (strictly <768px).
  function isMobileViewport(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 767.98px)').matches;
  }

  function handleSheetPointerDown(e: PointerEvent): void {
    if (!open || !isMobileViewport()) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea')) return;

    dragPointerId = e.pointerId;
    dragStartY = e.clientY;
    dragStartTime = performance.now();
    sheetDragging = true;
    sheetDragY = 0;
    (e.currentTarget as HTMLElement | null)?.setPointerCapture?.(e.pointerId);
  }

  function handleSheetPointerMove(e: PointerEvent): void {
    if (!sheetDragging || e.pointerId !== dragPointerId) return;
    const delta = e.clientY - dragStartY;
    sheetDragY = delta > 0 ? delta : 0;
  }

  function handleSheetPointerEnd(e: PointerEvent): void {
    if (!sheetDragging || e.pointerId !== dragPointerId) return;
    const delta = sheetDragY;
    const elapsed = Math.max(1, performance.now() - dragStartTime);
    const shouldClose = delta > 96 || (delta > 44 && elapsed < 260);

    sheetDragging = false;
    sheetDragY = 0;
    dragPointerId = null;

    if (shouldClose) {
      onClose?.();
    }
  }

  let askRemaining = $derived(quota ? Math.max(0, quota.ask.limit - quota.ask.used) : null);
  let explainRemaining = $derived(
    quota ? Math.max(0, quota.explain.limit - quota.explain.used) : null
  );
  let gradeRemaining = $derived(quota ? Math.max(0, quota.grade.limit - quota.grade.used) : null);
  let hasExplainInThread = $derived(
    messages.some((m) => m.kind === 'explain' && !m.loading && m.content.trim().length > 0)
  );
  let drawerStyle = $derived.by(() => {
    const vars = [`--ai-drawer-top: ${topOffset}px`, `--ai-drawer-bottom: ${bottomOffset}px`];
    if (sheetDragY > 0) {
      vars.push(`--ai-sheet-drag-y: ${Math.round(sheetDragY)}px`);
    }
    return vars.join('; ');
  });
</script>

<!-- Mobile (<768px) light dismiss scrim behind bottom sheet (hidden on >=768px so desktop/tablet stays unobstructed) -->
<div
  class="ai-drawer-scrim"
  class:is-open={open}
  aria-hidden="true"
  onclick={() => onClose?.()}
></div>

<!-- Desktop / tablet (>=768px) fixed right-edge vertical tab; slides in lockstep with the drawer -->
<button
  type="button"
  class="ai-edge-tab"
  class:is-open={open}
  style={drawerStyle}
  aria-expanded={open}
  aria-controls="ehAiDrawer"
  aria-label={open ? '收起 AI 辅导' : '打开 AI 辅导'}
  title={open ? '收起 AI 辅导 (Esc)' : '打开 AI 辅导'}
  onclick={() => onToggle?.()}
>
  <svg
    class="ai-edge-tab-icon"
    viewBox="0 0 24 24"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
    <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
  </svg>
  <span class="ai-edge-tab-en">AI</span><span class="ai-edge-tab-zh">辅导</span>
</button>

<!-- Unified AI drawer (>=768px right slide-out) / bottom sheet (<768px 70dvh slide-up) -->
<aside
  bind:this={drawerEl}
  id="ehAiDrawer"
  class="ai-drawer"
  class:is-open={open}
  class:is-dragging={sheetDragging}
  style={drawerStyle}
  aria-label="AI 辅导"
  aria-hidden={!open}
  inert={!open}
>
  <!-- Mobile pull-down handle & header drag region -->
  <div class="ai-drawer-head" bind:this={headEl}>
    <div class="ai-sheet-grabber-bar" aria-hidden="true">
      <span class="ai-sheet-grabber"></span>
    </div>

    <div class="ai-drawer-head-row">
      <div class="ai-panel-title-wrap">
        <svg
          class="ai-panel-icon"
          viewBox="0 0 24 24"
          width="16"
          height="16"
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
        <h2 class="ai-drawer-title">AI辅导</h2>
        {#if questionLabel}
          <span class="ai-drawer-qtag">{questionLabel}</span>
        {/if}
      </div>

      <div class="ai-drawer-head-actions">
        {#if messages.length > 0 && !streaming && !explainLoading}
          <button
            type="button"
            class="btn btn-ghost btn-sm ai-clear-btn"
            onclick={handleClearChat}
          >
            清空
          </button>
        {/if}
        <button
          type="button"
          class="eh-icon-close ai-drawer-close"
          aria-label="关闭 AI 辅导"
          title="关闭 (Esc)"
          onclick={() => onClose?.()}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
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
    </div>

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
  </div>

  <!-- Quick action bar -->
  {#if isLoggedIn}
    <div class="ai-quick-bar">
      <button
        type="button"
        class="ai-chip"
        class:is-done={hasExplainInThread}
        disabled={explainLoading}
        onclick={() => void handleExplain()}
      >
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3l1.7 4.6L18.3 9.3l-4.6 1.7L12 15.6l-1.7-4.6-4.6-1.7 4.6-1.7L12 3z" />
        </svg>
        <span>{explainLoading ? '讲解中…' : '讲讲这道题'}</span>
      </button>
    </div>
  {/if}

  <!-- Scrollable conversation flow -->
  <div class="ai-drawer-body" bind:this={bodyEl}>
    {#if !isLoggedIn && messages.length === 0}
      <div class="ai-login-prompt">
        <p class="ai-login-prompt-title">登录即可使用 AI 辅导</p>
        <p class="ai-login-prompt-desc">支持一键题目讲解、划选引用答疑与多轮追问。</p>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          onclick={() => onRequireLogin?.()}
        >
          去登录
        </button>
      </div>
    {:else if messages.length === 0 && !explainError && !explainQuotaExhausted && !askError && !askQuotaExhausted}
      <div class="ai-empty-hint">
        <p>点上方「讲讲这道题」，或直接输入疑问；划选题目文字可引用提问。</p>
      </div>
    {:else if messages.length > 0}
      <div class="ai-thread" role="log" aria-live="polite" aria-label="AI 对话记录">
        {#each messages as entry (entry.id)}
          <div
            class="ai-msg"
            class:is-user={entry.role === 'user'}
            class:is-assistant={entry.role === 'assistant'}
            class:is-explain={entry.kind === 'explain'}
            data-ai-msg-id={entry.id}
          >
            <div class="ai-msg-role">{entry.role === 'user' ? '我' : 'AI'}</div>
            <div class="ai-msg-body">
              {#if entry.kind === 'explain'}
                <div class="ai-msg-kind">题目讲解</div>
              {/if}
              {#if entry.selection}
                <div class="ai-msg-quote" title={entry.selection}>{entry.selection}</div>
              {/if}
              {#if entry.role === 'assistant'}
                {#if entry.loading}
                  <div class="ai-msg-loading" aria-busy="true">
                    <div class="ai-skel-lines" aria-hidden="true">
                      <div class="ai-skel-bar is-wide"></div>
                      <div class="ai-skel-bar is-mid"></div>
                      <div class="ai-skel-bar is-short"></div>
                    </div>
                    <p class="ai-eink-loading-note">正在生成题目讲解…</p>
                  </div>
                {:else if entry.streaming}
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

    {#if explainQuotaExhausted || askQuotaExhausted}
      <p class="ai-notice-line ai-drawer-status" role="status">今日次数已用完，明天再来</p>
    {/if}

    {#if explainError}
      <div class="ai-error-row ai-drawer-status" role="status">
        <span>{explainError}</span>
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => void handleExplain()}>
          重试
        </button>
      </div>
    {/if}

    {#if askError}
      <div class="ai-error-row ai-drawer-status" role="status">
        <span>{askError}</span>
      </div>
    {/if}
  </div>

  <!-- Bottom selection quote + single composer -->
  <div class="ai-drawer-foot">
    {#if activeSelection}
      <div class="ai-quote-chip">
        <div class="ai-quote-copy">
          <span class="ai-quote-label">选中内容</span>
          <span class="ai-quote-text" title={activeSelection}>{activeSelection}</span>
        </div>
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
    {/if}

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
        oninput={resizeInput}
        onkeydown={handleInputKeydown}
      ></textarea>

      {#if streaming}
        <button type="button" class="btn btn-sm ai-send-btn" onclick={handleCancelStream}>
          停止
        </button>
      {:else}
        <button
          type="submit"
          class="btn btn-primary btn-sm ai-send-btn"
          disabled={!inputText.trim()}
        >
          发送
        </button>
      {/if}
    </form>
  </div>
</aside>
