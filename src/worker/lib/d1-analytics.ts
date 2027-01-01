import type { WorkerBindings } from '../types';
import { logWorkerError } from './error-log';

/**
 * Cloudflare D1 real-time usage fetcher (GraphQL Analytics API),
 * quota-exceeded error detector, and isolate-level estimated usage tracker.
 */

export interface D1GraphQLUsage {
  date: string;
  rowsRead: number;
  rowsWritten: number;
  readQueries: number;
  writeQueries: number;
  fetchedAt: number;
}

const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const GRAPHQL_TIMEOUT_MS = 4_000;
const D1_QUOTA_ERROR_RE =
  /exceeded.*(read|write).*limit|free tier daily row (read|write) limit|daily.*limit|SQLITE_FULL|D1_ERROR.*quota/i;

export function todayUtcDate(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Detects whether a D1 error indicates daily free-tier read/write limit exhaustion or disk full.
 */
export function isD1QuotaExceededError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const cause =
    err instanceof Error && 'cause' in err && err.cause
      ? err.cause instanceof Error
        ? err.cause.message
        : String(err.cause)
      : '';
  return D1_QUOTA_ERROR_RE.test(`${msg} ${cause}`);
}

export function isGraphQLAnalyticsConfigured(env: WorkerBindings): boolean {
  return Boolean(
    env.CF_ANALYTICS_TOKEN?.trim() &&
      env.CF_ACCOUNT_ID?.trim() &&
      env.CF_D1_DATABASE_ID?.trim()
  );
}

/**
 * Queries Cloudflare GraphQL Analytics API for the given UTC date's exact D1 rowsRead/rowsWritten.
 * Returns `null` when not configured, timed out, or failed so callers can fall back gracefully.
 */
