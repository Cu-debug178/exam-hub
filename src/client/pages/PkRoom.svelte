<script lang="ts">
  import { online } from 'svelte/reactivity/window';
  import { networkButton } from '../lib/online-status';
  import { overlayStack } from '../lib/overlay-stack';
  import { untrack } from 'svelte';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey as normKey } from '../../shared/option-mapping';
  import { PkClockEstimator } from '../../shared/pk-clock';
  import { mergeRaceDelta } from '../../shared/pk-delta';
  import type {
    PkAnswerKey,
    PkAnswerRecord,
    PkClientMessage,
    PkDuelPlayerState,
    PkPublicQuestion,
    PkReviewQuestion,
    PkRoomStatePayload,
    PkRoundPlayerResult,
    PkRoundResult,
    PkServerMessage,
  } from '../../shared/types';
  import { getCachedExamBank } from '../lib/banks';
  import RichText from '../components/RichText.svelte';
  import { featureStore } from '../lib/features.svelte';
  import { showToast } from '../lib/modern-ui';
  import { isAppShell, requestJson } from '../lib/platform-adapter';
  import {
    openPkRoomSocket,
    fetchPkRoomMeta,
    formatElapsedMs,
    formatPkAnswerLabel,
    getPkRoomSession,
    getSavedPkName,
    nicknameError,
    normalizeRoomCode,
    PK_RESUME_TIMEOUT_MS,
    PK_TYPE_LABELS,
    pkReconnectDelayMs,
    resetPkRoomSession,
    savePkName,
    savePkRoomSession,
  } from '../lib/pk';
  import { pkLobbyStore } from '../lib/pk-lobby.svelte';
  import { normalizeKeyEvent, resolveOptionByShortcut } from '../lib/shortcuts';
  import {
    isPkMuted,
    playPkSfx,
    setPkMuted,
    unlockPkSfx,
    type PkSfxEvent,
  } from '../lib/pk-sfx';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    roomCode: string;
    settingsOpen: boolean;
    onOpenAdminOptions: () => void;
    onExit: () => void;
    onCreateAgain: (bankId: string) => void;
  }

  interface ArenaFighter {
    id: string;
    name: string;
    hp: number;
    streak: number;
    connected: boolean;
    answered: boolean;
  }

  let { roomCode, settingsOpen, onOpenAdminOptions, onExit, onCreateAgain }: Props = $props();

  const TERMINAL_CLOSE_CODES = new Set([4001, 4004, 4009]);
  const MAX_RECONNECT_ATTEMPTS = 8;

  type ConnStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';
  const CLOCK_BURST_COUNT = 5;
  const CLOCK_BURST_INTERVAL_MS = 200;
  const CLOCK_INTERVAL_MS = 10_000;
  const CLOCK_PING_TTL_MS = 10_000;

  let normalizedCode = $derived(normalizeRoomCode(roomCode));

  // Direct-link visitors without a saved nickname (and logged out) confirm their nickname first.
  const initialStoredName = getSavedPkName();
  const initialAuthName = syncStore.isAuthenticated ? (syncStore.user?.displayName ?? '').trim() : '';
  let activeName = $state(initialStoredName || initialAuthName);
  let gateNameInput = $state(initialStoredName || initialAuthName);
  let needsNameGate = $state(!(initialStoredName || initialAuthName));

  let connStatus = $state<ConnStatus>('idle');
  let connError = $state<string | null>(null);
  let reconnectAttempt = $state(0);

  let roomState = $state<PkRoomStatePayload | null>(null);
  const widgets = $derived(roomState ? getCachedExamBank(roomState.bankId)?.widgets : undefined);
  let activeIndex = $state(0);
  let multiDraft = $state<Record<number, string[]>>({});
  // 决斗回合未揭晓前 myAnswers 不含本回合记录，本地保留展示 key 以便锁定态高亮已选项。
  let localDisplayChoices = $state<Record<number, string[]>>({});
  let submittingQuestion = $state<number | null>(null);
  let lastResult = $state<{
    questionIndex: number;
    correct: boolean;
    points: number;
  } | null>(null);
  let leaderboardExpanded = $state(false);
  let copiedKind = $state<'code' | 'link' | null>(null);

  let sfxMuted = $state(isPkMuted());
  const clock = new PkClockEstimator();
  let duelNowMs = $state(0);
  let clockPingId = 0;
  const pendingClockPings = new Map<number, { socket: WebSocket; t0: number; sentMonoMs: number }>();
  let clockSyncSocket = $state.raw<WebSocket | null>(null);

  let wsRef: WebSocket | null = null;
  let awaitingResync = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let advanceTimer: ReturnType<typeof setTimeout> | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let hasInitializedQuestionCursor = false;
  let lastTickKey = '';

  function defaultDuelMaxHp(questionCount: number): number {
    if (questionCount <= 5) return 600;
    if (questionCount <= 10) return 1000;
    return 1600;
  }

  function toggleMute() {
    sfxMuted = !sfxMuted;
    setPkMuted(sfxMuted);
    if (!sfxMuted) unlockPkSfx();
  }

  function triggerSfx(event: PkSfxEvent, opts?: { step?: number }) {
    if (!featureStore.flags.pk_sfx || sfxMuted) return;
    playPkSfx(event, opts);
  }

  let isDuel = $derived((roomState?.mode ?? 'race') === 'duel');
  let duelState = $derived(roomState?.duel ?? null);
  let duelMaxHp = $derived(duelState?.maxHp ?? defaultDuelMaxHp(roomState?.questionCount ?? 10));

  // 只订阅对战模式，房间快照与倒计时更新不重复请求绘制器。
  const loadArena = () => import('../components/PkArena.svelte').then((m) => m.default);
  let arenaComponent = $derived(isDuel ? loadArena() : null);
  let arenaPhase = $derived<'lobby' | 'countdown' | 'round' | 'reveal' | 'finished' | null>(
    !roomState || !isDuel || roomState.status === 'playing' ? null : roomState.status
  );

  // 决斗期间以 duel.players 为左右顺序基准，避免排行榜按分数重排导致双方在擂台上左右跳边。
  let arenaSides = $derived.by((): { left: ArenaFighter | null; right: ArenaFighter | null } => {
    if (!roomState || !isDuel) return { left: null, right: null };
    const playerMap = new Map(roomState.players.map((p) => [p.id, p]));
    if (duelState && duelState.players.length > 0) {
      const fighters = duelState.players.slice(0, 2).map((dp): ArenaFighter => {
        const base = playerMap.get(dp.id);
        return {
          id: dp.id,
          name: base?.name ?? '对手',
          hp: dp.hp,
          streak: dp.streak,
          connected: base?.connected ?? false,
          answered: dp.answeredThisRound,
        };
      });
      return { left: fighters[0] ?? null, right: fighters[1] ?? null };
    }
    const standby = roomState.players.slice(0, 2).map((p): ArenaFighter => ({
      id: p.id,
      name: p.name,
      hp: duelMaxHp,
      streak: 0,
      connected: p.connected,
      answered: false,
    }));
    return { left: standby[0] ?? null, right: standby[1] ?? null };
  });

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
  let connectedCount = $derived(roomState?.players.filter((p) => p.connected).length ?? 0);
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

  let duelQuestion = $derived<PkPublicQuestion | null>(duelState?.currentQuestion ?? null);
  let myDuelState = $derived<PkDuelPlayerState | null>(
    duelState?.players.find((p) => p.id === roomState?.youId) ?? null
  );
  let opponentDuelState = $derived<PkDuelPlayerState | null>(
    duelState?.players.find((p) => p.id !== roomState?.youId) ?? null
  );
  let myDuelAnswered = $derived(Boolean(myDuelState?.answeredThisRound));
  let duelSelectedMultiKeys = $derived<string[]>(
    duelQuestion ? multiDraft[duelQuestion.index] ?? [] : []
  );
  let duelLastResult = $derived<PkRoundResult | null>(duelState?.lastResult ?? null);
  let myDuelRoundResult = $derived<PkRoundPlayerResult | null>(
    duelLastResult?.results.find((r) => r.playerId === roomState?.youId) ?? null
  );
  let oppDuelRoundResult = $derived<PkRoundPlayerResult | null>(
    duelLastResult?.results.find((r) => r.playerId !== roomState?.youId) ?? null
  );
  let duelWinnerPlayer = $derived(
    duelState?.winnerId
      ? roomState?.players.find((p) => p.id === duelState.winnerId) ?? null
      : null
  );

  let duelRemainingMs = $derived.by(() => {
    if (!duelState?.phaseEndsAt) return 0;
    return Math.max(0, duelState.phaseEndsAt - duelNowMs);
  });
  let duelRemainingSec = $derived(Math.ceil(duelRemainingMs / 1000));
  let duelAnswerLocked = $derived(roomState?.status !== 'round' ||
    !duelQuestion || myDuelAnswered || submittingQuestion !== null || duelRemainingMs <= 0);

  // 竞速模式气势条：展示自己与第一名（若自己第一则与第二名）的进度及分差。
  let raceLeader = $derived(roomState?.players[0] ?? null);
  let raceRival = $derived.by(() => {
    if (!roomState || roomState.players.length < 2) return null;
    if (roomState.players[0]?.id === roomState.youId) {
      return roomState.players[1] ?? null;
    }
    return roomState.players[0] ?? null;
  });
  let raceMyPct = $derived(
    totalQuestions > 0 ? Math.min(100, Math.round(((myPlayer?.answered ?? 0) / totalQuestions) * 100)) : 0
  );
  let raceRivalPct = $derived(
    totalQuestions > 0 && raceRival
      ? Math.min(100, Math.round((raceRival.answered / totalQuestions) * 100))
      : 0
  );

  let rematchRequestedBy = $derived(
    roomState?.rematchRequestedBy ?? roomState?.duel?.rematchRequestedBy ?? null
  );
  let rematchRequester = $derived(
    rematchRequestedBy
      ? roomState?.players.find((p) => p.id === rematchRequestedBy) ?? null
      : null
  );
  let isMyRematchRequest = $derived(
    Boolean(rematchRequestedBy && rematchRequestedBy === roomState?.youId)
  );
  let hasIncomingRematch = $derived(
    Boolean(rematchRequestedBy && rematchRequestedBy !== roomState?.youId)
  );

  let reviewQuestions = $derived<PkReviewQuestion[]>(roomState?.reviewQuestions ?? []);

  // 只使用当前 WebSocket 确认过的席位，避免自愈或其他标签页换号时错用凭证。
  let confirmedSession = $state<ReturnType<typeof getPkRoomSession> | null>(null);
  // 竞速每局只取一次，决斗逐回合取。其他玩家触发的 state 广播不能重发请求或重置计时。
  let answerScope = $derived.by(() => {
    if (!syncStore.isAdmin || !(syncStore.adminAutoAnswer || syncStore.adminHighlight) ||
        !confirmedSession?.token || connStatus !== 'connected' || roomState?.roomCode !== normalizedCode ||
        roomState.youId !== confirmedSession.playerId || !roomState.startedAt) return null;
    if (roomState.status !== 'playing' && roomState.status !== 'round') return null;
    return [normalizedCode, roomState.youId, roomState.startedAt, duelQuestion?.index ?? 'race', syncStore.user?.id].join('/');
  });
  let answerKey = $state<PkAnswerKey | null>(null);
  let autoSent = $state<number | null>(null);

  $effect(() => {
    const scope = answerScope;
    answerKey = null;
    autoSent = null;
    if (!scope || !confirmedSession) return;
    const controller = new AbortController();
    void requestJson<PkAnswerKey>('/api/pk/' + normalizedCode + '/answer-key', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({ playerId: confirmedSession.playerId, sessionToken: confirmedSession.token }),
    }).then((key) => {
      if (!controller.signal.aborted && scope === answerScope && key.startedAt === roomState?.startedAt) {
        answerKey = key;
      }
    }).catch(() => {
      if (!controller.signal.aborted && scope === answerScope) showToast('本次未获取到答案，可手动作答');
    });
    return () => controller.abort();
  });

  let autoTarget = $derived.by(() => {
    if (!answerScope || !syncStore.adminAutoAnswer || !answerKey || settingsOpen ||
        submittingQuestion !== null) return null;
    if (isDuel) return duelAnswerLocked ? null : duelQuestion?.index ?? null;
    if (allAnsweredByMe) return null;
    return currentAnswerRecord ? findFirstUnansweredIndex(totalQuestions, myAnswersByIndex) : activeIndex;
  });

  $effect(() => {
    const index = autoTarget;
    // ACK 先于状态广播到达，不能在两帧之间重复提交。
    if (index === null || index === autoSent) return;
    const keys = answerKey?.choices[index];
    if (!keys?.length) return;
    const timer = setTimeout(() => {
      if (autoTarget !== index || !answerScope) return;
      if (!isDuel && activeIndex !== index) jumpToQuestion(index);
      if (submitChoices(index, keys)) autoSent = index;
    }, 180);
    return () => clearTimeout(timer);
  });

  // 顶栏已有主动离房入口。对局中仅拦壳层误触，设置等弹层仍先关，不改变重连与退出流程。
  const inBattle = $derived(isActiveBattleStatus(roomState?.status));
  $effect(() => {
    if (inBattle) return overlayStack.protectRoute(() => showToast('对局进行中，可点左上角「返回」离开'));
  });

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

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearTimers() {
    clearReconnectTimer();
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  }

  function resetMatchLocalState() {
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    activeIndex = 0;
    multiDraft = {};
    localDisplayChoices = {};
    submittingQuestion = null;
    lastResult = null;
    leaderboardExpanded = false;
    hasInitializedQuestionCursor = false;
    lastTickKey = '';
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

  function localClockNow(): number {
    // 保留墙钟纪元，走时用单调时钟，避免系统改时让倒数突跳或污染采样。
    return performance.timeOrigin + performance.now();
  }

  function getClockOffsetMs(localNowMs: number): number {
    return clock.serverNow(localNowMs) - localNowMs;
  }

  function refreshDuelClock(): number {
    return (duelNowMs = clock.serverNow(localClockNow()));
  }

  function handleClockPong(msg: Extract<PkServerMessage, { type: 'clock_pong' }>) {
    const receivedMonoMs = performance.now();
    const ping = pendingClockPings.get(msg.id);
    if (!ping || ping.socket !== wsRef || msg.t0 !== ping.t0) return;
    pendingClockPings.delete(msg.id);
    const elapsedMs = receivedMonoMs - ping.sentMonoMs;
    if (elapsedMs < 0 || elapsedMs > CLOCK_PING_TTL_MS) return;
    if (clock.addSample(ping.t0, msg.t1, msg.t2, ping.t0 + elapsedMs) && duelState) refreshDuelClock();
  }

  function findFirstUnansweredIndex(total: number, answeredMap: Record<number, PkAnswerRecord>): number {
    for (let i = 0; i < total; i++) {
      if (!answeredMap[i]) return i;
    }
    return Math.max(0, total - 1);
  }

  function isActiveBattleStatus(status: PkRoomStatePayload['status'] | undefined): boolean {
    return status === 'playing' || status === 'countdown' || status === 'round' || status === 'reveal';
  }

  function handleStateTransitionSfx(prev: PkRoomStatePayload | null, next: PkRoomStatePayload) {
    // 首次拉到状态（例如刷新重连进房）不补播历史跃迁音效，避免噪音。
    if (!prev) return;

    const prevRematch = prev.rematchRequestedBy ?? prev.duel?.rematchRequestedBy ?? null;
    const nextRematch = next.rematchRequestedBy ?? next.duel?.rematchRequestedBy ?? null;
    if (nextRematch && nextRematch !== prevRematch && nextRematch !== next.youId) {
      triggerSfx('invite');
    }

    if (next.mode === 'duel' && next.duel) {
      if (
        next.status === 'round' &&
        (prev.status !== 'round' || prev.duel?.roundIndex !== next.duel.roundIndex)
      ) {
        triggerSfx('question');
      }

      if (
        next.status === 'reveal' &&
        (prev.status !== 'reveal' ||
          prev.duel?.lastResult?.questionIndex !== next.duel.lastResult?.questionIndex)
      ) {
        const res = next.duel.lastResult;
        if (res) {
          const myRes = res.results.find((r) => r.playerId === next.youId);
          if (res.ko) {
            triggerSfx('ko');
          } else if (myRes?.correct) {
            triggerSfx(myRes.streakAfter >= 3 ? 'combo' : 'hit');
          } else {
            triggerSfx('wrong');
          }
        }
      }

      if (next.status === 'finished' && prev.status !== 'finished') {
        if (next.duel.winnerId === next.youId) {
          triggerSfx('win');
        } else if (next.duel.ko && prev.status !== 'reveal') {
          triggerSfx('ko');
        }
      }
      return;
    }

    if (next.status === 'finished' && prev.status !== 'finished') {
      if (next.players[0]?.id === next.youId) {
        triggerSfx('win');
      }
    }
  }

  function handleIncomingMessage(msg: PkServerMessage) {
    if (msg.type === 'clock_pong') {
      handleClockPong(msg);
      return;
    }

    if (msg.type === 'race_delta') {
      if (awaitingResync) return;
      const next = mergeRaceDelta(roomState, msg);
      if (!next) {
        // 等个人快照覆盖缺口，期间不叠加后续帧，也不重复请求。
        awaitingResync = sendWs({ type: 'resync' });
        return;
      }
      if (next === roomState) return;
      roomState = next;
      if (msg.myAnswer && msg.myAnswer.questionIndex === submittingQuestion) {
        handleRaceResult(msg.myAnswer);
      }
      return;
    }

    if (msg.type === 'answer_ack') {
      if (submittingQuestion === msg.questionIndex) {
        submittingQuestion = null;
      }
      return;
    }

    if (msg.type === 'state') {
      awaitingResync = false;
      const prev = roomState;
      const next = msg.state;

      // 房内重赛开始（finished -> 新开局，或 startedAt 变化）时清空上一局本地作答缓存。
      const isRematchRestart =
        Boolean(prev) &&
        ((prev!.status === 'finished' && next.status !== 'finished') ||
          (prev!.startedAt !== null &&
            next.startedAt !== null &&
            prev!.startedAt !== next.startedAt));
      if (isRematchRestart) {
        resetMatchLocalState();
      }

      if (next.duel) {
        const localNow = localClockNow();
        clock.seed(next.duel.serverNow, localNow);
        duelNowMs = clock.serverNow(localNow);
        if (prev?.duel?.roundIndex !== next.duel.roundIndex) {
          submittingQuestion = null;
          lastTickKey = '';
        }
      }

      roomState = next;
      connError = null;

      if (submittingQuestion !== null) {
        const answer = next.myAnswers.find((a) => a.questionIndex === submittingQuestion);
        const doneInDuel = next.mode === 'duel' && next.duel?.roundIndex === submittingQuestion &&
          next.duel.players.find((p) => p.id === next.youId)?.answeredThisRound;
        // 丢失的个人回执也可能直接被终局快照补齐。先反馈本题，再播胜负，重连不补播历史题。
        if (answer && next.mode === 'race' && prev?.seq !== undefined &&
            prev.startedAt === next.startedAt && prev.youId === next.youId) {
          handleRaceResult(answer);
        } else if (answer || doneInDuel) {
          submittingQuestion = null;
        }
      }
      handleStateTransitionSfx(prev, next);

      // 大厅断线重试期间也记住开赛或结算，避免重连又挂牌。邀请直达时大厅仍为 idle。
      if (next.status !== prev?.status && pkLobbyStore.connStatus !== 'idle') {
        if (next.status === 'finished') {
          pkLobbyStore.setPresence({ status: 'idle', roomCode: null, room: null, bankTitle: null });
        } else if (isActiveBattleStatus(next.status) && !isActiveBattleStatus(prev?.status)) {
          pkLobbyStore.setPresence({ status: 'playing', roomCode: null, room: null, bankTitle: null });
        }
      }

      if (next.status === 'playing' && (prev?.status !== 'playing' || !hasInitializedQuestionCursor)) {
        const map: Record<number, PkAnswerRecord> = {};
        for (const rec of next.myAnswers) map[rec.questionIndex] = rec;
        activeIndex = findFirstUnansweredIndex(next.questionCount, map);
        hasInitializedQuestionCursor = true;
      }

      return;
    }

    if (msg.type === 'result') {
      handleRaceResult(msg);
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

  function handleRaceResult(msg: Pick<PkAnswerRecord, 'questionIndex' | 'choice' | 'correct' | 'points'>) {
    submittingQuestion = null;
    triggerSfx(msg.correct ? 'hit' : 'wrong');
    lastResult = { questionIndex: msg.questionIndex, correct: msg.correct, points: msg.points };
    if (advanceTimer !== null) clearTimeout(advanceTimer);
    if (roomState?.status !== 'playing' || (syncStore.adminAutoAnswer && answerKey)) return;
    advanceTimer = setTimeout(() => {
      advanceTimer = null;
      if (roomState?.status !== 'playing') return;
      // 旧服务端的 result 可能先于 state 到达，跳题时也要排除刚交的题。
      const map = { ...myAnswersByIndex };
      map[msg.questionIndex] ??= { ...msg, elapsedMs: 0, answeredAt: Date.now() };
      const nextIdx = findFirstUnansweredIndex(roomState.questionCount, map);
      if (nextIdx !== activeIndex && !map[nextIdx]) activeIndex = nextIdx;
    }, 900);
  }

  // 同一房间重连时保留走时，避免冻结画面跳秒。换房时丢弃旧房时钟。
  $effect(() => {
    void normalizedCode;
    clock.reset();
    duelNowMs = 0;
  });

  // 先等当前连接首个支持校时的快照，再从大厅开始测量。普通状态广播不会重启探针。
  $effect(() => {
    const ws = clockSyncSocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    let remaining = CLOCK_BURST_COUNT;
    let timer: ReturnType<typeof setTimeout>;
    const probe = () => {
      if (ws !== wsRef || ws.readyState !== WebSocket.OPEN) return;
      const sentMonoMs = performance.now();
      for (const [id, ping] of pendingClockPings) {
        if (sentMonoMs - ping.sentMonoMs > CLOCK_PING_TTL_MS) pendingClockPings.delete(id);
      }
      const id = clockPingId++;
      const t0 = performance.timeOrigin + sentMonoMs;
      pendingClockPings.set(id, { socket: ws, t0, sentMonoMs });
      try {
        ws.send(JSON.stringify({ type: 'clock_ping', id, t0 } satisfies PkClientMessage));
      } catch {
        // 探针不影响游戏消息。连接关闭由 onclose 处理，无需弹窗。
        pendingClockPings.delete(id);
      }
      if (remaining > 0) remaining--;
      timer = setTimeout(probe, remaining > 0 ? CLOCK_BURST_INTERVAL_MS : CLOCK_INTERVAL_MS);
    };

    probe();
    return () => {
      clearTimeout(timer);
      pendingClockPings.clear();
    };
  });

  // 只在计时阶段刷新展示。到零仅锁答，阶段和揭晓始终跟随服务端。
  $effect(() => {
    const state = roomState;
    if (
      !state ||
      state.mode !== 'duel' ||
      !state.duel?.phaseEndsAt ||
      (state.status !== 'countdown' && state.status !== 'round' && state.status !== 'reveal')
    ) {
      return;
    }

    const phase = state.status;
    const roundIdx = state.duel.roundIndex;
    const endsAt = state.duel.phaseEndsAt;

    const tick = () => {
      const now = refreshDuelClock();
      if (phase === 'round' || phase === 'countdown') {
        const remMs = Math.max(0, endsAt - now);
        const sec = Math.ceil(remMs / 1000);
        if (sec >= 1 && sec <= 3) {
          const key = `${phase}:${roundIdx}:${endsAt}:${sec}`;
          if (key !== lastTickKey) {
            lastTickKey = key;
            triggerSfx('tick', { step: sec });
          }
        }
      }
    };

    tick();
    const timer = setInterval(tick, 100);
    return () => clearInterval(timer);
  });

  $effect(() => {
    const code = normalizedCode;
    const name = activeName;
    if (needsNameGate || !code || !name) return;

    let disposed = false;
    // connect 首次在 $effect 内同步运行，读取响应式终止标志会让 close 自己触发新连接。
    let terminalClose = false;
    let retries = 0;
    hasInitializedQuestionCursor = false;
    roomState = null;
    connError = null;
    reconnectAttempt = 0;

    let generation = 0;
    let joined = false;
    let retriedAsNew = false;
    const scheduleReconnect = () => {
      if (retries >= MAX_RECONNECT_ATTEMPTS) {
        connStatus = 'error';
        connError = '网络连接已断开，请点击重连';
        return;
      }
      retries += 1;
      reconnectAttempt = retries;
      connStatus = 'reconnecting';
      reconnectTimer = setTimeout(() => void connect(true), pkReconnectDelayMs(retries));
    };
    const connect = async (isRetry = false) => {
      if (disposed || terminalClose) return;
      clearReconnectTimer();
      clockSyncSocket = null;
      if (wsRef) {
        try {
          wsRef.close(1000, 'Reconnecting');
        } catch {
          // Ignore close errors.
        }
        wsRef = null;
      }

      connStatus = isRetry ? 'reconnecting' : 'connecting';
      confirmedSession = null;
      // 断线时保留画面，但旧序号不能作为新连接的增量基线。首个 state 会整表替换 roomState。
      if (roomState) roomState.seq = undefined;
      awaitingResync = false;
      submittingQuestion = null;
      const attempt = ++generation;
      let ticket: string | undefined;
      try {
        ticket = (await fetchPkRoomMeta(code, true)).ticket;
      } catch (err) {
        if (disposed || generation !== attempt) return;
        // App 刚回前台时网络可能尚未恢复，换票断网也计入同一退避上限。
        if (isRetry && isAppShell() && err instanceof TypeError) {
          scheduleReconnect();
          return;
        }
        connError = err instanceof Error ? err.message : '房间连接失败';
        connStatus = 'error';
        return;
      }
      if (disposed || generation !== attempt) return;
      const session = getPkRoomSession(code);
      const ws = openPkRoomSocket(code, name, session.playerId, session.token, ticket);
      let rejection: string | undefined;
      wsRef = ws;

      ws.onopen = () => {
        if (disposed || wsRef !== ws) return;
        connStatus = 'connected';
        connError = null;
      };

      ws.onmessage = (event) => {
        if (disposed || wsRef !== ws || typeof event.data !== 'string') return;
        let msg: PkServerMessage;
        try {
          msg = JSON.parse(event.data) as PkServerMessage;
        } catch {
          return;
        }
        rejection = msg?.type === 'error' ? msg.message : undefined;
        if (msg?.type === 'state') {
          clearReconnectTimer();
          retries = 0;
          reconnectAttempt = 0;
          if (msg.state.clockSync === true) clockSyncSocket = ws;
        }
        if (msg.type === 'session') {
          session.token = msg.token;
          savePkRoomSession(code, session);
          joined = true;
          return;
        }
        if (msg.type === 'state' && !confirmedSession) {
          // 旧版仅存 token，等服务端确认原席位后再补齐 ID。
          if (!joined && session.token) savePkRoomSession(code, session);
          confirmedSession = session;
          joined = true;
        }
        if (msg.type === 'error' && msg.canJoinAsNew && !joined && !retriedAsNew) {
          retriedAsNew = true;
          resetPkRoomSession(code, session);
          // 新席位仍需重新获取入场票，交由服务端复查人数和开局状态。
          void connect(true);
          return;
        }
        handleIncomingMessage(msg);
      };

      ws.onerror = () => {
        if (disposed || wsRef !== ws) return;
        // Let onclose drive reconnect backoff & status transition.
      };

      ws.onclose = (event) => {
        if (disposed || wsRef !== ws) return;
        clearReconnectTimer();
        clockSyncSocket = null;
        wsRef = null;

        if (TERMINAL_CLOSE_CODES.has(event.code)) {
          terminalClose = true;
          connStatus = 'error';
          if (event.code === 4001) connError = '你已在其他窗口进入此房间';
          else if (event.code === 4004) connError = '房间不存在或已过期';
          else if (event.code === 4009) connError = rejection || '暂时无法加入，请重新进入或创建新房间';
          else connError = rejection || '无法加入该房间（已开始、人数已满或凭证无效）';
          return;
        }

        scheduleReconnect();
      };
    };

    const onOnline = () => {
      if (!disposed && !terminalClose && !wsRef && retries < MAX_RECONNECT_ATTEMPTS &&
          (reconnectTimer === null || isAppShell())) {
        void connect(true);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (!isAppShell() || wsRef?.readyState !== WebSocket.OPEN) return onOnline();
      // WebView 解冻后旧连接可能仍显示 OPEN。先请求个人快照，避免主动断开释放候场席位。
      // 在快照到达前忽略排队的增量，若连接已失效则换新票重连。
      clearReconnectTimer();
      awaitingResync = true;
      if (!sendWs({ type: 'resync' })) return void connect(true);
      reconnectTimer = setTimeout(() => void connect(true), PK_RESUME_TIMEOUT_MS);
    };

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    // 首次连接会读取 terminalClose，不能让终止信号触发整个 effect 再次建连。
    void untrack(() => connect(false));

    return () => {
      disposed = true;
      clearTimers();
      clockSyncSocket = null;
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
    unlockPkSfx();
    const cleaned = savePkName(gateNameInput || '同学');
    gateNameInput = cleaned;
    activeName = cleaned;
    needsNameGate = false;
  }

  function handleStart() {
    unlockPkSfx();
    sendWs({ type: 'start' });
  }

  function handleForceFinish() {
    sendWs({ type: 'finish' });
  }

  function handleRematchRequest() {
    unlockPkSfx();
    sendWs({ type: 'rematch_request' });
  }

  function handleRematchAccept() {
    unlockPkSfx();
    sendWs({ type: 'rematch_accept' });
  }

  function handleRematchDecline() {
    sendWs({ type: 'rematch_decline' });
  }

  function submitChoices(index: number, keys: string[]): boolean {
    if (submittingQuestion !== null || !keys.length) return false;
    if (isDuel && (duelQuestion?.index !== index || !canAnswerDuelNow())) return false;
    if (advanceTimer !== null) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    if (isDuel) localDisplayChoices = { ...localDisplayChoices, [index]: [...keys] };
    submittingQuestion = index;
    if (!sendWs({ type: 'answer', questionIndex: index, choice: keys })) {
      submittingQuestion = null;
      return false;
    }
    return true;
  }

  function handleSelectSingleOrJudge(key: string) {
    if (!currentQuestion || currentAnswerRecord || submittingQuestion !== null) return;
    unlockPkSfx();
    triggerSfx('select');
    submitChoices(currentQuestion.index, [normKey(key)]);
  }

  function handleToggleMulti(key: string) {
    if (!currentQuestion || currentAnswerRecord || submittingQuestion !== null) return;
    unlockPkSfx();
    triggerSfx('select');
    const norm = normKey(key);
    const cur = multiDraft[currentQuestion.index] ?? [];
    const exists = cur.includes(norm);
    const next = exists ? cur.filter((k) => k !== norm) : [...cur, norm];
    multiDraft = { ...multiDraft, [currentQuestion.index]: next };
  }

  function handleSubmitMulti() {
    if (!currentQuestion || currentAnswerRecord || submittingQuestion !== null) return;
    const choice = multiDraft[currentQuestion.index] ?? [];
    if (choice.length === 0) return;
    unlockPkSfx();
    submitChoices(currentQuestion.index, choice);
  }

  function canAnswerDuelNow(): boolean {
    // 点击可能落在两次界面刷新之间，按当前预测时间拦截。后续快照若延长截止时间，可自动解锁。
    return !duelAnswerLocked && duelState !== null && refreshDuelClock() < duelState.phaseEndsAt;
  }

  function handleDuelSelectSingleOrJudge(key: string) {
    if (!duelQuestion || !canAnswerDuelNow()) return;
    unlockPkSfx();
    triggerSfx('select');
    submitChoices(duelQuestion.index, [normKey(key)]);
  }

  function handleDuelToggleMulti(key: string) {
    if (!duelQuestion || !canAnswerDuelNow()) return;
    unlockPkSfx();
    triggerSfx('select');
    const norm = normKey(key);
    const cur = multiDraft[duelQuestion.index] ?? [];
    const exists = cur.includes(norm);
    const next = exists ? cur.filter((k) => k !== norm) : [...cur, norm];
    multiDraft = { ...multiDraft, [duelQuestion.index]: next };
  }

  function handleDuelSubmitMulti() {
    if (!duelQuestion || !canAnswerDuelNow()) return;
    const choice = multiDraft[duelQuestion.index] ?? [];
    if (choice.length === 0) return;
    unlockPkSfx();
    submitChoices(duelQuestion.index, choice);
  }

  // 键盘作答：数字 1-6 与展示键字母（A-D…）直选，用户自定义选项键（默认 A/S/D/F）兜底。
  // 两者冲突时展示键优先（如 D 选展示为 D 的选项，而非默认映射的第 3 项），所见即所按。
  function resolvePkOptionKey(question: PkPublicQuestion, token: string): string | null {
    if (/^[1-6]$/.test(token)) return question.options[Number(token) - 1]?.key ?? null;
    const byLabel = question.options.find((opt) => normKey(opt.key) === token.toUpperCase());
    if (byLabel) return byLabel.key;
    return resolveOptionByShortcut(
      question.options.map((opt) => ({ originKey: opt.key, displayKey: opt.key, text: opt.text })),
      syncStore.shortcuts,
      token
    );
  }

  function handlePkKeydown(e: KeyboardEvent) {
    // 长按连发、IME 组字、组合键都不算作答按键；Shift+字母放行给全局快捷键。
    if (e.isComposing || e.keyCode === 229 || e.repeat) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.shiftKey && /^[a-zA-Z]$/.test(e.key)) return;
    if (needsNameGate || settingsOpen) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
    ) {
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    try {
      if (document.querySelector('[popover]:popover-open')) return;
    } catch {
      // 旧浏览器不支持 :popover-open 时跳过这一层守卫，dialog/设置守卫仍在。
    }
    const token = normalizeKeyEvent(e);
    if (!token) return;

    const duelActive =
      isDuel && roomState?.status === 'round' && duelQuestion !== null && !duelAnswerLocked;
    const raceActive =
      !isDuel &&
      roomState?.status === 'playing' &&
      currentQuestion !== null &&
      !currentAnswerRecord;
    const question = duelActive ? duelQuestion : raceActive ? currentQuestion : null;
    if (!question || submittingQuestion !== null) return;

    if (token === 'Enter') {
      if (question.type !== 'multi') return;
      // preventDefault 防止焦点在选项按钮上时 Enter 的原生 click 把已选项 toggle 掉。
      e.preventDefault();
      if (duelActive) handleDuelSubmitMulti();
      else handleSubmitMulti();
      return;
    }

    const optKey = resolvePkOptionKey(question, token);
    if (!optKey) return;
    e.preventDefault();
    if (question.type === 'multi') {
      if (duelActive) handleDuelToggleMulti(optKey);
      else handleToggleMulti(optKey);
    } else if (duelActive) {
      handleDuelSelectSingleOrJudge(optKey);
    } else {
      handleSelectSingleOrJudge(optKey);
    }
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

  function liveOptionClass(index: number, key: string, selected: boolean): string {
    const hint = answerScope && syncStore.adminHighlight && answerKey?.choices[index]?.some((k) => normKey(k) === key);
    return 'opt-item' + (selected ? ' selected' : '') + (hint ? ' opt-hint' : '');
  }

  function getOptionClass(
    question: PkPublicQuestion,
    optKey: string,
    record: PkAnswerRecord | null
  ): string {
    const norm = normKey(optKey);
    if (record) {
      const picked = record.choice.map(normKey).includes(norm);
      if (picked) {
        return record.correct ? 'opt-item is-readonly opt-correct' : 'opt-item is-readonly opt-wrong';
      }
      return 'opt-item is-readonly opt-dim';
    }
    return liveOptionClass(question.index, norm, question.type === 'multi' && selectedMultiKeys.includes(norm));
  }

  function getDuelOptionClass(question: PkPublicQuestion, optKey: string): string {
    const norm = normKey(optKey);

    if (roomState?.status === 'reveal') {
      const correctKeys = (duelLastResult?.correctAnswer ?? []).map(normKey);
      const pickedKeys = (myDuelRoundResult?.choice ?? []).map(normKey);
      const isCorrect = correctKeys.includes(norm);
      const isSelected = pickedKeys.includes(norm);

      if (question.type === 'multi') {
        if (isCorrect && isSelected) return 'opt-item is-readonly opt-correct';
        if (isCorrect && !isSelected) return 'opt-item is-readonly opt-missed';
        if (!isCorrect && isSelected) return 'opt-item is-readonly opt-wrong';
        return 'opt-item is-readonly opt-dim';
      }
      if (isCorrect) return 'opt-item is-readonly opt-correct';
      if (isSelected && !isCorrect) return 'opt-item is-readonly opt-wrong';
      return 'opt-item is-readonly opt-dim';
    }

    if (myDuelAnswered || submittingQuestion === question.index) {
      const pickedKeys = (
        localDisplayChoices[question.index] ?? myAnswersByIndex[question.index]?.choice ?? []
      ).map(normKey);
      return pickedKeys.includes(norm)
        ? 'opt-item is-readonly selected'
        : 'opt-item is-readonly opt-dim';
    }

    return liveOptionClass(question.index, norm, question.type === 'multi' && duelSelectedMultiKeys.includes(norm));
  }

  function getReviewOptionClass(
    question: PkReviewQuestion,
    optKey: string,
    record: PkAnswerRecord | undefined
  ): string {
    const norm = normKey(optKey);
    const isCorrect = correctOptionKeys(question).includes(norm);
    const isSelected = record?.choice.map(normKey).includes(norm) ?? false;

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
    // Reload cleanly preserves localStorage playerId and session token.
    if (typeof window !== 'undefined') window.location.reload();
  }
</script>

{#snippet duelArena()}
  {#if roomState && arenaPhase && arenaSides.left && arenaComponent}
    {#await arenaComponent}
      <div class="pk-arena arena-placeholder" role="status">正在加载擂台…</div>
    {:then PkArena}
      {@const waiting = arenaPhase === 'lobby'}
      <PkArena
        left={arenaSides.left}
        right={arenaSides.right}
        maxHp={duelMaxHp}
        phase={arenaPhase}
        phaseEndsAt={waiting || arenaPhase === 'finished' ? null : duelState?.phaseEndsAt ?? null}
        {getClockOffsetMs}
        roundLimitMs={duelState?.limitMs ?? 0}
        roundIndex={waiting ? 0 : duelState?.roundIndex ?? 0}
        questionCount={roomState.questionCount}
        lastResult={waiting ? null : duelLastResult}
        winnerId={waiting ? null : duelState?.winnerId ?? null}
        ko={!waiting && Boolean(duelState?.ko)}
        youId={roomState.youId}
        muted={sfxMuted}
        onToggleMute={toggleMute}
      />
    {:catch}
      <div class="pk-arena arena-placeholder">
        <span role="alert">擂台加载失败，可继续答题</span>
        <button type="button" class="btn btn-sm" onclick={() => (arenaComponent = loadArena())}>重试</button>
      </div>
    {/await}
  {/if}
{/snippet}

<svelte:window onkeydown={handlePkKeydown} />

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

    <div class="pk-topbar-right">
      {#if syncStore.isAdmin}
        <button type="button" class="btn btn-sm" onclick={onOpenAdminOptions}>管理员选项</button>
      {/if}
      {#if featureStore.flags.pk_sfx}
        <button
          type="button"
          class="pk-mute-pill"
          aria-pressed={sfxMuted}
          aria-label={sfxMuted ? '开启音效' : '静音'}
          title={sfxMuted ? '开启音效' : '静音'}
          onclick={toggleMute}
        >
          {sfxMuted ? '静音中' : '音效开'}
        </button>
      {/if}
      <div class="pk-topbar-status" aria-live="polite">
        <span
          class={`pk-conn-dot is-${connStatus}`}
          aria-hidden="true"
        ></span>
        <span class="pk-conn-text">{connLabel}</span>
      </div>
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
  {:else if connError && (!roomState || connStatus === 'error')}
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
        <button type="button" class="btn btn-primary" onclick={handleManualRetry}>重试连接</button>
      </div>
    </section>
  {:else if !roomState}
    <section class="pk-center-card" role="status">
      <p class="pk-hero-sub">正在进入房间 {normalizedCode}…</p>
    </section>
  {:else if roomState.status === 'lobby'}
    <!-- ==================== 大厅 ==================== -->
    <section class="pk-lobby" class:is-duel-lobby={isDuel}>
      <div class="pk-lobby-hero">
        <span class="pk-eyebrow">{isDuel ? '1v1 同步决斗大厅' : '联机 PK 大厅'}</span>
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

      {@render duelArena()}

      <section class="settings-group pk-player-panel" aria-label="房间成员">
        <div class="pk-panel-head">
          <h2 class="pk-panel-title">已加入（{roomState.players.length}/12）</h2>
          <span class="pk-panel-hint">
            {#if isDuel}
              {roomState.players.length > 2
                ? '超过 2 人，开局自动转为多人竞速'
                : `同步回合决斗 · 满血 ${duelMaxHp}`}
            {:else}
              答对 100 分 + 最高 50 速度分
            {/if}
          </span>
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
            disabled={connStatus !== 'connected' || connectedCount < 2}
            onclick={handleStart}
          >
            {#if connectedCount < 2}
              等待对手加入
            {:else if isDuel && connectedCount === 2}
              开始决斗
            {:else}
              开始对战
            {/if}
          </button>
        {:else}
          <p class="pk-waiting-note" role="status">等待房主开始对战…</p>
        {/if}
      </div>
    </section>
  {:else if isDuel && (roomState.status === 'countdown' || roomState.status === 'round' || roomState.status === 'reveal')}
    <!-- ==================== 同步决斗阶段 ==================== -->
    <div class="pk-duel-wrap">
      {@render duelArena()}

      {#if roomState.status === 'countdown'}
        <section class="pk-wait-card" role="status" aria-live="polite">
          <h1 class="pk-wait-title">决斗即将开始</h1>
          <p class="pk-hero-sub">
            {roomState.bankTitle} · 共 {totalQuestions} 回合
          </p>
          <p class="pk-waiting-note">
            双方同题作答，答对出招、连对触发连招伤害加成
          </p>
        </section>
      {:else if duelQuestion}
        <article class="pk-question-card">
          <div class="pk-q-head">
            <div class="pk-q-meta">
              <span class="quiz-type-chip">{PK_TYPE_LABELS[duelQuestion.type]}</span>
              <span class="pk-q-index">
                第 {(duelState?.roundIndex ?? duelQuestion.index) + 1} / {totalQuestions} 回合
              </span>
            </div>

            <div class="pk-duel-q-status">
              {#if roomState.status === 'round'}
                {#if opponentDuelState}
                  <span
                    class="pk-opp-pill"
                    class:is-ready={opponentDuelState.answeredThisRound}
                  >
                    {opponentDuelState.answeredThisRound ? '对手已作答' : '对手思考中'}
                  </span>
                {/if}
                <span
                  class="pk-timer-pill pk-mono"
                  class:is-urgent={duelRemainingSec <= 3}
                  aria-live="off"
                >
                  {duelRemainingSec}s
                </span>
              {:else}
                <span class="pk-timer-pill is-reveal">
                  {duelLastResult?.ko ? 'K.O.' : '本回合揭晓'}
                </span>
              {/if}
            </div>
          </div>

          <RichText {widgets} text={duelQuestion.stem} class="drill-stem" />

          {#if duelQuestion.type === 'single' || duelQuestion.type === 'judge'}
            <div
              class="opt-list"
              class:tf-grid={duelQuestion.type === 'judge' && duelQuestion.options.length === 2}
            >
              {#each duelQuestion.options as opt, optIdx (opt.key)}
                <button
                  type="button"
                  class={getDuelOptionClass(duelQuestion, opt.key)}
                  disabled={duelAnswerLocked}
                  aria-keyshortcuts="{optIdx + 1} {opt.key.toLowerCase()}"
                  onclick={() => handleDuelSelectSingleOrJudge(opt.key)}
                >
                  <span class="opt-key">{opt.key}</span>
                  <RichText class="opt-text" text={opt.text} {widgets} readOnly />
                </button>
              {/each}
            </div>
          {:else}
            <div class="opt-list is-multi">
              {#each duelQuestion.options as opt, optIdx (opt.key)}
                <button
                  type="button"
                  class={getDuelOptionClass(duelQuestion, opt.key)}
                  disabled={duelAnswerLocked}
                  aria-keyshortcuts="{optIdx + 1} {opt.key.toLowerCase()}"
                  onclick={() => handleDuelToggleMulti(opt.key)}
                >
                  <span class="opt-key">{opt.key}</span>
                  <RichText class="opt-text" text={opt.text} {widgets} readOnly />
                </button>
              {/each}
            </div>

            {#if roomState.status === 'round' && !myDuelAnswered}
              <div class="pk-multi-submit-row">
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={duelSelectedMultiKeys.length === 0 || duelAnswerLocked}
                  aria-keyshortcuts="Enter"
                  onclick={handleDuelSubmitMulti}
                >
                  {submittingQuestion === duelQuestion.index
                    ? '锁定中…'
                    : `锁定多选 (${duelSelectedMultiKeys.length})`}
                </button>
              </div>
            {/if}
          {/if}

          {#if roomState.status === 'round' && duelRemainingMs <= 0}
            <div class="pk-duel-lock-bar" role="status">
              <span>等待揭晓…</span>
            </div>
          {:else if roomState.status === 'round' && (myDuelAnswered || submittingQuestion === duelQuestion.index)}
            <div class="pk-duel-lock-bar" role="status" aria-live="polite">
              <span>已锁定答案，蓄势待发</span>
              <span class="pk-duel-lock-sub">
                {opponentDuelState?.answeredThisRound ? '双方已交卷，正在结算…' : '等待对手作答…'}
              </span>
            </div>
          {:else if roomState.status === 'reveal' && duelLastResult}
            <div
              class="pk-feedback-bar"
              class:is-correct={myDuelRoundResult?.correct === true}
              class:is-wrong={myDuelRoundResult?.correct !== true}
              role="status"
              aria-live="polite"
            >
              <span>
                {#if myDuelRoundResult?.correct}
                  命中 · 造成 {myDuelRoundResult.damage} 伤害{#if myDuelRoundResult.streakAfter >= 3} · {myDuelRoundResult.streakAfter} 连招{/if}
                {:else if myDuelRoundResult?.timedOut}
                  超时未答 · 正确：{formatPkAnswerLabel(duelQuestion.type, duelLastResult.correctAnswer)}
                {:else}
                  答错 · 正确：{formatPkAnswerLabel(duelQuestion.type, duelLastResult.correctAnswer)}
                {/if}
              </span>
              <span class="pk-reveal-opp">
                {#if duelLastResult.ko}
                  K.O.!
                {:else if oppDuelRoundResult?.correct}
                  对手命中 -{oppDuelRoundResult.damage} HP
                {:else if !myDuelRoundResult?.correct && oppDuelRoundResult && !oppDuelRoundResult.correct}
                  双双落空
                {:else if oppDuelRoundResult?.timedOut}
                  对手超时
                {:else if oppDuelRoundResult}
                  对手答错
                {/if}
              </span>
            </div>
          {/if}
        </article>
      {/if}
    </div>
  {:else if roomState.status === 'playing'}
    <!-- ==================== 多人竞速阶段 ==================== -->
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
        <!-- 气势条：自己进度 vs 第一名（若自己领跑则对比第二名） -->
        {#if myPlayer && raceLeader}
          <section class="pk-momentum" aria-label="竞速气势条">
            <div class="pk-momentum-head">
              <span class="pk-momentum-title">
                {#if raceLeader.id === roomState.youId}
                  当前领跑 · 第 1 名
                {:else}
                  第 {myRank} 名 · 追赶 {raceLeader.name}
                {/if}
              </span>
              <span class="pk-momentum-gap pk-mono">
                {#if raceLeader.id === roomState.youId}
                  {#if raceRival}
                    {myPlayer.score > raceRival.score
                      ? `领先第 2 名 ${myPlayer.score - raceRival.score} 分`
                      : '与第 2 名同分'}
                  {:else}
                    {myPlayer.score} 分
                  {/if}
                {:else}
                  落后 {Math.max(0, raceLeader.score - myPlayer.score)} 分
                {/if}
              </span>
            </div>

            <div class="pk-momentum-rows">
              <div class="pk-momentum-row">
                <span class="pk-momentum-name truncate">我</span>
                <div class="pk-momentum-track" aria-hidden="true">
                  <div class="pk-momentum-fill is-me" style:inline-size={`${raceMyPct}%`}></div>
                </div>
                <span class="pk-momentum-stat pk-mono">
                  {myPlayer.answered}/{totalQuestions} · {myPlayer.score}
                </span>
              </div>

              {#if raceRival}
                <div class="pk-momentum-row">
                  <span class="pk-momentum-name truncate">
                    {raceLeader.id === roomState.youId ? `第 2 · ${raceRival.name}` : `第 1 · ${raceRival.name}`}
                  </span>
                  <div class="pk-momentum-track" aria-hidden="true">
                    <div class="pk-momentum-fill is-rival" style:inline-size={`${raceRivalPct}%`}></div>
                  </div>
                  <span class="pk-momentum-stat pk-mono">
                    {raceRival.answered}/{totalQuestions} · {raceRival.score}
                  </span>
                </div>
              {/if}
            </div>
          </section>
        {/if}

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

            <RichText {widgets} text={currentQuestion.stem} class="drill-stem" />

            {#if currentQuestion.type === 'single' || currentQuestion.type === 'judge'}
              <div
                class="opt-list"
                class:tf-grid={currentQuestion.type === 'judge' && currentQuestion.options.length === 2}
              >
                {#each currentQuestion.options as opt, optIdx (opt.key)}
                  <button
                    type="button"
                    class={getOptionClass(currentQuestion, opt.key, currentAnswerRecord)}
                    disabled={Boolean(currentAnswerRecord) || submittingQuestion === currentQuestion.index}
                    aria-keyshortcuts="{optIdx + 1} {opt.key.toLowerCase()}"
                    onclick={() => handleSelectSingleOrJudge(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <RichText class="opt-text" text={opt.text} {widgets} readOnly />
                  </button>
                {/each}
              </div>
            {:else}
              <div class="opt-list is-multi">
                {#each currentQuestion.options as opt, optIdx (opt.key)}
                  <button
                    type="button"
                    class={getOptionClass(currentQuestion, opt.key, currentAnswerRecord)}
                    disabled={Boolean(currentAnswerRecord) || submittingQuestion === currentQuestion.index}
                    aria-keyshortcuts="{optIdx + 1} {opt.key.toLowerCase()}"
                    onclick={() => handleToggleMulti(opt.key)}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <RichText class="opt-text" text={opt.text} {widgets} readOnly />
                  </button>
                {/each}
              </div>

              {#if !currentAnswerRecord}
                <div class="pk-multi-submit-row">
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={selectedMultiKeys.length === 0 || submittingQuestion === currentQuestion.index}
                    aria-keyshortcuts="Enter"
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
      {@render duelArena()}

      {#if hasIncomingRematch}
        <section class="pk-rematch-banner" role="status" aria-live="polite">
          <div class="pk-rematch-copy">
            <strong>{rematchRequester?.name ?? '对手'} 邀请再来一局</strong>
            <span>
              {isDuel ? '同房间重新抽题，双方左右换边开打' : '同房间重新抽题开始新一局'}
            </span>
          </div>
          <div class="pk-rematch-btns">
            <button type="button" class="btn btn-sm" onclick={handleRematchDecline}>
              拒绝
            </button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={connStatus !== 'connected'}
              onclick={handleRematchAccept}
            >
              接受重赛
            </button>
          </div>
        </section>
      {/if}

      <section class="pk-finish-hero">
        <span class="pk-eyebrow">
          {#if isDuel}
            {duelState?.ko ? 'K.O. 决胜' : '决斗结算'}
          {:else}
            对战结算
          {/if}
        </span>
        <h1 class="pk-hero-title">
          {#if isDuel}
            {#if duelWinnerPlayer}
              {duelWinnerPlayer.id === roomState.youId
                ? `你赢了 · ${duelWinnerPlayer.name}`
                : `胜者：${duelWinnerPlayer.name}`}
            {:else}
              势均力敌 · 平局
            {/if}
          {:else if roomState.players[0]}
            冠军：{roomState.players[0].name}
          {:else}
            本局已结束
          {/if}
        </h1>
        <p class="pk-hero-sub">
          {roomState.bankTitle} · {roomState.questionCount} 题{#if isDuel && duelState?.ko} · 第 {(duelLastResult?.questionIndex ?? duelState.roundIndex) + 1} 回合 K.O.{/if}
        </p>

        <div class="pk-finish-actions">
          <button type="button" class="btn" onclick={onExit}>{pkLobbyStore.connected ? '返回大厅' : '返回书架'}</button>
          {#if isMyRematchRequest}
            <button type="button" class="btn btn-primary" disabled>
              已发起重赛，等待确认…
            </button>
          {:else if !hasIncomingRematch}
            <button
              type="button"
              class="btn btn-primary"
              disabled={connStatus !== 'connected'}
              onclick={handleRematchRequest}
            >
              再来一局
            </button>
          {/if}
          <button
            type="button"
            class="btn btn-ghost"
            {...networkButton(online.current)}
            onclick={() => onCreateAgain(roomState!.bankId)}
          >
            换题重开
          </button>
        </div>
      </section>

      <section class="settings-group pk-player-panel" aria-label="最终排行榜">
        <div class="pk-panel-head">
          <h2 class="pk-panel-title">{isDuel ? '本局战报' : '最终排名'}</h2>
          <span class="pk-panel-hint">
            {isDuel ? '按剩余血量、正确数与用时判胜' : '同分按正确数与用时排序'}
          </span>
        </div>
        <ul class="pk-leader-list">
          {#each roomState.players as p, idx (p.id)}
            <li class="pk-leader-row is-final" class:is-me={p.id === roomState.youId}>
              <span
                class="pk-leader-rank"
                class:is-top={isDuel ? p.id === duelState?.winnerId : idx === 0}
              >
                {idx + 1}
              </span>
              <span class="pk-leader-name truncate">
                {p.name}
                {#if p.id === roomState.youId}
                  <span class="pk-tag">我</span>
                {/if}
              </span>
              <span class="pk-leader-prog">
                {#if isDuel}
                  HP {p.hp}/{duelMaxHp} · 对 {p.correct}/{totalQuestions} · {formatElapsedMs(p.totalTimeMs)}
                {:else}
                  对 {p.correct}/{totalQuestions} · {formatElapsedMs(p.totalTimeMs)}
                {/if}
              </span>
              <strong class="pk-leader-score">{p.score} {isDuel ? '伤' : '分'}</strong>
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

              <RichText {widgets} text={q.stem} class="q-stem" />

              <div
                class="opt-list"
                class:is-multi={q.type === 'multi'}
                class:tf-grid={q.type === 'judge' && q.options.length === 2}
              >
                {#each q.options as opt (opt.key)}
                  <div class={getReviewOptionClass(q, opt.key, rec)}>
                    <span class="opt-key">{opt.key}</span>
                    <RichText class="opt-text" text={opt.text} {widgets} readOnly />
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
                  <RichText {widgets} text={analysis} class="pk-review-analysis" />
                {/if}
              </div>
            </article>
          {/each}
        </div>
      </section>
    </div>
  {/if}
</main>

<style>
  .arena-placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-block-size: 160px;
    color: var(--text-2);
  }

  @media (min-width: 640px) {
    .arena-placeholder { min-block-size: 220px; }
  }

  .pk-topbar-right {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }

  .pk-mute-pill {
    display: inline-flex;
    align-items: center;
    min-block-size: 30px;
    padding: 0 10px;
    border-radius: var(--radius-pill);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 12px;
    font-weight: 600;
    transition: transform var(--dur-tap) var(--ease-out), border-color var(--dur-tap) var(--ease-out);
  }

  .pk-mute-pill:active {
    transform: scale(0.965);
  }

  @media (hover: hover) and (pointer: fine) {
    .pk-mute-pill:hover {
      border-color: var(--border-strong);
      color: var(--text);
    }
  }

  .pk-lobby.is-duel-lobby {
    max-inline-size: 740px;
  }

  .pk-duel-wrap {
    max-inline-size: 740px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .pk-duel-q-status {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .pk-opp-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: var(--radius-pill);
    font-size: 12px;
    font-weight: 600;
    background: var(--surface-2);
    color: var(--text-3);
    white-space: nowrap;
  }

  .pk-opp-pill.is-ready {
    background: var(--amber-soft);
    color: var(--amber);
  }

  .pk-timer-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 42px;
    padding: 2px 9px;
    border-radius: var(--radius-pill);
    font-size: 12.5px;
    font-weight: 700;
    background: var(--surface-2);
    color: var(--text);
    white-space: nowrap;
  }

  .pk-timer-pill.is-urgent {
    background: var(--red-soft);
    color: var(--red);
  }

  .pk-timer-pill.is-reveal {
    background: var(--primary-surface);
    color: var(--primary);
  }

  .pk-duel-lock-bar {
    margin-top: 14px;
    padding: 10px 14px;
    border-radius: 13px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text);
  }

  .pk-duel-lock-sub {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--text-2);
  }

  .pk-reveal-opp {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
  }

  /* 竞速气势条：单层实心面，不嵌套卡片 */
  .pk-momentum {
    border-radius: 17px;
    border: 1px solid var(--border);
    background: var(--surface);
    padding: 12px 15px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .pk-momentum-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }

  .pk-momentum-title {
    font-size: 13px;
    font-weight: 700;
    color: var(--text);
  }

  .pk-momentum-gap {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
    white-space: nowrap;
  }

  .pk-momentum-rows {
    display: flex;
    flex-direction: column;
    gap: 7px;
  }

  .pk-momentum-row {
    display: grid;
    grid-template-columns: minmax(52px, 92px) minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
  }

  .pk-momentum-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }

  .pk-momentum-track {
    block-size: 7px;
    border-radius: 999px;
    background: var(--surface-2);
    overflow: hidden;
  }

  .pk-momentum-fill {
    block-size: 100%;
    border-radius: 999px;
    transition: inline-size 220ms var(--ease-out);
  }

  .pk-momentum-fill.is-me {
    background: var(--primary);
  }

  .pk-momentum-fill.is-rival {
    background: var(--accent);
  }

  .pk-momentum-stat {
    font-size: 12px;
    color: var(--text-3);
    white-space: nowrap;
  }

  /* 房内重赛邀请横幅 */
  .pk-rematch-banner {
    border-radius: 17px;
    border: 1px solid var(--primary);
    background: var(--primary-surface);
    padding: 14px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
  }

  .pk-rematch-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-inline-size: 0;
  }

  .pk-rematch-copy strong {
    font-size: 14.5px;
    color: var(--text);
  }

  .pk-rematch-copy span {
    font-size: 12.5px;
    color: var(--text-2);
  }

  .pk-rematch-btns {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  @media (prefers-reduced-motion: reduce) {
    .pk-momentum-fill,
    .pk-mute-pill {
      transition: none;
    }
  }

  :global(html[data-eink="on"]) .pk-momentum,
  :global(html[data-eink="on"]) .pk-rematch-banner,
  :global(html[data-eink="on"]) .pk-duel-lock-bar,
  :global(html[data-eink="on"]) .pk-mute-pill {
    background: #fff;
    color: #000;
    border: 1px solid #000;
    border-radius: 4px;
    box-shadow: none;
    transition: none;
  }

  :global(html[data-eink="on"]) .pk-momentum-fill {
    background: #000;
    transition: none;
  }
</style>
