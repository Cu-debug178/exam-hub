import { fetchWithTimeout } from './fetch-timeout';
import {
  defaultFeatureFlags,
  FEATURE_FLAG_KEYS,
  type FeatureFlags,
} from '../../shared/types';

/**
 * 管理员功能开关（客户端侧）：启动时拉 /api/features，据此隐藏功能入口。
 * 拉取失败保持注册表默认值（PK 默认开），服务端接口另行校验兜底，
 * 所以网络抖动不会误关功能、绕过入口也进不去。
 */

let flags = $state<FeatureFlags>(defaultFeatureFlags());
let loaded = $state(false);
// 开关请求代次：慢的旧响应不能覆盖后发先至的新开关或后台刚保存的值，
// 否则管理员关掉的入口会在本机「复活」（服务端仍拦截，但界面误导）。
let flagsLoadGen = 0;
let flagsCommittedGen = 0;

export const featureStore = {
  get flags(): FeatureFlags {
    return flags;
  },
  get loaded(): boolean {
    return loaded;
  },
};

// 后台修改开关后，导航和返回前台时的入口都需要立即反映已保存的配置。
export function applyFeatureFlags(next: FeatureFlags): void {
  flagsCommittedGen = ++flagsLoadGen;
  flags = { ...next };
  loaded = true;
}

export async function loadFeatureFlags(): Promise<void> {
  const gen = ++flagsLoadGen;
  try {
    const res = await fetchWithTimeout('/api/features', { headers: { Accept: 'application/json' } }, 10_000);
    if (!res.ok) return;
    const data = (await res.json()) as { flags?: Partial<Record<string, unknown>> };
    if (!data.flags) return;
    const next = defaultFeatureFlags();
    for (const key of FEATURE_FLAG_KEYS) {
      if (typeof data.flags[key] === 'boolean') next[key] = data.flags[key] as boolean;
    }
    if (gen < flagsCommittedGen) return;
    flagsCommittedGen = gen;
    flags = { ...next };
    loaded = true;
  } catch {
    // 静默回落默认值，见文件头注释
  }
}
