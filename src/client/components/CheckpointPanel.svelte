<script lang="ts">
  import { online } from 'svelte/reactivity/window';
  import { networkButton, OFFLINE_HINT } from '../lib/online-status';
  import { registerOverlay } from '../lib/overlay-stack';
  import type { CheckpointSlot, CheckpointSummary, QuizCheckpoint, StudyMode } from '../../shared/types';
  import { loadCatalog, loadExamBankById, findSubjectById } from '../lib/banks';
  import {
    readLocalSlots, writeLocalSlots, localSummaries, fetchRemoteSummaries,
    fetchRemoteSlot, putRemoteSlot, deleteRemoteSlot, syncCandidates, type SlotMap,
  } from '../lib/checkpoints-client';
  import { showToast } from '../lib/modern-ui';
  import { quizStore } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props { onModeSync?: (mode: StudyMode) => void; }
  let { onModeSync }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let open = $state(false);
  let busy = $state(false);
  let error = $state('');
  let summaries = $state<CheckpointSummary[]>([]);
  let names = $state<Record<number, string>>({});
  let pendingSync = $state<CheckpointSlot[]>([]);
  let local: SlotMap = {};
  let panelOwner = 0;
  let panelRevision = 0;
  const current = (revision: number) => revision === panelRevision &&
    panelOwner === syncStore.localOwnerId && !syncStore.localOwnerChanging;

  const modeLabel = (m: string) => m === 'recite' ? '背题' : m === 'wrong' ? '错题' : '刷题';
  const fmt = (t: number) => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const summaryOf = (slot: CheckpointSlot) => summaries.find((s) => s.slot === slot);

  async function refresh() {
    const revision = panelRevision;
    if (!current(revision)) return;
    local = readLocalSlots(panelOwner);
    error = '';
    if (syncStore.user) {
      try {
        const remote = await fetchRemoteSummaries(syncStore.user.id);
        if (!current(revision)) return;
        summaries = remote;
        pendingSync = syncCandidates(local, summaries);
        return;
      } catch (e) {
        if (!current(revision)) return;
        error = e instanceof Error ? e.message : '云端节点读取失败，已显示本机节点。';
      }
    }
    summaries = localSummaries(local);
    pendingSync = [];
  }
  // 游客节点只读写本机，断网时仍可使用。已登录时不能把本地写入当作云端成功。
  const cloudOffline = $derived(Boolean(syncStore.user) && online.current === false);
  $effect(() => {
    if (open) return registerOverlay(close);
  });
  $effect(() => {
    if (open && (syncStore.localOwnerChanging || panelOwner !== syncStore.localOwnerId)) close();
    else if (open && cloudOffline) {
      close();
      showToast(OFFLINE_HINT);
    }
  });

  export async function show() {
    if (cloudOffline || syncStore.localOwnerChanging || !quizStore.bank || quizStore.mode === 'mock') return;
    panelOwner = syncStore.localOwnerId;
    const revision = ++panelRevision;
    summaries = [];
    names = {};
    open = true;
    dialogEl?.showModal();
    await refresh();
    if (current(revision)) for (const s of summaries) names[s.slot] = s.name;
  }
  function close() {
    panelRevision++;
    dialogEl?.close();
    open = false;
    busy = false;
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
    const revision = panelRevision;
    if (busy || !current(revision)) return;
    const existing = summaryOf(slot);
    if (existing && !snapshot && !confirm(`覆盖节点 ${slot}「${existing.name}」？`)) return;
    busy = true; error = '';
    try {
      const name = (names[slot]?.trim() || existing?.name || `节点 ${slot}`).slice(0, 64);
      const subject = snapshot ? '' : await subjectName();
      if (!current(revision)) return;
      const snap = snapshot ?? quizStore.captureCheckpoint(name, subject);
      snap.name = name;
      if (syncStore.user) {
        const summary = await putRemoteSlot(syncStore.user.id, slot, existing?.savedAt ?? 0, snap);
        if (!current(revision)) return;
        summaries = [...summaries.filter((s) => s.slot !== slot), summary].sort((a, b) => a.slot - b.slot);
        // 云端已是最新，本机副本同步更新，避免下次误报待同步。
        local = { ...local, [slot]: snap }; writeLocalSlots(panelOwner, local);
        pendingSync = pendingSync.filter((s) => s !== slot);
      } else {
        local = { ...local, [slot]: snap }; writeLocalSlots(panelOwner, local);
        summaries = localSummaries(local);
      }
      names[slot] = name;
      showToast(`已保存到节点 ${slot}`);
    } catch (e) { if (current(revision)) { error = e instanceof Error ? e.message : '保存失败'; await refresh(); } }
    finally { if (current(revision)) busy = false; }
  }
  async function restore(slot: CheckpointSlot) {
    const revision = panelRevision;
    const existing = summaryOf(slot);
    if (!existing || busy || !current(revision)) return;
    if (!confirm(`恢复节点 ${slot}「${existing.name}」？当前进度将被覆盖，节点本身不会改变。`)) return;
    busy = true; error = '';
    try {
      const snap = syncStore.user && !error ? await fetchRemoteSlot(syncStore.user.id, slot).catch(() => local[slot]) : local[slot];
      if (!current(revision)) return;
      if (!snap) throw new Error('节点不存在，请刷新后重试。');
      const bank = quizStore.bank?.id === snap.bankId ? quizStore.bank : await loadExamBankById(snap.bankId);
      if (!current(revision)) return;
      const missing = quizStore.restoreCheckpoint(bank, snap);
      onModeSync?.(quizStore.mode);
      showToast(missing ? `已恢复，${missing} 题已被题库移除` : '已完整恢复到保存时的状态');
      close();
    } catch (e) { if (current(revision)) error = e instanceof Error ? e.message : '恢复失败，当前进度未改变。'; }
    finally { if (current(revision)) busy = false; }
  }
  async function remove(slot: CheckpointSlot) {
    const revision = panelRevision;
    const existing = summaryOf(slot);
    if (!existing || busy || !confirm(`删除节点 ${slot}「${existing.name}」？`)) return;
    if (!current(revision)) return;
    busy = true; error = '';
    try {
      if (syncStore.user) await deleteRemoteSlot(syncStore.user.id, slot, existing.savedAt);
      if (!current(revision)) return;
      local = { ...local }; delete local[slot]; writeLocalSlots(panelOwner, local);
      summaries = summaries.filter((s) => s.slot !== slot);
      pendingSync = pendingSync.filter((s) => s !== slot);
      showToast(`已删除节点 ${slot}`);
    } catch (e) { if (current(revision)) { error = e instanceof Error ? e.message : '删除失败'; await refresh(); } }
    finally { if (current(revision)) busy = false; }
  }
  async function importLast(slot: CheckpointSlot) {
    const revision = panelRevision;
    if (busy || !current(revision)) return;
    busy = true; error = '';
    try {
      const last = quizStore.getLastSession();
      if (!last) throw new Error('没有可导入的「继续上次」会话。');
      const bank = quizStore.bank?.id === last.bankId ? quizStore.bank : await loadExamBankById(last.bankId);
      const name = (names[slot]?.trim() || '继续上次导入').slice(0, 64);
      const subject = await subjectName();
      if (!current(revision)) return;
      const snap = quizStore.importLastSession(bank, name, subject, last);
      busy = false;
      await save(slot, snap);
    } catch (e) { if (current(revision)) { error = e instanceof Error ? e.message : '导入失败'; busy = false; } }
  }
  async function syncLocal(slot: CheckpointSlot) {
    const snap = local[slot];
    if (!snap || !syncStore.user) return;
    if (!confirm(`把本机节点 ${slot}（${fmt(snap.savedAt)}）同步到云端？云端同槽将被覆盖。`)) return;
    names[slot] = snap.name;
    await save(slot, snap);
  }
