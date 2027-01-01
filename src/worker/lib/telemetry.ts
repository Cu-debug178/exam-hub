import { eq, gte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type {
  AdminApiRouteMetric,
  AdminBankLoadMetricRow,
  AdminMultiAccountAlert,
  AdminMultiAccountAlertAccount,
  AdminTelemetryResponse,
  BankLoadSource,
  TelemetryBeaconPayload,
} from '../../shared/types';
import { STATIC_BANK_HASHES } from '../../shared/bank-hashes.generated';
import { adminBanks, bankLoadMetrics, users, visitorDevices } from '../db/schema';
import type { WorkerBindings } from '../types';
import { fetchStaticCatalog, isPlainObject } from './bank-store';
import { isLocalOnlyMode } from './d1-budget';
import { readDoMetricsSnapshot, recordBeaconToAeAndDo } from './ops-metrics';
import { formatBeijingDay } from './telemetry-day';

export { formatBeijingDay };

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_BANK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_LOAD_SOURCES = new Set<BankLoadSource>(['memory', 'idb', 'static', 'api']);
const MAX_WAIT_MS = 120_000;
const D1_HISTORY_CACHE_KEY = 'ops:telemetry_d1_history_v1';
const D1_HISTORY_CACHE_TTL_MS = 10 * 60_000;

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp.slice(0, 64);

  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  return '';
}

export function summarizeUserAgent(rawUa: string | null): string {
  const ua = (rawUa ?? '').trim();
  if (!ua) return '未知设备';

  let os = '其他系统';
  if (/Kindle|Silk|Kobo|Onyx|BOOX/i.test(ua)) os = '墨水屏阅读器';
  else if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/HarmonyOS/i.test(ua)) os = 'HarmonyOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = '';
  if (/MicroMessenger/i.test(ua)) browser = '微信内置';
  else if (/QQ\//i.test(ua)) browser = 'QQ内置';
  else if (/EdgA?|EdgiOS/i.test(ua)) browser = 'Edge';
  else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
  else if (/CriOS|Chrome/i.test(ua)) browser = 'Chrome';
  else if (/Safari/i.test(ua)) browser = 'Safari';

  return (browser ? `${os} · ${browser}` : os).slice(0, 64);
}

export function validateTelemetryBeacon(raw: unknown): TelemetryBeaconPayload | null {
  if (!isPlainObject(raw)) return null;

  const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
  if (!UUID_V4_RE.test(clientId)) return null;

  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (type === 'visit' || type === 'auth') {
    return { type, clientId };
  }

  if (type === 'bank_load') {
    const bankId = typeof raw.bankId === 'string' ? raw.bankId.trim() : '';
    if (!SAFE_BANK_ID_RE.test(bankId)) return null;

    const loadSource = typeof raw.loadSource === 'string' ? raw.loadSource.trim() : '';
    if (!VALID_LOAD_SOURCES.has(loadSource as BankLoadSource)) return null;

    const rawWait = Number(raw.waitMs);
    if (!Number.isFinite(rawWait) || rawWait < 0) return null;
    const waitMs = Math.min(MAX_WAIT_MS, Math.round(rawWait));

    return {
      type: 'bank_load',
      clientId,
      bankId,
      loadSource: loadSource as BankLoadSource,
      waitMs,
      preloadHit: Boolean(raw.preloadHit),
    };
  }

  return null;
}

