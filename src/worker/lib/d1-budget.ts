import type {
  D1BudgetLevel,
  D1DegradeMode,
  D1DegradePolicyMode,
  D1DegradeState,
  D1UsageSource,
  SyncStorageMode,
} from '../../shared/types';
import type { WorkerBindings } from '../types';
import {
  fetchLiveD1UsageFromGraphQL,
  isGraphQLAnalyticsConfigured,
  readEstimatedD1Usage,
  todayUtcDate,
} from './d1-analytics';
import { logWorkerError } from './error-log';

/**
 * D1 每日读/写额度分级降级状态、GraphQL 水位缓存、手动兜底开关与存储引擎切换。
 *
 * 阈值规则（约束 #5）：
 * - normal (< 60%): 常规同步（客户端默认 30s 防抖）
 * - saver (>= 60%): 停掉非核心 D1 写入（ai_cache / 设备续期 / 会话过期清理 / 自动搬回等），
 *   客户端同步防抖延长至 4 分钟（离页/切后台/手动仍立即推）
 * - local_only (>= 90% 或捕获 D1 写超额报错): 停写 D1，进度仅留本地 IndexedDB 并提示用户，
 *   无状态登录照常使用，次日额度重置后自动补传
 *
 * 约束 #3：题态存储引擎 `ops:sync_storage_mode_v1` 默认 `'bucket'`，
 * 仅允许管理员通过后台手动切换回滚，绝不随额度自动切换。
 */

export type { D1BudgetLevel, D1DegradeMode, D1DegradePolicyMode, D1DegradeState, D1UsageSource, SyncStorageMode };

export const DEFAULT_D1_READ_LIMIT = 5_000_000;
export const DEFAULT_D1_WRITE_LIMIT = 100_000;

export const NORMAL_SYNC_DEBOUNCE_MS = 30_000;
export const SAVER_SYNC_DEBOUNCE_MS = 240_000; // 4 min (within 3-5 min requirement)

export const DEGRADE_SAVER_THRESHOLD = 0.60;
export const DEGRADE_LOCAL_ONLY_THRESHOLD = 0.90;

export const D1_BUDGET_KV_KEY = 'd1_budget_level';
export const DEGRADE_OVERRIDE_KV_KEY = 'ops:degrade_override_v1';
export const QUOTA_TRIP_KV_KEY = 'ops:quota_trip_v1';
export const SYNC_STORAGE_MODE_KV_KEY = 'ops:sync_storage_mode_v1';

const KV_CACHE_TTL_MS = 60_000;
const GRAPHQL_CACHE_TTL_MS = 180_000; // 3 min (within 1-5 min requirement; <= ~200 KV writes/day max)
const MAX_BUDGET_CACHE_TTL_MS = 30 * 60_000; // 30 min

const TTL_MULTIPLIERS: Record<D1BudgetLevel, number> = {
  0: 1,
  1: 5,
  2: 15,
  3: 30,
};

export interface D1BudgetState {
  level: D1BudgetLevel;
  rowsRead: number;
  date: string;
  updatedAt: number | null;
  rowsWritten: number | null;
  readLevel: D1BudgetLevel;
  writeLevel: D1BudgetLevel;
  readLimit: number;
  writeLimit: number;
  readKnown: boolean;
  writeKnown: boolean;
  source: D1UsageSource;
  degrade: D1DegradeState;
  graphqlConfigured: boolean;
}

interface StoredOverride {
  mode: D1DegradePolicyMode;
  updatedAt: number;
  updatedBy: string;
}

interface StoredQuotaTrip {
  date: string;
  trippedAt: number;
  errorSnippet: string;
}

interface StoredStorageMode {
  mode: SyncStorageMode;
  updatedAt: number;
  updatedBy: string;
}

interface CachedBudgetEntry {
  fetchedAt: number;
  kvRef: KVNamespace;
  state: D1BudgetState;
}

