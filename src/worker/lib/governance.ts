import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import migration0025 from '../../../drizzle/migrations/0025_local_shared_and_governance.sql';
import type {
  EditLevel,
  EditPermissionMode,
  EditTrustMode,
  GovernanceConfig,
  ReviewRoutingMode,
  SharedReviewRoutingMode,
  UserEditCapabilities,
  UserRole,
} from '../../shared/types';
import { tableInitializer } from '../db/ensure-tables';
import { adminConfig, governanceDailyUsage, siteCopyOverrides, userEditOverrides } from '../db/schema';
import type { WorkerBindings } from '../types';
import { todayUtc8 } from './ai-quota';
import { budgetCacheTtlMs, getD1BudgetState } from './d1-budget';
import { isFeatureEnabled } from './feature-flags';

export const ensureGovernanceTables = tableInitializer(migration0025);

export const GOVERNANCE_CONFIG_KEY = 'governance';
const CACHE_TTL_MS = 30_000;

const VALID_EDIT_MODES = new Set<EditPermissionMode>(['off', 'review', 'direct']);
const VALID_REVIEW_ROUTING = new Set<ReviewRoutingMode>(['three_way', 'binary_ai', 'manual_only']);
const VALID_SHARED_ROUTING = new Set<SharedReviewRoutingMode>([
  'three_way',
  'binary_ai',
  'manual_only',
  'sensitive_only',
]);
const VALID_TRUST_MODES = new Set<EditTrustMode>(['default', 'trusted_direct', 'banned']);

export type GovernanceQuotaKind = 'shared_upload' | 'ai_convert' | 'inline_edit';

