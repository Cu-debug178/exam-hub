<script lang="ts">
  import { untrack } from 'svelte';
  import type { CatalogSubject, ExamBank } from '../../shared/types';
  import { AUTHORITATIVE_MOCK_ID, getCachedExamBank, loadExamBankById } from '../lib/banks';
  import { buildDailyReview, dailyReviewKey, reviewBankAllowed, reviewDay, type ReviewItem } from '../lib/daily-review';
  import { quizStore } from '../stores/quiz.svelte';
  import { makeQuestionStateKey, syncStore } from '../stores/sync.svelte';

  let { subject, onStart }: {
    subject: CatalogSubject;
    onStart: (bankId: string, version: string, items: readonly ReviewItem[]) => void;
  } = $props();

  let day = $state(reviewDay());
  let retry = $state(0);
  let entries = $derived(subject.banks.filter((entry) => reviewBankAllowed(entry, AUTHORITATIVE_MOCK_ID)));
  // 只加载已有错题或复习记录的题库，再补同科目的公开蓝图。目录可见性与版本随请求一同校验。
  let bankIds = $derived.by(() => {
    const candidates = new Set<string>();
    for (const record of Object.values(syncStore.questionStates)) {
      if (record.isMistake && !record.isMastered) candidates.add(record.examId);
    }
    for (const record of quizStore.dailyReviewRecords.values()) {
      if (record.dueDay || record.day === day) candidates.add(record.bankId);
    }
    const matches = entries.filter((entry) => candidates.has(entry.id));
    const blueprint = matches.length && entries.find((entry) => entry.hasExamBlueprint);
    if (blueprint && !candidates.has(blueprint.id)) matches.push(blueprint);
    return JSON.stringify(matches.map((entry) => [entry.id, entry.contentVersion]));
  });
  let loaded = $state.raw<{ key: string; banks: ExamBank[]; failed: number } | null>(null);

  $effect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function scheduleDay() {
      const now = new Date();
      day = reviewDay(now.valueOf());
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      clearTimeout(timer);
      timer = setTimeout(scheduleDay, midnight.valueOf() - now.valueOf() + 20);
    }
    function refresh() {
      scheduleDay();
      quizStore.refreshDailyReview();
    }
    function onStorage(event: StorageEvent) {
      if (event.key === dailyReviewKey(syncStore.localOwnerId) || event.key === null) refresh();
    }
    untrack(refresh);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
    };
  });

  $effect(() => {
    const key = bankIds;
    void retry;
    const targets = JSON.parse(key) as [string, string][];
    if (!targets.length || !syncStore.authReady || syncStore.localOwnerChanging) return;
    let current = true;
    const subjectId = subject.id;
    void Promise.all(targets.map(async ([id, version]) => {
      try {
        if (!getCachedExamBank(id, version)) await loadExamBankById(id);
        const bank = getCachedExamBank(id, version);
        return bank?.subjectId === subjectId ? bank : null;
      } catch {
        return null;
      }
    })).then((results) => {
      if (!current) return;
      const banks = results.filter((bank): bank is ExamBank => Boolean(bank));
      loaded = { key, banks, failed: results.length - banks.length };
    });
    return () => { current = false; };
  });

  let ready = $derived(loaded?.key === bankIds ? loaded : null);
  let blueprintId = $derived(entries.find((entry) => entry.hasExamBlueprint)?.id);
  let blueprint = $derived(ready?.banks.find((bank) => bank.id === blueprintId)?.examBlueprint ?? null);
  let plan = $derived(buildDailyReview(ready?.banks ?? [], (id, qid) =>
    syncStore.questionStates[makeQuestionStateKey(id, qid)], quizStore.dailyReviewRecords, day, blueprint));
</script>

{#if entries.length > 0 && syncStore.authReady && !syncStore.localOwnerChanging}
  <section class="daily-review" aria-labelledby="daily-review-title">
    <h2 id="daily-review-title">每日复习</h2>
    {#if bankIds !== '[]' && !ready}
      <p role="status">正在整理复习建议…</p>
    {:else}
      {#if plan.dueCount || plan.mistakeCount || plan.completedToday}
        <p>待复测 <strong>{plan.dueCount}</strong> 题 · 未掌握错题 <strong>{plan.mistakeCount}</strong> 题 · 今日已复习 <strong>{plan.completedToday}</strong> 题</p>
      {/if}
      {#if plan.groups.size}
        <div class="daily-review-actions">
          {#each [...plan.groups] as [id, items] (id)}
            {@const entry = entries.find((item) => item.id === id)}
            {@const due = items.filter((item) => item.kind === 'due').length}
            {#if entry}
              <button type="button" class="btn btn-sm" onclick={() => onStart(id, entry.contentVersion, items)}>
                {plan.groups.size > 1 ? entry.title + ' · ' : ''}开始复习 {items.length} 题{due ? '（含 ' + due + ' 题复测）' : ''}
              </button>
            {/if}
          {/each}
        </div>
      {:else if !ready?.failed}
        <p>{plan.completedToday ? '今天暂无其他复习建议。' : '本机暂无到期复测或未掌握错题。'}</p>
      {/if}
      {#if ready?.failed}
        <p role="status">有 {ready.failed} 个题库暂不可用。当前建议仅覆盖已加载题库。 <button type="button" class="btn btn-sm" onclick={() => { loaded = null; retry++; }}>重试</button></p>
      {/if}
      {#if plan.weakTopics.length}
        <details>
          <summary>{plan.mistakeCount < 3 ? '错题分布（少量样本）' : '薄弱知识点'}</summary>
          <p>按未掌握错题数排列。同一题可以涉及多个知识点。</p>
          <ul>
            {#each plan.weakTopics.slice(0, 5) as [topic, count] (topic)}
              <li>{topic} <strong>{count}</strong> 题</li>
            {/each}
          </ul>
        </details>
      {/if}
      {#if blueprint && plan.sections.some((row) => row.mistakes)}
        <details>
          <summary>模拟卷蓝图参考</summary>
          <p>来自《{blueprint.title}》，仅供模拟组卷参考。分值不代表真实考试权重或命中概率。</p>
          <ul>
            {#each plan.sections.filter((row) => row.mistakes > 0) as { section, mistakes } (section.id)}
              <li>{section.title} · 蓝图 {section.totalScore}/{blueprint.totalScore} 分 · 相关错题 {mistakes} 道</li>
            {/each}
          </ul>
        </details>
      {/if}
    {/if}
    {#if quizStore.dailyReviewStorageError}
      <p role="status">复测记录暂未保存到本机，刷新后可能丢失。</p>
    {:else if plan.groups.size || plan.completedToday || plan.dueCount}
      <p class="daily-review-note">到期复测优先。复测日按本机日期计算，记录仅保存在当前设备和账号下。</p>
    {/if}
  </section>
{/if}

<style>
  .daily-review {
    display: grid;
    gap: .6rem;
    margin-block: 1.25rem;
    padding-block: .85rem;
    border-block: 1px solid var(--border);
    font-size: .875rem;
  }
  h2 { font-size: 1.05rem; font-weight: 650; }
  p, ul { margin: 0; }
  ul { margin-block-start: .35rem; padding-inline-start: 1.4rem; list-style: disc; }
  summary { width: fit-content; cursor: pointer; }
  details[open] summary { margin-block-end: .35rem; }
  .daily-review-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
  .daily-review-actions button { white-space: normal; text-align: start; }
  .daily-review-note { color: var(--text-2); }
</style>
