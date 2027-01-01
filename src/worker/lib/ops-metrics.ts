import type {
  AdminApiRouteMetric,
  BankLoadSource,
  TelemetryBeaconPayload,
} from '../../shared/types';
import type { WorkerBindings } from '../types';
import { formatBeijingDay } from './telemetry-day';

/**
 * Zero-D1-write telemetry & API health metrics engine.
 *
 * Writes go to:
 * 1) Cloudflare Workers Analytics Engine (`env.TELEMETRY_AE.writeDataPoint(...)`) when bound —
 *    non-blocking, zero D1 cost, 100k data points/day free.
 * 2) `ops-metrics-v1` singleton on existing `BACKUP_COORDINATOR` Durable Object namespace —
 *    aggregates device multi-account alerts, bank load stats, and API route health in real time
 *    with batched flushes so the admin dashboard works seamlessly even before `CF_ANALYTICS_TOKEN`
 *    is configured, and continues working in 60% saver & 90% local_only modes.
 */

export interface StoredDeviceMetric {
  clientId: string;
  lastUserId: number | null;
  userIds: number[];
  lastIp: string;
  ips: string[];
  uaSummary: string;
  firstSeenAt: number;
  lastSeenAt: number;
  visitCount: number;
}

export interface StoredBankLoadMetric {
  day: string;
  bankId: string;
  loadSource: BankLoadSource;
  loadCount: number;
  totalWaitMs: number;
  maxWaitMs: number;
  preloadHitCount: number;
}

export interface StoredApiMetric {
  day: string;
  route: string;
  requests: number;
  errors4xx: number;
  errors5xx: number;
  totalDurationMs: number;
}

export interface DoMetricsSnapshot {
  devices: StoredDeviceMetric[];
  bankLoads: StoredBankLoadMetric[];
  apiMetrics: AdminApiRouteMetric[];
}

function getOpsMetricsStub(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('ops-metrics-v1'));
}

export function classifyApiRoute(pathname: string): string {
  const rest = pathname.replace(/^\/api\/?/, '');
  const seg = rest.split('/')[0] || 'root';
  if (
    seg === 'sync' ||
    seg === 'auth' ||
    seg === 'catalog' ||
    seg === 'banks' ||
    seg === 'banks-manifest' ||
    seg === 'ai' ||
    seg === 'checkpoints' ||
    seg === 'study-labels' ||
    seg === 'timetable' ||
    seg === 'pk' ||
    seg === 'admin' ||
    seg === 'telemetry' ||
    seg === 'health' ||
    seg === 'ops' ||
    seg === 'features' ||
    seg === 'announcements' ||
    seg === 'feedback' ||
    seg === 'shared-banks' ||
    seg === 'edits'
  ) {
    return seg === 'banks-manifest' ? 'banks' : seg;
  }
  return 'other';
}

// Isolate-level API route batch buffer (flushed every 60s or >= 40 requests).
interface ApiBufferEntry {
  requests: number;
  errors4xx: number;
  errors5xx: number;
  totalDurationMs: number;
}

const API_FLUSH_INTERVAL_MS = 60_000;
const API_FLUSH_REQ_THRESHOLD = 40;
let apiBufferDay = formatBeijingDay(Date.now());
let apiBufferCount = 0;
let apiBufferLastFlushAt = Date.now();
const apiBuffer = new Map<string, ApiBufferEntry>();

export function recordApiMetric(
  env: WorkerBindings,
  routePath: string,
  status: number,
  durationMs: number,
  waitUntil?: (p: Promise<unknown>) => void
): void {
  const route = classifyApiRoute(routePath);
  const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? Math.min(120_000, Math.round(durationMs)) : 0;
  const is4xx = status >= 400 && status < 500 ? 1 : 0;
  const is5xx = status >= 500 ? 1 : 0;
  const now = Date.now();
  const day = formatBeijingDay(now);

  // 1) Fire-and-forget write to Workers Analytics Engine (zero D1/DO cost).
  try {
    env.TELEMETRY_AE?.writeDataPoint({
      indexes: ['api'],
      blobs: [route, String(status), day],
      doubles: [1, is4xx, is5xx, safeDuration],
    });
  } catch {
    // Analytics Engine is strictly best-effort.
  }

  // 2) Buffer for batched flush to `ops-metrics-v1` DO.
  if (apiBufferDay !== day) {
    apiBuffer.clear();
    apiBufferDay = day;
    apiBufferCount = 0;
  }
  let entry = apiBuffer.get(route);
  if (!entry) {
    entry = { requests: 0, errors4xx: 0, errors5xx: 0, totalDurationMs: 0 };
    apiBuffer.set(route, entry);
  }
  entry.requests += 1;
  entry.errors4xx += is4xx;
  entry.errors5xx += is5xx;
  entry.totalDurationMs += safeDuration;
  apiBufferCount += 1;

  if (apiBufferCount >= API_FLUSH_REQ_THRESHOLD || now - apiBufferLastFlushAt >= API_FLUSH_INTERVAL_MS) {
    const task = flushApiMetrics(env);
    if (waitUntil) waitUntil(task);
    else void task;
  }
}