interface CachedStorageEntry {
  fetchedAt: number;
  kvRef: KVNamespace;
  mode: SyncStorageMode;
  updatedAt: number | null;
  updatedBy: string;
}

let cachedEntry: CachedBudgetEntry | null = null;
let cachedStorageEntry: CachedStorageEntry | null = null;
let latestKnownLevel: D1BudgetLevel = 0;
let latestKnownDegradeMode: D1DegradeMode = 'normal';
let latestKnownDate = '';
let localTripDate = '';
let localTripAt: number | null = null;
let localTripWrittenDate = '';

function isValidBudgetLevel(value: unknown): value is D1BudgetLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function isValidDegradePolicyMode(value: unknown): value is D1DegradePolicyMode {
  return value === 'auto' || value === 'normal' || value === 'saver' || value === 'local_only';
}

function isValidStorageMode(value: unknown): value is SyncStorageMode {
  return value === 'bucket' || value === 'legacy';
}

function isValidUsageSource(value: unknown): value is D1UsageSource {
  return value === 'graphql' || value === 'kv_external' || value === 'estimated' || value === 'none';
}

function deriveLevelFromRatio(used: number, limit: number): D1BudgetLevel {
  if (limit <= 0 || !Number.isFinite(used) || used <= 0) return 0;
  const ratio = used / limit;
  if (ratio >= DEGRADE_LOCAL_ONLY_THRESHOLD || ratio >= 0.85) return 3;
  if (ratio >= 0.70) return 2;
  if (ratio >= 0.50) return 1;
  return 0;
}

export function debounceMsForDegradeMode(mode: D1DegradeMode): number {
  if (mode === 'local_only') return 0;
  if (mode === 'saver') return SAVER_SYNC_DEBOUNCE_MS;
  return NORMAL_SYNC_DEBOUNCE_MS;
}

function defaultDegradeState(): D1DegradeState {
  return {
    effectiveMode: 'normal',
    manualOverride: 'auto',
    reason: 'normal',
    syncDebounceMs: NORMAL_SYNC_DEBOUNCE_MS,
    quotaErrorTrippedAt: null,
    updatedAt: null,
    updatedBy: '',
  };
}

function defaultBudgetState(date: string, graphqlConfigured = false): D1BudgetState {
  return {
    level: 0,
    rowsRead: 0,
    date,
    updatedAt: null,
    rowsWritten: null,
    readLevel: 0,
    writeLevel: 0,
    readLimit: DEFAULT_D1_READ_LIMIT,
    writeLimit: DEFAULT_D1_WRITE_LIMIT,
    readKnown: false,
    writeKnown: false,
    source: 'none',
    degrade: defaultDegradeState(),
    graphqlConfigured,
  };
}

function parseOverride(raw: string | null): StoredOverride {
  if (!raw) return { mode: 'auto', updatedAt: 0, updatedBy: '' };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && isValidDegradePolicyMode(parsed.mode)) {
      return {
        mode: parsed.mode,
        updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? Math.floor(parsed.updatedAt) : 0,
        updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : '',
      };
    }
  } catch {
    // Ignore malformed override and stay in auto mode.
  }
  return { mode: 'auto', updatedAt: 0, updatedBy: '' };
}

function parseQuotaTrip(raw: string | null, today: string): StoredQuotaTrip | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.date === today &&
      typeof parsed.trippedAt === 'number' &&
      Number.isFinite(parsed.trippedAt)
    ) {
      return {
        date: today,
        trippedAt: Math.floor(parsed.trippedAt),
        errorSnippet: typeof parsed.errorSnippet === 'string' ? parsed.errorSnippet : '',
      };
    }
  } catch {
    // Ignore malformed trip record.
  }
  return null;
}

