<script lang="ts">
  /**
   * Phase 0 bootstrap shell: verifies Svelte 5 Runes + Tailwind CSS v4 rendering
   * and live connectivity to the Worker `/api/health` endpoint.
   */
  interface HealthPayload {
    ok: boolean;
    service: string;
    version: number;
    db: 'ok' | 'unavailable';
    serverTime: number;
  }

  type CheckState =
    | { status: 'loading' }
    | { status: 'ok'; data: HealthPayload }
    | { status: 'error'; message: string };

  let health = $state<CheckState>({ status: 'loading' });

  async function fetchHealth(signal?: AbortSignal) {
    health = { status: 'loading' };
    try {
      const res = await fetch('/api/health', {
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as HealthPayload;
      health = { status: 'ok', data };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      health = {
        status: 'error',
        message: err instanceof Error ? err.message : 'Request failed',
      };
    }
  }

  $effect(() => {
    const controller = new AbortController();
    void fetchHealth(controller.signal);
    return () => controller.abort();
  });
</script>

<main class="min-h-screen bg-stone-50 text-stone-900">
  <div class="mx-auto max-w-xl px-6 py-16">
    <header class="border-b border-stone-200 pb-6">
      <p class="text-xs font-medium tracking-widest text-stone-500 uppercase">
        Exam Hub v2
      </p>
      <h1 class="mt-2 text-2xl font-semibold tracking-tight text-stone-900">
        Exam Hub
      </h1>
    </header>

    <section class="mt-8" aria-live="polite">
      <div class="flex items-center justify-between">
        <span class="font-mono text-sm text-stone-600">GET /api/health</span>
        <button
          type="button"
          onclick={() => void fetchHealth()}
          class="cursor-pointer rounded border border-stone-300 bg-white px-3 py-1 text-xs font-medium text-stone-700 transition-colors hover:border-stone-400 hover:bg-stone-100"
        >
          刷新
        </button>
      </div>

      <dl class="mt-4 divide-y divide-stone-200 border-y border-stone-200 text-sm">
        <div class="flex items-center justify-between py-3">
          <dt class="text-stone-500">服务状态</dt>
          <dd class="font-medium">
            {#if health.status === 'loading'}
              <span class="text-stone-500">检测中…</span>
            {:else if health.status === 'ok'}
              <span class="text-emerald-700">正常</span>
            {:else}
              <span class="text-red-700">异常（{health.message}）</span>
            {/if}
          </dd>
        </div>

        {#if health.status === 'ok'}
          <div class="flex items-center justify-between py-3">
            <dt class="text-stone-500">D1 数据库</dt>
            <dd class="font-mono text-stone-800">{health.data.db}</dd>
          </div>
          <div class="flex items-center justify-between py-3">
            <dt class="text-stone-500">服务端时间</dt>
            <dd class="font-mono text-stone-800">
              {new Date(health.data.serverTime).toLocaleString('zh-CN')}
            </dd>
          </div>
        {/if}
      </dl>
    </section>
  </div>
</main>
