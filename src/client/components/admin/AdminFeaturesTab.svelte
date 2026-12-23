<script lang="ts">
  import {
    FEATURE_FLAG_DEFS,
    type AdminFeatureFlagsResponse,
    type FeatureFlagKey,
  } from '../../../shared/types';
  import { fetchAdminFeatureFlags, updateAdminFeatureFlag } from '../../lib/admin-api';
  import { applyFeatureFlags } from '../../lib/features.svelte';
  import { showToast } from '../../lib/modern-ui';
  import AppleSwitch from '../AppleSwitch.svelte';
  import AdminIcon from './AdminIcon.svelte';

  /**
   * 管理员功能开关：注册表在 shared/types.ts FEATURE_FLAG_DEFS，
   * 新功能登记一个 flag 这里自动多一行。开关存 D1，改完即时生效
   * （同学刷新页面拉新配置；服务端接口同步校验，关了就真关）。
   */

  let data = $state<AdminFeatureFlagsResponse | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let savingKeys = $state<Partial<Record<FeatureFlagKey, boolean>>>({});

  async function loadFlags() {
    loading = true;
    error = null;
    try {
      data = await fetchAdminFeatureFlags();
      applyFeatureFlags(data.flags);
    } catch (err) {
      error = err instanceof Error ? err.message : '加载功能开关失败';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void loadFlags();
  });

  async function toggleFlag(key: FeatureFlagKey, label: string, enabled: boolean) {
    if (!data || savingKeys[key]) return;
    const previous = data;
    // 先乐观更新界面，失败回滚，避免开关拨了没反应
    data = { ...data, flags: { ...data.flags, [key]: enabled } };
    savingKeys = { ...savingKeys, [key]: true };
    try {
      const res = await updateAdminFeatureFlag(key, enabled);
      data = { flags: res.flags, updatedAt: res.updatedAt };
      applyFeatureFlags(res.flags);
      showToast(`${label}已${enabled ? '开启' : '关闭'}`);
    } catch (err) {
      data = previous;
      showToast(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      savingKeys = { ...savingKeys, [key]: false };
    }
  }

  function formatUpdatedAt(ts: number | undefined): string {
    if (!ts) return '默认值，未改过';
    return `上次修改 ${new Date(ts).toLocaleString('zh-CN', { hour12: false })}`;
  }
</script>

<section class="adm-page" aria-labelledby="adm-features-title">
  <header class="adm-page-head">
    <h1 id="adm-features-title" class="adm-page-title">功能开关</h1>
    <div class="adm-head-actions">
      <button type="button" class="adm-btn" disabled={loading} onclick={() => void loadFlags()}>
        <AdminIcon name="refresh" size={14} class={loading ? 'adm-spin' : ''} />
        <span>{loading ? '刷新中…' : '刷新'}</span>
      </button>
    </div>
  </header>

  <p class="adm-muted">
    全站总闸：关闭后入口隐藏、服务端接口一并拒绝，同学刷新页面即生效，不用重新部署。
  </p>

  {#if error}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{error}</div>
    </div>
  {/if}

  {#if data}
    <div class="adm-feature-list">
      {#each FEATURE_FLAG_DEFS as def (def.key)}
        <div class="adm-feature-row">
          <div class="adm-feature-meta">
            <span class="adm-feature-label">
              {def.label}
              {#if def.pendingNote}
                <span class="adm-pill">{def.pendingNote}</span>
              {/if}
            </span>
            <span class="adm-feature-desc">{def.description}</span>
            <span class="adm-feature-updated">{formatUpdatedAt(data.updatedAt[def.key])}</span>
          </div>
          <AppleSwitch
            checked={data.flags[def.key]}
            disabled={loading || savingKeys[def.key]}
            ariaLabel={def.label}
            onChange={(enabled) => void toggleFlag(def.key, def.label, enabled)}
          />
        </div>
      {/each}
    </div>
  {:else if loading}
    <p class="adm-empty">加载中…</p>
  {/if}
</section>
