<script lang="ts">
  import { checkpointSummary } from '../../shared/checkpoints';
  import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint, RecitePosition, StudyMode } from '../../shared/types';
  import { loadCatalog, loadExamBankById, findSubjectById } from '../lib/banks';
  import {
    readLocalSlots, writeLocalSlots, fetchRemoteSummaries,
    fetchRemoteSlot, putRemoteSlot, deleteRemoteSlot, isD1UnavailableError, type SlotMap,
  } from '../lib/checkpoints-client';
  import { showToast } from '../lib/modern-ui';
  import { quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import { studyLabelStore } from '../stores/study-labels.svelte';

  interface Props {
    onModeSync?: (mode: StudyMode) => void;
    captureRecite?: () => RecitePosition | undefined;
    visibleQuestionId?: () => string | null;
    restoreRecite?: (position?: RecitePosition) => void;
  }
  let { onModeSync, captureRecite, visibleQuestionId, restoreRecite }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let open = $state(false);
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let noticeTone = $state<'info' | 'warning'>('info');
  let remoteSummaries = $state<CheckpointSummary[]>([]);
  let remoteAvailable = $state(true);
  let names = $state<Record<number, string>>({});
  let local = $state<SlotMap>({});

  const modeLabel = (m: string) => m === 'recite' ? '背题' : m === 'wrong' ? '错题' : '刷题';
  const fmt = (t: number) => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const remoteSummaryOf = (slot: CheckpointSlot) => remoteSummaries.find((s) => s.slot === slot);
  const localSummaryOf = (slot: CheckpointSlot) => local[slot] ? checkpointSummary(slot, local[slot]) : undefined;

  type SlotSyncState = 'synced' | 'local-only' | 'local-newer';

  function slotSyncState(slot: CheckpointSlot): SlotSyncState {
    if (!syncStore.user) return 'synced';
    const localSum = localSummaryOf(slot);
    if (!localSum) return 'synced';
    const remote = remoteSummaryOf(slot);
    if (!remoteAvailable || !remote) return 'local-only';
    return localSum.savedAt > remote.savedAt ? 'local-newer' : 'synced';
  }

  function summaryOf(slot: CheckpointSlot): CheckpointSummary | undefined {
    const localSum = localSummaryOf(slot);
    if (!syncStore.user) return localSum;
    const remote = remoteSummaryOf(slot);
    if (localSum && (!remoteAvailable || !remote || localSum.savedAt > remote.savedAt)) {
      return localSum;
    }
    return remote;
  }

  // 保存/删除先使在途刷新失效，防止旧列表覆盖本次操作结果。
  let refreshSeq = 0;
  async function refresh() {
    const seq = ++refreshSeq;
    local = readLocalSlots(syncStore.user?.id ?? 0);
    error = '';
    if (syncStore.user) {
      try {
        const remote = await fetchRemoteSummaries(syncStore.user.id);
        if (seq !== refreshSeq) return;
        remoteSummaries = remote;
        remoteAvailable = true;
        return;
      } catch (e) {
        if (seq !== refreshSeq) return;
        remoteSummaries = [];
        remoteAvailable = false;
        error = isD1UnavailableError(e)
          ? '云端额度紧张，已显示本机暂存节点，恢复后可同步到云端。'
          : (e instanceof Error ? e.message : '云端节点读取失败，已显示本机节点。');
        return;
      }
    }
    if (seq !== refreshSeq) return;
    remoteSummaries = [];
    remoteAvailable = false;
  }
  async function show() {
    open = true;
    notice = '';
    dialogEl?.showModal();
    await refresh();
    for (const slot of [1, 2, 3] as const) {
      const s = summaryOf(slot);
      if (s) names[slot] = s.name;
    }
  }
  function close() { dialogEl?.close(); open = false; }

  function setNotice(message: string, tone: 'info' | 'warning' = 'info', toastDuration?: number) {
    notice = message;
    noticeTone = tone;
    showToast(message, toastDuration);
  }

  async function subjectName(): Promise<string> {
    const bank = quizStore.bank;
    if (!bank) return '';
    try {
      const catalog = await loadCatalog();
      return findSubjectById(bank.subjectId, catalog)?.name ?? bank.title;
    } catch { return bank.title; }
  }
  async function save(slot: CheckpointSlot, snapshot?: QuizCheckpoint) {
    if (busy) return;
    const existing = summaryOf(slot);
    if (existing && !snapshot && !confirm(`覆盖节点 ${slot}「${existing.name}」？`)) return;
    refreshSeq++;
    busy = true;
    error = '';
    notice = '';
    try {
      const name = (names[slot]?.trim() || existing?.name || `节点 ${slot}`).slice(0, 64);
      const snap = snapshot ?? quizStore.captureCheckpoint(name, await subjectName(), captureRecite?.(), visibleQuestionId?.());
      snap.name = name;
      if (syncStore.user) {
        const expected = remoteSummaryOf(slot)?.savedAt ?? 0;
        try {
          const { summary, fallback } = await putRemoteSlot(syncStore.user.id, slot, expected, snap);
          remoteSummaries = [...remoteSummaries.filter((s) => s.slot !== slot), summary].sort((a, b) => a.slot - b.slot);
          remoteAvailable = true;
          snap.savedAt = summary.savedAt; // 以服务端回执为准（时钟偏慢时服务端单调化版本）
          // 云端已是最新，本机副本同步更新，避免下次误报待同步。
          local = { ...local, [slot]: snap };
          const localOk = writeLocalSlots(local, syncStore.user.id);
          names[slot] = name;
          if (fallback) {
            setNotice(
              localOk ? '已保存至备用通道节点' : '已保存至备用通道节点，但本机存储已满、副本未存下',
              'info'
            );
          } else {
            setNotice(
              localOk ? `已保存到节点 ${slot}` : `已保存到云端节点 ${slot}，但本机存储已满、副本未存下`,
              'info'
            );
          }
          busy = false;
          return;
        } catch (e) {
          // D1 额度耗尽且非备用通道用户返回 503 d1_unavailable：平滑退回本机暂存，不丢当前节点。
          if (isD1UnavailableError(e)) {
            const nextLocal = { ...local, [slot]: snap };
            if (!writeLocalSlots(nextLocal, syncStore.user.id)) {
              error = '云端额度紧张且本机存储已满，节点未能保存，请清理浏览器存储后重试。';
              busy = false;
              return;
            }
            local = nextLocal;
            names[slot] = name;
            setNotice('云端额度紧张，已暂存本机节点，恢复后可同步到云端', 'warning', 3400);
            busy = false;
            return;
          }
          throw e;
        }
      }
      const nextLocal = { ...local, [slot]: snap };
      if (!writeLocalSlots(nextLocal, 0)) throw new Error('本机存储已满或不可用，节点未保存。请清理浏览器存储后重试。');
      local = nextLocal;
      names[slot] = name;
      setNotice(`已保存到节点 ${slot}`, 'info');
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存失败';
      await refresh();
      error = message;
    }
    busy = false;
  }
  async function restore(slot: CheckpointSlot) {
    const existing = summaryOf(slot);
    if (!existing || busy) return;
    if (!confirm(`恢复节点 ${slot}「${existing.name}」？当前进度将被覆盖，节点本身不会改变。`)) return;
    busy = true;
    error = '';
    try {
      const owner = syncStore.user?.id ?? 0;
      const syncState = slotSyncState(slot);
      const preferLocal = !syncStore.user || !remoteAvailable || syncState !== 'synced';
      let usedLocalFallback = false;
      const snap = !preferLocal && syncStore.user
        ? await fetchRemoteSlot(syncStore.user.id, slot).catch(() => {
            // 云端读取失败时退回本机副本必须明说，不能冒充云端最新节点。
            usedLocalFallback = Boolean(local[slot]);
            return local[slot];
          })
        : local[slot];
      if (!snap) throw new Error('节点不存在，请刷新后重试。');
      const bank = quizStore.bank?.id === snap.bankId ? quizStore.bank : await loadExamBankById(snap.bankId);
      if (snap.studyLabelId && studyLabelStore.owner === owner && !studyLabelStore.byId.has(snap.studyLabelId)) {
        await studyLabelStore.refresh({ force: true });
      }
      if ((syncStore.user?.id ?? 0) !== owner || (snap.studyLabelId && studyLabelStore.owner !== owner)) {
        throw new Error('账号已变更，已保留当前进度。');
      }
      const missing = quizStore.restoreCheckpoint(bank, snap);
      onModeSync?.(quizStore.mode);
      if (quizStore.mode === 'recite') restoreRecite?.(snap.recitePosition);
      showToast(
        usedLocalFallback
          ? '云端节点读取失败，已恢复本机副本（可能不是最新）'
          : syncStore.user && preferLocal
            ? (missing ? `已恢复本机暂存节点，${missing} 题已被题库移除` : '已恢复本机暂存节点')
            : (missing ? `已恢复，${missing} 题已被题库移除` : '已完整恢复到保存时的状态')
      );
      close();
    } catch (e) { error = e instanceof Error ? e.message : '恢复失败，当前进度未改变。'; }
    busy = false;
  }
  async function remove(slot: CheckpointSlot) {
    const existing = summaryOf(slot);
    if (!existing || busy || !confirm(`删除节点 ${slot}「${existing.name}」？`)) return;
    refreshSeq++;
    busy = true;
    error = '';
    notice = '';
    try {
      const remote = remoteSummaryOf(slot);
      let removedViaFallback = false;
      const hadRemote = Boolean(syncStore.user && remote);
      if (syncStore.user && remote) {
        const res = await deleteRemoteSlot(syncStore.user.id, slot, remote.savedAt);
        removedViaFallback = Boolean(res.fallback);
        remoteSummaries = remoteSummaries.filter((s) => s.slot !== slot);
      }
      const nextLocal = { ...local };
      delete nextLocal[slot];
      // 本机副本删不掉会刷新后重新出现，且可能再次同步回云端。
      if (!writeLocalSlots(nextLocal, syncStore.user?.id ?? 0)) throw new Error(hadRemote
        ? '云端节点已删除，但本机存储不可用、本地副本未删掉，刷新后可能重新出现。'
        : '本机存储不可用，节点未删除。请清理浏览器存储后重试。');
      local = nextLocal;
      if (removedViaFallback) {
        setNotice('已从备用通道移除节点', 'info');
      } else if (syncStore.user && !hadRemote) {
        setNotice(`已删除本机暂存节点 ${slot}`, 'info');
      } else {
        setNotice(`已删除节点 ${slot}`, 'info');
      }
    } catch (e) {
      if (isD1UnavailableError(e)) {
        error = '云端额度紧张，暂时无法删除云端节点，请稍后再试。';
      } else {
        const message = e instanceof Error ? e.message : '删除失败';
        await refresh();
        error = message;
      }
    }
    busy = false;
  }
  async function importLast(slot: CheckpointSlot) {
    if (busy) return;
    busy = true;
    error = '';
    notice = '';
    try {
      const last = quizStore.getLastSession();
      if (!last) throw new Error('没有可导入的「继续上次」会话。');
      const bank = quizStore.bank?.id === last.bankId ? quizStore.bank : await loadExamBankById(last.bankId);
      const name = (names[slot]?.trim() || '继续上次导入').slice(0, 64);
      const snap = quizStore.importLastSession(bank, name, await subjectName(), last);
      busy = false;
      await save(slot, snap);
    } catch (e) { error = e instanceof Error ? e.message : '导入失败'; busy = false; }
  }
  async function syncLocal(slot: CheckpointSlot) {
    const snap = local[slot];
    if (!snap || !syncStore.user) return;
    const hasRemote = Boolean(remoteSummaryOf(slot));
    const prompt = hasRemote
      ? `把本机节点 ${slot}（${fmt(snap.savedAt)}）同步到云端？云端同槽将被覆盖。`
      : `把本机暂存节点 ${slot}（${fmt(snap.savedAt)}）同步到云端？`;
    if (!confirm(prompt)) return;
    names[slot] = snap.name;
    await save(slot, snap);
  }
</script>

<button type="button" class="btn btn-sm quiz-tool-btn quiz-tool-iconable" aria-label="节点保存与复原" title="节点" disabled={!quizStore.bank || quizStore.mode === 'mock'} onclick={show}>
  <svg class="quiz-topbar-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="6" cy="6" r="2.4" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="18" cy="12" r="2.4" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="6" cy="18" r="2.4" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M8 7.2 15.8 11M8 16.8 15.8 13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>
  <span class="quiz-tool-label">节点</span>
</button>

<dialog bind:this={dialogEl} class="checkpoint-dialog" closedby="any" aria-labelledby="checkpointTitle" onclose={() => open = false}>
  {#if open}
    <div class="checkpoint-head">
      <h2 id="checkpointTitle">节点保存与复原</h2>
      <button type="button" class="btn btn-sm" onclick={close}>关闭</button>
    </div>
    <p class="checkpoint-note">{syncStore.user ? '登录状态下节点跟账号走，换设备也能恢复。' : '未登录时节点只存在本机；登录后可同步到云端。'}恢复会完整回到保存时的题序、答案、对错、标记、计时与暂停状态。</p>
    {#if error}<p class="checkpoint-error" role="alert">{error}</p>{/if}
    {#if notice}<p class={`checkpoint-notice is-${noticeTone}`} role="status">{notice}</p>{/if}
    {#each [1, 2, 3] as slot (slot)}
      {@const slotNum = slot as CheckpointSlot}
      {@const s = summaryOf(slotNum)}
      {@const syncState = slotSyncState(slotNum)}
      <section class="checkpoint-slot">
        <div class="checkpoint-row checkpoint-row-head">
          <div class="checkpoint-slot-title">
            <strong>节点 {slot}</strong>
            {#if syncState === 'local-only'}
              <span class="checkpoint-badge">仅本机暂存</span>
            {:else if syncState === 'local-newer'}
              <span class="checkpoint-badge">本机较新</span>
            {/if}
          </div>
          {#if syncState !== 'synced'}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => syncLocal(slotNum)}>
              同步到云端
            </button>
          {/if}
        </div>
        {#if s}
          <p class="checkpoint-meta">{s.subjectName} · {s.bankTitle} · {modeLabel(s.mode)} · 第 {s.currentIndex + 1}/{s.total} 题 · 已答 {s.answered}（对 {s.correct} / 其他 {s.other}）· {fmt(s.savedAt)}</p>
        {:else}
          <p class="checkpoint-meta">空</p>
        {/if}
        <div class="checkpoint-row">
          <input aria-label={`节点 ${slot} 名称`} maxlength="64" placeholder={s ? s.name : `节点 ${slot} 名称`} bind:value={names[slot]} />
          <button type="button" class="btn btn-sm" disabled={busy || !quizStore.currentQuestion} onclick={() => save(slotNum)}>{s ? '覆盖保存' : '保存当前'}</button>
          {#if s}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => restore(slotNum)}>恢复</button>
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => remove(slotNum)}>删除</button>
          {:else}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => importLast(slotNum)}>导入继续上次</button>
          {/if}
        </div>
      </section>
    {/each}
  {/if}
</dialog>

<style>
  /* Centered like every eh-dialog (margin:auto), capped to the viewport so
     short landscape screens scroll inside instead of clipping slot 3, and
     themed via design tokens so dark/e-ink modes keep readable contrast
     (the old --muted/--danger vars do not exist; fallbacks were low-contrast
     grey/red on the UA dialog background). */
  .checkpoint-dialog { margin: auto; width: min(560px, calc(100dvw - 32px)); max-height: calc(100dvh - 32px); overflow: auto; overscroll-behavior: contain; border: 1px solid var(--border); border-radius: 20px; padding: 20px; background: var(--surface); color: var(--text); box-shadow: var(--shadow-md, 0 18px 50px rgb(0 0 0 / 0.22)); }
  .checkpoint-dialog::backdrop { background: var(--backdrop-bg, rgb(0 0 0 / 0.35)); }
  .checkpoint-head, .checkpoint-row { display: flex; align-items: center; gap: 8px; }
  .checkpoint-head { justify-content: space-between; }
  .checkpoint-head h2 { font-size: 18px; margin: 0; }
  .checkpoint-note, .checkpoint-meta { color: var(--text-3); font-size: 13px; line-height: 1.6; }
  .checkpoint-error { color: var(--red); font-size: 13px; }
  .checkpoint-notice { margin: 8px 0 4px; padding: 9px 12px; border-radius: 13px; font-size: 13px; line-height: 1.5; border: 1px solid var(--green-border); background: var(--green-soft); color: var(--text); }
  .checkpoint-notice.is-warning { border-color: var(--amber-border); background: var(--amber-soft); }
  .checkpoint-row-head { justify-content: space-between; flex-wrap: wrap; }
  .checkpoint-slot-title { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .checkpoint-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--amber-soft); border: 1px solid var(--amber-border); color: var(--text-2); }
  .checkpoint-slot { padding: 14px 0; border-top: 1px solid var(--border); }
  .checkpoint-row input { flex: 1; min-width: 0; padding: 7px 10px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-2, transparent); color: inherit; }
  :global(html[data-eink="on"]) .checkpoint-notice,
  :global(html[data-eink="on"]) .checkpoint-badge { background: #ffffff; border: 1.5px solid #000000; color: #000000; border-radius: 4px; }
  @media (forced-colors: active) {
    .checkpoint-notice,
    .checkpoint-badge { border: 1px solid CanvasText; }
  }
</style>
