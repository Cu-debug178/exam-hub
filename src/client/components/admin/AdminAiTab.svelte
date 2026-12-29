<script lang="ts">
  import type { AdminAiOverview, AdminAiUserRow } from '../../../shared/types';
  import {
    fetchAdminAiOverview,
    updateAdminAiDefaults,
    updateAdminAiUserQuota,
  } from '../../lib/admin-api';
  import { showToast } from '../../lib/modern-ui';
  import AdminIcon from './AdminIcon.svelte';

  interface RowDraft {
    ask: string;
    grade: string;
    explain: string;
  }

  let overview = $state<AdminAiOverview | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let keyword = $state('');

  // Global default quota inputs
  let defaultAsk = $state('0');
  let defaultGrade = $state('0');
  let defaultExplain = $state('0');
  let savingDefaults = $state(false);
  let defaultsNotice = $state<string | null>(null);

  // Per-user override inputs keyed by userId; empty string = follow global default (null)
  let rowDrafts = $state<Record<number, RowDraft>>({});
  let savingUserIds = $state<Record<number, boolean>>({});
  let savedUserIds = $state<Record<number, boolean>>({});

  function syncDraftsFromOverview(data: AdminAiOverview) {
    defaultAsk = String(data.defaults.ask);
    defaultGrade = String(data.defaults.grade);
    defaultExplain = String(data.defaults.explain);

    const nextDrafts: Record<number, RowDraft> = {};
    for (const u of data.users) {
      nextDrafts[u.id] = {
        ask: u.overrides.ask === null ? '' : String(u.overrides.ask),
        grade: u.overrides.grade === null ? '' : String(u.overrides.grade),
        explain: u.overrides.explain === null ? '' : String(u.overrides.explain),
      };
    }
    rowDrafts = nextDrafts;
  }

  // 代次守卫：保存后刷新与手动刷新竞态时，慢的旧响应不得覆盖新额度/草稿（hunt22 未修 1）。
  let overviewSeq = 0;
  async function loadOverview() {
    const seq = ++overviewSeq;
    loading = true;
    error = null;
    try {
      const data = await fetchAdminAiOverview();
      if (seq !== overviewSeq) return;
      overview = data;
      syncDraftsFromOverview(data);
    } catch (err) {
      if (seq === overviewSeq) error = err instanceof Error ? err.message : '加载 AI 用量失败';
    } finally {
      if (seq === overviewSeq) loading = false;
    }
  }

  $effect(() => {
    void loadOverview();
  });

  function parseNonNegativeInt(raw: string): number | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.min(100_000, Math.floor(n));
  }

  function isDraftDirty(user: AdminAiUserRow): boolean {
    const draft = rowDrafts[user.id];
    if (!draft) return false;
    const origAsk = user.overrides.ask === null ? '' : String(user.overrides.ask);
    const origGrade = user.overrides.grade === null ? '' : String(user.overrides.grade);
    const origExplain = user.overrides.explain === null ? '' : String(user.overrides.explain);
    return (
      draft.ask.trim() !== origAsk ||
      draft.grade.trim() !== origGrade ||
      draft.explain.trim() !== origExplain
    );
  }

  function updateRowField(userId: number, field: keyof RowDraft, value: string) {
    const cur = rowDrafts[userId] ?? { ask: '', grade: '', explain: '' };
    rowDrafts = {
      ...rowDrafts,
      [userId]: { ...cur, [field]: value },
    };
    if (savedUserIds[userId]) {
      const next = { ...savedUserIds };
      delete next[userId];
      savedUserIds = next;
    }
  }

  async function handleSaveDefaults(e: SubmitEvent) {
    e.preventDefault();
    if (savingDefaults) return;
    const ask = parseNonNegativeInt(defaultAsk);
    const grade = parseNonNegativeInt(defaultGrade);
    const explain = parseNonNegativeInt(defaultExplain);
    if (ask === null || grade === null || explain === null) {
      showToast('默认额度需为 0 或正整数');
      return;
    }

    savingDefaults = true;
    defaultsNotice = null;
    try {
      await updateAdminAiDefaults({ ask, grade, explain });
      showToast('已更新全局默认 AI 额度');
      defaultsNotice = '已保存';
      await loadOverview();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存默认额度失败', 3200);
    } finally {
      savingDefaults = false;
    }
  }

  async function handleSaveUserQuota(user: AdminAiUserRow) {
    if (savingUserIds[user.id]) return;
    const draft = rowDrafts[user.id] ?? { ask: '', grade: '', explain: '' };

    const validateOptional = (raw: string): { ok: true; value: number | null } | { ok: false } => {
      const trimmed = raw.trim();
      if (!trimmed) return { ok: true, value: null };
      const parsed = parseNonNegativeInt(trimmed);
      if (parsed === null) return { ok: false };
      return { ok: true, value: parsed };
    };

    const askRes = validateOptional(draft.ask);
    const gradeRes = validateOptional(draft.grade);
    const explainRes = validateOptional(draft.explain);
    if (!askRes.ok || !gradeRes.ok || !explainRes.ok) {
      showToast('用户覆盖额度需留空或填写非负整数');
      return;
    }

    savingUserIds = { ...savingUserIds, [user.id]: true };
    try {
      await updateAdminAiUserQuota(user.id, {
        ask: askRes.value,
        grade: gradeRes.value,
        explain: explainRes.value,
      });
      showToast(`已保存 ${user.username} 的 AI 额度`);
      await loadOverview();
      savedUserIds = { ...savedUserIds, [user.id]: true };
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存用户额度失败', 3200);
    } finally {
      const next = { ...savingUserIds };
      delete next[user.id];
      savingUserIds = next;
    }
  }

  let summary = $derived.by(() => {
    const users = overview?.users ?? [];
    let askUsed = 0;
    let gradeUsed = 0;
    let explainUsed = 0;
    let customCount = 0;
    for (const u of users) {
      askUsed += u.used.ask;
      gradeUsed += u.used.grade;
      explainUsed += u.used.explain;
      if (u.overrides.ask !== null || u.overrides.grade !== null || u.overrides.explain !== null) {
        customCount += 1;
      }
    }
    return { askUsed, gradeUsed, explainUsed, customCount };
  });

  let filteredUsers = $derived.by(() => {
    const list = overview?.users ?? [];
    const kw = keyword.trim().toLowerCase();
    if (!kw) return list;
    return list.filter(
      (u) =>
        u.username.toLowerCase().includes(kw) ||
        u.displayName.toLowerCase().includes(kw) ||
        String(u.id) === kw
    );
  });
