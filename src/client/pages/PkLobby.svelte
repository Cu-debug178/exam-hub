<script lang="ts">
  import type { PkLobbyStatus, PkQuestionCount } from '../../shared/types';
  import type { BankCatalog } from '../lib/banks';
  import { pkLobbyStore } from '../lib/pk-lobby.svelte';
  import {
    createPkRoom,
    fetchPkRoomMeta,
    getOrCreatePkPlayerId,
    getSavedPkName,
    listPkBankOptions,
    nicknameError,
    normalizeRoomCode,
    PK_COUNT_OPTIONS,
    PK_ROOM_CODE_RE,
    savePkName,
  } from '../lib/pk';
  import { syncStore } from '../stores/sync.svelte';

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
  let selectedCount = $state<PkQuestionCount>(10);
  let joinCode = $state('');
  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);

  let bankOptions = $derived(listPkBankOptions(catalog));
  let selectedBank = $derived(
    bankOptions.find((b) => b.id === selectedBankId) ?? bankOptions[0] ?? null
  );
  let others = $derived(pkLobbyStore.entries.filter((e) => e.playerId !== pkLobbyStore.youId));
  let waitingCount = $derived(others.filter((e) => e.status === 'waiting').length);

  const STATUS_LABELS: Record<PkLobbyStatus, string> = {
    idle: '空闲',
    waiting: '等人加入',
    playing: '对战中',
  };

  // 进大厅即连上看台；连接由 store 单例持有，进房间后不断开（房主在
  // 房间里仍能收到申请），离开 PK 页面时 App 负责 disconnect。
  $effect(() => {
    pkLobbyStore.connect(playerName || undefined);
  });

  $effect(() => {
    if (initialBankId && bankOptions.some((b) => b.id === initialBankId)) {
      selectedBankId = initialBankId;
    } else if (!selectedBankId && bankOptions[0]) {
      selectedBankId = bankOptions[0].id;
    }
  });

  function commitName(): boolean {
    const nameErr = nicknameError(playerName);
    if (nameErr) { errorMsg = nameErr; return false; }
    const clean = savePkName(playerName || '同学');
    playerName = clean;
    pkLobbyStore.setPresence({ name: clean });
    return true;
  }

  async function handleCreateMyRoom() {
    if (submitting || !selectedBank) return;
    errorMsg = null;
    if (selectedBank.objectiveCount < selectedCount) {
      errorMsg = `该题库客观题仅 ${selectedBank.objectiveCount} 题，请减少题数`;
      return;
    }
    if (!commitName()) return;
    submitting = true;
    try {
      const created = await createPkRoom({
        bankId: selectedBank.id,
        count: selectedCount,
        name: playerName,
        playerId: getOrCreatePkPlayerId(),
      });
      // 默认房间挂到看台：别人看到「等人加入」可申请，同意后才拿到房间码
      pkLobbyStore.setPresence({
        status: 'waiting',
        bankTitle: created.bankTitle,
        roomCode: created.roomCode,
      });
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : '创建房间失败，请重试';
    } finally {
      submitting = false;
    }
  }

  function enterMyRoom() {
    const code = pkLobbyStore.myRoomCode;
    if (!code) return;
    pkLobbyStore.setPresence({ status: 'playing' });
    onEnterRoom(code);
  }

  function cancelWaiting() {
    pkLobbyStore.setPresence({ status: 'idle', bankTitle: null, roomCode: null });
  }

  async function handleJoinByCode() {
    const code = normalizeRoomCode(joinCode);
    if (!PK_ROOM_CODE_RE.test(code) || submitting) return;
    errorMsg = null;
    if (!commitName()) return;
    submitting = true;
    try {
      await fetchPkRoomMeta(code);
      pkLobbyStore.setPresence({ status: 'playing' });
      onEnterRoom(code);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : '加入房间失败，请检查房间码';
    } finally {
      submitting = false;
    }
  }
</script>