function parseBudgetPayload(
  raw: string | null,
  today: string,
  graphqlConfigured: boolean
): { state: D1BudgetState; hasFreshTodayRecord: boolean } {
  if (!raw) return { state: defaultBudgetState(today, graphqlConfigured), hasFreshTodayRecord: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { state: defaultBudgetState(today, graphqlConfigured), hasFreshTodayRecord: false };
    }
    const obj = parsed as Record<string, unknown>;
    // 仅当日 UTC 有效；跨 UTC 零点后昨日等级不延续
    if (typeof obj.date !== 'string' || obj.date !== today) {
      return { state: defaultBudgetState(today, graphqlConfigured), hasFreshTodayRecord: false };
    }
    if (!isValidBudgetLevel(obj.level)) {
      return { state: defaultBudgetState(today, graphqlConfigured), hasFreshTodayRecord: false };
    }
    const readLimit =
      typeof obj.readLimit === 'number' && Number.isFinite(obj.readLimit) && obj.readLimit > 0
        ? Math.floor(obj.readLimit)
        : DEFAULT_D1_READ_LIMIT;
    const writeLimit =
      typeof obj.writeLimit === 'number' && Number.isFinite(obj.writeLimit) && obj.writeLimit > 0
        ? Math.floor(obj.writeLimit)
        : DEFAULT_D1_WRITE_LIMIT;

    const readKnown =
      typeof obj.rowsRead === 'number' && Number.isFinite(obj.rowsRead) && obj.rowsRead >= 0;
    const rowsRead = readKnown ? Math.floor(obj.rowsRead as number) : 0;

    const writeKnown =
      typeof obj.rowsWritten === 'number' && Number.isFinite(obj.rowsWritten) && obj.rowsWritten >= 0;
    const rowsWritten = writeKnown ? Math.floor(obj.rowsWritten as number) : null;

    const readLevel: D1BudgetLevel = isValidBudgetLevel(obj.readLevel)
      ? obj.readLevel
      : readKnown
        ? deriveLevelFromRatio(rowsRead, readLimit)
        : obj.level;

    const writeLevel: D1BudgetLevel = isValidBudgetLevel(obj.writeLevel)
      ? obj.writeLevel
      : writeKnown && rowsWritten !== null
        ? deriveLevelFromRatio(rowsWritten, writeLimit)
        : 0;

    const updatedAt =
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
        ? Math.floor(obj.updatedAt)
        : null;

    const source: D1UsageSource = isValidUsageSource(obj.source) ? obj.source : 'kv_external';

    return {
      state: {
        level: obj.level,
        rowsRead,
        date: today,
        updatedAt,
        rowsWritten,
        readLevel,
        writeLevel,
        readLimit,
        writeLimit,
        readKnown,
        writeKnown,
        source,
        degrade: defaultDegradeState(),
        graphqlConfigured,
      },
      hasFreshTodayRecord: true,
    };
  } catch {
    return { state: defaultBudgetState(today, graphqlConfigured), hasFreshTodayRecord: false };
  }
}

