import { logWorkerError } from './error-log';
import { drizzle } from 'drizzle-orm/d1';
import {
  defaultFeatureFlags,
  FEATURE_FLAG_KEYS,
  type FeatureFlagKey,
  type FeatureFlags,
} from '../../shared/types';
import { featureFlags } from '../db/schema';
import type { WorkerBindings } from '../types';
import { budgetCacheTtlMs } from './d1-budget';

/**
 * 管理员功能开关。注册表在 shared/types.ts FEATURE_FLAG_DEFS：
 * D1 feature_flags 有记录用记录值，缺行用注册表默认值。
 * 表用运行时 CREATE IF NOT EXISTS 兜底（与 ensureAdminTables 同一做法），
 * 这样新表不用等远程 migration 也能上线；migration 文件同步保留。
 */

const ensuredDbs = new WeakSet<object>();

// 管理员改配置后其它 isolate 最多延迟 60s（按 D1 额度等级动态拉长）生效；本 isolate 写操作主动失效。
let featureFlagsCache: {
  at: number;
  value: { flags: FeatureFlags; updatedAt: Partial<Record<FeatureFlagKey, number>> };
} | null = null;

export async function ensureFeatureFlagsTable(env: WorkerBindings): Promise<void> {
  if (!env.DB || ensuredDbs.has(env.DB)) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS feature_flags (
      key TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`
  ).run();
  ensuredDbs.add(env.DB);
}

export function isFeatureFlagKey(raw: unknown): raw is FeatureFlagKey {
  return typeof raw === 'string' && (FEATURE_FLAG_KEYS as readonly string[]).includes(raw);
}

export async function getFeatureFlags(
  env: WorkerBindings
): Promise<{ flags: FeatureFlags; updatedAt: Partial<Record<FeatureFlagKey, number>> }> {
  const flags = defaultFeatureFlags();
  const updatedAt: Partial<Record<FeatureFlagKey, number>> = {};
  if (!env.DB) return { flags, updatedAt };
  if (featureFlagsCache && Date.now() - featureFlagsCache.at < budgetCacheTtlMs(60_000)) {
    return {
      flags: { ...featureFlagsCache.value.flags },
      updatedAt: { ...featureFlagsCache.value.updatedAt },
    };
  }
  try {
    await ensureFeatureFlagsTable(env);
    const db = drizzle(env.DB);
    const rows = await db.select().from(featureFlags).all();
    for (const row of rows) {
      if (isFeatureFlagKey(row.key)) {
        flags[row.key] = row.enabled === 1;
        updatedAt[row.key] = row.updatedAt;
      }
    }
    featureFlagsCache = {
      at: Date.now(),
      value: { flags: { ...flags }, updatedAt: { ...updatedAt } },
    };
  } catch (err) {
    logWorkerError('feature-flags-read', err);
    // 读库故障不能让管理员已关闭的开关「复活」：PK 建房/大厅只靠 DO+静态题库，
    // D1 故障时照样能跑，若回落默认值（pk_enabled/pk_lobby 默认开）紧急关停就失效。
    // 有过期缓存时用最后一次成功读到的值（管理员关停状态不丢，正常开启也不误杀）；
    // 冷启动无缓存则默认开的开关一律关（fail-closed），默认关的本就是关。
    if (featureFlagsCache) {
      return {
        flags: { ...featureFlagsCache.value.flags },
        updatedAt: { ...featureFlagsCache.value.updatedAt },
      };
    }
    flags.feedback_enabled = false;
    flags.pk_enabled = false;
    flags.pk_lobby = false;
  }
  return { flags, updatedAt };
}

export async function isFeatureEnabled(
  env: WorkerBindings,
  key: FeatureFlagKey
): Promise<boolean> {
  const { flags } = await getFeatureFlags(env);
  return flags[key];
}

export async function setFeatureFlag(
  env: WorkerBindings,
  key: FeatureFlagKey,
  enabled: boolean
): Promise<void> {
  await ensureFeatureFlagsTable(env);
  const db = drizzle(env.DB);
  const values = { key, enabled: enabled ? 1 : 0, updatedAt: Date.now() };
  await db
    .insert(featureFlags)
    .values(values)
    .onConflictDoUpdate({
      target: featureFlags.key,
      set: { enabled: values.enabled, updatedAt: values.updatedAt },
    });
  featureFlagsCache = null;
}