</script>

<button type="button" class="btn btn-sm quiz-tool-btn quiz-tool-iconable quiz-checkpoint-btn" aria-label="节点保存与复原"
  {...networkButton(!cloudOffline, '节点', !quizStore.bank || quizStore.mode === 'mock')} onclick={show}>
  <svg class="quiz-topbar-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="6" cy="6" r="2.4" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="18" cy="12" r="2.4" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="6" cy="18" r="2.4" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M8 7.2 15.8 11M8 16.8 15.8 13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>
  <span class="quiz-tool-label">节点</span>
</button>

<dialog bind:this={dialogEl} class="checkpoint-dialog" aria-label="节点保存与复原" onclose={() => open = false}>
  {#if open}
    <div class="checkpoint-head">
      <h2>节点保存与复原</h2>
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
  .checkpoint-dialog { width: min(560px, calc(100vw - 32px)); border: 1px solid var(--border, #ddd); border-radius: 20px; padding: 20px; }
  .checkpoint-dialog::backdrop { background: rgb(0 0 0 / 0.35); }
  .checkpoint-head, .checkpoint-row { display: flex; align-items: center; gap: 8px; }
  .checkpoint-head { justify-content: space-between; }
  .checkpoint-head h2 { font-size: 18px; margin: 0; }
  .checkpoint-note, .checkpoint-meta { color: var(--muted, #666); font-size: 13px; line-height: 1.6; }
  .checkpoint-error { color: var(--danger, #c0392b); font-size: 13px; }
  .checkpoint-slot { padding: 14px 0; border-top: 1px solid var(--border, #e5e5e5); }
  .checkpoint-row input { flex: 1; min-width: 0; padding: 7px 10px; border: 1px solid var(--border, #ddd); border-radius: 10px; background: transparent; color: inherit; }
</style>