function resolveEffectiveState(
  base: D1BudgetState,
  override: StoredOverride,
  trip: StoredQuotaTrip | null
): D1BudgetState {
  const readRatio = base.readKnown && base.readLimit > 0 ? base.rowsRead / base.readLimit : 0;
  const writeRatio =
    base.writeKnown && base.rowsWritten !== null && base.writeLimit > 0
      ? base.rowsWritten / base.writeLimit
      : 0;
  const maxRatio = Math.max(readRatio, writeRatio);

  const trippedAt = trip?.trippedAt ?? null;
  let effectiveMode: D1DegradeMode = 'normal';
  let reason = '正常水位';
  let level: D1BudgetLevel = base.level;

  if (override.mode === 'normal') {
    effectiveMode = 'normal';
    reason = '管理员手动保持正常模式';
    level = 0;
  } else if (override.mode === 'saver') {
    effectiveMode = 'saver';
    reason = '管理员手动开启 60% 省流档';
    level = (Math.max(base.level, 1) as D1BudgetLevel);
  } else if (override.mode === 'local_only') {
    effectiveMode = 'local_only';
    reason = '管理员手动开启 90% 本地保命档';
    level = 3;
  } else {
    // auto mode: quota error trip or >= 90% -> local_only, >= 60% -> saver
    if (trippedAt !== null) {
      effectiveMode = 'local_only';
      reason = '捕获 D1 写入超额报错，自动进入本地保命档';
      level = 3;
    } else if (maxRatio >= DEGRADE_LOCAL_ONLY_THRESHOLD) {
      effectiveMode = 'local_only';
      reason = `当日 D1 用量达 ${(maxRatio * 100).toFixed(1)}%（≥90%），自动进入本地保命档`;
      level = 3;
    } else if (maxRatio >= DEGRADE_SAVER_THRESHOLD) {
      effectiveMode = 'saver';
      reason = `当日 D1 用量达 ${(maxRatio * 100).toFixed(1)}%（≥60%），自动进入省流档`;
      level = Math.max(base.level, maxRatio >= 0.70 ? 2 : 1) as D1BudgetLevel;
    } else if (base.level >= 3) {
      // Backward compatibility when external KV writer puts { level: 3 } without explicit rows
      effectiveMode = 'local_only';
      reason = '外部预算等级 L3，自动进入本地保命档';
      level = 3;
    } else {
      effectiveMode = 'normal';
      reason = base.source === 'none' ? '正常水位（等待遥测）' : '正常水位';
    }
  }

  return {
    ...base,
    level,
    degrade: {
      effectiveMode,
      manualOverride: override.mode,
      reason,
      syncDebounceMs: debounceMsForDegradeMode(effectiveMode),
      quotaErrorTrippedAt: trippedAt,
      updatedAt: override.updatedAt || null,
      updatedBy: override.updatedBy,
    },
  };
}

function updateIsolateCache(state: D1BudgetState, today: string) {
  latestKnownLevel = state.level;
  latestKnownDegradeMode = state.degrade.effectiveMode;
  latestKnownDate = today;
}

export function isBudgetCacheCold(env: WorkerBindings): boolean {
  const kv = env.OPS_KV;
  if (!kv) return false;
  const now = Date.now();
  const today = todayUtcDate(now);
  return (
    !cachedEntry ||
    cachedEntry.kvRef !== kv ||
    cachedEntry.state.date !== today ||
    now - cachedEntry.fetchedAt >= KV_CACHE_TTL_MS
  );
}

/**
 * 读取当前 D1 额度与分级兜底状态。
 * - 默认模块缓存 60s（不每次请求打 KV）。
 * - 若配置了 `CF_ANALYTICS_TOKEN` 且 KV 中 GraphQL 数据已超 3 分钟（或 `refreshGraphQL: true`），
 *   拉取最新官方 GraphQL 统计并回写 KV。
 * - GraphQL 不可用且无当日 KV 外部记录时，回退到 `ops-metrics-v1` DO 本地实时估算。
 */