function parseNumberList(rawJson: string | null | undefined): number[] {
  if (!rawJson) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<number>();
    const out: number[] = [];
    for (const item of parsed) {
      const n = Number(item);
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseStringList(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  } catch {
    return [];
  }
}

const UNKNOWN_BANK_ID = '__unknown__';
const knownAdminBankIds = new Set<string>();

async function resolveMetricBankId(env: WorkerBindings, bankId: string): Promise<string> {
  if (Object.hasOwn(STATIC_BANK_HASHES, bankId) || knownAdminBankIds.has(bankId)) return bankId;
  if (!env.DB || isLocalOnlyMode()) return UNKNOWN_BANK_ID;
  try {
    const row = await drizzle(env.DB)
      .select({ bankId: adminBanks.bankId })
      .from(adminBanks)
      .where(eq(adminBanks.bankId, bankId))
      .get();
    if (!row) return UNKNOWN_BANK_ID;
    if (knownAdminBankIds.size >= 256) knownAdminBankIds.clear();
    knownAdminBankIds.add(bankId);
    return bankId;
  } catch {
    return UNKNOWN_BANK_ID;
  }
}

/**
 * Records a validated telemetry beacon with **ZERO D1 writes**:
 * dispatches strictly to Cloudflare Workers Analytics Engine (`TELEMETRY_AE`)
 * and the `ops-metrics-v1` DO aggregator.
 */
export async function recordTelemetryBeacon(
  request: Request,
  env: WorkerBindings,
  payload: TelemetryBeaconPayload,
  authUserId: number | null
): Promise<void> {
  const now = Date.now();
  const day = formatBeijingDay(now);
  if (payload.type === 'bank_load') {
    const bankId = await resolveMetricBankId(env, payload.bankId);
    await recordBeaconToAeAndDo(env, payload, {
      day,
      now,
      ip: '',
      uaSummary: '',
      authUserId: null,
      bankId,
    });
    return;
  }

  const ip = extractClientIp(request);
  const uaSummary = summarizeUserAgent(request.headers.get('user-agent'));
  await recordBeaconToAeAndDo(env, payload, {
    day,
    now,
    ip,
    uaSummary,
    authUserId,
  });
}

interface UnifiedDeviceRow {
  clientId: string;
  lastUserId: number | null;
  userIds: number[];
  lastIp: string;
  ips: string[];
  uaSummary: string;
  lastSeenAt: number;
  visitCount: number;
}

interface UnifiedMetricRow {
  day: string;
  bankId: string;
  loadSource: BankLoadSource;
  loadCount: number;
  totalWaitMs: number;
  maxWaitMs: number;
  preloadHitCount: number;
}

interface CachedD1History {
  cachedAt: number;
  sinceDay: string;
  devices: UnifiedDeviceRow[];
  metrics: UnifiedMetricRow[];
}

async function loadReadOnlyD1History(
  env: WorkerBindings,
  sinceDay: string
): Promise<{ devices: UnifiedDeviceRow[]; metrics: UnifiedMetricRow[] }> {
  if (!env.DB || isLocalOnlyMode()) return { devices: [], metrics: [] };
  const now = Date.now();
  if (env.OPS_KV) {
    try {
      const cached = (await env.OPS_KV.get(D1_HISTORY_CACHE_KEY, 'json')) as CachedD1History | null;
      if (cached && cached.sinceDay === sinceDay && now - cached.cachedAt < D1_HISTORY_CACHE_TTL_MS) {
        return { devices: cached.devices, metrics: cached.metrics };
      }
    } catch {
      // Ignore cache read error.
    }
  }
  const db = drizzle(env.DB);
  const [rawDevices, rawMetrics] = await Promise.all([
    db.select().from(visitorDevices).all().catch(() => []),
    db.select().from(bankLoadMetrics).where(gte(bankLoadMetrics.day, sinceDay)).all().catch(() => []),
  ]);
  const devices: UnifiedDeviceRow[] = rawDevices.map((d) => ({
    clientId: d.clientId,
    lastUserId: d.lastUserId ?? null,
    userIds: parseNumberList(d.userIdsJson),
    lastIp: d.lastIp || '',
    ips: parseStringList(d.ipsJson),
    uaSummary: d.uaSummary || '',
    lastSeenAt: Number(d.lastSeenAt || 0),
    visitCount: Number(d.visitCount || 0),
  }));
  const metrics: UnifiedMetricRow[] = rawMetrics.map((m) => ({
    day: m.day,
    bankId: m.bankId,
    loadSource: VALID_LOAD_SOURCES.has(m.loadSource as BankLoadSource)
      ? (m.loadSource as BankLoadSource)
      : 'api',
    loadCount: Number(m.loadCount || 0),
    totalWaitMs: Number(m.totalWaitMs || 0),
    maxWaitMs: Number(m.maxWaitMs || 0),
    preloadHitCount: Number(m.preloadHitCount || 0),
  }));

  if (env.OPS_KV) {
    const payload: CachedD1History = { cachedAt: now, sinceDay, devices, metrics };
    await env.OPS_KV.put(D1_HISTORY_CACHE_KEY, JSON.stringify(payload)).catch(() => {});
  }
  return { devices, metrics };
}

/**
 * Builds the Admin Telemetry dashboard payload with ZERO D1 writes:
 * merges real-time `ops-metrics-v1` DO aggregates (devices, bank loads, API metrics)
 * with cached read-only historical D1 telemetry rows.
 */
export async function buildAdminTelemetryReport(
  request: Request,
  env: WorkerBindings,
  rawDays = 14
): Promise<AdminTelemetryResponse> {
  const days = Math.min(90, Math.max(1, Math.floor(Number.isFinite(rawDays) ? rawDays : 14)));
  const now = Date.now();
  const sinceDay = formatBeijingDay(now - (days - 1) * 86_400_000);
  const db = env.DB ? drizzle(env.DB) : null;

  const [doSnap, d1Hist, userRows, staticCatalog, overrideRows] = await Promise.all([
    readDoMetricsSnapshot(env, sinceDay),
    loadReadOnlyD1History(env, sinceDay),
    db && !isLocalOnlyMode()
      ? db
          .select({ id: users.id, username: users.username, displayName: users.displayName })
          .from(users)
          .all()
          .catch(() => [])
      : Promise.resolve([]),
    fetchStaticCatalog(request, env),
    db && !isLocalOnlyMode()
      ? db
          .select({ bankId: adminBanks.bankId, title: adminBanks.title })
          .from(adminBanks)
          .all()
          .catch(() => [] as Array<{ bankId: string; title: string }>)
      : Promise.resolve([] as Array<{ bankId: string; title: string }>),
  ]);

  // Merge devices (DO live rows overlay historical D1 rows by clientId).
  const deviceMap = new Map<string, UnifiedDeviceRow>();
  for (const dev of d1Hist.devices) {
    deviceMap.set(dev.clientId, { ...dev, userIds: [...dev.userIds], ips: [...dev.ips] });
  }
  for (const dev of doSnap?.devices ?? []) {
    const existing = deviceMap.get(dev.clientId);
    if (!existing) {
      deviceMap.set(dev.clientId, {
        clientId: dev.clientId,
        lastUserId: dev.lastUserId ?? null,
        userIds: [...(dev.userIds || [])],
        lastIp: dev.lastIp || '',
        ips: [...(dev.ips || [])],
        uaSummary: dev.uaSummary || '',
        lastSeenAt: Number(dev.lastSeenAt || 0),
        visitCount: Number(dev.visitCount || 0),
      });
    } else {
      const uids = new Set([...existing.userIds, ...(dev.userIds || [])]);
      const ips = [...new Set([...(dev.ips || []), ...existing.ips])].slice(0, 10);
      deviceMap.set(dev.clientId, {
        clientId: dev.clientId,
        lastUserId: dev.lastUserId ?? existing.lastUserId,
        userIds: [...uids],
        lastIp: dev.lastIp || existing.lastIp,
        ips,
        uaSummary: dev.uaSummary || existing.uaSummary,
        lastSeenAt: Math.max(existing.lastSeenAt, Number(dev.lastSeenAt || 0)),
        visitCount: existing.visitCount + Number(dev.visitCount || 0),
      });
    }
  }
  const deviceRows = [...deviceMap.values()];

  // Merge bank_load metrics (sum DO live + historical D1 per (day, bankId, loadSource)).
  const metricMap = new Map<string, UnifiedMetricRow>();
  for (const m of [...d1Hist.metrics, ...(doSnap?.bankLoads ?? [])]) {
    if (m.day < sinceDay) continue;
    const src: BankLoadSource = VALID_LOAD_SOURCES.has(m.loadSource as BankLoadSource)
      ? (m.loadSource as BankLoadSource)
      : 'api';
    const key = `${m.day}\u001f${m.bankId}\u001f${src}`;
    const cur = metricMap.get(key);
    if (!cur) {
      metricMap.set(key, {
        day: m.day,
        bankId: m.bankId,
        loadSource: src,
        loadCount: Number(m.loadCount || 0),
        totalWaitMs: Number(m.totalWaitMs || 0),
        maxWaitMs: Number(m.maxWaitMs || 0),
        preloadHitCount: Number(m.preloadHitCount || 0),
      });
    } else {
      cur.loadCount += Number(m.loadCount || 0);
      cur.totalWaitMs += Number(m.totalWaitMs || 0);
      cur.maxWaitMs = Math.max(cur.maxWaitMs, Number(m.maxWaitMs || 0));
      cur.preloadHitCount += Number(m.preloadHitCount || 0);
    }
  }
  const metricRows = [...metricMap.values()];

  const userMap = new Map<number, AdminMultiAccountAlertAccount>();
  for (const u of userRows) {
    userMap.set(u.id, { id: u.id, username: u.username, displayName: u.displayName });
  }

  const bankTitleMap = new Map<string, string>();
  for (const subj of staticCatalog.subjects) {
    for (const b of subj.banks) {
      bankTitleMap.set(b.id, `${subj.shortName} · ${b.title}`);
    }
  }
  for (const ov of overrideRows) {
    if (!bankTitleMap.has(ov.bankId)) {
      bankTitleMap.set(ov.bankId, ov.title);
    }
  }

  let anonymousOnlyDevices = 0;
  let totalVisits = 0;
  const distinctLoggedInUserIds = new Set<number>();
  const ipAccMap = new Map<string, { accountIds: Set<number>; deviceIds: Set<string>; lastSeenAt: number }>();
  const multiAccountAlerts: AdminMultiAccountAlert[] = [];

  for (const dev of deviceRows) {
    totalVisits += Number(dev.visitCount || 0);
    const uidList = [...dev.userIds];
    if (dev.lastUserId && !uidList.includes(dev.lastUserId)) {
      uidList.push(dev.lastUserId);
    }

    if (uidList.length === 0) {
      anonymousOnlyDevices += 1;
      continue;
    }
    for (const uid of uidList) distinctLoggedInUserIds.add(uid);

    if (uidList.length >= 2) {
      const accounts = uidList.map(
        (id) => userMap.get(id) ?? { id, username: `user#${id}`, displayName: `用户 #${id}` }
      );
      multiAccountAlerts.push({
        kind: 'device',
        key: dev.clientId,
        ip: dev.lastIp || '—',
        accounts,
        deviceCount: 1,
        lastSeenAt: Number(dev.lastSeenAt || 0),
        uaSummary: dev.uaSummary || undefined,
      });
    }

    const ipSet = new Set(dev.ips);
    if (dev.lastIp?.trim()) ipSet.add(dev.lastIp.trim());
    for (const ip of ipSet) {
      let bucket = ipAccMap.get(ip);
      if (!bucket) {
        bucket = { accountIds: new Set<number>(), deviceIds: new Set<string>(), lastSeenAt: 0 };
        ipAccMap.set(ip, bucket);
      }
      for (const uid of uidList) bucket.accountIds.add(uid);
      bucket.deviceIds.add(dev.clientId);
      bucket.lastSeenAt = Math.max(bucket.lastSeenAt, Number(dev.lastSeenAt || 0));
    }
  }

  for (const [ip, bucket] of ipAccMap.entries()) {
    if (bucket.accountIds.size < 2) continue;
    const accounts = Array.from(bucket.accountIds)
      .sort((a, b) => a - b)
      .map((id) => userMap.get(id) ?? { id, username: `user#${id}`, displayName: `用户 #${id}` });
    multiAccountAlerts.push({
      kind: 'ip',
      key: ip,
      ip,
      accounts,
      deviceCount: bucket.deviceIds.size,
      lastSeenAt: bucket.lastSeenAt,
    });
  }

  multiAccountAlerts.sort((a, b) => b.accounts.length - a.accounts.length || b.lastSeenAt - a.lastSeenAt);

  const sourceCounts: Record<BankLoadSource, number> = { memory: 0, idb: 0, static: 0, api: 0 };
  const sourcePreloadHits: Record<BankLoadSource, number> = { memory: 0, idb: 0, static: 0, api: 0 };
  let totalLoads = 0;
  let totalWaitMs = 0;
  let networkLoads = 0;
  let networkWaitMs = 0;
  let maxWaitMs = 0;
  let preloadHitCount = 0;

  interface BankAgg {
    bankId: string;
    totalLoads: number;
    totalWaitMs: number;
    maxWaitMs: number;
    preloadHitCount: number;
    sources: Record<BankLoadSource, number>;
    sourceWaitMs: Record<BankLoadSource, number>;
  }
  const bankAggMap = new Map<string, BankAgg>();

  for (const row of metricRows) {
    const src = row.loadSource;
    totalLoads += row.loadCount;
    totalWaitMs += row.totalWaitMs;
    maxWaitMs = Math.max(maxWaitMs, row.maxWaitMs);
    preloadHitCount += row.preloadHitCount;
    sourceCounts[src] += row.loadCount;
    sourcePreloadHits[src] += row.preloadHitCount;
    if (src === 'static' || src === 'api') {
      networkLoads += row.loadCount;
      networkWaitMs += row.totalWaitMs;
    }

    let agg = bankAggMap.get(row.bankId);
    if (!agg) {
      agg = {
        bankId: row.bankId,
        totalLoads: 0,
        totalWaitMs: 0,
        maxWaitMs: 0,
        preloadHitCount: 0,
        sources: { memory: 0, idb: 0, static: 0, api: 0 },
        sourceWaitMs: { memory: 0, idb: 0, static: 0, api: 0 },
      };
      bankAggMap.set(row.bankId, agg);
    }
    agg.totalLoads += row.loadCount;
    agg.totalWaitMs += row.totalWaitMs;
    agg.maxWaitMs = Math.max(agg.maxWaitMs, row.maxWaitMs);
    agg.preloadHitCount += row.preloadHitCount;
    agg.sources[src] += row.loadCount;
    agg.sourceWaitMs[src] += row.totalWaitMs;
  }

  const cacheHitCount = sourceCounts.memory + sourceCounts.idb;
  const cacheOrPreloadWins = cacheHitCount + sourcePreloadHits.static + sourcePreloadHits.api;
  const cachePreloadHitRate =
    totalLoads > 0 ? Math.min(100, Math.round((cacheOrPreloadWins / totalLoads) * 100)) : 0;
  const avgWaitMs = totalLoads > 0 ? Math.round(totalWaitMs / totalLoads) : 0;
  const avgNetworkWaitMs = networkLoads > 0 ? Math.round(networkWaitMs / networkLoads) : 0;
  const staticDirectRatio = networkLoads > 0 ? Math.round((sourceCounts.static / networkLoads) * 100) : 0;

  const bankMetrics: AdminBankLoadMetricRow[] = Array.from(bankAggMap.values())
    .sort((a, b) => b.totalLoads - a.totalLoads || a.bankId.localeCompare(b.bankId))
    .map((agg) => ({
      bankId: agg.bankId,
      bankTitle:
        agg.bankId === UNKNOWN_BANK_ID
          ? '未知题库（伪造/已删 id 归桶）'
          : bankTitleMap.get(agg.bankId) ?? agg.bankId,
      totalLoads: agg.totalLoads,
      avgWaitMs: agg.totalLoads > 0 ? Math.round(agg.totalWaitMs / agg.totalLoads) : 0,
      maxWaitMs: agg.maxWaitMs,
      preloadHitCount: agg.preloadHitCount,
      cacheHitCount: agg.sources.memory + agg.sources.idb,
      sources: agg.sources,
      sourceAvgWaitMs: {
        memory: agg.sources.memory > 0 ? Math.round(agg.sourceWaitMs.memory / agg.sources.memory) : 0,
        idb: agg.sources.idb > 0 ? Math.round(agg.sourceWaitMs.idb / agg.sources.idb) : 0,
        static: agg.sources.static > 0 ? Math.round(agg.sourceWaitMs.static / agg.sources.static) : 0,
        api: agg.sources.api > 0 ? Math.round(agg.sourceWaitMs.api / agg.sources.api) : 0,
      },
    }));

  const apiMetrics: AdminApiRouteMetric[] = doSnap?.apiMetrics ?? [];
  const source: AdminTelemetryResponse['source'] = doSnap
    ? 'do_hybrid'
    : 'd1_legacy';

  return {
    serverTime: now,
    source,
    summary: {
      days,
      uniqueDevices: deviceRows.length,
      anonymousOnlyDevices,
      loggedInUsers: distinctLoggedInUserIds.size,
      totalVisits,
      totalLoads,
      cachePreloadHitRate,
      cacheHitCount,
      preloadHitCount,
      avgWaitMs,
      avgNetworkWaitMs,
      maxWaitMs,
      staticDirectRatio,
      sourceCounts,
    },
    multiAccountAlerts,
    bankMetrics,
    apiMetrics,
  };
}
