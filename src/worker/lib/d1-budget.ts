import { logWorkerError } from './error-log';
import type { WorkerBindings } from '../types';

/**
 * D1 每日读取与写入额度分级降级 + 90% 用完预案与 10% 管理员预留引擎。
 *
 * 背景：Cloudflare D1 免费版每日限额 500 万行读取 + 10 万行写入（UTC 00:00 重置）。
 *
 * 与外部定时任务及后台 `PUT /api/admin/budget` 配合方式：
 * - KV namespace：`exam-hub-ops`（Worker 绑定名 `OPS_KV`）
 * - KV key：`d1_budget_level`
 * - KV value JSON 格式（兼容旧版 `{level, rowsRead, date}` 与新版读写双指标）：
 *   `{"level"?: 0|1|2|3, "rowsRead"?: number, "rowsWritten"?: number, "readLimit"?: number, "writeLimit"?: number, "date": "YYYY-MM-DD"(UTC), "updatedAt"?: number(ms)}`
 * - 按 `max(readRatio, writeRatio)` 计算保护等级：
 *   - level 0：正常（< 50%）
 *   - level 1：偏高（>= 50% 且 < 70%），拉长各模块内存缓存 TTL（5x）
 *   - level 2：紧张（>= 70% 且 < 90%），拉长缓存 TTL（15x），公开目录提前切静态降级并暂停定时备份
 *   - level 3：用完预案（>= 90%，即读取 >= 450 万行或写入 >= 9 万行）：
 *     立刻切断非管理员的一切 D1 读写（静态降级 / 503 离线预案），剩余 10% 额度专供已认证管理员使用。
 * - 当未绑定 `OPS_KV`、KV 无值/JSON 解析失败、或 `date` 不是当天 UTC 日期时，一律回退 level 0
 *   （额度每日 00:00 UTC 重置，昨日等级不延续；D1 真报错时仍由既有熔断降级逻辑兜底）。
 */

export type D1BudgetLevel = 0 | 1 | 2 | 3;

export const D1_DAILY_READ_LIMIT = 5_000_000;
export const D1_DAILY_WRITE_LIMIT = 100_000;
export const D1_EXHAUSTED_THRESHOLD_RATIO = 0.9;
export const D1_BUDGET_KV_KEY = 'd1_budget_level';

export interface D1BudgetState {
  level: D1BudgetLevel;
  rowsRead: number;
  rowsWritten: number;
  readLimit: number;
  writeLimit: number;
  readRatio: number;
  writeRatio: number;
  exhausted: boolean;
  adminReserved: boolean;
  exhaustedThreshold: number;
  date: string;
  updatedAt?: number;
}

export interface D1BudgetPatch {
  level?: D1BudgetLevel | null;
  rowsRead?: number;
  rowsWritten?: number;
  readLimit?: number;
  writeLimit?: number;
}

const KV_CACHE_TTL_MS = 60_000;
const MAX_BUDGET_CACHE_TTL_MS = 30 * 60_000; // 30min

const TTL_MULTIPLIERS: Record<D1BudgetLevel, number> = {
  0: 1,
  1: 5,
  2: 15,
  3: 30,
};

interface CachedBudgetEntry {
  fetchedAt: number;
  state: D1BudgetState;
}

let cachedEntry: CachedBudgetEntry | null = null;
let latestKnownLevel: D1BudgetLevel = 0;
let latestKnownDate = '';

