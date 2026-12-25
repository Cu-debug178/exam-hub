<script lang="ts">
  import type { PkMode, PkQuestionCount } from '../../shared/types';
  import type { BankCatalog } from '../lib/banks';
  import { featureStore } from '../lib/features.svelte';
  import { closeDialog, openDialog, wireDialog, wireSegmentControl } from '../lib/modern-ui';
  import {
    createPkRoom,
    fetchPkRoomMeta,
    getOrCreatePkPlayerId,
    getSavedPkName,
    listPkBankOptions,
    nicknameError,
    pkBankLabel,
    normalizeRoomCode,
    PK_COUNT_OPTIONS,
    PK_ROOM_CODE_RE,
    savePkName,
  } from '../lib/pk';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    open: boolean;
    catalog: BankCatalog | null;
    initialBankId?: string | null;
    initialTab?: 'create' | 'join';
    onClose: () => void;
    onEnterRoom: (roomCode: string) => void;
  }

  let {
    open,
    catalog,
    initialBankId = null,
    initialTab = 'create',
    onClose,
    onEnterRoom,
  }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let tabTrackEl = $state<HTMLDivElement | null>(null);
  let modeTrackEl = $state<HTMLDivElement | null>(null);

  let activeTab = $state<'create' | 'join'>('create');
  let playerName = $state('');
  let selectedBankId = $state('');
  let selectedCount = $state<PkQuestionCount>(10);
  // 未手动切换时跟随 pk_duel 开关默认（开=决斗、关=竞速）；开关关闭时强制回落竞速，避免异步拉取 flags 留下无效模式
  let pickedMode = $state<PkMode | null>(null);
  let joinCode = $state('');

  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);

  let duelEnabled = $derived(featureStore.flags.pk_duel);
  let selectedMode = $derived<PkMode>(duelEnabled ? (pickedMode ?? 'duel') : 'race');
  let bankOptions = $derived(listPkBankOptions(catalog));
  let selectedBank = $derived(
    bankOptions.find((b) => b.id === selectedBankId) ?? bankOptions[0] ?? null
  );

  // Sync dialog open/close and hydrate defaults whenever opened.
  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      activeTab = initialTab;
      pickedMode = null;
      errorMsg = null;
      submitting = false;
      const savedName = getSavedPkName();
      if (!playerName) {
        playerName = savedName || (syncStore.isAuthenticated ? syncStore.user?.displayName ?? '' : '');
      }
      if (initialBankId && bankOptions.some((b) => b.id === initialBankId)) {
        selectedBankId = initialBankId;
      } else if (!selectedBankId || !bankOptions.some((b) => b.id === selectedBankId)) {
        selectedBankId = bankOptions[0]?.id ?? '';
      }
      openDialog(dlg);
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  // Wire sliding segmented controls inside dialog.
  $effect(() => {
    const el = tabTrackEl;
    if (!el || !open) return;
    return wireSegmentControl(el);
  });

  $effect(() => {
    const el = modeTrackEl;
    if (!el || !open || activeTab !== 'create') return;
    return wireSegmentControl(el);
  });

  function selectMode(next: PkMode) {
    if (next === 'duel' && !duelEnabled) return;
    pickedMode = next;
    errorMsg = null;
  }

  function switchTab(next: 'create' | 'join') {
    activeTab = next;
    errorMsg = null;
  }

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  async function handleCreateSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (submitting) return;
    errorMsg = null;

    const nameErr = nicknameError(playerName);
    if (nameErr) { errorMsg = nameErr; return; }
    const cleanName = savePkName(playerName || '同学');
    playerName = cleanName;
    if (!selectedBank) {
      errorMsg = '当前没有可用客观题题库';
      return;
    }
    if (selectedBank.objectiveCount < selectedCount) {
      errorMsg = `该题库客观题仅 ${selectedBank.objectiveCount} 题，请减少题数`;
      return;
    }

    submitting = true;
    try {
      const playerId = getOrCreatePkPlayerId();
      const created = await createPkRoom({
        bankId: selectedBank.id,
        count: selectedCount,
        name: cleanName,
        playerId,
        mode: selectedMode,
      });
      playerName = cleanName;
      requestClose();
      onEnterRoom(created.roomCode);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : '创建房间失败，请重试';
    } finally {
      submitting = false;
    }
  }

  async function handleJoinSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (submitting) return;
    errorMsg = null;

    const code = normalizeRoomCode(joinCode);
    if (!PK_ROOM_CODE_RE.test(code)) {
      errorMsg = '请输入完整的 6 位房间码';
      return;
    }

    const nameErr = nicknameError(playerName);
    if (nameErr) { errorMsg = nameErr; return; }
    const cleanName = savePkName(playerName || '同学');
    playerName = cleanName;
    submitting = true;
    try {
      await fetchPkRoomMeta(code);
      playerName = cleanName;
      joinCode = '';
      requestClose();
      onEnterRoom(code);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : '加入房间失败，请检查房间码';
    } finally {
      submitting = false;
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-dialog-pk"
  closedby="any"
  aria-labelledby="pkEntryHeading"
  onclose={() => {
    if (open) onClose();
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="pkEntryHeading" class="eh-modal-title">联机 PK 对战</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={requestClose}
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

    <div
      bind:this={tabTrackEl}
      class="eh-auth-tabs eh-seg-sliding pk-entry-tabs"
      role="tablist"
      aria-label="PK 操作模式"
    >
      <span class="eh-seg-thumb" aria-hidden="true"></span>
      <button
        type="button"
        role="tab"
        class="eh-auth-tab eh-seg-item"
        class:active={activeTab === 'create'}
        aria-selected={activeTab === 'create'}
        onclick={() => switchTab('create')}
      >
        创建房间
      </button>
      <button
        type="button"
        role="tab"
        class="eh-auth-tab eh-seg-item"
        class:active={activeTab === 'join'}
        aria-selected={activeTab === 'join'}
        onclick={() => switchTab('join')}
      >
        输入房间码加入
      </button>
    </div>

    {#if activeTab === 'create'}
      <form class="pk-entry-form" onsubmit={(e) => void handleCreateSubmit(e)}>
        <div class="pk-field">
          <label for="pk-create-name" class="pk-label">昵称</label>
          <input
            id="pk-create-name"
            type="text"
            class="pk-input"
            maxlength="20"
            placeholder="例如：阿泽（免登录可玩）"
            bind:value={playerName}
          />
        </div>

        <div class="pk-field">
          <span class="pk-label">对战模式</span>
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
          <label for="pk-bank-select" class="pk-label">选择题库（仅抽取单选 / 多选 / 判断）</label>
          <select
            id="pk-bank-select"
            class="pk-input pk-select"
            bind:value={selectedBankId}
            disabled={bankOptions.length === 0}
          >
            {#if bankOptions.length === 0}
              <option value="">暂无可用客观题题库</option>
            {:else}
              {#each bankOptions as bank (bank.id)}
                <option value={bank.id}>
                  {pkBankLabel(bank)} · {bank.objectiveCount} 题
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

        {#if errorMsg}
          <p class="pk-form-error" role="alert">{errorMsg}</p>
        {/if}

        <div class="eh-modal-foot">
          <button type="button" class="btn" onclick={requestClose}>取消</button>
          <button
            type="submit"
            class="btn btn-primary"
            disabled={submitting || !selectedBank}
          >
            {submitting ? '正在创建…' : '创建并进入'}
          </button>
        </div>
      </form>
    {:else}
      <form class="pk-entry-form" onsubmit={(e) => void handleJoinSubmit(e)}>
        <div class="pk-field">
          <label for="pk-join-name" class="pk-label">昵称</label>
          <input
            id="pk-join-name"
            type="text"
            class="pk-input"
            maxlength="20"
            placeholder="例如：小林（免登录可玩）"
            bind:value={playerName}
          />
        </div>

        <div class="pk-field">
          <label for="pk-join-code" class="pk-label">6 位房间码</label>
          <input
            id="pk-join-code"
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
        </div>

        {#if errorMsg}
          <p class="pk-form-error" role="alert">{errorMsg}</p>
        {/if}

        <div class="eh-modal-foot">
          <button type="button" class="btn" onclick={requestClose}>取消</button>
          <button
            type="submit"
            class="btn btn-primary"
            disabled={submitting || joinCode.length !== 6}
          >
            {submitting ? '正在进入…' : '加入房间'}
          </button>
        </div>
      </form>
    {/if}
  </div>
</dialog>