</script>

<section class="adm-page" aria-labelledby="adm-ai-title">
  <header class="adm-page-head">
    <h1 id="adm-ai-title" class="adm-page-title">AI 用量与额度</h1>
    <div class="adm-head-actions">
      <button type="button" class="adm-btn" disabled={loading} onclick={() => void loadOverview()}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />
        <span>{loading ? '刷新中…' : '刷新'}</span>
      </button>
    </div>
  </header>

  <div class="adm-kpi-strip" aria-label="今日 AI 调用汇总">
    <div class="adm-kpi">
      <span class="adm-kpi-label">今日总提问</span>
      <strong class="adm-kpi-val">{summary.askUsed}</strong>
    </div>
    <div class="adm-kpi">
      <span class="adm-kpi-label">今日总改卷</span>
      <strong class="adm-kpi-val">{summary.gradeUsed}</strong>
    </div>
    <div class="adm-kpi">
      <span class="adm-kpi-label">今日总讲解</span>
      <strong class="adm-kpi-val">{summary.explainUsed}</strong>
    </div>
    <div class="adm-kpi">
      <span class="adm-kpi-label">独立额度用户</span>
      <strong class="adm-kpi-val">{summary.customCount}</strong>
    </div>
  </div>

  {#if error}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{error}</div>
    </div>
  {/if}

  <!-- 全局默认额度表单 -->
  <section class="adm-section" aria-labelledby="adm-ai-defaults-title">
    <div class="adm-section-head">
      <h2 id="adm-ai-defaults-title" class="adm-section-title">全局默认每日额度</h2>
      {#if defaultsNotice}
        <span class="adm-pill is-ok">{defaultsNotice}</span>
      {/if}
    </div>

    <form class="adm-ai-defaults-form" onsubmit={(e) => void handleSaveDefaults(e)}>
      <label class="adm-field">
        <span class="adm-field-label">提问上限 / 日</span>
        <input
          type="number"
          class="adm-input adm-num"
          min="0"
          max="100000"
          step="1"
          inputmode="numeric"
          required
          bind:value={defaultAsk}
          oninput={() => (defaultsNotice = null)}
        />
      </label>

      <label class="adm-field">
        <span class="adm-field-label">改卷上限 / 日</span>
        <input
          type="number"
          class="adm-input adm-num"
          min="0"
          max="100000"
          step="1"
          inputmode="numeric"
          required
          bind:value={defaultGrade}
          oninput={() => (defaultsNotice = null)}
        />
      </label>

      <label class="adm-field">
        <span class="adm-field-label">讲解上限 / 日</span>
        <input
          type="number"
          class="adm-input adm-num"
          min="0"
          max="100000"
          step="1"
          inputmode="numeric"
          required
          bind:value={defaultExplain}
          oninput={() => (defaultsNotice = null)}
        />
      </label>

      <div class="adm-ai-defaults-submit">
        <button
          type="submit"
          class="adm-btn adm-btn-primary"
          disabled={savingDefaults || loading || !overview}
        >
          <AdminIcon name="check" size={14} />
          <span>{savingDefaults ? '保存中…' : '保存默认额度'}</span>
        </button>
      </div>
    </form>
  </section>

  <!-- 用户表：今日已用 + 单用户额度覆盖 -->
  <section class="adm-section" aria-labelledby="adm-ai-users-title">
    <div class="adm-section-head">
      <h2 id="adm-ai-users-title" class="adm-section-title">
        用户用量与单用户覆盖（留空 = 跟随默认）
      </h2>
    </div>

    <div class="adm-toolbar">
      <div class="adm-input-wrap adm-toolbar-search">
        <span class="adm-input-lead" aria-hidden="true">
          <AdminIcon name="search" size={15} />
        </span>
        <input
          type="search"
          class="adm-input adm-input-has-lead"
          aria-label="按用户名、显示名或 ID 搜索"
          placeholder="搜索用户名、显示名或 ID…"
          bind:value={keyword}
        />
      </div>
    </div>

    {#if loading && !overview}
      <div class="adm-ai-skel-list" aria-busy="true">
        <div class="adm-skeleton-bar" style="inline-size: 100%; block-size: 38px;"></div>
        <div class="adm-skeleton-bar" style="inline-size: 100%; block-size: 38px;"></div>
        <div class="adm-skeleton-bar" style="inline-size: 100%; block-size: 38px;"></div>
      </div>
    {:else if filteredUsers.length === 0}
      <p class="adm-empty">暂无匹配的用户</p>
    {:else}
      <div class="adm-table-wrap">
        <table class="adm-table adm-ai-table">
          <thead>
            <tr>
              <th>用户名</th>
              <th>显示名</th>
              <th>今日已用（提问 / 改卷 / 讲解）</th>
              <th class="is-num">提问覆盖</th>
              <th class="is-num">改卷覆盖</th>
              <th class="is-num">讲解覆盖</th>
              <th class="is-end">操作</th>
            </tr>
          </thead>
          <tbody>
            {#each filteredUsers as user (user.id)}
              {@const draft = rowDrafts[user.id] ?? { ask: '', grade: '', explain: '' }}
              {@const dirty = isDraftDirty(user)}
              {@const saving = Boolean(savingUserIds[user.id])}
              {@const saved = Boolean(savedUserIds[user.id])}
              <tr>
                <td>
                  <span class="adm-mono">{user.username}</span>
                </td>
                <td>
                  <div class="adm-cell-main">{user.displayName}</div>
                </td>
                <td>
                  <div class="adm-ai-used-cell adm-num">
                    <span class:adm-txt-danger={user.used.ask >= user.limits.ask && user.limits.ask > 0}>
                      {user.used.ask}/{user.limits.ask}
                    </span>
                    <span class="adm-muted"> · </span>
                    <span class:adm-txt-danger={user.used.grade >= user.limits.grade && user.limits.grade > 0}>
                      {user.used.grade}/{user.limits.grade}
                    </span>
                    <span class="adm-muted"> · </span>
                    <span class:adm-txt-danger={user.used.explain >= user.limits.explain && user.limits.explain > 0}>
                      {user.used.explain}/{user.limits.explain}
                    </span>
                  </div>
                </td>
                <td class="is-num">
                  <input
                    type="number"
                    class="adm-input adm-ai-quota-input adm-num"
                    min="0"
                    max="100000"
                    step="1"
                    inputmode="numeric"
                    aria-label={`${user.username} 提问额度覆盖`}
                    placeholder={overview ? String(overview.defaults.ask) : ''}
                    value={draft.ask}
                    oninput={(e) => updateRowField(user.id, 'ask', e.currentTarget.value)}
                  />
                </td>
                <td class="is-num">
                  <input
                    type="number"
                    class="adm-input adm-ai-quota-input adm-num"
                    min="0"
                    max="100000"
                    step="1"
                    inputmode="numeric"
                    aria-label={`${user.username} 改卷额度覆盖`}
                    placeholder={overview ? String(overview.defaults.grade) : ''}
                    value={draft.grade}
                    oninput={(e) => updateRowField(user.id, 'grade', e.currentTarget.value)}
                  />
                </td>
                <td class="is-num">
                  <input
                    type="number"
                    class="adm-input adm-ai-quota-input adm-num"
                    min="0"
                    max="100000"
                    step="1"
                    inputmode="numeric"
                    aria-label={`${user.username} 讲解额度覆盖`}
                    placeholder={overview ? String(overview.defaults.explain) : ''}
                    value={draft.explain}
                    oninput={(e) => updateRowField(user.id, 'explain', e.currentTarget.value)}
                  />
                </td>
                <td class="is-end">
                  <div class="adm-row-actions">
                    {#if saved && !dirty}
                      <span class="adm-pill is-ok">已保存</span>
                    {/if}
                    <button
                      type="button"
                      class="adm-btn adm-btn-xs"
                      class:adm-btn-primary={dirty}
                      disabled={saving}
                      onclick={() => void handleSaveUserQuota(user)}
                    >
                      {saving ? '保存中…' : '保存'}
                    </button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>
</section>