function todayUtcDate(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function isValidBudgetLevel(value: unknown): value is D1BudgetLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export function computeLevelFromRatios(readRatio: number, writeRatio: number): D1BudgetLevel {
  const peak = Math.max(
    Number.isFinite(readRatio) && readRatio > 0 ? readRatio : 0,
    Number.isFinite(writeRatio) && writeRatio > 0 ? writeRatio : 0
  );
  if (peak >= D1_EXHAUSTED_THRESHOLD_RATIO) return 3;
  if (peak >= 0.7) return 2;
  if (peak >= 0.5) return 1;
  return 0;
}

export function isD1BudgetExhausted(
  state: Pick<D1BudgetState, 'level' | 'exhausted' | 'readRatio' | 'writeRatio'>
): boolean {
  return (
    state.exhausted === true ||
    state.level >= 3 ||
    state.readRatio >= D1_EXHAUSTED_THRESHOLD_RATIO ||
    state.writeRatio >= D1_EXHAUSTED_THRESHOLD_RATIO
  );
}

function buildBudgetState(params: {
  explicitLevel?: D1BudgetLevel;
  rowsRead: number;
  rowsWritten: number;
  readLimit: number;
  writeLimit: number;
  date: string;
  updatedAt?: number;
}): D1BudgetState {
  const readLimit = positiveInt(params.readLimit, D1_DAILY_READ_LIMIT);
  const writeLimit = positiveInt(params.writeLimit, D1_DAILY_WRITE_LIMIT);
  const rowsRead = nonNegativeInt(params.rowsRead, 0);
  const rowsWritten = nonNegativeInt(params.rowsWritten, 0);
  const readRatio = rowsRead / readLimit;
  const writeRatio = rowsWritten / writeLimit;
  const ratioLevel = computeLevelFromRatios(readRatio, writeRatio);
  const level = Math.max(params.explicitLevel ?? 0, ratioLevel) as D1BudgetLevel;
  const exhausted =
    level >= 3 ||
    readRatio >= D1_EXHAUSTED_THRESHOLD_RATIO ||
    writeRatio >= D1_EXHAUSTED_THRESHOLD_RATIO;

  return {
    level,
    rowsRead,
    rowsWritten,
    readLimit,
    writeLimit,
    readRatio,
    writeRatio,
    exhausted,
    adminReserved: exhausted,
    exhaustedThreshold: D1_EXHAUSTED_THRESHOLD_RATIO,
    date: params.date,
    ...(typeof params.updatedAt === 'number' && Number.isFinite(params.updatedAt) && params.updatedAt > 0
      ? { updatedAt: Math.floor(params.updatedAt) }
      : {}),
  };
}

function defaultBudgetState(date: string): D1BudgetState {
  return buildBudgetState({
    rowsRead: 0,
    rowsWritten: 0,
    readLimit: D1_DAILY_READ_LIMIT,
    writeLimit: D1_DAILY_WRITE_LIMIT,
    date,
  });
}

function parseBudgetPayload(raw: string | null, today: string): D1BudgetState {
  if (!raw) return defaultBudgetState(today);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return defaultBudgetState(today);
    }
    const obj = parsed as Record<string, unknown>;
    // 仅当日 UTC 有效；跨 UTC 零点后昨日等级不延续
    if (typeof obj.date !== 'string' || obj.date !== today) {
      return defaultBudgetState(today);
    }

    const hasValidLevel = isValidBudgetLevel(obj.level);
    const hasRowsRead = typeof obj.rowsRead === 'number' && Number.isFinite(obj.rowsRead) && obj.rowsRead >= 0;
    const hasRowsWritten =
      typeof obj.rowsWritten === 'number' && Number.isFinite(obj.rowsWritten) && obj.rowsWritten >= 0;

    // 既无合法 level 也无合法读写计数时视为损坏载荷，安全回退 level 0
    if (obj.level !== undefined && !hasValidLevel && !hasRowsRead && !hasRowsWritten) {
      return defaultBudgetState(today);
    }

    return buildBudgetState({
      explicitLevel: isValidBudgetLevel(obj.level) ? obj.level : undefined,
      rowsRead: nonNegativeInt(obj.rowsRead, 0),
      rowsWritten: nonNegativeInt(obj.rowsWritten, 0),
      readLimit: positiveInt(obj.readLimit, D1_DAILY_READ_LIMIT),
      writeLimit: positiveInt(obj.writeLimit, D1_DAILY_WRITE_LIMIT),
      date: today,
      updatedAt:
        typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
          ? Math.floor(obj.updatedAt)
          : undefined,
    });
  } catch {
    return defaultBudgetState(today);
  }
}

