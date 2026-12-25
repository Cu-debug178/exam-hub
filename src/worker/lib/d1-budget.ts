import type { WorkerBindings } from '../types';

/**
 * D1 每日读取额度分级降级状态读取与缓存策略。
 *
 * 背景：Cloudflare D1 免费版每日限额 500 万行读取（UTC 00:00 重置）。
 *
 * 与外部定时任务配合方式：
 * - KV namespace：`exam-hub-ops`（Worker 绑定名 `OPS_KV`）
 * - KV key：`d1_budget_level`
 * - KV value JSON 格式：
 *   `{"level": 0|1|2|3, "rowsRead": number, "date": "YYYY-MM-DD"(UTC), "updatedAt": number(ms)}`
 * - 外部定时任务定期查询 Cloudflare GraphQL D1 统计，并将当日最新等级写入上述 KV key：
 *   - level 0：正常（< 50%）
 *   - level 1：偏高（>= 50%），拉长各模块内存缓存 TTL（5x）
 *   - level 2：紧张（>= 70%），拉长缓存 TTL（15x），公开目录提前切静态降级模式
 *   - level 3：危急（>= 85%），拉长缓存 TTL（30x，上限 30min），公开目录切静态降级并显示紧急横幅
 * - 当未绑定 `OPS_KV`、KV 无值/JSON 解析失败、或 `date` 不是当天 UTC 日期时，一律回退 level 0
 *   （额度每日 00:00 UTC 重置，昨日等级不延续；D1 真报错时仍由既有熔断降级逻辑兜底）。
 */

export type D1BudgetLevel = 0 | 1 | 2 | 3;

export interface D1BudgetState {
  level: D1BudgetLevel;
  rowsRead: number;
  date: string;
}

export const D1_BUDGET_KV_KEY = 'd1_budget_level';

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

function isValidBudgetLevel(value: unknown): value is D1BudgetLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function defaultBudgetState(date: string): D1BudgetState {
  return { level: 0, rowsRead: 0, date };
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
    if (!isValidBudgetLevel(obj.level)) {
      return defaultBudgetState(today);
    }
    const rowsRead =
      typeof obj.rowsRead === 'number' && Number.isFinite(obj.rowsRead) && obj.rowsRead >= 0
        ? Math.floor(obj.rowsRead)
        : 0;
    return {
      level: obj.level,
      rowsRead,
      date: today,
    };
  } catch {
    return defaultBudgetState(today);
  }
}

/**
 * 读取当前 D1 额度等级状态（模块级缓存 60s，避免每个请求都读 KV）。
 * 同时更新同步缓存变量，供各模块调用 `getCachedD1BudgetLevel()` / `budgetCacheTtlMs()` 使用。
 */
export async function getD1BudgetState(env: WorkerBindings): Promise<D1BudgetState> {
  const now = Date.now();
  const today = todayUtcDate(now);

  if (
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
    console.error('[d1-budget] Failed to read OPS_KV d1_budget_level, falling back to level 0:', err);
    state = defaultBudgetState(today);
  }

  cachedEntry = { fetchedAt: now, state };
  latestKnownLevel = state.level;
  latestKnownDate = today;
  return { ...state };
}

/**
 * 同步返回本 isolate 最近已知的 D1 额度等级（默认 0；跨 UTC 日期自动归 0）。
 */
export function getCachedD1BudgetLevel(): D1BudgetLevel {
  if (latestKnownLevel === 0) return 0;
  if (latestKnownDate !== todayUtcDate()) {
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