export async function getD1BudgetState(
  env: WorkerBindings,
  options?: { fresh?: boolean; refreshGraphQL?: boolean }
): Promise<D1BudgetState> {
  const now = Date.now();
  const today = todayUtcDate(now);
  const kv = env.OPS_KV;
  const gqlConfigured = isGraphQLAnalyticsConfigured(env);

  if (
    !options?.fresh &&
    !options?.refreshGraphQL &&
    cachedEntry &&
    kv &&
    cachedEntry.kvRef === kv &&
    cachedEntry.state.date === today &&
    now - cachedEntry.fetchedAt < KV_CACHE_TTL_MS
  ) {
    // Respect immediate in-isolate quota trip even while KV cache is warm.
    if (localTripDate === today && cachedEntry.state.degrade.manualOverride === 'auto' && cachedEntry.state.degrade.effectiveMode !== 'local_only') {
      const tripped = resolveEffectiveState(
        cachedEntry.state,
        { mode: 'auto', updatedAt: cachedEntry.state.degrade.updatedAt ?? 0, updatedBy: cachedEntry.state.degrade.updatedBy },
        { date: today, trippedAt: localTripAt ?? now, errorSnippet: '' }
      );
      updateIsolateCache(tripped, today);
      return tripped;
    }
    return { ...cachedEntry.state, degrade: { ...cachedEntry.state.degrade } };
  }

  let base = defaultBudgetState(today, gqlConfigured);
  let hasFreshTodayRecord = false;
  let override: StoredOverride = { mode: 'auto', updatedAt: 0, updatedBy: '' };
  let trip: StoredQuotaTrip | null =
    localTripDate === today ? { date: today, trippedAt: localTripAt ?? now, errorSnippet: '' } : null;

  if (kv) {
    try {
      const [rawBudget, rawOverride, rawTrip] = await Promise.all([
        kv.get(D1_BUDGET_KV_KEY),
        kv.get(DEGRADE_OVERRIDE_KV_KEY),
        kv.get(QUOTA_TRIP_KV_KEY),
      ]);
      const parsed = parseBudgetPayload(rawBudget ?? null, today, gqlConfigured);
      base = parsed.state;
      hasFreshTodayRecord = parsed.hasFreshTodayRecord;
      override = parseOverride(rawOverride ?? null);
      const kvTrip = parseQuotaTrip(rawTrip ?? null, today);
      if (kvTrip) {
        trip = kvTrip;
        localTripDate = today;
        localTripAt = kvTrip.trippedAt;
      } else if (rawTrip === null && localTripWrittenDate === today) {
        // Another isolate/admin cleared the quota trip key — clear our isolate mirror.
        localTripDate = '';
        localTripAt = null;
        localTripWrittenDate = '';
        trip = null;
      }
    } catch (err) {
      logWorkerError('d1-budget-read', err);
    }
  }

  // Refresh from Cloudflare GraphQL Analytics API if configured & stale (or explicitly requested).
  const kvGraphqlStale =
    !hasFreshTodayRecord ||
    base.source !== 'graphql' ||
    !base.updatedAt ||
    now - base.updatedAt >= GRAPHQL_CACHE_TTL_MS;

  if (gqlConfigured && (options?.refreshGraphQL || kvGraphqlStale)) {
    const live = await fetchLiveD1UsageFromGraphQL(env, today);
    if (live) {
      const readLevel = deriveLevelFromRatio(live.rowsRead, base.readLimit);
      const writeLevel = deriveLevelFromRatio(live.rowsWritten, base.writeLimit);
      const level = Math.max(readLevel, writeLevel) as D1BudgetLevel;
      base = {
        level,
        rowsRead: live.rowsRead,
        rowsWritten: live.rowsWritten,
        date: today,
        updatedAt: live.fetchedAt,
        readLevel,
        writeLevel,
        readLimit: base.readLimit,
        writeLimit: base.writeLimit,
        readKnown: true,
        writeKnown: true,
        source: 'graphql',
        degrade: defaultDegradeState(),
        graphqlConfigured: true,
      };
      hasFreshTodayRecord = true;
      if (kv) {
        await kv
          .put(
            D1_BUDGET_KV_KEY,
            JSON.stringify({
              level,
              rowsRead: live.rowsRead,
              rowsWritten: live.rowsWritten,
              readLevel,
              writeLevel,
              readLimit: base.readLimit,
              writeLimit: base.writeLimit,
              source: 'graphql',
              date: today,
              updatedAt: live.fetchedAt,
            })
          )
          .catch(() => {});
      }
    }
  }

  // Fall back to DO-backed D1 meta estimate when neither GraphQL nor external KV has today's data.
  if (!hasFreshTodayRecord) {
    const est = await readEstimatedD1Usage(env, today);
    if (est && (est.rowsRead > 0 || est.rowsWritten > 0)) {
      const readLevel = deriveLevelFromRatio(est.rowsRead, base.readLimit);
      const writeLevel = deriveLevelFromRatio(est.rowsWritten, base.writeLimit);
      base = {
        ...base,
        level: Math.max(readLevel, writeLevel) as D1BudgetLevel,
        rowsRead: est.rowsRead,
        rowsWritten: est.rowsWritten,
        readLevel,
        writeLevel,
        readKnown: true,
        writeKnown: true,
        updatedAt: est.fetchedAt,
        source: 'estimated',
      };
    }
  }

  const finalState = resolveEffectiveState(base, override, trip);
  if (finalState.degrade.manualOverride === 'normal' && localTripDate === today) {
    localTripDate = '';
    localTripAt = null;
    localTripWrittenDate = '';
  }
  if (kv) {
    cachedEntry = { fetchedAt: now, kvRef: kv, state: finalState };
  }
  updateIsolateCache(finalState, today);
  return { ...finalState, degrade: { ...finalState.degrade } };
}

