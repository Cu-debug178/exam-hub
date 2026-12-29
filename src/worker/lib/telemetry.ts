import { eq, gte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type {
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

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_BANK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_LOAD_SOURCES = new Set<BankLoadSource>(['memory', 'idb', 'static', 'api']);
const MAX_IPS_PER_DEVICE = 10;
const MAX_USERS_PER_DEVICE = 50;
const MAX_WAIT_MS = 120_000;
const BEIJING_TZ_OFFSET_MS = 8 * 3_600_000;

const ensuredTelemetryDbs = new WeakSet<object>();

export async function ensureTelemetryTables(env: WorkerBindings): Promise<void> {
  if (!env.DB || ensuredTelemetryDbs.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS visitor_devices (
        client_id TEXT PRIMARY KEY,
        last_user_id INTEGER,
        user_ids_json TEXT NOT NULL DEFAULT '[]',
        last_ip TEXT NOT NULL DEFAULT '',
        ips_json TEXT NOT NULL DEFAULT '[]',
        ua_summary TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        visit_count INTEGER NOT NULL DEFAULT 1
      )`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_visitor_devices_last_seen
        ON visitor_devices (last_seen_at)`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_visitor_devices_last_ip
        ON visitor_devices (last_ip)`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS bank_load_metrics (
        day TEXT NOT NULL,
        bank_id TEXT NOT NULL,
        load_source TEXT NOT NULL,
        load_count INTEGER NOT NULL DEFAULT 0,
        total_wait_ms INTEGER NOT NULL DEFAULT 0,
        max_wait_ms INTEGER NOT NULL DEFAULT 0,
        preload_hit_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, bank_id, load_source)
      )`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_bank_load_metrics_day
        ON bank_load_metrics (day)`
    ),
  ]);
  ensuredTelemetryDbs.add(env.DB);
}

/**
 * Formats a UTC epoch millisecond timestamp into Beijing time (`UTC+8`) `YYYY-MM-DD`.
 */
export function formatBeijingDay(ts: number): string {
  const d = new Date(ts + BEIJING_TZ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Extracts the real visitor IP from Cloudflare's `CF-Connecting-IP` header,
 * falling back to the first `X-Forwarded-For` entry during local proxy testing.
 */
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

/**
 * Compresses raw User-Agent into a compact, readable OS + browser summary (max 64 chars)
 * instead of storing verbose raw UA strings in D1.
 */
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

/**
 * Strictly validates an untrusted telemetry beacon body against the allowed event whitelist.
 */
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

function mergeRecentIps(existing: readonly string[], nextIp: string): string[] {
  const clean = nextIp.trim();
  if (!clean) return existing.slice(0, MAX_IPS_PER_DEVICE);
  return [clean, ...existing.filter((ip) => ip !== clean)].slice(0, MAX_IPS_PER_DEVICE);
}

function mergeUserIds(existing: readonly number[], nextUserId: number | null): number[] {
  if (!nextUserId || !Number.isInteger(nextUserId) || nextUserId <= 0) {
    return existing.slice(0, MAX_USERS_PER_DEVICE);
  }
  if (existing.includes(nextUserId)) return existing.slice(0, MAX_USERS_PER_DEVICE);
  return [...existing, nextUserId].slice(-MAX_USERS_PER_DEVICE);
}

const UNKNOWN_BANK_ID = '__unknown__';
// 已确认存在的覆盖库 id 缓存（只缓存肯定结果，新建题库下一次上报即生效）。
const knownAdminBankIds = new Set<string>();

async function resolveMetricBankId(env: WorkerBindings, bankId: string): Promise<string> {
  if (Object.hasOwn(STATIC_BANK_HASHES, bankId) || knownAdminBankIds.has(bankId)) return bankId;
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
    // admin_banks 未建表等异常时归桶保住样本，不让遥测写入整体失败。
    return UNKNOWN_BANK_ID;
  }
}

/**
 * Records a validated telemetry beacon into D1:
 * - UPSERTs `visitor_devices` (merging `user_ids_json` & keeping last 10 IPs in `ips_json`)
 * - On `bank_load`, atomically aggregates into `bank_load_metrics` by `(day, bank_id, load_source)`
 */
export async function recordTelemetryBeacon(
  request: Request,
  env: WorkerBindings,
  payload: TelemetryBeaconPayload,
  authUserId: number | null
): Promise<void> {
  if (!env.DB) return;
  await ensureTelemetryTables(env);

  const now = Date.now();
  // 性能样本只更新当天的来源桶。访问和登录事件负责设备关联，打开题库无需刷新设备的两个索引。
  if (payload.type === 'bank_load') {
    const day = formatBeijingDay(now);
    const preloadInc = payload.preloadHit ? 1 : 0;
    // bankId 只验了格式：匿名脚本轮换伪造 id 能为每种组合新建一行指标，
    // 存储与后台全表报表随之无界膨胀。真实题库（静态/私有登记表或
    // admin_banks 覆盖库）按原 id 计，其余统一归入未知桶只占一行。
    const bankId = await resolveMetricBankId(env, payload.bankId);
    await env.DB.prepare(
      `INSERT INTO bank_load_metrics
         (day, bank_id, load_source, load_count, total_wait_ms, max_wait_ms, preload_hit_count)
       VALUES (?1, ?2, ?3, 1, ?4, ?4, ?5)
       ON CONFLICT(day, bank_id, load_source) DO UPDATE SET
         load_count = load_count + 1,
         total_wait_ms = total_wait_ms + excluded.total_wait_ms,
         max_wait_ms = MAX(max_wait_ms, excluded.max_wait_ms),
         preload_hit_count = preload_hit_count + excluded.preload_hit_count`
    )
      .bind(day, bankId, payload.loadSource, payload.waitMs, preloadInc)
      .run();
    return;
  }

  const ip = extractClientIp(request);
  const uaSummary = summarizeUserAgent(request.headers.get('user-agent'));
  const db = drizzle(env.DB);

  // 同设备最多保留最近 10 个 IP。
  const existing = await db
    .select()
    .from(visitorDevices)
    .where(eq(visitorDevices.clientId, payload.clientId))
    .get();

  const mergedUserIds = mergeUserIds(parseNumberList(existing?.userIdsJson), authUserId);
  const mergedIps = mergeRecentIps(parseStringList(existing?.ipsJson), ip);
  const nextLastUserId = authUserId ?? existing?.lastUserId ?? null;
  const nextLastIp = ip || existing?.lastIp || '';
  const nextUa = uaSummary || existing?.uaSummary || '';
  const visitInc = payload.type === 'visit' ? 1 : 0;

  if (existing) {
    await db
      .update(visitorDevices)
      .set({
        lastUserId: nextLastUserId,
        userIdsJson: JSON.stringify(mergedUserIds),
        lastIp: nextLastIp,
        ipsJson: JSON.stringify(mergedIps),
        uaSummary: nextUa,
        lastSeenAt: now,
        visitCount: existing.visitCount + visitInc,
      })
      .where(eq(visitorDevices.clientId, payload.clientId));
  } else {
    await db
      .insert(visitorDevices)
      .values({
        clientId: payload.clientId,
        lastUserId: nextLastUserId,
        userIdsJson: JSON.stringify(mergedUserIds),
        lastIp: nextLastIp,
        ipsJson: JSON.stringify(mergedIps),
        uaSummary: nextUa,
        firstSeenAt: now,
        lastSeenAt: now,
        visitCount: 1,
      })
      .onConflictDoUpdate({
        target: visitorDevices.clientId,
        set: {
          lastUserId: nextLastUserId,
          userIdsJson: JSON.stringify(mergedUserIds),
          lastIp: nextLastIp,
          ipsJson: JSON.stringify(mergedIps),
          uaSummary: nextUa,
          lastSeenAt: now,
        },
      });
  }
}

/**
 * Builds the Admin Telemetry dashboard payload:
 * - Visitor device KPIs (including anonymous visitors & distinct logged-in users)
 * - Same-IP / Same-Device multi-account association alerts (>= 2 distinct accounts)
 * - Bank load wait time & source distribution breakdown
 */
export async function buildAdminTelemetryReport(
  request: Request,
  env: WorkerBindings,
  rawDays = 14
): Promise<AdminTelemetryResponse> {
  const days = Math.min(90, Math.max(1, Math.floor(Number.isFinite(rawDays) ? rawDays : 14)));
  const now = Date.now();
  const sinceDay = formatBeijingDay(now - (days - 1) * 86_400_000);

  await ensureTelemetryTables(env);
  const db = drizzle(env.DB);

  const [deviceRows, metricRows, userRows, staticCatalog, overrideRows] = await Promise.all([
    db.select().from(visitorDevices).all(),
    db.select().from(bankLoadMetrics).where(gte(bankLoadMetrics.day, sinceDay)).all(),
    db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
      })
      .from(users)
      .all(),
    fetchStaticCatalog(request, env),
    db
      .select({ bankId: adminBanks.bankId, title: adminBanks.title })
      .from(adminBanks)
      .all()
      .catch(() => [] as Array<{ bankId: string; title: string }>),
  ]);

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

  // 1. Visitor device KPIs + Same-IP / Same-Device multi-account correlation
  let anonymousOnlyDevices = 0;
  let totalVisits = 0;
  const distinctLoggedInUserIds = new Set<number>();

  const ipAccMap = new Map<
    string,
    { accountIds: Set<number>; deviceIds: Set<string>; lastSeenAt: number }
  >();
  const multiAccountAlerts: AdminMultiAccountAlert[] = [];

  for (const dev of deviceRows) {
    totalVisits += Number(dev.visitCount || 0);
    const uidList = parseNumberList(dev.userIdsJson);
    if (dev.lastUserId && !uidList.includes(dev.lastUserId)) {
      uidList.push(dev.lastUserId);
    }

    if (uidList.length === 0) {
      anonymousOnlyDevices += 1;
      continue;
    }

    for (const uid of uidList) {
      distinctLoggedInUserIds.add(uid);
    }

    // Same-device multi-account alert (>= 2 accounts signed in on the same browser client_id)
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

    // Accumulate IP -> accounts/devices mapping across both `ips_json` and `last_ip`
    const ipSet = new Set(parseStringList(dev.ipsJson));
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

  multiAccountAlerts.sort(
    (a, b) => b.accounts.length - a.accounts.length || b.lastSeenAt - a.lastSeenAt
  );

  // 2. Bank load wait time & source distribution aggregation
  const sourceCounts: Record<BankLoadSource, number> = {
    memory: 0,
    idb: 0,
    static: 0,
    api: 0,
  };
  const sourcePreloadHits: Record<BankLoadSource, number> = {
    memory: 0,
    idb: 0,
    static: 0,
    api: 0,
  };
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
    const src = VALID_LOAD_SOURCES.has(row.loadSource as BankLoadSource)
      ? (row.loadSource as BankLoadSource)
      : 'api';
    const cnt = Number(row.loadCount || 0);
    const wait = Number(row.totalWaitMs || 0);
    const maxW = Number(row.maxWaitMs || 0);
    const pHits = Number(row.preloadHitCount || 0);

    totalLoads += cnt;
    totalWaitMs += wait;
    maxWaitMs = Math.max(maxWaitMs, maxW);
    preloadHitCount += pHits;
    sourceCounts[src] += cnt;
    sourcePreloadHits[src] += pHits;

    if (src === 'static' || src === 'api') {
      networkLoads += cnt;
      networkWaitMs += wait;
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
    agg.totalLoads += cnt;
    agg.totalWaitMs += wait;
    agg.maxWaitMs = Math.max(agg.maxWaitMs, maxW);
    agg.preloadHitCount += pHits;
    agg.sources[src] += cnt;
    agg.sourceWaitMs[src] += wait;
  }

  const cacheHitCount = sourceCounts.memory + sourceCounts.idb;
  // Avoid double counting: memory/idb are cache hits; static/api preload hits are in-flight preload wins.
  const cacheOrPreloadWins =
    cacheHitCount + sourcePreloadHits.static + sourcePreloadHits.api;
  const cachePreloadHitRate =
    totalLoads > 0 ? Math.min(100, Math.round((cacheOrPreloadWins / totalLoads) * 100)) : 0;
  const avgWaitMs = totalLoads > 0 ? Math.round(totalWaitMs / totalLoads) : 0;
  const avgNetworkWaitMs = networkLoads > 0 ? Math.round(networkWaitMs / networkLoads) : 0;
  const staticDirectRatio =
    networkLoads > 0 ? Math.round((sourceCounts.static / networkLoads) * 100) : 0;

  const bankMetrics: AdminBankLoadMetricRow[] = Array.from(bankAggMap.values())
    .sort((a, b) => b.totalLoads - a.totalLoads || a.bankId.localeCompare(b.bankId))
    .map((agg) => ({
      bankId: agg.bankId,
      bankTitle: agg.bankId === UNKNOWN_BANK_ID ? '未知题库（伪造/已删 id 归桶）' : bankTitleMap.get(agg.bankId) ?? agg.bankId,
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

  return {
    serverTime: now,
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
  };
}