/**
 * 读取当前 D1 额度等级状态（模块级缓存 60s，避免每个请求都读 KV）。
 * 同时更新同步缓存变量，供各模块调用 `getCachedD1BudgetLevel()` / `budgetCacheTtlMs()` 使用。
 */
export async function getD1BudgetState(
  env: WorkerBindings,
  options?: { fresh?: boolean; nowMs?: number }
): Promise<D1BudgetState> {
  const now = options?.nowMs ?? Date.now();
  const today = todayUtcDate(now);

  if (
    !options?.fresh &&
    cachedEntry &&
    cachedEntry.state.date === today &&
    now - cachedEntry.fetchedAt < KV_CACHE_TTL_MS
  ) {
    return { ...cachedEntry.state };
  }

  let state = defaultBudgetState(today);
  try {
    const raw = (await env.OPS_KV?.get(D1_BUDGET_KV_KEY)) ?? null;
    state = parseBudgetPayload(raw, today);
  } catch (err) {
    logWorkerError('d1-budget-read', err);
    state = defaultBudgetState(today);
  }

  cachedEntry = { fetchedAt: now, state };
  latestKnownLevel = state.level;
  latestKnownDate = today;
  return { ...state };
}

/**
 * 写入当日 UTC D1 读写额度状态到 `OPS_KV` 并立即刷新本 isolate 缓存。
 * 供管理员 `PUT /api/admin/budget` 与测试直接调用。
 */
export async function saveD1BudgetState(
  env: WorkerBindings,
  patch: D1BudgetPatch
): Promise<D1BudgetState> {
  if (!env.OPS_KV) {
    throw new Error('OPS_KV is not bound');
  }
  const now = Date.now();
  const today = todayUtcDate(now);
  const current = await getD1BudgetState(env, { fresh: true, nowMs: now });

  const rowsRead = patch.rowsRead !== undefined ? nonNegativeInt(patch.rowsRead, current.rowsRead) : current.rowsRead;
  const rowsWritten =
    patch.rowsWritten !== undefined ? nonNegativeInt(patch.rowsWritten, current.rowsWritten) : current.rowsWritten;
  const readLimit =
    patch.readLimit !== undefined ? positiveInt(patch.readLimit, current.readLimit) : current.readLimit;
  const writeLimit =
    patch.writeLimit !== undefined ? positiveInt(patch.writeLimit, current.writeLimit) : current.writeLimit;
  // 未显式传 level（或传 null）时完全按读写占比重算，避免调低计数后仍被旧 level 卡死
  const explicitLevel =
    patch.level !== undefined && patch.level !== null && isValidBudgetLevel(patch.level)
      ? patch.level
      : undefined;

  const nextState = buildBudgetState({
    explicitLevel,
    rowsRead,
    rowsWritten,
    readLimit,
    writeLimit,
    date: today,
    updatedAt: now,
  });

  const kvPayload = {
    level: nextState.level,
    rowsRead: nextState.rowsRead,
    rowsWritten: nextState.rowsWritten,
    readLimit: nextState.readLimit,
    writeLimit: nextState.writeLimit,
    date: nextState.date,
    updatedAt: now,
  };

  await env.OPS_KV.put(D1_BUDGET_KV_KEY, JSON.stringify(kvPayload));
  cachedEntry = { fetchedAt: now, state: nextState };
  latestKnownLevel = nextState.level;
  latestKnownDate = today;
  return { ...nextState };
}

/** 仅用于测试：清空本 isolate 的 D1 额度缓存。 */
export function resetD1BudgetCacheForTests(): void {
  cachedEntry = null;
  latestKnownLevel = 0;
  latestKnownDate = '';
}

/**
 * 同步返回本 isolate 最近已知的 D1 额度等级（默认 0；跨 UTC 日期自动归 0）。
 */
export function getCachedD1BudgetLevel(nowMs = Date.now()): D1BudgetLevel {
  if (latestKnownLevel === 0) return 0;
  if (latestKnownDate !== todayUtcDate(nowMs)) {
    latestKnownLevel = 0;
    latestKnownDate = '';
    return 0;
  }
  return latestKnownLevel;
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