/**
 * Persists an admin manual override (`auto | normal | saver | local_only`) in OPS_KV.
 * Setting `normal` or `auto` clears any same-day automatic quota-error trip.
 */
export async function setDegradeOverride(
  env: WorkerBindings,
  mode: D1DegradePolicyMode,
  updatedBy: string
): Promise<D1BudgetState> {
  if (!env.OPS_KV) {
    throw new Error('未绑定 OPS_KV，无法保存降级档位');
  }
  const now = Date.now();
  const today = todayUtcDate(now);
  await env.OPS_KV.put(
    DEGRADE_OVERRIDE_KV_KEY,
    JSON.stringify({ mode, updatedAt: now, updatedBy })
  );
  if (mode === 'normal' || mode === 'auto') {
    await env.OPS_KV.delete(QUOTA_TRIP_KV_KEY).catch(() => {});
    if (localTripDate === today) {
      localTripDate = '';
      localTripAt = null;
      localTripWrittenDate = '';
    }
  }
  cachedEntry = null;
  return getD1BudgetState(env, { fresh: true });
}

/**
 * Automatically trips the system into `local_only` for the current UTC day when a real
 * D1 quota-exceeded error is caught. Writes OPS_KV at most once per UTC day per isolate.
 */
export async function tripQuotaLocalOnly(env: WorkerBindings, err: unknown): Promise<void> {
  const now = Date.now();
  const today = todayUtcDate(now);
  localTripDate = today;
  localTripAt = now;
  latestKnownLevel = 3;
  latestKnownDegradeMode = 'local_only';
  latestKnownDate = today;
  cachedEntry = null;

  if (!env.OPS_KV || localTripWrittenDate === today) return;
  localTripWrittenDate = today;
  const snippet = (err instanceof Error ? err.message : String(err ?? '')).slice(0, 200);
  await env.OPS_KV.put(
    QUOTA_TRIP_KV_KEY,
    JSON.stringify({ date: today, trippedAt: now, errorSnippet: snippet })
  ).catch(() => {});
}

// ---------------------------------------------------------------------------
// Manual Sync Storage Engine Switch (bucket | legacy) — NEVER auto-switched!
// ---------------------------------------------------------------------------

export interface SyncStorageModeInfo {
  mode: SyncStorageMode;
  updatedAt: number | null;
  updatedBy: string;
}