<main class="pk-page">
  <div class="pk-hall">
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
            ? `在线 ${pkLobbyStore.entries.length} 人 · ${waitingCount} 个房间等人`
            : '正在连接大厅…'}
        </p>
      </div>
      <label class="pk-hall-hidden-toggle">
        <input
          type="checkbox"
          checked={pkLobbyStore.hidden}
          onchange={(e) =>
            pkLobbyStore.setPresence({ hidden: (e.currentTarget as HTMLInputElement).checked })}
        />
        隐身
      </label>
    </header>

    <section class="pk-hall-panel" aria-label="我的房间">
      <div class="pk-field">
        <label for="pk-hall-name" class="pk-label">昵称</label>
        <input
          id="pk-hall-name"
          type="text"
          class="pk-input"
          maxlength="20"
          placeholder="例如：阿泽（免登录可玩）"
          bind:value={playerName}
          onchange={commitName}
        />
      </div>

      {#if pkLobbyStore.myStatus === 'waiting' && pkLobbyStore.myRoomCode}
        <div class="pk-hall-myroom">
          <p class="pk-hall-myroom-text">
            你的房间已挂上看台（{pkLobbyStore.myBankTitle}），房间码
            <strong class="pk-mono">{pkLobbyStore.myRoomCode}</strong>
          </p>
          <p class="pk-hall-myroom-hint">同学申请时你会收到提示，同意后对方自动进房。</p>
          <div class="pk-hall-actions">
            <button type="button" class="btn btn-primary" onclick={enterMyRoom}>进入我的房间</button>
            <button type="button" class="btn" onclick={cancelWaiting}>取消等待</button>
          </div>
        </div>
      {:else}
        <div class="pk-field">
          <label for="pk-hall-bank" class="pk-label">开我的默认房间（选科目）</label>
          <select
            id="pk-hall-bank"
            class="pk-input pk-select"
            bind:value={selectedBankId}
            disabled={bankOptions.length === 0}
          >
            {#if bankOptions.length === 0}
              <option value="">暂无可用客观题题库</option>
            {:else}
              {#each bankOptions as bank (bank.id)}
                <option value={bank.id}>
                  {bank.subjectShortName} · {bank.title}（客观 {bank.objectiveCount} 题）
                </option>
              {/each}
            {/if}
          </select>
        </div>
        <div class="pk-field">
          <span class="pk-label">对战题数</span>
          <div class="pk-count-row" role="radiogroup" aria-label="对战题数">
            {#each PK_COUNT_OPTIONS as count (count)}
              {@const disabled = (selectedBank?.objectiveCount ?? 0) < count}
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
        <button
          type="button"
          class="btn btn-primary pk-btn-full"
          disabled={submitting || !selectedBank}
          onclick={() => void handleCreateMyRoom()}
        >
          {submitting ? '正在创建…' : '开房间等人加入'}
        </button>
      {/if}

      {#if errorMsg}
        <p class="pk-form-error" role="alert">{errorMsg}</p>
      {/if}
    </section>

    <section class="pk-hall-panel" aria-label="看台">
      <h2 class="pk-hall-section-title">看台</h2>
      {#if others.length === 0}
        <p class="pk-hall-empty">现在没别人在大厅。开个房间等人，或把房间码发给同学。</p>
      {:else}
        <ul class="pk-hall-list">
          {#each others as entry (entry.playerId)}
            <li class="pk-hall-row">
              <span class="pk-online-dot" class:is-online={entry.status !== 'playing'}></span>
              <span class="pk-hall-row-main">
                <span class="pk-hall-row-name">{entry.name}</span>
                <span class="pk-hall-row-meta">
                  {STATUS_LABELS[entry.status]}{entry.bankTitle ? ` · ${entry.bankTitle}` : ''}
                </span>
              </span>
              {#if entry.status === 'waiting'}
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  disabled={pkLobbyStore.pendingTargetId !== null}
                  onclick={() => pkLobbyStore.requestJoin(entry.playerId)}
                >
                  {pkLobbyStore.pendingTargetId === entry.playerId ? '已申请…' : '申请加入'}
                </button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="pk-hall-panel" aria-label="房间码加入">
      <h2 class="pk-hall-section-title">房间码加入</h2>
      <div class="pk-hall-code-row">
        <input
          type="text"
          class="pk-input pk-code-input"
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
        />
        <button
          type="button"
          class="btn btn-primary"
          disabled={submitting || joinCode.length !== 6}
          onclick={() => void handleJoinByCode()}
        >
          加入
        </button>
      </div>
    </section>
  </div>
</main>
