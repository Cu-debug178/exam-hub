<script lang="ts">
  import { onMount } from 'svelte';
  import type {
    PkLobbyEntry,
    PkLobbyRoomInfo,
    PkMode,
    PkQuestionCount,
    PkQuestionType,
  } from '../../shared/types';
  import type { BankCatalog } from '../lib/banks';
  import { featureStore } from '../lib/features.svelte';
  import { pkLobbyStore } from '../lib/pk-lobby.svelte';
  import {
    countPkQuestions,
    createPkRoom,
    fetchPkRoomMeta,
    getOrCreatePkPlayerId,
    getSavedPkName,
    listPkBankOptions,
    nicknameError,
    normalizeRoomCode,
    pkBankLabel,
    PK_COUNT_OPTIONS,
    PK_ROOM_CODE_RE,
    PK_TYPE_LABELS,
    PK_TYPE_ORDER,
    savePkName,
    type PkBankOption,
  } from '../lib/pk';
  import { showToast, wireSegmentControl } from '../lib/modern-ui';
  import { syncStore } from '../stores/sync.svelte';
  import AppleSwitch from '../components/AppleSwitch.svelte';

  interface Props {
    catalog: BankCatalog | null;
    initialBankId?: string | null;
    onEnterRoom: (roomCode: string) => void;
    onBack: () => void;
  }

  let { catalog, initialBankId = null, onEnterRoom, onBack }: Props = $props();

  let playerName = $state(
    getSavedPkName() || (syncStore.isAuthenticated ? (syncStore.user?.displayName ?? '') : '')
  );
  let selectedBankId = $state('');
  let selectedTypes = $state<PkQuestionType[]>([...PK_TYPE_ORDER]);
  let selectedCount = $state<PkQuestionCount>(10);
  // 未手动切换时跟随 pk_duel 开关默认（开=决斗、关=竞速）；开关关闭时强制回落竞速，避免提交无效模式
  let pickedMode = $state<PkMode | null>(null);
  let joinCode = $state('');
  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);
  let showIdle = $state(false);
  let now = $state(Date.now());

  let duelEnabled = $derived(featureStore.flags.pk_duel);
  let selectedMode = $derived<PkMode>(duelEnabled ? (pickedMode ?? 'duel') : 'race');
  let bankOptions = $derived(listPkBankOptions(catalog));
  let selectedBank = $derived(
    bankOptions.find((b) => b.id === selectedBankId) ?? bankOptions[0] ?? null
  );
  // 只列当前题库真正有的题型；毛概没有判断题、计组没有多选题
  let availableTypes = $derived(
    selectedBank ? PK_TYPE_ORDER.filter((type) => selectedBank.typeCounts[type] > 0) : []
  );
  let poolCount = $derived(selectedBank ? countPkQuestions(selectedBank, selectedTypes) : 0);
  // 全选时不下发 types，服务端按「全部客观题」抽取，兼容未升级的旧后端
  let requestTypes = $derived(
    availableTypes.every((type) => selectedTypes.includes(type)) &&
      selectedTypes.every((type) => availableTypes.includes(type))
      ? null
      : availableTypes.filter((type) => selectedTypes.includes(type))
  );

  let others = $derived(pkLobbyStore.entries.filter((e) => e.playerId !== pkLobbyStore.youId));
  let waitingOthers = $derived(others.filter((e) => e.status === 'waiting'));
  let playingOthers = $derived(others.filter((e) => e.status === 'playing'));
  let idleOthers = $derived(
    others.filter((e) => e.status !== 'waiting' && e.status !== 'playing')
  );
  let myWaiting = $derived(pkLobbyStore.myStatus === 'waiting' && !!pkLobbyStore.myRoomCode);
  let myRoom = $derived(pkLobbyStore.myRoom);
  let nameInitial = $derived([...(playerName.trim() || '同学')][0]);

  // 进大厅即连上看台；连接由 store 单例持有，进房间后不断开（房主在
  // 房间里仍能收到申请），离开 PK 页面时 App 负责 disconnect。
  onMount(() => {
    pkLobbyStore.connect(nicknameError(playerName) ? '同学' : playerName || undefined);
  });

  $effect(() => {
    if (bankOptions.some((b) => b.id === selectedBankId)) return;
    selectedBankId = bankOptions.find((b) => b.id === initialBankId)?.id ?? bankOptions[0]?.id ?? '';
  });

  // 换科目后，已选题型里不存在的一律剔除，避免带着 0 题的题型去建房
  $effect(() => {
    const kept = selectedTypes.filter((type) => availableTypes.includes(type));
    const next = kept.length > 0 ? kept : [...availableTypes];
    if (next.length !== selectedTypes.length || next.some((type, i) => type !== selectedTypes[i])) {
      selectedTypes = next;
    }
  });

  // 筛掉题型后题池变小：题数自动落到凑得齐的最大档
  $effect(() => {
    if (!selectedBank) return;
    if (poolCount < selectedCount) {
      selectedCount = [...PK_COUNT_OPTIONS].reverse().find((count) => poolCount >= count) ?? 5;
    }
  });

  // 等待时长每 15 秒走一格；没人等待时不挂定时器
  $effect(() => {
    if (!myWaiting && waitingOthers.length === 0) return;
    const timer = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(timer);
  });

  let createPanel = $state<HTMLElement | null>(null);
  let modeTrackEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const el = modeTrackEl;
    if (!el || myWaiting) return;
    return wireSegmentControl(el);
  });

  function selectMode(next: PkMode) {
    if (next === 'duel' && !duelEnabled) return;
    pickedMode = next;
    errorMsg = null;
  }

  // 窄屏下建房面板在屏幕下方，空态按钮把视线直接带过去
  function scrollToCreate() {
    const target = createPanel?.querySelector<HTMLButtonElement>('.pk-btn-full');
    (target ?? createPanel)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target?.focus({ preventScroll: true });
  }

  function commitName(): boolean {
    const nameErr = nicknameError(playerName);
    if (nameErr) { errorMsg = nameErr; return false; }
    errorMsg = null;
    const clean = savePkName(playerName.trim() || '同学');
    playerName = clean;
    pkLobbyStore.setPresence({ name: clean });
    return true;
  }

  function toggleType(type: PkQuestionType) {
    // 至少保留一种题型，否则题池为空
    if (selectedTypes.includes(type)) {
      if (selectedTypes.length === 1) return;
      selectedTypes = selectedTypes.filter((item) => item !== type);
    } else {
      selectedTypes = PK_TYPE_ORDER.filter(
        (item) => item === type || selectedTypes.includes(item)
      );
    }
  }

  function chipLabel(bank: PkBankOption): string {
    const sameSubject = bankOptions.filter((item) => item.subjectId === bank.subjectId);
    return sameSubject.length === 1 ? bank.subjectShortName : pkBankLabel(bank);
  }

  function roomTypes(bank: PkBankOption | null): PkQuestionType[] {
    return bank ? (requestTypes ?? [...availableTypes]) : [];
  }

  async function handleCreateMyRoom() {
    if (submitting || !selectedBank || poolCount < selectedCount || pkLobbyStore.pendingTargetId) return;
    errorMsg = null;
    if (!commitName()) return;
    submitting = true;
    const bank = selectedBank;
    const types = roomTypes(bank);
    try {
      const created = await createPkRoom({
        bankId: bank.id,
        count: selectedCount,
        name: playerName,
        playerId: getOrCreatePkPlayerId(),
        types: requestTypes ?? undefined,
        mode: selectedMode,
      });
      // 加锁科目只用房间码邀请，不在公共看台发布科目或题库名。
      if (bank.requiresActivation) {
        onEnterRoom(created.roomCode);
        return;
      }
      // 默认房间挂到看台：别人看到「等人加入」可申请，同意后才拿到房间码。
      // 看台只下发科目 / 题数 / 题型，房间码仅房主与被同意的人知道。
      pkLobbyStore.setPresence({
        status: 'waiting',
        bankTitle: created.bankTitle,
        roomCode: created.roomCode,
        room: {
          subject: chipLabel(bank),
          questionCount: created.questionCount,
          types,
        },
      });
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : '创建房间失败，请重试';
    } finally {
      submitting = false;
    }
  }

  function enterMyRoom() {
    const code = pkLobbyStore.myRoomCode;
    if (!code || !commitName()) return;
    onEnterRoom(code);
  }

  function cancelWaiting() {
    pkLobbyStore.setPresence({ status: 'idle', bankTitle: null, roomCode: null, room: null });
  }

  async function handleJoinByCode() {
    const code = normalizeRoomCode(joinCode);
    if (!PK_ROOM_CODE_RE.test(code) || submitting || pkLobbyStore.pendingTargetId || myWaiting) return;
    errorMsg = null;
    if (!commitName()) return;
    submitting = true;
    try {
      await fetchPkRoomMeta(code);
      onEnterRoom(code);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : '加入房间失败，请检查房间码';
    } finally {
      submitting = false;
    }
  }

  async function copyRoomCode() {
    const code = pkLobbyStore.myRoomCode;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      showToast('房间码已复制');
    } catch {
      // 非 HTTPS 或剪贴板被禁用时，至少让房间码留在提示里可以手动抄
      showToast(`房间码 ${code}`);
    }
  }

  function formatWait(since: number | null): string {
    if (!since) return '等待中';
    const minutes = Math.floor(Math.max(0, now - since) / 60_000);
    if (minutes < 1) return '等待中';
    if (minutes < 60) return `已等 ${minutes} 分钟`;
    const rest = minutes % 60;
    return `已等 ${Math.floor(minutes / 60)} 小时${rest > 0 ? ` ${rest} 分` : ''}`;
  }

  /** 房间信息的展示部分：别人的条目和自己的房间（服务端尚未回填等待时刻）共用 */
  type RoomMeta = PkLobbyRoomInfo | Omit<PkLobbyRoomInfo, 'waitingSince'>;

  function roomMeta(room: RoomMeta | null, fallbackTitle: string | null): string {
    if (!room) return fallbackTitle ?? '';
    return [room.subject, `${room.questionCount} 题`, ...room.types.map((t) => PK_TYPE_LABELS[t])]
      .filter(Boolean)
      .join(' · ');
  }

  function requestLabel(entry: PkLobbyEntry): string {
    return pkLobbyStore.pendingTargetId === entry.playerId ? '等待房主同意 · 取消' : '申请加入';
  }

  function handleRowAction(entry: PkLobbyEntry) {
    if (pkLobbyStore.pendingTargetId === entry.playerId) pkLobbyStore.cancelJoin();
    else if (commitName()) pkLobbyStore.requestJoin(entry.playerId);
  }
