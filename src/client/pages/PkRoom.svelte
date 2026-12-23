<script lang="ts">
  import type {
    PkAnswerRecord,
    PkClientMessage,
    PkPublicQuestion,
    PkReviewQuestion,
    PkServerMessage,
  } from '../../shared/types';
  import AiMathText from '../components/AiMathText.svelte';
  import RichText from '../components/RichText.svelte';
  import { showToast } from '../lib/modern-ui';
  import {
    buildPkWsUrl,
    fetchPkRoomMeta,
    formatElapsedMs,
    formatPkAnswerLabel,
    getOrCreatePkPlayerId,
    getSavedPkName,
    nicknameError,
    normalizeRoomCode,
    PK_TYPE_LABELS,
    savePkName,
  } from '../lib/pk';
  import { pkLobbyStore } from '../lib/pk-lobby.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    roomCode: string;
    onExit: () => void;
    onCreateAgain: (bankId: string) => void;
  }

  let { roomCode, onExit, onCreateAgain }: Props = $props();

  const TERMINAL_CLOSE_CODES = new Set([4001, 4004, 4009]);
  const MAX_RECONNECT_ATTEMPTS = 8;

  type ConnStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';

  let normalizedCode = $derived(normalizeRoomCode(roomCode));
  let playerId = getOrCreatePkPlayerId();

  // Direct-link visitors without a saved nickname (and logged out) confirm their nickname first.
  const initialStoredName = getSavedPkName();
  const initialAuthName = syncStore.isAuthenticated ? (syncStore.user?.displayName ?? '').trim() : '';
  let activeName = $state(initialStoredName || initialAuthName);
  let gateNameInput = $state(initialStoredName || initialAuthName);
  let needsNameGate = $state(!(initialStoredName || initialAuthName));

  let connStatus = $state<ConnStatus>('idle');
  let connError = $state<string | null>(null);
  let terminalClose = $state(false);
  let reconnectAttempt = $state(0);

  let roomState = $state<import('../../shared/types').PkRoomStatePayload | null>(null);
  let activeIndex = $state(0);
  let multiDraft = $state<Record<number, string[]>>({});
  let submittingQuestion = $state<number | null>(null);
  let lastResult = $state<{
    questionIndex: number;
    correct: boolean;
    points: number;
  } | null>(null);
  let leaderboardExpanded = $state(false);
  let copiedKind = $state<'code' | 'link' | null>(null);

  let wsRef: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let advanceTimer: ReturnType<typeof setTimeout> | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let hasInitializedQuestionCursor = false;

  let myAnswersByIndex = $derived.by(() => {
    const map: Record<number, PkAnswerRecord> = {};
    if (roomState) {
      for (const rec of roomState.myAnswers) {
        map[rec.questionIndex] = rec;
      }
    }
    return map;
  });

  let isHost = $derived(Boolean(roomState && roomState.hostId === roomState.youId));
  let myPlayer = $derived(roomState?.players.find((p) => p.id === roomState?.youId) ?? null);
  let myRank = $derived.by(() => {
    if (!roomState) return 0;
    const idx = roomState.players.findIndex((p) => p.id === roomState?.youId);
    return idx >= 0 ? idx + 1 : 0;
  });
  let totalQuestions = $derived(roomState?.questionCount ?? 0);
  let answeredCount = $derived(roomState?.myAnswers.length ?? 0);
  let allAnsweredByMe = $derived(totalQuestions > 0 && answeredCount >= totalQuestions);
  let currentQuestion = $derived<PkPublicQuestion | null>(
    roomState?.questions[activeIndex] ?? null
  );
  let currentAnswerRecord = $derived<PkAnswerRecord | null>(myAnswersByIndex[activeIndex] ?? null);
  let selectedMultiKeys = $derived<string[]>(multiDraft[activeIndex] ?? []);
  let hasUnfinishedPeer = $derived(
    Boolean(roomState?.players.some((p) => p.answered < totalQuestions))
  );

  let reviewQuestions = $derived<PkReviewQuestion[]>(roomState?.reviewQuestions ?? []);

  let connLabel = $derived.by(() => {
    switch (connStatus) {
      case 'connected':
        return '已连接';
      case 'connecting':
        return '连接中…';
      case 'reconnecting':
        return `重连中 (${reconnectAttempt})`;
      case 'error':
        return '连接异常';
      default:
        return '未连接';
    }
  });

  function clearTimers() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
  }

  function sendWs(msg: PkClientMessage): boolean {
    if (!wsRef || wsRef.readyState !== WebSocket.OPEN) {
      showToast('连接未就绪，请稍候重试');
      return false;
    }
    try {
      wsRef.send(JSON.stringify(msg));
      return true;
    } catch {
      showToast('发送失败，正在重连');
      return false;
    }
  }

  function findFirstUnansweredIndex(total: number, answeredMap: Record<number, PkAnswerRecord>): number {
    for (let i = 0; i < total; i++) {
      if (!answeredMap[i]) return i;
    }
    return Math.max(0, total - 1);
  }

  function handleIncomingMessage(raw: string) {
    let msg: PkServerMessage;
    try {
      msg = JSON.parse(raw) as PkServerMessage;
    } catch {
      return;
    }

    if (msg.type === 'state') {
      const prevStatus = roomState?.status;
      roomState = msg.state;
      if (msg.state.status !== prevStatus && pkLobbyStore.connected) {
        if (msg.state.status === 'finished') {
          pkLobbyStore.setPresence({ status: 'idle', roomCode: null, room: null, bankTitle: null });
        } else if (msg.state.status === 'playing') {
          pkLobbyStore.setPresence({ status: 'playing', roomCode: null, room: null, bankTitle: null });
        }
      }
      connError = null;

      if (msg.state.status === 'playing' && (prevStatus !== 'playing' || !hasInitializedQuestionCursor)) {
        const map: Record<number, PkAnswerRecord> = {};
        for (const rec of msg.state.myAnswers) map[rec.questionIndex] = rec;
        activeIndex = findFirstUnansweredIndex(msg.state.questionCount, map);
        hasInitializedQuestionCursor = true;
      }

      if (submittingQuestion !== null) {
        const done = msg.state.myAnswers.some((a) => a.questionIndex === submittingQuestion);
        if (done) submittingQuestion = null;
      }
      return;
    }

    if (msg.type === 'result') {
      submittingQuestion = null;
      lastResult = {
        questionIndex: msg.questionIndex,
        correct: msg.correct,
        points: msg.points,
      };
      // Brief non-blocking feedback, then advance to next unanswered question automatically.
      if (advanceTimer !== null) clearTimeout(advanceTimer);
      advanceTimer = setTimeout(() => {
        advanceTimer = null;
        if (roomState?.status !== 'playing') return;
        const map: Record<number, PkAnswerRecord> = {};
        for (const rec of roomState.myAnswers) map[rec.questionIndex] = rec;
        map[msg.questionIndex] = {
          questionIndex: msg.questionIndex,
          choice: msg.choice,
          correct: msg.correct,
          points: msg.points,
          elapsedMs: 0,
          answeredAt: Date.now(),
        };
        const nextIdx = findFirstUnansweredIndex(roomState.questionCount, map);
        if (nextIdx !== activeIndex && !map[nextIdx]) {
          activeIndex = nextIdx;
        }
      }, 900);
      return;
    }

    if (msg.type === 'error') {
      submittingQuestion = null;
      if (!roomState) {
        connError = msg.message;
      }
      showToast(msg.message);
    }
  }

  $effect(() => {
    const code = normalizedCode;
    const name = activeName;
    if (needsNameGate || !code || !name) return;

    let disposed = false;
    terminalClose = false;
    hasInitializedQuestionCursor = false;
    connError = null;
    reconnectAttempt = 0;

    let generation = 0;
    const connect = async (isRetry = false) => {
      if (disposed || terminalClose) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (wsRef) {
        try {
          wsRef.close(1000, 'Reconnecting');
        } catch {
          // Ignore close errors.
        }
        wsRef = null;
      }

      connStatus = isRetry ? 'reconnecting' : 'connecting';
      const attempt = ++generation;
      try {
        await fetchPkRoomMeta(code, true);
      } catch (err) {
        if (disposed || generation !== attempt) return;
        connError = err instanceof Error ? err.message : '房间连接失败';
        connStatus = 'error';
        return;
      }
      if (disposed || generation !== attempt) return;
      const url = buildPkWsUrl(code, name, playerId);
      const ws = new WebSocket(url);
      wsRef = ws;

      ws.onopen = () => {
        if (disposed || wsRef !== ws) return;
        connStatus = 'connected';
        connError = null;
        reconnectAttempt = 0;
      };

      ws.onmessage = (event) => {
        if (disposed || wsRef !== ws || typeof event.data !== 'string') return;
        handleIncomingMessage(event.data);
      };

      ws.onerror = () => {
        if (disposed || wsRef !== ws) return;
        // Let onclose drive reconnect backoff & status transition.
      };

      ws.onclose = (event) => {
        if (disposed || wsRef !== ws) return;
        wsRef = null;

        if (TERMINAL_CLOSE_CODES.has(event.code)) {
          terminalClose = true;
          connStatus = 'error';
          if (!connError) {
            if (event.code === 4004) connError = '房间不存在或已过期';
            else if (event.code === 4009) connError = '无法加入该房间（已开始或人数已满）';
            else if (event.code === 4001) connError = '你已在其他窗口进入此房间';
          }
          return;
        }

        if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
          connStatus = 'error';
          connError = '网络连接已断开，请点击重连';
          return;
        }

        reconnectAttempt += 1;
        const delayMs = Math.min(8000, 1000 * 2 ** (reconnectAttempt - 1));
        connStatus = 'reconnecting';
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect(true);
        }, delayMs);
      };
    };

    const onOnline = () => {
      if (!disposed && !terminalClose && (!wsRef || wsRef.readyState !== WebSocket.OPEN)) {
        reconnectAttempt = 0;
        connect(true);
      }
    };
    const onVisibility = () => {
      if (
        document.visibilityState === 'visible' &&
        !disposed &&
        !terminalClose &&
        (!wsRef || wsRef.readyState !== WebSocket.OPEN)
      ) {
        reconnectAttempt = 0;
        connect(true);
      }
    };

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    connect(false);

    return () => {
      disposed = true;
      clearTimers();
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      if (wsRef) {
        try {
          wsRef.close(1000, 'Leave room');
        } catch {
          // Ignore close errors.
        }
        wsRef = null;
      }
    };
  });

  function submitNameGate(e: SubmitEvent) {
    e.preventDefault();
    const nameErr = nicknameError(gateNameInput);
    if (nameErr) { showToast(nameErr); return; }
    const cleaned = savePkName(gateNameInput || '同学');
    gateNameInput = cleaned;
    activeName = cleaned;
    needsNameGate = false;
  }

  function handleStart() {
    sendWs({ type: 'start' });
  }

  function handleForceFinish() {
    sendWs({ type: 'finish' });
  }

  function handleSelectSingleOrJudge(key: string) {
    if (!currentQuestion || currentAnswerRecord || submittingQuestion !== null) return;
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    submittingQuestion = currentQuestion.index;
    sendWs({ type: 'answer', questionIndex: currentQuestion.index, choice: key });
  }

  function handleToggleMulti(key: string) {
    if (!currentQuestion || currentAnswerRecord || submittingQuestion !== null) return;
    const norm = key.trim().toUpperCase();
    const cur = multiDraft[currentQuestion.index] ?? [];
    const exists = cur.includes(norm);
    const next = exists ? cur.filter((k) => k !== norm) : [...cur, norm];
    multiDraft = { ...multiDraft, [currentQuestion.index]: next };
  }

  function handleSubmitMulti() {
    if (!currentQuestion || currentAnswerRecord || submittingQuestion !== null) return;
    const choice = multiDraft[currentQuestion.index] ?? [];
    if (choice.length === 0) return;
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    submittingQuestion = currentQuestion.index;
    sendWs({ type: 'answer', questionIndex: currentQuestion.index, choice });
  }

  function jumpToQuestion(idx: number) {
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    activeIndex = idx;
  }

  function goNextUnanswered() {
    if (!roomState) return;
    const next = findFirstUnansweredIndex(roomState.questionCount, myAnswersByIndex);
    jumpToQuestion(next);
  }

  async function copyText(text: string, kind: 'code' | 'link') {
    try {
      await navigator.clipboard.writeText(text);
      copiedKind = kind;
      if (copyTimer !== null) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedKind = null;
      }, 1800);
      showToast(kind === 'code' ? '已复制房间码' : '已复制邀请链接');
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  }

  function getOptionClass(
    question: PkPublicQuestion,
    optKey: string,
    record: PkAnswerRecord | null
  ): string {
    const norm = optKey.trim().toUpperCase();
    if (record) {
      const picked = record.choice.includes(norm);
      if (picked) {
        return record.correct ? 'opt-item is-readonly opt-correct' : 'opt-item is-readonly opt-wrong';
      }
      return 'opt-item is-readonly opt-dim';
    }
    if (question.type === 'multi') {
      return selectedMultiKeys.includes(norm) ? 'opt-item selected' : 'opt-item';
    }
    return 'opt-item';
  }

  function getReviewOptionClass(
    question: PkReviewQuestion,
    optKey: string,
    record: PkAnswerRecord | undefined
  ): string {
    const norm = optKey.trim().toUpperCase();
    const expectedList = (
      Array.isArray(question.correctAnswer) ? question.correctAnswer : [question.correctAnswer]
    ).map((k) => String(k).trim().toUpperCase());
    const isCorrect = expectedList.includes(norm);
    const isSelected = record?.choice.includes(norm) ?? false;

    if (question.type === 'multi') {
      if (isCorrect && isSelected) return 'opt-item is-readonly opt-correct';
      if (isCorrect && !isSelected) return 'opt-item is-readonly opt-missed';
      if (!isCorrect && isSelected) return 'opt-item is-readonly opt-wrong';
      return 'opt-item is-readonly';
    }
    if (isCorrect) return 'opt-item is-readonly opt-correct';
    if (isSelected && !isCorrect) return 'opt-item is-readonly opt-wrong';
    return 'opt-item is-readonly opt-dim';
  }

  function resolveAnalysisText(q: PkReviewQuestion): string {
    const detail = q.answerFormats?.detail?.trim();
    if (detail) return detail;
    const pts = q.answerFormats?.points?.filter((p) => p.trim()) ?? [];
    if (pts.length > 0) return pts.map((p) => `- ${p}`).join('\n');
    return q.answerFormats?.brief?.trim() ?? '';
  }

  function handleManualRetry() {
    terminalClose = false;
    connError = null;
    reconnectAttempt = 0;
    // Trigger effect re-run via brief state reset isn't needed; reload cleanly preserves localStorage playerId.
    if (typeof window !== 'undefined') window.location.reload();
  }