export function defaultGovernanceConfig(): GovernanceConfig {
  return {
    sharedReviewMode: 'three_way',
    editReviewMode: 'three_way',
    aiAutoApproveThreshold: 0.85,
    allowUserEditSharedBanks: true,
    allowUserEditPrivateSubjects: false,
    sharedBankMaxPerUser: 10,
    sharedBankMaxQuestionsForAutoAi: 120,
    dailySharedUploads: 5,
    dailyAiConverts: 20,
    dailyInlineEdits: 30,
    roleMatrix: {
      admin: {
        L1: 'direct',
        L2: 'direct',
        L3: 'review',
      },
      user: {
        L1: 'review',
        L2: 'off',
        L3: 'off',
      },
    },
    customSensitiveWords: [],
    whitelistWords: [
      '毛泽东思想',
      '邓小平理论',
      '习近平新时代中国特色社会主义思想',
      '中国特色社会主义',
      '新民主主义革命',
      '社会主义改造',
      '共产党',
      '马克思主义',
      '解放思想',
      '实事求是',
      '改革开放',
      '阶级斗争',
      '民主集中制',
      '人民民主专政',
      '统一战线',
      '武装斗争',
      '死锁',
      '杀死进程',
      '攻击',
      '木马',
      '病毒',
      '黑客',
      '漏洞',
      '暴力破解',
      '枪毙',
      '爆炸',
      '毒品',
      '法西斯',
      '战争',
      '革命',
    ],
    updatedAt: 0,
    updatedBy: '',
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sanitizeWordList(raw: unknown, fallback: string[], max = 200): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const w = item.trim();
    if (!w || w.length > 40 || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

function sanitizeInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function sanitizeLevelMap(
  raw: unknown,
  fallback: Record<EditLevel, EditPermissionMode>
): Record<EditLevel, EditPermissionMode> {
  if (!isRecord(raw)) return { ...fallback };
  const pick = (level: EditLevel): EditPermissionMode => {
    const v = raw[level];
    return typeof v === 'string' && VALID_EDIT_MODES.has(v as EditPermissionMode)
      ? (v as EditPermissionMode)
      : fallback[level];
  };
  return { L1: pick('L1'), L2: pick('L2'), L3: pick('L3') };
}

export function sanitizeGovernanceConfig(raw: unknown): GovernanceConfig {
  const base = defaultGovernanceConfig();
  if (!isRecord(raw)) return base;
  const thresholdRaw = Number(raw.aiAutoApproveThreshold);
  const aiAutoApproveThreshold = Number.isFinite(thresholdRaw)
    ? Math.min(0.99, Math.max(0.5, Math.round(thresholdRaw * 100) / 100))
    : base.aiAutoApproveThreshold;

  const matrix = isRecord(raw.roleMatrix) ? raw.roleMatrix : {};
  return {
    sharedReviewMode:
      typeof raw.sharedReviewMode === 'string' && VALID_SHARED_ROUTING.has(raw.sharedReviewMode as SharedReviewRoutingMode)
        ? (raw.sharedReviewMode as SharedReviewRoutingMode)
        : base.sharedReviewMode,
    editReviewMode:
      typeof raw.editReviewMode === 'string' && VALID_REVIEW_ROUTING.has(raw.editReviewMode as ReviewRoutingMode)
        ? (raw.editReviewMode as ReviewRoutingMode)
        : base.editReviewMode,
    aiAutoApproveThreshold,
    allowUserEditSharedBanks:
      typeof raw.allowUserEditSharedBanks === 'boolean'
        ? raw.allowUserEditSharedBanks
        : base.allowUserEditSharedBanks,
    allowUserEditPrivateSubjects:
      typeof raw.allowUserEditPrivateSubjects === 'boolean'
        ? raw.allowUserEditPrivateSubjects
        : base.allowUserEditPrivateSubjects,
    sharedBankMaxPerUser: sanitizeInt(raw.sharedBankMaxPerUser, base.sharedBankMaxPerUser, 1, 100),
    sharedBankMaxQuestionsForAutoAi: sanitizeInt(
      raw.sharedBankMaxQuestionsForAutoAi,
      base.sharedBankMaxQuestionsForAutoAi,
      10,
      1000
    ),
    dailySharedUploads: sanitizeInt(raw.dailySharedUploads, base.dailySharedUploads, 0, 100),
    dailyAiConverts: sanitizeInt(raw.dailyAiConverts, base.dailyAiConverts, 0, 200),
    dailyInlineEdits: sanitizeInt(raw.dailyInlineEdits, base.dailyInlineEdits, 0, 500),
    roleMatrix: {
      admin: sanitizeLevelMap(matrix.admin, base.roleMatrix.admin),
      user: sanitizeLevelMap(matrix.user, base.roleMatrix.user),
    },
    customSensitiveWords: sanitizeWordList(raw.customSensitiveWords, base.customSensitiveWords, 500),
    whitelistWords: sanitizeWordList(raw.whitelistWords, base.whitelistWords, 500),
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
        ? Math.floor(raw.updatedAt)
        : 0,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : '',
  };
}

const configCache = new WeakMap<D1Database, { at: number; value: GovernanceConfig }>();
const copyCache = new WeakMap<D1Database, { at: number; value: Record<string, string> }>();

export function invalidateGovernanceConfigCache(db?: D1Database): void {
  if (db) configCache.delete(db);
}

export function invalidateSiteCopyCache(db?: D1Database): void {
  if (db) copyCache.delete(db);
}

export async function loadGovernanceConfig(
  env: WorkerBindings,
  options?: { fresh?: boolean }
): Promise<GovernanceConfig> {
  if (!env.DB) return defaultGovernanceConfig();
  if (!options?.fresh) {
    const cached = configCache.get(env.DB);
    if (cached && Date.now() - cached.at < budgetCacheTtlMs(CACHE_TTL_MS)) {
      return structuredClone(cached.value);
    }
  }
  try {
    const row = await drizzle(env.DB)
      .select({ valueJson: adminConfig.valueJson, updatedAt: adminConfig.updatedAt })
      .from(adminConfig)
      .where(eq(adminConfig.key, GOVERNANCE_CONFIG_KEY))
      .get();
    const parsed = row ? sanitizeGovernanceConfig(JSON.parse(row.valueJson)) : defaultGovernanceConfig();
    if (row && !parsed.updatedAt) parsed.updatedAt = Number(row.updatedAt || 0);
    configCache.set(env.DB, { at: Date.now(), value: parsed });
    return structuredClone(parsed);
  } catch {
    return defaultGovernanceConfig();
  }
}

export async function saveGovernanceConfig(
  env: WorkerBindings,
  patch: Partial<GovernanceConfig>,
  updatedBy: string
): Promise<GovernanceConfig> {
  await ensureGovernanceTables(env.DB);
  const current = await loadGovernanceConfig(env, { fresh: true });
  const merged = sanitizeGovernanceConfig({
    ...current,
    ...patch,
    roleMatrix: patch.roleMatrix
      ? {
          admin: { ...current.roleMatrix.admin, ...(patch.roleMatrix.admin ?? {}) },
          user: { ...current.roleMatrix.user, ...(patch.roleMatrix.user ?? {}) },
        }
      : current.roleMatrix,
    updatedAt: Math.max(Date.now(), current.updatedAt + 1),
    updatedBy: updatedBy.slice(0, 64),
  });
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS admin_config (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();
  await drizzle(env.DB)
    .insert(adminConfig)
    .values({
      key: GOVERNANCE_CONFIG_KEY,
      valueJson: JSON.stringify(merged),
      updatedAt: merged.updatedAt,
    })
    .onConflictDoUpdate({
      target: adminConfig.key,
      set: { valueJson: JSON.stringify(merged), updatedAt: merged.updatedAt },
    });
  configCache.set(env.DB, { at: Date.now(), value: merged });
  return structuredClone(merged);
}

export async function getUserEditTrustMode(
  env: WorkerBindings,
  userId: number
): Promise<EditTrustMode> {
  if (!env.DB || userId <= 0) return 'default';
  try {
    const row = await drizzle(env.DB)
      .select({ trustMode: userEditOverrides.trustMode })
      .from(userEditOverrides)
      .where(eq(userEditOverrides.userId, userId))
      .get();
    if (row && VALID_TRUST_MODES.has(row.trustMode)) return row.trustMode;
  } catch {
    // Table may not exist before migration; default safely.
  }
  return 'default';
}

export async function setUserEditTrustMode(
  env: WorkerBindings,
  userId: number,
  trustMode: EditTrustMode,
  updatedBy: string
): Promise<void> {
  await ensureGovernanceTables(env.DB);
  const now = Date.now();
  await drizzle(env.DB)
    .insert(userEditOverrides)
    .values({ userId, trustMode, updatedAt: now, updatedBy: updatedBy.slice(0, 64) })
    .onConflictDoUpdate({
      target: userEditOverrides.userId,
      set: { trustMode, updatedAt: now, updatedBy: updatedBy.slice(0, 64) },
    });
}

export async function resolveUserEditCapabilities(
  env: WorkerBindings,
  user: { id: number; role: UserRole } | null
): Promise<UserEditCapabilities> {
  if (!user) {
    return { enabled: false, trustMode: 'default', L1: 'off', L2: 'off', L3: 'off' };
  }
  if (user.role === 'super_admin') {
    return { enabled: true, trustMode: 'trusted_direct', L1: 'direct', L2: 'direct', L3: 'direct' };
  }
  const flagEnabled = await isFeatureEnabled(env, 'inline_edit_enabled').catch(() => true);
  if (!flagEnabled) {
    return { enabled: false, trustMode: 'default', L1: 'off', L2: 'off', L3: 'off' };
  }
  const [config, trustMode] = await Promise.all([
    loadGovernanceConfig(env),
    getUserEditTrustMode(env, user.id),
  ]);
  if (trustMode === 'banned') {
    return { enabled: false, trustMode: 'banned', L1: 'off', L2: 'off', L3: 'off' };
  }
  const base = user.role === 'admin' ? config.roleMatrix.admin : config.roleMatrix.user;
  const resolveLevel = (level: EditLevel): EditPermissionMode => {
    const mode = base[level];
    if (mode === 'off') return 'off';
    if (trustMode === 'trusted_direct' && mode === 'review') return 'direct';
    return mode;
  };
  const L1 = resolveLevel('L1');
  const L2 = resolveLevel('L2');
  const L3 = resolveLevel('L3');
  return {
    enabled: L1 !== 'off' || L2 !== 'off' || L3 !== 'off',
    trustMode,
    L1,
    L2,
    L3,
  };
}

export async function listSiteCopyOverrides(
  env: WorkerBindings,
  options?: { fresh?: boolean }
): Promise<Record<string, string>> {
  if (!env.DB) return {};
  const budget = await getD1BudgetState(env);
  if (budget.level >= 2 && !options?.fresh) {
    return copyCache.get(env.DB)?.value ?? {};
  }
  if (!options?.fresh) {
    const cached = copyCache.get(env.DB);
    if (cached && Date.now() - cached.at < budgetCacheTtlMs(CACHE_TTL_MS)) {
      return { ...cached.value };
    }
  }
  try {
    const rows = await drizzle(env.DB)
      .select({ copyKey: siteCopyOverrides.copyKey, overrideText: siteCopyOverrides.overrideText })
      .from(siteCopyOverrides);
    const map: Record<string, string> = {};
    for (const row of rows) map[row.copyKey] = row.overrideText;
    copyCache.set(env.DB, { at: Date.now(), value: map });
    return { ...map };
  } catch {
    return {};
  }
}

export async function listSiteCopyRecords(env: WorkerBindings) {
  await ensureGovernanceTables(env.DB);
  return drizzle(env.DB).select().from(siteCopyOverrides);
}

export async function upsertSiteCopyOverride(
  env: WorkerBindings,
  copyKey: string,
  defaultText: string,
  overrideText: string,
  updatedBy: string
): Promise<void> {
  await ensureGovernanceTables(env.DB);
  const now = Date.now();
  await drizzle(env.DB)
    .insert(siteCopyOverrides)
    .values({
      copyKey,
      defaultText,
      overrideText,
      updatedBy: updatedBy.slice(0, 64),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: siteCopyOverrides.copyKey,
      set: {
        overrideText,
        updatedBy: updatedBy.slice(0, 64),
        updatedAt: now,
      },
    });
  invalidateSiteCopyCache(env.DB);
}

export async function deleteSiteCopyOverride(env: WorkerBindings, copyKey: string): Promise<void> {
  await ensureGovernanceTables(env.DB);
  await drizzle(env.DB).delete(siteCopyOverrides).where(eq(siteCopyOverrides.copyKey, copyKey));
  invalidateSiteCopyCache(env.DB);
}

function dailyLimitFor(config: GovernanceConfig, kind: GovernanceQuotaKind): number {
  if (kind === 'shared_upload') return config.dailySharedUploads;
  if (kind === 'ai_convert') return config.dailyAiConverts;
  return config.dailyInlineEdits;
}

export async function consumeGovernanceQuota(
  env: WorkerBindings,
  userId: number,
  kind: GovernanceQuotaKind,
  isSuperAdmin = false
): Promise<{ ok: true; used: number; limit: number } | { ok: false; used: number; limit: number }> {
  if (isSuperAdmin) return { ok: true, used: 0, limit: 999999 };
  await ensureGovernanceTables(env.DB);
  const config = await loadGovernanceConfig(env);
  const limit = dailyLimitFor(config, kind);
  if (limit <= 0) return { ok: false, used: 0, limit: 0 };
  const day = todayUtc8();
  const db = drizzle(env.DB);
  const updated = await db
    .insert(governanceDailyUsage)
    .values({ userId, day, kind, count: 1 })
    .onConflictDoUpdate({
      target: [governanceDailyUsage.userId, governanceDailyUsage.day, governanceDailyUsage.kind],
      set: { count: sql`${governanceDailyUsage.count} + 1` },
      setWhere: sql`${governanceDailyUsage.count} < ${limit}`,
    })
    .returning({ count: governanceDailyUsage.count })
    .get();
  if (!updated) {
    const existing = await db
      .select({ count: governanceDailyUsage.count })
      .from(governanceDailyUsage)
      .where(
        and(
          eq(governanceDailyUsage.userId, userId),
          eq(governanceDailyUsage.day, day),
          eq(governanceDailyUsage.kind, kind)
        )
      )
      .get();
    return { ok: false, used: existing?.count ?? limit, limit };
  }
  return { ok: true, used: updated.count, limit };
}

export async function refundGovernanceQuota(
  env: WorkerBindings,
  userId: number,
  kind: GovernanceQuotaKind
): Promise<void> {
  if (!env.DB) return;
  const day = todayUtc8();
  await drizzle(env.DB)
    .update(governanceDailyUsage)
    .set({ count: sql`MAX(0, ${governanceDailyUsage.count} - 1)` })
    .where(
      and(
        eq(governanceDailyUsage.userId, userId),
        eq(governanceDailyUsage.day, day),
        eq(governanceDailyUsage.kind, kind)
      )
    );
}