</script>

<svelte:window onfocus={() => (now = Date.now())} />

{#snippet roomRow(entry: PkLobbyEntry, playable: boolean)}
  {@const pending = pkLobbyStore.pendingTargetId === entry.playerId}
  <li class="pk-hall-row" class:is-playing={!playable}>
    <span class="pk-hall-row-main">
      <span class="pk-hall-row-name">{entry.name}</span>
      <span class="pk-hall-row-meta">
        {#if playable}
          {roomMeta(entry.room, entry.bankTitle)}
          <span class="pk-hall-row-wait">{formatWait(entry.room?.waitingSince ?? null)}</span>
        {:else}
          对战中
        {/if}
      </span>
    </span>
    {#if playable}
      <button
        type="button"
        class="btn btn-sm"
        class:btn-primary={!pending}
        class:pk-hall-pending={pending}
        disabled={myWaiting || submitting || (pkLobbyStore.pendingTargetId !== null && !pending)}
        onclick={() => handleRowAction(entry)}
      >
        {requestLabel(entry)}
      </button>
    {/if}
  </li>
{/snippet}

<main class="pk-page">
  <div class="pk-hall" class:is-hosting={myWaiting}>
    <header class="pk-hall-head">
      <button type="button" class="btn btn-sm" onclick={onBack}>← 返回</button>
      <div class="pk-hall-title-wrap">
        <h1 class="pk-hall-title">PK 大厅</h1>
        <p class="pk-hall-sub">
          <span
            class="pk-conn-dot"
            class:is-connected={pkLobbyStore.connStatus === 'connected'}
            class:is-connecting={pkLobbyStore.connStatus === 'connecting'}
          ></span>
          {pkLobbyStore.connStatus === 'connected'
            ? `在线 ${pkLobbyStore.entries.length} 人 · ${waitingOthers.length} 个房间等人`
            : pkLobbyStore.connStatus === 'closed' ? '大厅连接已断开' : '正在连接大厅…'}
        </p>
      </div>
      <label class="pk-hall-name">
        <span class="pk-hall-avatar" aria-hidden="true">{nameInitial}</span>
        <input
          type="text"
          class="pk-hall-name-input"
          aria-label="昵称"
          maxlength="20"
          placeholder="起个昵称"
          bind:value={playerName}
          onchange={commitName}
          onblur={() => {
            if (!playerName.trim()) commitName();
          }}
        />
      </label>
      <label class="pk-hall-hidden-toggle">
        隐身
        <AppleSwitch
          checked={pkLobbyStore.hidden}
          ariaLabel="隐身"
          onChange={(checked) => pkLobbyStore.setPresence({ hidden: checked })}
        />
      </label>
    </header>

    <section class="pk-hall-panel pk-hall-lobby" aria-label="看台">
      <h2 class="pk-hall-section-title">看台</h2>
      {#if others.length === 0}
        <div class="pk-hall-empty-row">
          <p class="pk-hall-empty">
            {myWaiting
              ? '同学可以凭房间码直接加入，你也可以先进入房间等候申请。'
              : '现在大厅没人，开个房间等人，或把房间码发给同学。'}
          </p>
          {#if !myWaiting}
            <button type="button" class="btn btn-sm pk-hall-empty-action" onclick={scrollToCreate}>
              开房间
            </button>
          {/if}
        </div>
      {:else}
        <ul class="pk-hall-list">
          {#each waitingOthers as entry (entry.playerId)}
            {@render roomRow(entry, true)}
          {/each}
          {#each playingOthers as entry (entry.playerId)}
            {@render roomRow(entry, false)}
          {/each}
        </ul>
        {#if idleOthers.length > 0}
          <button
            type="button"
            class="pk-hall-idle-toggle"
            aria-expanded={showIdle}
            onclick={() => (showIdle = !showIdle)}
          >
            在线的人 {idleOthers.length}
            <span class="pk-hall-idle-chevron" class:is-open={showIdle} aria-hidden="true">⌄</span>
          </button>
          {#if showIdle}
            <ul class="pk-hall-list is-idle">
              {#each idleOthers as entry (entry.playerId)}
                <li class="pk-hall-row is-idle">
                  <span class="pk-hall-row-main">
                    <span class="pk-hall-row-name">{entry.name}</span>
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      {/if}
    </section>

    <aside class="pk-hall-aside" aria-label="快速开始">
      <section class="pk-hall-panel" bind:this={createPanel}>
        {#if myWaiting}
          <h2 class="pk-hall-section-title">你的房间</h2>
          <div class="pk-hall-code-line">
            <span class="pk-hall-room-code">{pkLobbyStore.myRoomCode}</span>
            <button type="button" class="btn btn-sm" onclick={() => void copyRoomCode()}>复制</button>
          </div>
          <p class="pk-hall-room-meta">
            {roomMeta(myRoom, pkLobbyStore.myBankTitle)} · {formatWait(pkLobbyStore.myWaitingSince)}
          </p>
          <div class="pk-hall-actions">
            <button type="button" class="btn btn-primary" onclick={enterMyRoom}>进入房间</button>
            <button type="button" class="btn" onclick={cancelWaiting}>取消等待</button>
          </div>
        {:else}
          <h2 class="pk-hall-section-title">开房间</h2>
          <div class="pk-field">
            <span class="pk-label">模式</span>
            <div
              bind:this={modeTrackEl}
              class="eh-auth-tabs eh-seg-sliding my-0"
              role="radiogroup"
              aria-label="对战模式"
            >
              <span class="eh-seg-thumb" aria-hidden="true"></span>
              <button
                type="button"
                role="radio"
                aria-checked={selectedMode === 'duel'}
                class="eh-auth-tab eh-seg-item disabled:opacity-45"
                class:active={selectedMode === 'duel'}
                disabled={!duelEnabled}
                onclick={() => selectMode('duel')}
              >
                {duelEnabled ? '决斗 1v1' : '决斗 1v1（未开启）'}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={selectedMode === 'race'}
                class="eh-auth-tab eh-seg-item"
                class:active={selectedMode === 'race'}
                onclick={() => selectMode('race')}
              >
                多人竞速
              </button>
            </div>
          </div>
          <div class="pk-field">
            <span class="pk-label">科目</span>
            {#if bankOptions.length === 0}
              <p class="pk-hall-empty">暂无可用客观题题库</p>
            {:else}
              <div class="pk-hall-chip-row" role="radiogroup" aria-label="科目">
                {#each bankOptions as bank (bank.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedBank?.id === bank.id}
                    class="pk-hall-chip"
                    class:is-active={selectedBank?.id === bank.id}
                    onclick={() => (selectedBankId = bank.id)}
                  >
                    {chipLabel(bank)}
                    <span class="pk-hall-chip-count">{bank.objectiveCount}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
          {#if selectedBank}
            <div class="pk-field">
              <span class="pk-label">题型</span>
              <div class="pk-hall-chip-row" aria-label="题型">
                {#each availableTypes as type (type)}
                  <button
                    type="button"
                    class="pk-count-pill pk-hall-type-pill"
                    class:is-active={selectedTypes.includes(type)}
                    aria-pressed={selectedTypes.includes(type)}
                    onclick={() => toggleType(type)}
                  >
                    {PK_TYPE_LABELS[type]}
                    <span class="pk-hall-chip-count">{selectedBank.typeCounts[type]}</span>
                  </button>
                {/each}
              </div>
            </div>
            <div class="pk-field">
              <span class="pk-label">题数</span>
              <div class="pk-count-row" role="radiogroup" aria-label="对战题数">
                {#each PK_COUNT_OPTIONS as count (count)}
                  {@const disabled = poolCount < count}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedCount === count}
                    class="pk-count-pill"
                    class:is-active={selectedCount === count}
                    {disabled}
                    onclick={() => (selectedCount = count)}
                  >
                    {count} 题
                  </button>
                {/each}
              </div>
            </div>
          {/if}
          {#if selectedBank?.requiresActivation}
            <p class="pk-hall-room-meta">仅限已激活该科目的同学凭房间码加入，不在看台展示。</p>
          {/if}
          <button
            type="button"
            class="btn btn-primary pk-btn-full"
            disabled={submitting || !!pkLobbyStore.pendingTargetId || !selectedBank || poolCount < selectedCount}
            onclick={() => void handleCreateMyRoom()}
          >
            {submitting ? '正在创建…' : selectedBank?.requiresActivation ? '创建私密房间' : '开房间等人'}
          </button>
        {/if}
      </section>

      <section class="pk-hall-panel" aria-label="房间码加入">
        <h2 class="pk-hall-section-title">房间码加入</h2>
        <div class="pk-hall-code-row">
          <input
            type="text"
            class="pk-input pk-code-input"
            aria-label="房间码"
            inputmode="text"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            maxlength="6"
            placeholder="AB3K7M"
            value={joinCode}
            oninput={(e) => {
              joinCode = normalizeRoomCode((e.currentTarget as HTMLInputElement).value);
            }}
            onkeydown={(e) => {
              if (e.key === 'Enter') void handleJoinByCode();
            }}
          />
          <button
            type="button"
            class="btn btn-primary"
            disabled={submitting || myWaiting || !!pkLobbyStore.pendingTargetId || joinCode.length !== 6}
            onclick={() => void handleJoinByCode()}
          >
            加入
          </button>
        </div>
      </section>

      {#if errorMsg}
        <p class="pk-form-error" role="alert">{errorMsg}</p>
      {/if}
    </aside>
  </div>
</main>