</script>

<header class="topbar">
  <div class="topbar-inner">
    <div class="brand-group">
      <button type="button" class="btn btn-sm" onclick={onExit}>
        ← 返回
      </button>
      <button
        type="button"
        class="pk-code-pill"
        title="点击复制房间码"
        onclick={() => void copyText(normalizedCode, 'code')}
      >
        <span class="pk-code-label">房间</span>
        <strong class="pk-code-value">{normalizedCode}</strong>
      </button>
    </div>

    <div class="pk-topbar-status" aria-live="polite">
      <span
        class={`pk-conn-dot is-${connStatus}`}
        aria-hidden="true"
      ></span>
      <span class="pk-conn-text">{connLabel}</span>
    </div>
  </div>
</header>

<main class="page-container pk-page" id="main-content">
  {#if needsNameGate}
    <section class="pk-center-card" aria-labelledby="pkGateHeading">
      <h1 id="pkGateHeading" class="pk-hero-title">加入 PK 房间</h1>
      <p class="pk-hero-sub">房间码 <strong class="pk-mono">{normalizedCode}</strong>，输入昵称即可直接开始</p>
      <form class="pk-gate-form" onsubmit={submitNameGate}>
        <label for="pk-gate-name" class="pk-label">你的昵称</label>
        <input
          id="pk-gate-name"
          type="text"
          class="pk-input"
          maxlength="20"
          placeholder="例如：阿明"
          bind:value={gateNameInput}
        />
        <button type="submit" class="btn btn-primary pk-btn-full">
          进入房间
        </button>
      </form>
    </section>
  {:else if connError && !roomState}
    <section class="empty-state">
      <div class="empty-state-icon is-error" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      </div>
      <p class="empty-state-title">{connError}</p>
      <p class="empty-state-hint">请确认房间码是否正确，或重新创建一间 PK 房间。</p>
      <div class="pk-empty-actions">
        <button type="button" class="btn" onclick={onExit}>{pkLobbyStore.connected ? '返回大厅' : '返回书架'}</button>
        {#if !terminalClose}
          <button type="button" class="btn btn-primary" onclick={handleManualRetry}>重试连接</button>
        {/if}
      </div>
    </section>
  {:else if !roomState}
    <section class="pk-center-card" role="status">
      <p class="pk-hero-sub">正在进入房间 {normalizedCode}…</p>
    </section>
  {:else if roomState.status === 'lobby'}
    <!-- ==================== 大厅 ==================== -->
    <section class="pk-lobby">
      <div class="pk-lobby-hero">
        <span class="pk-eyebrow">联机 PK 大厅</span>
        <div class="pk-big-code-row">
          <h1 class="pk-big-code pk-mono">{roomState.roomCode}</h1>
        </div>
        <p class="pk-hero-sub">
          {roomState.bankTitle} · {roomState.questionCount} 道客观题
        </p>

        <div class="pk-lobby-actions">
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => void copyText(roomState!.roomCode, 'code')}
          >
            {copiedKind === 'code' ? '已复制房间码' : '复制房间码'}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => void copyText(window.location.href, 'link')}
          >
            {copiedKind === 'link' ? '已复制链接' : '复制邀请链接'}
          </button>
        </div>
      </div>

      <section class="settings-group pk-player-panel" aria-label="房间成员">
        <div class="pk-panel-head">
          <h2 class="pk-panel-title">已加入（{roomState.players.length}/12）</h2>
          <span class="pk-panel-hint">答对 100 分 + 最高 50 速度分</span>
        </div>
        <ul class="pk-player-list">
          {#each roomState.players as p (p.id)}
            <li class="pk-player-row">
              <div class="pk-player-info">
                <span class="pk-online-dot" class:is-online={p.connected} aria-hidden="true"></span>
                <span class="pk-player-name truncate">{p.name}</span>
                {#if p.id === roomState.hostId}
                  <span class="pk-tag is-host">房主</span>
                {/if}
                {#if p.id === roomState.youId}
                  <span class="pk-tag">我</span>
                {/if}
              </div>
              <span class="pk-player-state">
                {p.connected ? '在线' : '重连中'}
              </span>
            </li>
          {/each}
        </ul>
      </section>

      <div class="pk-lobby-cta">
        {#if isHost}
          <button
            type="button"
            class="btn btn-primary pk-btn-cta"
            disabled={connStatus !== 'connected' || roomState.players.filter((p) => p.connected).length < 2}
            onclick={handleStart}
          >
            {roomState.players.filter((p) => p.connected).length < 2 ? '等待对手加入' : '开始对战'}
          </button>
        {:else}
          <p class="pk-waiting-note" role="status">等待房主开始对战…</p>
        {/if}
      </div>
    </section>
  {:else if roomState.status === 'playing'}
    <!-- ==================== 答题阶段 ==================== -->
    <div class="pk-battle-layout">
      <!-- 移动端顶部精简实时排行条 -->
      <section class="pk-mobile-board" aria-label="实时排行榜">
        <button
          type="button"
          class="pk-mobile-board-toggle"
          aria-expanded={leaderboardExpanded}
          onclick={() => (leaderboardExpanded = !leaderboardExpanded)}
        >
          <span class="pk-mobile-rank">
            第 <strong>{myRank}</strong> 名 · <strong>{myPlayer?.score ?? 0}</strong> 分
          </span>
          <span class="pk-mobile-progress">
            {answeredCount}/{totalQuestions} 题 · {leaderboardExpanded ? '收起排行' : `实时排行 (${roomState.players.length})`}
          </span>
        </button>

        {#if leaderboardExpanded}
          <ul class="pk-leader-list is-compact">
            {#each roomState.players as p, idx (p.id)}
              <li class="pk-leader-row" class:is-me={p.id === roomState.youId}>
                <span class="pk-leader-rank">{idx + 1}</span>
                <span class="pk-online-dot" class:is-online={p.connected} aria-hidden="true"></span>
                <span class="pk-leader-name truncate">{p.name}</span>
                <span class="pk-leader-prog">{p.answered}/{totalQuestions}</span>
                <strong class="pk-leader-score">{p.score}</strong>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <!-- 主答题区 -->
      <div class="pk-battle-main">
        <div class="pk-step-strip" role="navigation" aria-label="题目进度">
          {#each roomState.questions as q (q.index)}
            {@const rec = myAnswersByIndex[q.index]}
            <button
              type="button"
              class="pk-step-pill"
              class:is-active={activeIndex === q.index}
              class:is-correct={rec?.correct === true}
              class:is-wrong={rec?.correct === false}
              aria-current={activeIndex === q.index ? 'step' : undefined}
              onclick={() => jumpToQuestion(q.index)}
            >
              {q.index + 1}
            </button>
          {/each}
        </div>

        {#if allAnsweredByMe && (!currentQuestion || currentAnswerRecord)}
          <section class="pk-wait-card">
            <h1 class="pk-wait-title">已全部作答</h1>
            <p class="pk-hero-sub">
              当前得分 <strong>{myPlayer?.score ?? 0}</strong> 分 · 答对 {myPlayer?.correct ?? 0}/{totalQuestions} 题
            </p>
            <p class="pk-waiting-note">
              等待其他玩家完成，全部答完后自动揭晓答案与解析…
            </p>
            {#if isHost && hasUnfinishedPeer}
              <button
                type="button"
                class="btn btn-sm"
                onclick={handleForceFinish}
              >
                提前结束并结算
              </button>
            {/if}
          </section>
        {/if}

        {#if currentQuestion && !(allAnsweredByMe && currentAnswerRecord && lastResult?.questionIndex !== activeIndex)}
          <article class="pk-question-card">
            <div class="pk-q-head">
              <div class="pk-q-meta">
                <span class="quiz-type-chip">{PK_TYPE_LABELS[currentQuestion.type]}</span>
                <span class="pk-q-index">第 {currentQuestion.index + 1} / {totalQuestions} 题</span>
              </div>
              {#if currentQuestion.topic}
                <span class="pk-q-topic truncate">{currentQuestion.topic}</span>
              {/if}
            </div>

            <RichText text={currentQuestion.stem} class="drill-stem" />

            {#if currentQuestion.type === 'single' || currentQuestion.type === 'judge'}
              <div
                class="opt-list"
                class:tf-grid={currentQuestion.type === 'judge' && currentQuestion.options.length === 2}
              >
                {#each currentQuestion.options as opt (opt.key)}
                  <button
                    type="button"
                    class={getOptionClass(currentQuestion, opt.key, currentAnswerRecord)}
                    disabled={Boolean(currentAnswerRecord) || submittingQuestion === currentQuestion.index}
                    onclick={() => handleSelectSingleOrJudge(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text"><AiMathText text={opt.text} /></span>
                  </button>
                {/each}
              </div>
            {:else}
              <div class="opt-list is-multi">
                {#each currentQuestion.options as opt (opt.key)}
                  <button
                    type="button"
                    class={getOptionClass(currentQuestion, opt.key, currentAnswerRecord)}
                    disabled={Boolean(currentAnswerRecord) || submittingQuestion === currentQuestion.index}
                    onclick={() => handleToggleMulti(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text"><AiMathText text={opt.text} /></span>
                  </button>
                {/each}
              </div>

              {#if !currentAnswerRecord}
                <div class="pk-multi-submit-row">
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={selectedMultiKeys.length === 0 || submittingQuestion === currentQuestion.index}
                    onclick={handleSubmitMulti}
                  >
                    {submittingQuestion === currentQuestion.index
                      ? '判分中…'
                      : `提交多选 (${selectedMultiKeys.length})`}
                  </button>
                </div>
              {/if}
            {/if}

            {#if currentAnswerRecord}
              <div
                class="pk-feedback-bar"
                class:is-correct={currentAnswerRecord.correct}
                class:is-wrong={!currentAnswerRecord.correct}
                role="status"
                aria-live="polite"
              >
                <span>
                  {currentAnswerRecord.correct
                    ? `回答正确 · +${currentAnswerRecord.points} 分`
                    : '回答错误 · +0 分'}
                </span>
                {#if !allAnsweredByMe}
                  <button
                    type="button"
                    class="btn btn-sm"
                    onclick={goNextUnanswered}
                  >
                    下一题 →
                  </button>
                {/if}
              </div>
            {/if}
          </article>
        {/if}
      </div>

      <!-- 桌面侧边实时排行榜 -->
      <aside class="pk-sidebar" aria-label="实时排行榜">
        <div class="settings-group pk-leader-panel">
          <div class="pk-panel-head">
            <h2 class="pk-panel-title">实时排行榜</h2>
            <span class="pk-panel-hint">{answeredCount}/{totalQuestions}</span>
          </div>
          <ul class="pk-leader-list">
            {#each roomState.players as p, idx (p.id)}
              <li class="pk-leader-row" class:is-me={p.id === roomState.youId}>
                <span class="pk-leader-rank">{idx + 1}</span>
                <span class="pk-online-dot" class:is-online={p.connected} aria-hidden="true"></span>
                <span class="pk-leader-name truncate">{p.name}</span>
                <span class="pk-leader-prog">{p.answered}/{totalQuestions}</span>
                <strong class="pk-leader-score">{p.score}</strong>
              </li>
            {/each}
          </ul>
        </div>
      </aside>
    </div>
  {:else}
    <!-- ==================== 结算阶段 ==================== -->
    <div class="pk-finish-wrap">
      <section class="pk-finish-hero">
        <span class="pk-eyebrow">对战结算</span>
        <h1 class="pk-hero-title">
          {#if roomState.players[0]}
            冠军：{roomState.players[0].name}
          {:else}
            本局已结束
          {/if}
        </h1>
        <p class="pk-hero-sub">
          {roomState.bankTitle} · {roomState.questionCount} 题
        </p>

        <div class="pk-finish-actions">
          <button type="button" class="btn" onclick={onExit}>{pkLobbyStore.connected ? '返回大厅' : '返回书架'}</button>
          <button
            type="button"
            class="btn btn-primary"
            onclick={() => onCreateAgain(roomState!.bankId)}
          >
            再来一局
          </button>
        </div>
      </section>

      <section class="settings-group pk-player-panel" aria-label="最终排行榜">
        <div class="pk-panel-head">
          <h2 class="pk-panel-title">最终排名</h2>
          <span class="pk-panel-hint">同分按正确数与用时排序</span>
        </div>
        <ul class="pk-leader-list">
          {#each roomState.players as p, idx (p.id)}
            <li class="pk-leader-row is-final" class:is-me={p.id === roomState.youId}>
              <span class="pk-leader-rank" class:is-top={idx === 0}>{idx + 1}</span>
              <span class="pk-leader-name truncate">
                {p.name}
                {#if p.id === roomState.youId}
                  <span class="pk-tag">我</span>
                {/if}
              </span>
              <span class="pk-leader-prog">
                对 {p.correct}/{totalQuestions} · {formatElapsedMs(p.totalTimeMs)}
              </span>
              <strong class="pk-leader-score">{p.score} 分</strong>
            </li>
          {/each}
        </ul>
      </section>

      <section class="pk-review-section" aria-labelledby="pkReviewHeading">
        <h2 id="pkReviewHeading" class="shelf-group-title">题目核对与解析</h2>
        <div class="pk-review-list">
          {#each reviewQuestions as q (q.index)}
            {@const rec = myAnswersByIndex[q.index]}
            {@const analysis = resolveAnalysisText(q)}
            <article class="pk-review-card">
              <div class="pk-q-head">
                <div class="pk-q-meta">
                  <span class="quiz-type-chip">{PK_TYPE_LABELS[q.type]}</span>
                  <span class="pk-q-index">第 {q.index + 1} 题</span>
                </div>
                {#if rec}
                  <span class="pk-review-badge" class:is-correct={rec.correct} class:is-wrong={!rec.correct}>
                    {rec.correct ? `答对 +${rec.points}` : '答错'}
                  </span>
                {:else}
                  <span class="pk-review-badge">未作答</span>
                {/if}
              </div>

              <RichText text={q.stem} class="q-stem" />

              <div
                class="opt-list"
                class:is-multi={q.type === 'multi'}
                class:tf-grid={q.type === 'judge' && q.options.length === 2}
              >
                {#each q.options as opt (opt.key)}
                  <div class={getReviewOptionClass(q, opt.key, rec)}>
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text"><AiMathText text={opt.text} /></span>
                  </div>
                {/each}
              </div>

              <div class="pk-review-answer">
                <div class="pk-review-answer-line">
                  <span>正确答案：<strong>{formatPkAnswerLabel(q.type, q.correctAnswer)}</strong></span>
                  {#if rec}
                    <span class="pk-review-mine">你的选择：{formatPkAnswerLabel(q.type, rec.choice)}</span>
                  {/if}
                </div>
                {#if analysis}
                  <RichText text={analysis} class="pk-review-analysis" />
                {/if}
              </div>
            </article>
          {/each}
        </div>
      </section>
    </div>
  {/if}
</main>
