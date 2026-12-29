<script lang="ts">
  import { onMount } from 'svelte';
  import { FEEDBACK_STATUSES, FEEDBACK_TYPES, type FeedbackItem, type FeedbackPage } from '../../shared/types';
  import { requestJson } from '../lib/request-json';
  import FeedbackBody from './FeedbackBody.svelte';

  let { onSeen }: { onSeen: (timestamp: number) => void } = $props();
  let items = $state<FeedbackItem[]>([]);
  let page = 0;
  let hasMore = $state(true);
  let loading = $state(false);
  let error = $state('');
  const controller = new AbortController();
  const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

  onMount(() => {
    void loadMore();
    return () => controller.abort();
  });

  async function loadMore() {
    if (loading || !hasMore) return;
    loading = true;
    error = '';
    try {
      const data = await requestJson<FeedbackPage>('/api/feedback/mine?page=' + (page + 1), {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      // 按更新时间分页，翻页期间有新回复时同一条可能移动到下一页。
      const merged = new Map(items.map((item) => [item.id, item]));
      for (const item of data.items) merged.set(item.id, item);
      // 与服务端排序口径一致（updatedAt/id 倒序）：翻页期间被回复的旧条目
      // 在 Map 里位置不变，不重排会沉在原位、与「最近更新在前」不一致。
      items = [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
      hasMore = data.hasMore;
      page++;
      const latest = data.items.find((item) => item.updatedAt > item.createdAt);
      if (latest) onSeen(latest.updatedAt);
    } catch (err) {
      if (!controller.signal.aborted) error = err instanceof Error ? err.message : '加载反馈失败';
    } finally {
      loading = false;
    }
  }
</script>

<div class="shrink-0 divide-y divide-(--border) text-sm wrap-anywhere">
  {#each items as item (item.id)}
    <article class="space-y-2 py-4 first:pt-0">
      <header class="flex items-start justify-between gap-3">
        <h4 class="font-semibold">{item.title}</h4>
        <span class="shrink-0 text-xs font-semibold" style="color: var(--primary)">{FEEDBACK_STATUSES[item.status]}</span>
      </header>
      <p class="text-xs" style="color: var(--text-3)">
        #{item.id} · {FEEDBACK_TYPES[item.type]} · {time.format(item.createdAt)} 提交
      </p>
      <FeedbackBody {item} />
      {#if item.reply}
        <h5 class="text-xs font-semibold" style="color: var(--text-2)">管理员回复</h5>
        <p class="whitespace-pre-wrap">{item.reply}</p>
      {/if}
      {#if item.updatedAt > item.createdAt}
        <p class="text-xs" style="color: var(--text-3)">{time.format(item.updatedAt)} 更新</p>
      {/if}
    </article>
  {/each}
</div>
{#if error}
  <p role="alert" class="text-sm" style="color: var(--red)">{error}</p>
{:else if !loading && !items.length}
  <p class="py-6 text-center text-sm" style="color: var(--text-3)">暂无反馈</p>
{/if}
{#if hasMore}
  <button type="button" class="btn btn-sm shrink-0 self-center" disabled={loading} onclick={loadMore}>
    {loading ? '加载中…' : error ? '重试' : '加载更多'}
  </button>
{/if}