export async function fetchLiveD1UsageFromGraphQL(
  env: WorkerBindings,
  date = todayUtcDate()
): Promise<D1GraphQLUsage | null> {
  if (!isGraphQLAnalyticsConfigured(env)) return null;
  const token = env.CF_ANALYTICS_TOKEN!.trim();
  const accountTag = env.CF_ACCOUNT_ID!.trim();
  const dbId = env.CF_D1_DATABASE_ID!.trim();

  const query = `query D1DailyUsage($accountTag: string!, $dbId: string!, $date: Date!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        d1AnalyticsAdaptiveGroups(
          limit: 1
          filter: { databaseId: $dbId, date_geq: $date, date_leq: $date }
        ) {
          sum { rowsRead rowsWritten readQueries writeQueries }
        }
      }
    }
  }`;

  try {
    const res = await fetch(GRAPHQL_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(GRAPHQL_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: { accountTag, dbId, date },
      }),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      data?: {
        viewer?: {
          accounts?: Array<{
            d1AnalyticsAdaptiveGroups?: Array<{
              sum?: {
                rowsRead?: number;
                rowsWritten?: number;
                readQueries?: number;
                writeQueries?: number;
              };
            }>;
          }>;
        };
      };
      errors?: unknown[] | null;
    };
    if (payload.errors?.length) return null;
    const sum = payload.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups?.[0]?.sum;
    return {
      date,
      rowsRead: Number.isFinite(sum?.rowsRead) ? Math.max(0, Math.floor(sum!.rowsRead!)) : 0,
      rowsWritten: Number.isFinite(sum?.rowsWritten) ? Math.max(0, Math.floor(sum!.rowsWritten!)) : 0,
      readQueries: Number.isFinite(sum?.readQueries) ? Math.max(0, Math.floor(sum!.readQueries!)) : 0,
      writeQueries: Number.isFinite(sum?.writeQueries) ? Math.max(0, Math.floor(sum!.writeQueries!)) : 0,
      fetchedAt: Date.now(),
    };
  } catch (err) {
    logWorkerError('d1-graphql-fetch', err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Isolate-level D1 meta accumulator (flushed periodically to `ops-metrics-v1` DO)
// ---------------------------------------------------------------------------

interface PendingD1Estimate {
  date: string;
  rowsRead: number;
  rowsWritten: number;
  readQueries: number;
  writeQueries: number;
  lastFlushAt: number;
}

const EST_FLUSH_INTERVAL_MS = 60_000;
const EST_FLUSH_WRITE_THRESHOLD = 50;
const EST_FLUSH_READ_THRESHOLD = 5_000;

let pendingEst: PendingD1Estimate = {
  date: todayUtcDate(),
  rowsRead: 0,
  rowsWritten: 0,
  readQueries: 0,
  writeQueries: 0,
  lastFlushAt: Date.now(),
};

export function resetD1EstimateForTest(): void {
  pendingEst = {
    date: todayUtcDate(),
    rowsRead: 0,
    rowsWritten: 0,
    readQueries: 0,
    writeQueries: 0,
    lastFlushAt: Date.now(),
  };
}

function resetPendingIfDateChanged(today: string) {
  if (pendingEst.date !== today) {
    pendingEst = {
      date: today,
      rowsRead: 0,
      rowsWritten: 0,
      readQueries: 0,
      writeQueries: 0,
      lastFlushAt: Date.now(),
    };
  }
}

function getOpsMetricsStub(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('ops-metrics-v1'));
}

export function recordD1MetaSample(
  env: WorkerBindings,
  rowsRead: number,
  rowsWritten: number,
  waitUntil?: (p: Promise<unknown>) => void
): void {
  const r = Number.isFinite(rowsRead) && rowsRead > 0 ? Math.floor(rowsRead) : 0;
  const w = Number.isFinite(rowsWritten) && rowsWritten > 0 ? Math.floor(rowsWritten) : 0;
  if (r === 0 && w === 0) return;

  const now = Date.now();
  const today = todayUtcDate(now);
  resetPendingIfDateChanged(today);
  pendingEst.rowsRead += r;
  pendingEst.rowsWritten += w;
  if (w > 0) pendingEst.writeQueries += 1;
  else pendingEst.readQueries += 1;

  const shouldFlush =
    now - pendingEst.lastFlushAt >= EST_FLUSH_INTERVAL_MS ||
    pendingEst.rowsWritten >= EST_FLUSH_WRITE_THRESHOLD ||
    pendingEst.rowsRead >= EST_FLUSH_READ_THRESHOLD;

  if (shouldFlush) {
    const task = flushEstimatedD1Usage(env);
    if (waitUntil) waitUntil(task);
    else void task;
  }
}

/**
 * Extracts `meta.rows_read` / `meta.rows_written` from a D1 result or batch result array
 * without altering the underlying `env.DB` object identity (preserving `WeakSet<D1Database>` checks).
 */
export function trackD1Result(
  env: WorkerBindings,
  result: unknown,
  waitUntil?: (p: Promise<unknown>) => void
): void {
  if (!result) return;
  let r = 0;
  let w = 0;
  const items = Array.isArray(result) ? result : [result];
  for (const item of items) {
    const meta =
      item && typeof item === 'object' && 'meta' in item
        ? (item as { meta?: { rows_read?: number; rows_written?: number } }).meta
        : undefined;
    if (!meta) continue;
    if (typeof meta.rows_read === 'number' && meta.rows_read > 0) r += meta.rows_read;
    if (typeof meta.rows_written === 'number' && meta.rows_written > 0) w += meta.rows_written;
  }
  if (r > 0 || w > 0) recordD1MetaSample(env, r, w, waitUntil);
}

export async function flushEstimatedD1Usage(env: WorkerBindings): Promise<void> {
  const stub = getOpsMetricsStub(env);
  if (!stub) return;
  const today = todayUtcDate();
  resetPendingIfDateChanged(today);
  if (
    pendingEst.rowsRead === 0 &&
    pendingEst.rowsWritten === 0 &&
    pendingEst.readQueries === 0 &&
    pendingEst.writeQueries === 0
  ) {
    return;
  }
  const batch = {
    date: pendingEst.date,
    rowsRead: pendingEst.rowsRead,
    rowsWritten: pendingEst.rowsWritten,
    readQueries: pendingEst.readQueries,
    writeQueries: pendingEst.writeQueries,
  };
  pendingEst.rowsRead = 0;
  pendingEst.rowsWritten = 0;
  pendingEst.readQueries = 0;
  pendingEst.writeQueries = 0;
  pendingEst.lastFlushAt = Date.now();

  try {
    await stub.fetch('https://metrics/metrics/d1-est', {
      method: 'POST',
      body: JSON.stringify(batch),
    });
  } catch {
    // Re-add on transient failure so counts are not dropped (bounded to avoid unbounded growth).
    if (pendingEst.date === batch.date) {
      pendingEst.rowsRead = Math.min(pendingEst.rowsRead + batch.rowsRead, 50_000_000);
      pendingEst.rowsWritten = Math.min(pendingEst.rowsWritten + batch.rowsWritten, 5_000_000);
      pendingEst.readQueries += batch.readQueries;
      pendingEst.writeQueries += batch.writeQueries;
    }
  }
}

export async function readEstimatedD1Usage(
  env: WorkerBindings,
  date = todayUtcDate()
): Promise<D1GraphQLUsage | null> {
  const stub = getOpsMetricsStub(env);
  if (!stub) {
    if (pendingEst.date === date && (pendingEst.rowsRead > 0 || pendingEst.rowsWritten > 0)) {
      return {
        date,
        rowsRead: pendingEst.rowsRead,
        rowsWritten: pendingEst.rowsWritten,
        readQueries: pendingEst.readQueries,
        writeQueries: pendingEst.writeQueries,
        fetchedAt: Date.now(),
      };
    }
    return null;
  }
  try {
    const res = await stub.fetch(`https://metrics/metrics/d1-est?date=${encodeURIComponent(date)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      date: string;
      rowsRead: number;
      rowsWritten: number;
      readQueries: number;
      writeQueries: number;
      updatedAt: number;
    };
    const extra = pendingEst.date === date ? pendingEst : null;
    return {
      date,
      rowsRead: (data.rowsRead || 0) + (extra?.rowsRead ?? 0),
      rowsWritten: (data.rowsWritten || 0) + (extra?.rowsWritten ?? 0),
      readQueries: (data.readQueries || 0) + (extra?.readQueries ?? 0),
      writeQueries: (data.writeQueries || 0) + (extra?.writeQueries ?? 0),
      fetchedAt: data.updatedAt || Date.now(),
    };
  } catch {
    return null;
  }
}
