import type { AdminForceRefreshStatusResponse, ForceRefreshCommand } from '../../shared/types';
import type { WorkerBindings } from '../types';
import { randomHex } from './crypto';
import { logWorkerError } from './error-log';

export const OPS_FORCE_REFRESH_CMD_KEY = 'ops:force_refresh_cmd';
export const OPS_FORCE_REFRESH_HISTORY_KEY = 'ops:force_refresh_history';

const FORCE_REFRESH_TTL_SECONDS = 86_400;
const FORCE_REFRESH_TTL_MS = FORCE_REFRESH_TTL_SECONDS * 1000;
const CMD_CACHE_TTL_MS = 15_000;
const HISTORY_MAX_ITEMS = 10;
const REASON_MAX_LENGTH = 120;
const MIN_INTERVAL_MS = 15_000;
const WINDOW_10M_MS = 10 * 60_000;
const MAX_COMMANDS_PER_10M = 10;

interface CachedCommand {
  fetchedAt: number;
  value: ForceRefreshCommand | null;
}

// Isolate-level 15s cache for public polling (`GET /api/ops/status`), zero D1 queries.
let cmdCache: CachedCommand | null = null;
// Local dev fallback when OPS_KV is unbound.
let memoryCurrent: ForceRefreshCommand | null = null;
let memoryHistory: ForceRefreshCommand[] = [];
// Local isolate mirror of recent issue timestamps (complements KV history for rate limits).
let recentIssuedTimestamps: number[] = [];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseForceRefreshCommand(raw: unknown): ForceRefreshCommand | null {
  if (!isPlainRecord(raw)) return null;
  const commandId = typeof raw.commandId === 'string' ? raw.commandId.trim() : '';
  const issuedAt = typeof raw.issuedAt === 'number' && Number.isFinite(raw.issuedAt) ? Math.floor(raw.issuedAt) : 0;
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? Math.floor(raw.expiresAt) : 0;
  const issuedBy = typeof raw.issuedBy === 'string' ? raw.issuedBy.trim() : '';
  if (!commandId || issuedAt <= 0 || expiresAt <= issuedAt || !issuedBy) return null;
  const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, REASON_MAX_LENGTH) : '';
  return {
    commandId,
    issuedAt,
    expiresAt,
    issuedBy,
    ...(reason ? { reason } : {}),
  };
}

function parseCommandJson(raw: string | null): ForceRefreshCommand | null {
  if (!raw) return null;
  try {
    return parseForceRefreshCommand(JSON.parse(raw));
  } catch {
    return null;
  }
}

function parseHistoryJson(raw: string | null): ForceRefreshCommand[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: ForceRefreshCommand[] = [];
    for (const item of parsed) {
      const valid = parseForceRefreshCommand(item);
      if (valid) items.push(valid);
      if (items.length >= HISTORY_MAX_ITEMS) break;
    }
    return items;
  } catch {
    return [];
  }
}

function activeOrNull(cmd: ForceRefreshCommand | null, now: number): ForceRefreshCommand | null {
  if (!cmd || cmd.expiresAt <= now) return null;
  return { ...cmd };
}

async function readHistoryFromStore(env: WorkerBindings): Promise<ForceRefreshCommand[]> {
  if (!env.OPS_KV) {
    return memoryHistory.map((item) => ({ ...item }));
  }
  try {
    const raw = await env.OPS_KV.get(OPS_FORCE_REFRESH_HISTORY_KEY);
    return parseHistoryJson(raw);
  } catch (err) {
    logWorkerError('worker-error', err, 'ops-refresh-history-read');
    return [];
  }
}

/**
 * Reads the active global force-refresh command (`OPS_KV` key `ops:force_refresh_cmd`),
 * cached for 15s per isolate with zero D1 queries. Returns `null` if absent or expired.
 */
export async function getForceRefreshCommand(
  env: WorkerBindings,
  now = Date.now()
): Promise<ForceRefreshCommand | null> {
  if (!env.OPS_KV) {
    if (memoryCurrent && memoryCurrent.expiresAt <= now) {
      memoryCurrent = null;
    }
    return activeOrNull(memoryCurrent, now);
  }

  if (cmdCache && now >= cmdCache.fetchedAt && now - cmdCache.fetchedAt < CMD_CACHE_TTL_MS) {
    return activeOrNull(cmdCache.value, now);
  }

  try {
    const raw = await env.OPS_KV.get(OPS_FORCE_REFRESH_CMD_KEY);
    const parsed = parseCommandJson(raw);
    cmdCache = { fetchedAt: now, value: parsed };
    return activeOrNull(parsed, now);
  } catch (err) {
    logWorkerError('worker-error', err, 'ops-refresh-read');
    return null;
  }
}

/**
 * Reads current active force-refresh command and recent history (last 10 entries)
 * for the admin panel. Bypasses the 15s cache when `OPS_KV` is bound so admins
 * always inspect fresh state.
 */