export async function getSyncStorageModeInfo(
  env: WorkerBindings,
  options?: { fresh?: boolean }
): Promise<SyncStorageModeInfo> {
  const kv = env.OPS_KV;
  if (!kv) return { mode: 'bucket', updatedAt: null, updatedBy: '' };
  const now = Date.now();
  if (
    !options?.fresh &&
    cachedStorageEntry &&
    cachedStorageEntry.kvRef === kv &&
    now - cachedStorageEntry.fetchedAt < KV_CACHE_TTL_MS
  ) {
    return {
      mode: cachedStorageEntry.mode,
      updatedAt: cachedStorageEntry.updatedAt,
      updatedBy: cachedStorageEntry.updatedBy,
    };
  }
  try {
    const raw = await kv.get(SYNC_STORAGE_MODE_KV_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredStorageMode>;
      if (parsed && isValidStorageMode(parsed.mode)) {
        const info: SyncStorageModeInfo = {
          mode: parsed.mode,
          updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? Math.floor(parsed.updatedAt) : null,
          updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : '',
        };
        cachedStorageEntry = { fetchedAt: now, kvRef: kv, ...info };
        return info;
      }
    }
  } catch (err) {
    logWorkerError('sync-storage-mode-read', err);
  }
  const fallback: SyncStorageModeInfo = { mode: 'bucket', updatedAt: null, updatedBy: '' };
  cachedStorageEntry = { fetchedAt: now, kvRef: kv, ...fallback };
  return fallback;
}

export async function getSyncStorageMode(
  env: WorkerBindings,
  options?: { fresh?: boolean }
): Promise<SyncStorageMode> {
  return (await getSyncStorageModeInfo(env, options)).mode;
}

export async function setSyncStorageMode(
  env: WorkerBindings,
  mode: SyncStorageMode,
  updatedBy: string
): Promise<SyncStorageModeInfo> {
  if (!env.OPS_KV) {
    throw new Error('未绑定 OPS_KV，无法切换存储引擎');
  }
  const now = Date.now();
  const info: SyncStorageModeInfo = { mode, updatedAt: now, updatedBy };
  await env.OPS_KV.put(SYNC_STORAGE_MODE_KV_KEY, JSON.stringify(info));
  cachedStorageEntry = { fetchedAt: now, kvRef: env.OPS_KV, ...info };
  return info;
}

// ---------------------------------------------------------------------------
// Synchronous isolate helpers
// ---------------------------------------------------------------------------

/**
 * 同步返回本 isolate 最近已知的 D1 额度等级（默认 0；跨 UTC 日期自动归 0）。
 */
export function getCachedD1BudgetLevel(): D1BudgetLevel {
  if (latestKnownLevel === 0) return 0;
  if (latestKnownDate !== todayUtcDate()) {
    latestKnownLevel = 0;
    latestKnownDegradeMode = 'normal';
    latestKnownDate = '';
    return 0;
  }
  return latestKnownLevel;
}

export function getCachedDegradeMode(): D1DegradeMode {
  const today = todayUtcDate();
  if (localTripDate === today) return 'local_only';
  if (latestKnownDate !== today) {
    latestKnownLevel = 0;
    latestKnownDegradeMode = 'normal';
    latestKnownDate = '';
    return 'normal';
  }
  return latestKnownDegradeMode;
}

export function isSaverOrWorse(): boolean {
  const mode = getCachedDegradeMode();
  return mode === 'saver' || mode === 'local_only';
}

export function isLocalOnlyMode(): boolean {
  return getCachedDegradeMode() === 'local_only';
}

/**
 * 根据当前 D1 额度等级放大缓存 TTL：
 * - level 0: baseMs (1x)
 * - level 1: baseMs * 5
 * - level 2: baseMs * 15
 * - level 3: baseMs * 30
 * 放大后的 TTL 上限为 30 分钟（MAX_BUDGET_CACHE_TTL_MS）。
 */
export function budgetCacheTtlMs(baseMs: number): number {
  const level = getCachedD1BudgetLevel();
  if (level === 0) return baseMs;
  const scaled = baseMs * TTL_MULTIPLIERS[level];
  return Math.min(scaled, Math.max(baseMs, MAX_BUDGET_CACHE_TTL_MS));
}

/**
 * Resets module-level caches (intended for isolated unit tests only).
 */
export function resetBudgetCachesForTest(): void {
  cachedEntry = null;
  cachedStorageEntry = null;
  latestKnownLevel = 0;
  latestKnownDegradeMode = 'normal';
  latestKnownDate = '';
  localTripDate = '';
  localTripAt = null;
  localTripWrittenDate = '';
}