export async function flushApiMetrics(env: WorkerBindings): Promise<void> {
  const stub = getOpsMetricsStub(env);
  if (!stub || apiBuffer.size === 0) return;

  const day = apiBufferDay;
  const items = [...apiBuffer.entries()].map(([route, stats]) => ({
    day,
    route,
    requests: stats.requests,
    errors4xx: stats.errors4xx,
    errors5xx: stats.errors5xx,
    totalDurationMs: stats.totalDurationMs,
  }));
  apiBuffer.clear();
  apiBufferCount = 0;
  apiBufferLastFlushAt = Date.now();

  try {
    await stub.fetch('https://metrics/metrics/api-batch', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
  } catch {
    // Best-effort: skip dropping on isolated transient DO error.
  }
}

export async function recordBeaconToAeAndDo(
  env: WorkerBindings,
  payload: TelemetryBeaconPayload,
  meta: {
    day: string;
    now: number;
    ip: string;
    uaSummary: string;
    authUserId: number | null;
    bankId?: string;
  }
): Promise<void> {
  // 1) Workers Analytics Engine
  try {
    if (payload.type === 'bank_load') {
      env.TELEMETRY_AE?.writeDataPoint({
        indexes: ['bank_load'],
        blobs: [meta.bankId ?? payload.bankId, payload.loadSource, payload.clientId, meta.day],
        doubles: [1, payload.waitMs, payload.preloadHit ? 1 : 0, 0],
      });
    } else {
      env.TELEMETRY_AE?.writeDataPoint({
        indexes: [payload.type],
        blobs: [payload.clientId, meta.ip, meta.uaSummary, meta.day],
        doubles: [1, meta.authUserId ?? 0, 0, 0],
      });
    }
  } catch {
    // Best-effort.
  }

  // 2) `ops-metrics-v1` DO aggregation (zero D1 writes!)
  const stub = getOpsMetricsStub(env);
  if (!stub) return;
  try {
    if (payload.type === 'bank_load') {
      await stub.fetch('https://metrics/metrics/bank-load', {
        method: 'POST',
        body: JSON.stringify({
          day: meta.day,
          bankId: meta.bankId ?? payload.bankId,
          loadSource: payload.loadSource,
          waitMs: payload.waitMs,
          preloadHit: Boolean(payload.preloadHit),
        }),
      });
    } else {
      await stub.fetch('https://metrics/metrics/device', {
        method: 'POST',
        body: JSON.stringify({
          type: payload.type,
          clientId: payload.clientId,
          authUserId: meta.authUserId,
          ip: meta.ip,
          uaSummary: meta.uaSummary,
          now: meta.now,
        }),
      });
    }
  } catch {
    // Strictly non-blocking.
  }
}

export async function readDoMetricsSnapshot(
  env: WorkerBindings,
  sinceDay: string
): Promise<DoMetricsSnapshot | null> {
  const stub = getOpsMetricsStub(env);
  if (!stub) return null;
  try {
    const res = await stub.fetch(`https://metrics/metrics/snapshot?sinceDay=${encodeURIComponent(sinceDay)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as DoMetricsSnapshot;
    // Merge unflushed local isolate API metrics for real-time visibility.
    const apiMap = new Map<string, { requests: number; errors4xx: number; errors5xx: number; totalDurationMs: number }>();
    for (const row of data.apiMetrics || []) {
      apiMap.set(row.route, {
        requests: row.requests,
        errors4xx: row.errors4xx,
        errors5xx: row.errors5xx,
        totalDurationMs: Math.round(row.avgDurationMs * row.requests),
      });
    }
    if (apiBufferDay >= sinceDay) {
      for (const [route, entry] of apiBuffer) {
        const cur = apiMap.get(route) ?? { requests: 0, errors4xx: 0, errors5xx: 0, totalDurationMs: 0 };
        cur.requests += entry.requests;
        cur.errors4xx += entry.errors4xx;
        cur.errors5xx += entry.errors5xx;
        cur.totalDurationMs += entry.totalDurationMs;
        apiMap.set(route, cur);
      }
    }
    const mergedApi: AdminApiRouteMetric[] = [...apiMap.entries()]
      .map(([route, s]) => ({
        route,
        requests: s.requests,
        errors4xx: s.errors4xx,
        errors5xx: s.errors5xx,
        avgDurationMs: s.requests > 0 ? Math.round(s.totalDurationMs / s.requests) : 0,
      }))
      .sort((a, b) => b.requests - a.requests);

    return {
      devices: Array.isArray(data.devices) ? data.devices : [],
      bankLoads: Array.isArray(data.bankLoads) ? data.bankLoads : [],
      apiMetrics: mergedApi,
    };
  } catch {
    return null;
  }
}