export async function getForceRefreshStatus(
  env: WorkerBindings,
  now = Date.now()
): Promise<AdminForceRefreshStatusResponse> {
  if (!env.OPS_KV) {
    if (memoryCurrent && memoryCurrent.expiresAt <= now) {
      memoryCurrent = null;
    }
    return {
      current: activeOrNull(memoryCurrent, now),
      history: memoryHistory.map((item) => ({ ...item })),
    };
  }

  let currentRaw: string | null = null;
  let historyRaw: string | null = null;
  try {
    [currentRaw, historyRaw] = await Promise.all([
      env.OPS_KV.get(OPS_FORCE_REFRESH_CMD_KEY),
      env.OPS_KV.get(OPS_FORCE_REFRESH_HISTORY_KEY),
    ]);
  } catch (err) {
    logWorkerError('worker-error', err, 'ops-refresh-status-read');
  }
  const parsedCurrent = parseCommandJson(currentRaw);
  cmdCache = { fetchedAt: now, value: parsedCurrent };
  return {
    current: activeOrNull(parsedCurrent, now),
    history: parseHistoryJson(historyRaw),
  };
}

export type IssueForceRefreshResult =
  | { ok: true; command: ForceRefreshCommand }
  | { ok: false; status: 400 | 429; error: string; retryAfter?: number };

/**
 * Validates and publishes a global force-refresh command to `OPS_KV` (TTL 24h),
 * prepends to history (max 10), enforces global rate limits (1/15s and 10/10m),
 * and invalidates the isolate cache.
 */
export async function issueForceRefreshCommand(
  env: WorkerBindings,
  issuedBy: string,
  rawReason?: unknown,
  now = Date.now()
): Promise<IssueForceRefreshResult> {
  let reason: string | undefined;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') {
      return { ok: false, status: 400, error: '刷新说明必须是文本' };
    }
    const trimmed = rawReason.trim();
    if (trimmed.length > REASON_MAX_LENGTH) {
      return { ok: false, status: 400, error: `刷新说明最多 ${REASON_MAX_LENGTH} 字` };
    }
    if (trimmed) reason = trimmed;
  }

  const history = await readHistoryFromStore(env);
  // Prune stale local timestamps outside the 10-minute rolling window.
  recentIssuedTimestamps = recentIssuedTimestamps.filter((ts) => ts <= now && now - ts < WINDOW_10M_MS);

  // Merge timestamps from KV history (cross-isolate) and local memory (same-isolate burst guard).
  const combinedTs = Array.from(
    new Set([
      ...recentIssuedTimestamps,
      ...history.map((item) => item.issuedAt).filter((ts) => ts <= now && now - ts < WINDOW_10M_MS),
    ])
  ).sort((a, b) => a - b);

  const latestTs = combinedTs.at(-1);
  if (latestTs !== undefined && now - latestTs < MIN_INTERVAL_MS) {
    const retryAfter = Math.max(1, Math.ceil((MIN_INTERVAL_MS - (now - latestTs)) / 1000));
    return {
      ok: false,
      status: 429,
      error: `全站刷新触发过于频繁，请 ${retryAfter} 秒后再试`,
      retryAfter,
    };
  }

  if (combinedTs.length >= MAX_COMMANDS_PER_10M) {
    const oldestInWindow = combinedTs[combinedTs.length - MAX_COMMANDS_PER_10M];
    const retryAfter = Math.max(1, Math.ceil((oldestInWindow + WINDOW_10M_MS - now) / 1000));
    return {
      ok: false,
      status: 429,
      error: `10 分钟内最多触发 ${MAX_COMMANDS_PER_10M} 次全站刷新，请稍后再试`,
      retryAfter,
    };
  }

  const command: ForceRefreshCommand = {
    commandId: `fr_${now.toString(36)}_${randomHex(4)}`,
    issuedAt: now,
    expiresAt: now + FORCE_REFRESH_TTL_MS,
    issuedBy: issuedBy.trim() || 'admin',
    ...(reason ? { reason } : {}),
  };

  const nextHistory = [command, ...history].slice(0, HISTORY_MAX_ITEMS);
  recentIssuedTimestamps.push(now);

  if (env.OPS_KV) {
    await Promise.all([
      env.OPS_KV.put(OPS_FORCE_REFRESH_CMD_KEY, JSON.stringify(command), {
        expirationTtl: FORCE_REFRESH_TTL_SECONDS,
      }),
      env.OPS_KV.put(OPS_FORCE_REFRESH_HISTORY_KEY, JSON.stringify(nextHistory)),
    ]);
    cmdCache = null;
  } else {
    memoryCurrent = command;
    memoryHistory = nextHistory;
    cmdCache = null;
  }

  return { ok: true, command: { ...command } };
}

/**
 * Cancels the currently active force-refresh command (keeps audit history intact)
 * and invalidates the isolate cache.
 */
export async function clearForceRefreshCommand(env: WorkerBindings): Promise<void> {
  if (env.OPS_KV) {
    await env.OPS_KV.delete(OPS_FORCE_REFRESH_CMD_KEY);
  }
  memoryCurrent = null;
  cmdCache = null;
}
