<script lang="ts">
  import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint, RecitePosition, StudyMode } from '../../shared/types';
  import { loadCatalog, loadExamBankById, findSubjectById } from '../lib/banks';
  import {
    readLocalSlots, writeLocalSlots, localSummaries, fetchRemoteSummaries,
    fetchRemoteSlot, putRemoteSlot, deleteRemoteSlot, syncCandidates, type SlotMap,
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
  let summaries = $state<CheckpointSummary[]>([]);
  let names = $state<Record<number, string>>({});
  let pendingSync = $state<CheckpointSlot[]>([]);
  let local: SlotMap = {};

  const modeLabel = (m: string) => m === 'recite' ? '背题' : m === 'wrong' ? '错题' : '刷题';
  const fmt = (t: number) => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const summaryOf = (slot: CheckpointSlot) => summaries.find((s) => s.slot === slot);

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
        summaries = remote;
        pendingSync = syncCandidates(local, summaries);
        return;
      } catch (e) {
        if (seq !== refreshSeq) return;
        error = e instanceof Error ? e.message : '云端节点读取失败，已显示本机节点。';
      }
    }
    if (seq !== refreshSeq) return;
    summaries = localSummaries(local);
    pendingSync = [];
  }
  async function show() {
    open = true;
    dialogEl?.showModal();
    await refresh();
    for (const s of summaries) names[s.slot] = s.name;
  }
  function close() { dialogEl?.close(); open = false; }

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
    busy = true; error = '';
    try {
      const name = (names[slot]?.trim() || existing?.name || `节点 ${slot}`).slice(0, 64);
      const snap = snapshot ?? quizStore.captureCheckpoint(name, await subjectName(), captureRecite?.(), visibleQuestionId?.());
      snap.name = name;
      if (syncStore.user) {
        const summary = await putRemoteSlot(syncStore.user.id, slot, existing?.savedAt ?? 0, snap);
        summaries = [...summaries.filter((s) => s.slot !== slot), summary].sort((a, b) => a.slot - b.slot);
        snap.savedAt = summary.savedAt; // 以服务端回执为准（时钟偏慢时服务端单调化版本）
        // 云端已是最新，本机副本同步更新，避免下次误报待同步。
        local = { ...local, [slot]: snap };
        const localOk = writeLocalSlots(local, syncStore.user?.id ?? 0);
        pendingSync = pendingSync.filter((s) => s !== slot);
        names[slot] = name;
        showToast(localOk ? `已保存到节点 ${slot}` : `已保存到云端节点 ${slot}，但本机存储已满、副本未存下`);
        busy = false;
        return;
      }
      local = { ...local, [slot]: snap };
      if (!writeLocalSlots(local, 0)) throw new Error('本机存储已满或不可用，节点未保存。请清理浏览器存储后重试。');
      summaries = localSummaries(local);
      names[slot] = name;
      showToast(`已保存到节点 ${slot}`);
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
    busy = true; error = '';
    try {
      const owner = syncStore.user?.id ?? 0;
      let usedLocalFallback = false;
      const snap = syncStore.user && !error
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
      showToast(usedLocalFallback
        ? '云端节点读取失败，已恢复本机副本（可能不是最新）'
        : missing ? `已恢复，${missing} 题已被题库移除` : '已完整恢复到保存时的状态');
      close();
    } catch (e) { error = e instanceof Error ? e.message : '恢复失败，当前进度未改变。'; }
    busy = false;
  }
  async function remove(slot: CheckpointSlot) {
    const existing = summaryOf(slot);
    if (!existing || busy || !confirm(`删除节点 ${slot}「${existing.name}」？`)) return;
    refreshSeq++;
    busy = true; error = '';
    try {
      if (syncStore.user) await deleteRemoteSlot(syncStore.user.id, slot, existing.savedAt);
      local = { ...local }; delete local[slot];
      // 本机副本删不掉会刷新后重新出现，且可能再次同步回云端。
      if (!writeLocalSlots(local, syncStore.user?.id ?? 0)) throw new Error(syncStore.user
        ? '云端节点已删除，但本机存储不可用、本地副本未删掉，刷新后可能重新出现。'
        : '本机存储不可用，节点未删除。请清理浏览器存储后重试。');
      summaries = summaries.filter((s) => s.slot !== slot);
      pendingSync = pendingSync.filter((s) => s !== slot);
      showToast(`已删除节点 ${slot}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : '删除失败';
      await refresh();
      error = message;
    }
    busy = false;
  }
  async function importLast(slot: CheckpointSlot) {
    if (busy) return;
    busy = true; error = '';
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
    if (!confirm(`把本机节点 ${slot}（${fmt(snap.savedAt)}）同步到云端？云端同槽将被覆盖。`)) return;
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
    {#each [1, 2, 3] as slot (slot)}
      {@const s = summaryOf(slot as CheckpointSlot)}
      <section class="checkpoint-slot">
        <div class="checkpoint-row">
          <strong>节点 {slot}</strong>
          {#if pendingSync.includes(slot as CheckpointSlot)}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => syncLocal(slot as CheckpointSlot)}>本机较新，同步到云端</button>
          {/if}
        </div>
        {#if s}
          <p class="checkpoint-meta">{s.subjectName} · {s.bankTitle} · {modeLabel(s.mode)} · 第 {s.currentIndex + 1}/{s.total} 题 · 已答 {s.answered}（对 {s.correct} / 其他 {s.other}）· {fmt(s.savedAt)}</p>
        {:else}
          <p class="checkpoint-meta">空</p>
        {/if}
        <div class="checkpoint-row">
          <input aria-label={`节点 ${slot} 名称`} maxlength="64" placeholder={s ? s.name : `节点 ${slot} 名称`} bind:value={names[slot]} />
          <button type="button" class="btn btn-sm" disabled={busy || !quizStore.currentQuestion} onclick={() => save(slot as CheckpointSlot)}>{s ? '覆盖保存' : '保存当前'}</button>
          {#if s}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => restore(slot as CheckpointSlot)}>恢复</button>
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => remove(slot as CheckpointSlot)}>删除</button>
          {:else}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => importLast(slot as CheckpointSlot)}>导入继续上次</button>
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
  .checkpoint-slot { padding: 14px 0; border-top: 1px solid var(--border); }
  .checkpoint-row input { flex: 1; min-width: 0; padding: 7px 10px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-2, transparent); color: inherit; }
</style>
