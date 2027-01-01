import { and, desc, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import migration0024 from '../../../drizzle/migrations/0024_auth_rbac_codes.sql';
import {
  ACCESS_CODE_ID_LENGTH,
  ACCESS_CODE_SECRET_LENGTH,
  formatAccessCode,
  parseAccessCode,
  randomKeyPart,
} from '../../shared/key-format';
import {
  ADMIN_PERMISSIONS,
  type AccessCodeKind,
  type AccessCodeRedemptionView,
  type AccessCodeStatus,
  type AccessCodeView,
  type AdminPermission,
  type AuthPolicyConfig,
  type PrivilegeUserView,
  type RegistrationMode,
} from '../../shared/types';
import { normalizeAdminPermissions } from '../../shared/visibility';
import { tableInitializer } from '../db/ensure-tables';
import {
  accessCodeRedemptions,
  accessCodes,
  adminConfig,
  userAccessGrants,
  users,
} from '../db/schema';
import type { AdminPrincipal, AuthUser, PublicUser, WorkerBindings } from '../types';
import {
  purgeFallbackUser,
  upsertFallbackUserSnapshot,
} from './admin-fallback-session';
import {
  isSuperAdminUser,
  normalizeUserRole,
  toPublicUser,
} from './auth';
import { hashPassword, verifyPassword } from './crypto';
import { budgetCacheTtlMs, getD1BudgetState } from './d1-budget';
import { logWorkerError } from './error-log';
import { claimSlot, KeyRateLimitError, sha256, withKeyStore } from './key-store';
import { clientIp, rateLimitAll } from './rate-limit';

export const ensureAccessControlTables = tableInitializer(migration0024);

export const AUTH_POLICY_CONFIG_KEY = 'auth_policy';
export const AUTH_POLICY_KV_KEY = 'ops:auth_policy_v1';
export const DEFAULT_PRIVILEGE_MAX_USERS = 20;
export const MAX_PRIVILEGE_MAX_USERS = 500;
export const DEFAULT_ACCESS_NOTICE =
  '服务器资源有限，本站已暂停新增用户注册并仅限已注册用户登录访问，十分抱歉。如您有免费或闲置的云服务器资源愿意提供支持，欢迎联系管理员；扩容后若能接纳更多人，将第一时间恢复开放注册。';

const VALID_REG_MODES = new Set<RegistrationMode>(['open', 'invite_only', 'closed']);
const VALID_PERMISSIONS = new Set<string>(ADMIN_PERMISSIONS);
const POLICY_CACHE_BASE_MS = 15_000;

interface CachedPolicyEntry {
  fetchedAt: number;
  policy: AuthPolicyConfig;
}

const policyCacheByBinding = new WeakMap<object, CachedPolicyEntry>();

function defaultAuthPolicy(): AuthPolicyConfig {
  return {
    registrationMode: 'open',
    privilegeMaxUsers: DEFAULT_PRIVILEGE_MAX_USERS,
    requireLoginToAccess: false,
    accessNotice: DEFAULT_ACCESS_NOTICE,
    updatedAt: 0,
    updatedBy: '',
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeAuthPolicy(raw: unknown): AuthPolicyConfig {
  const base = defaultAuthPolicy();
  if (!isPlainRecord(raw)) return base;
  const registrationMode =
    typeof raw.registrationMode === 'string' &&
    VALID_REG_MODES.has(raw.registrationMode as RegistrationMode)
      ? (raw.registrationMode as RegistrationMode)
      : base.registrationMode;
  const privilegeMaxUsers =
    typeof raw.privilegeMaxUsers === 'number' &&
    Number.isSafeInteger(raw.privilegeMaxUsers) &&
    raw.privilegeMaxUsers >= 0 &&
    raw.privilegeMaxUsers <= MAX_PRIVILEGE_MAX_USERS
      ? raw.privilegeMaxUsers
      : base.privilegeMaxUsers;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
      ? Math.floor(raw.updatedAt)
      : 0;
  const updatedBy = typeof raw.updatedBy === 'string' ? raw.updatedBy.slice(0, 64) : '';
  const requireLoginToAccess = raw.requireLoginToAccess === true;
  const accessNotice =
    typeof raw.accessNotice === 'string' && raw.accessNotice.trim()
      ? raw.accessNotice.trim().slice(0, 400)
      : base.accessNotice;
  return { registrationMode, privilegeMaxUsers, requireLoginToAccess, accessNotice, updatedAt, updatedBy };
}

function policyCacheKey(env: WorkerBindings): object | null {
  return env.OPS_KV ?? env.DB ?? null;
}

async function readPolicyFromKv(env: WorkerBindings): Promise<AuthPolicyConfig | null> {
  if (!env.OPS_KV) return null;
  try {
    const raw = await env.OPS_KV.get(AUTH_POLICY_KV_KEY, 'json');
    if (!isPlainRecord(raw)) return null;
    return sanitizeAuthPolicy(raw);
  } catch {
    return null;
  }
}

async function readPolicyFromD1(env: WorkerBindings): Promise<AuthPolicyConfig | null> {
  if (!env.DB) return null;
  try {
    const row = await drizzle(env.DB)
      .select({ valueJson: adminConfig.valueJson, updatedAt: adminConfig.updatedAt })
      .from(adminConfig)
      .where(eq(adminConfig.key, AUTH_POLICY_CONFIG_KEY))
      .get();
    if (!row) return null;
    const parsed: unknown = JSON.parse(row.valueJson);
    const sanitized = sanitizeAuthPolicy(parsed);
    return {
      ...sanitized,
      updatedAt: sanitized.updatedAt || Number(row.updatedAt || 0),
    };
  } catch {
    return null;
  }
}

/**
 * 读取注册策略与特权人数上限（D1 `admin_config` key `'auth_policy'` + KV 镜像 `ops:auth_policy_v1`）。
 * - `kvFirst: true`（如公开 `GET /api/auth/policy`）：优先读 15s 缓存与 `OPS_KV`，零 D1 读取。
 * - `fresh: true`（如 `POST /api/auth/register` 与后台读取）：D1 额度正常时直读 D1，额度 >= 2 时回退 `OPS_KV`。
 * 绝不在读路径向 KV 写入任何键，避免污染未初始化的测试/生产 KV。
 */
export async function getAuthPolicy(
  env: WorkerBindings,
  options?: { fresh?: boolean; kvFirst?: boolean }
): Promise<AuthPolicyConfig> {
  const fresh = Boolean(options?.fresh);
  const kvFirst = Boolean(options?.kvFirst);
  const cacheKey = policyCacheKey(env);

  if (!fresh && cacheKey) {
    const cached = policyCacheByBinding.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < budgetCacheTtlMs(POLICY_CACHE_BASE_MS)) {
      return { ...cached.policy };
    }
  }

  let policy: AuthPolicyConfig | null = null;
  if (kvFirst) {
    policy = await readPolicyFromKv(env);
    if (!policy) {
      const budget = await getD1BudgetState(env);
      if (budget.level < 2) {
        policy = await readPolicyFromD1(env);
      }
    }
  } else {
    const budget = await getD1BudgetState(env);
    if (budget.level >= 2) {
      policy = (await readPolicyFromKv(env)) ?? (await readPolicyFromD1(env));
    } else {
      policy = (await readPolicyFromD1(env)) ?? (await readPolicyFromKv(env));
    }
  }

  const resolved = policy ?? defaultAuthPolicy();
  if (cacheKey) {
    policyCacheByBinding.set(cacheKey, { fetchedAt: Date.now(), policy: resolved });
  }
  return { ...resolved };
}

export async function saveAuthPolicy(
  env: WorkerBindings,
  patch: {
    registrationMode?: unknown;
    privilegeMaxUsers?: unknown;
    requireLoginToAccess?: unknown;
    accessNotice?: unknown;
  },
  updatedBy: string
): Promise<{ ok: true; policy: AuthPolicyConfig } | { ok: false; error: string }> {
  let nextMode: RegistrationMode | undefined;
  let nextMax: number | undefined;
  let nextRequireLogin: boolean | undefined;
  let nextNotice: string | undefined;

  if (patch.registrationMode !== undefined) {
    if (
      typeof patch.registrationMode !== 'string' ||
      !VALID_REG_MODES.has(patch.registrationMode as RegistrationMode)
    ) {
      return { ok: false, error: '无效的注册策略（仅支持 open / invite_only / closed）' };
    }
    nextMode = patch.registrationMode as RegistrationMode;
  }

  if (patch.privilegeMaxUsers !== undefined) {
    if (
      typeof patch.privilegeMaxUsers !== 'number' ||
      !Number.isSafeInteger(patch.privilegeMaxUsers) ||
      patch.privilegeMaxUsers < 0 ||
      patch.privilegeMaxUsers > MAX_PRIVILEGE_MAX_USERS
    ) {
      return { ok: false, error: `备用通道特权人数上限须为 0–${MAX_PRIVILEGE_MAX_USERS} 的整数` };
    }
    nextMax = patch.privilegeMaxUsers;
  }

  if (patch.requireLoginToAccess !== undefined) {
    if (typeof patch.requireLoginToAccess !== 'boolean') {
      return { ok: false, error: 'requireLoginToAccess 必须为布尔值' };
    }
    nextRequireLogin = patch.requireLoginToAccess;
  }

  if (patch.accessNotice !== undefined) {
    if (typeof patch.accessNotice !== 'string') {
      return { ok: false, error: 'accessNotice 必须为字符串' };
    }
    const trimmed = patch.accessNotice.trim();
    if (trimmed.length > 400) {
      return { ok: false, error: '公告文案不能超过 400 字' };
    }
    nextNotice = trimmed || DEFAULT_ACCESS_NOTICE;
  }

  if (
    nextMode === undefined &&
    nextMax === undefined &&
    nextRequireLogin === undefined &&
    nextNotice === undefined
  ) {
    return { ok: false, error: '请至少提供一项需要更新的策略字段' };
  }

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS admin_config (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();

  const current = (await readPolicyFromD1(env)) ?? defaultAuthPolicy();
  const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
  const next: AuthPolicyConfig = {
    registrationMode: nextMode ?? current.registrationMode,
    privilegeMaxUsers: nextMax ?? current.privilegeMaxUsers,
    requireLoginToAccess: nextRequireLogin ?? Boolean(current.requireLoginToAccess),
    accessNotice: nextNotice ?? current.accessNotice ?? DEFAULT_ACCESS_NOTICE,
    updatedAt,
    updatedBy: updatedBy.slice(0, 64),
  };

  await drizzle(env.DB)
    .insert(adminConfig)
    .values({
      key: AUTH_POLICY_CONFIG_KEY,
      valueJson: JSON.stringify(next),
      updatedAt,
    })
    .onConflictDoUpdate({
      target: adminConfig.key,
      set: {
        valueJson: JSON.stringify(next),
        updatedAt,
      },
    });

  if (env.OPS_KV) {
    await env.OPS_KV.put(AUTH_POLICY_KV_KEY, JSON.stringify(next)).catch((err) =>
      logWorkerError('backup-meta', err)
    );
  }
  const cacheKey = policyCacheKey(env);
  if (cacheKey) {
    policyCacheByBinding.set(cacheKey, { fetchedAt: Date.now(), policy: next });
  }
  return { ok: true, policy: next };
}

export async function countPrivilegeUsers(db: D1Database): Promise<number> {
  await ensureAccessControlTables(db);
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM user_access_grants WHERE fallback_enabled = 1')
    .first<{ n: number }>();
  return Number(row?.n || 0);
}

// ---------------------------------------------------------------------------
// Unified Invite / Privilege Code CRUD
// ---------------------------------------------------------------------------

export function computeAccessCodeStatus(
  row: { revokedAt: number | null; expiresAt: number | null; useCount: number; maxUses: number },
  now = Date.now()
): AccessCodeStatus {
  if (row.revokedAt !== null) return 'revoked';
  if (row.expiresAt !== null && row.expiresAt <= now) return 'expired';
  if (row.useCount >= row.maxUses) return 'exhausted';
  return 'active';
}

function toAccessCodeView(
  row: typeof accessCodes.$inferSelect,
  now = Date.now()
): AccessCodeView {
  return {
    id: row.id,
    kind: row.kind,
    maxUses: row.maxUses,
    useCount: row.useCount,
    expiresAt: row.expiresAt ?? null,
    revokedAt: row.revokedAt ?? null,
    note: row.note,
    createdById: row.createdById ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt ?? null,
    status: computeAccessCodeStatus(row, now),
  };
}

export interface CreateAccessCodeInput {
  kind: AccessCodeKind;
  maxUses?: unknown;
  expiresInHours?: unknown;
  expiresInDays?: unknown;
  note?: unknown;
}

export async function createAccessCode(
  env: WorkerBindings,
  input: CreateAccessCodeInput,
  principal: AdminPrincipal
): Promise<
  | { ok: true; plaintext: string; code: AccessCodeView }
  | { ok: false; status: 400; error: string }
> {
  const { kind } = input;
  if (kind !== 'invite' && kind !== 'privilege') {
    return { ok: false, status: 400, error: '无效的码类型（仅支持 invite / privilege）' };
  }

  let maxUses = 1;
  if (kind === 'privilege') {
    if (input.maxUses !== undefined && input.maxUses !== 1) {
      return { ok: false, status: 400, error: '备用通道特权码固定为一次性使用（maxUses 必须为 1）' };
    }
    maxUses = 1;
  } else if (input.maxUses !== undefined) {
    if (
      typeof input.maxUses !== 'number' ||
      !Number.isSafeInteger(input.maxUses) ||
      input.maxUses < 1 ||
      input.maxUses > 1000
    ) {
      return { ok: false, status: 400, error: '邀请码可用次数须为 1–1000 的整数' };
    }
    maxUses = input.maxUses;
  }

  const hasHours = input.expiresInHours !== undefined && input.expiresInHours !== null;
  const hasDays = input.expiresInDays !== undefined && input.expiresInDays !== null;
  if (hasHours && hasDays) {
    return { ok: false, status: 400, error: 'expiresInHours 与 expiresInDays 不可同时指定' };
  }

  const now = Date.now();
  let expiresAt: number | null = null;
  if (hasHours) {
    const h = input.expiresInHours;
    if (typeof h !== 'number' || !Number.isFinite(h) || h < 1 || h > 8760) {
      return { ok: false, status: 400, error: '有效小时数须在 1–8760 之间' };
    }
    expiresAt = now + Math.round(h * 3_600_000);
  } else if (hasDays) {
    const d = input.expiresInDays;
    if (typeof d !== 'number' || !Number.isFinite(d) || d < 1 || d > 365) {
      return { ok: false, status: 400, error: '有效天数须在 1–365 之间' };
    }
    expiresAt = now + Math.round(d * 86_400_000);
  }

  let note = '';
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') {
      return { ok: false, status: 400, error: '备注必须为字符串' };
    }
    note = input.note.trim().slice(0, 80);
  }

  await ensureAccessControlTables(env.DB);
  const db = drizzle(env.DB);
  const secret = randomKeyPart(ACCESS_CODE_SECRET_LENGTH);
  const { saltHex, hashHex } = await hashPassword(secret);

  for (let attempt = 0; attempt < 5; attempt++) {
    const id = randomKeyPart(ACCESS_CODE_ID_LENGTH);
    const inserted = await db
      .insert(accessCodes)
      .values({
        id,
        kind,
        codeSalt: saltHex,
        codeHash: hashHex,
        maxUses,
        useCount: 0,
        expiresAt,
        revokedAt: null,
        note,
        createdById: principal.user?.id ?? null,
        createdBy: principal.label.slice(0, 64),
        createdAt: now,
        lastUsedAt: null,
      })
      .onConflictDoNothing({ target: accessCodes.id })
      .returning()
      .get();
    if (inserted) {
      return {
        ok: true,
        plaintext: formatAccessCode(kind, id, secret),
        code: toAccessCodeView(inserted, now),
      };
    }
  }
  throw new Error('生成码 ID 碰撞，请重试');
}

export async function getAccessCodeById(env: WorkerBindings, id: string) {
  await ensureAccessControlTables(env.DB);
  return drizzle(env.DB)
    .select()
    .from(accessCodes)
    .where(eq(accessCodes.id, id.trim().toUpperCase()))
    .get();
}

export async function listAccessCodes(
  env: WorkerBindings,
  options: {
    kind?: 'all' | AccessCodeKind;
    status?: 'all' | AccessCodeStatus;
    allowedKinds?: AccessCodeKind[];
  } = {}
): Promise<AccessCodeView[]> {
  await ensureAccessControlTables(env.DB);
  const db = drizzle(env.DB);
  const kinds: AccessCodeKind[] =
    options.kind && options.kind !== 'all'
      ? [options.kind]
      : options.allowedKinds && options.allowedKinds.length > 0
        ? options.allowedKinds
        : ['invite', 'privilege'];
  if (kinds.length === 0) return [];

  const rows = await db
    .select()
    .from(accessCodes)
    .where(kinds.length === 1 ? eq(accessCodes.kind, kinds[0]) : inArray(accessCodes.kind, kinds))
    .orderBy(desc(accessCodes.createdAt))
    .all();

  const now = Date.now();
  const views = rows.map((r) => toAccessCodeView(r, now));
  if (options.status && options.status !== 'all') {
    return views.filter((v) => v.status === options.status);
  }
  return views;
}

export async function revokeAccessCode(
  env: WorkerBindings,
  id: string,
  options: { revokeBoundUser?: boolean; updatedBy: string }
): Promise<AccessCodeView | null> {
  await ensureAccessControlTables(env.DB);
  const cleanId = id.trim().toUpperCase();
  const db = drizzle(env.DB);
  const existing = await db.select().from(accessCodes).where(eq(accessCodes.id, cleanId)).get();
  if (!existing) return null;

  const now = Date.now();
  let updated = existing;
  if (existing.revokedAt === null) {
    const row = await db
      .update(accessCodes)
      .set({ revokedAt: now })
      .where(eq(accessCodes.id, cleanId))
      .returning()
      .get();
    if (row) updated = row;
  }

  if (existing.kind === 'privilege' && options.revokeBoundUser) {
    const bound = await db
      .select({ userId: userAccessGrants.userId })
      .from(userAccessGrants)
      .where(
        and(
          eq(userAccessGrants.fallbackCodeId, cleanId),
          eq(userAccessGrants.fallbackEnabled, 1)
        )
      )
      .all();

    if (bound.length > 0) {
      await db
        .update(userAccessGrants)
        .set({
          fallbackEnabled: 0,
          fallbackGrantedAt: null,
          fallbackCodeId: null,
          updatedAt: now,
          updatedBy: options.updatedBy.slice(0, 64),
        })
        .where(
          and(
            eq(userAccessGrants.fallbackCodeId, cleanId),
            eq(userAccessGrants.fallbackEnabled, 1)
          )
        );
      for (const row of bound) {
        await purgeFallbackUser(env, row.userId).catch(() => {});
      }
    }
  }

  return toAccessCodeView(updated, now);
}

export async function listCodeRedemptions(
  env: WorkerBindings,
  options: {
    codeId?: string;
    kind?: 'all' | AccessCodeKind;
    allowedKinds?: AccessCodeKind[];
    limit?: number;
  } = {}
): Promise<AccessCodeRedemptionView[]> {
  await ensureAccessControlTables(env.DB);
  const db = drizzle(env.DB);
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));

  const baseSelect = db
    .select({
      id: accessCodeRedemptions.id,
      codeId: accessCodeRedemptions.codeId,
      kind: accessCodeRedemptions.kind,
      userId: accessCodeRedemptions.userId,
      username: accessCodeRedemptions.username,
      redeemedAt: accessCodeRedemptions.redeemedAt,
    })
    .from(accessCodeRedemptions);

  if (options.codeId) {
    return baseSelect
      .where(eq(accessCodeRedemptions.codeId, options.codeId.trim().toUpperCase()))
      .orderBy(desc(accessCodeRedemptions.redeemedAt), desc(accessCodeRedemptions.id))
      .limit(limit)
      .all();
  }

  const kinds: AccessCodeKind[] =
    options.kind && options.kind !== 'all'
      ? [options.kind]
      : options.allowedKinds && options.allowedKinds.length > 0
        ? options.allowedKinds
        : ['invite', 'privilege'];
  if (kinds.length === 0) return [];

  return baseSelect
    .where(
      kinds.length === 1
        ? eq(accessCodeRedemptions.kind, kinds[0])
        : inArray(accessCodeRedemptions.kind, kinds)
    )
    .orderBy(desc(accessCodeRedemptions.redeemedAt), desc(accessCodeRedemptions.id))
    .limit(limit)
    .all();
}

export async function listPrivilegeUsers(env: WorkerBindings): Promise<PrivilegeUserView[]> {
  await ensureAccessControlTables(env.DB);
  const rows = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, g.fallback_granted_at, g.fallback_code_id
     FROM user_access_grants g
     INNER JOIN users u ON u.id = g.user_id
     WHERE g.fallback_enabled = 1
     ORDER BY COALESCE(g.fallback_granted_at, 0) DESC, u.id ASC`
  ).all<{
    id: number;
    username: string;
    display_name: string;
    role: string;
    fallback_granted_at: number | null;
    fallback_code_id: string | null;
  }>();

  return (rows.results || []).map((row) => ({
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: normalizeUserRole({ username: row.username, role: row.role }),
    fallbackGrantedAt: row.fallback_granted_at ?? null,
    fallbackCodeId: row.fallback_code_id ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Atomic Invite Redemption (During Registration)
// ---------------------------------------------------------------------------

function isUniqueUsernameError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const cause =
    err instanceof Error && 'cause' in err ? String((err as { cause?: unknown }).cause ?? '') : '';
  return /UNIQUE constraint failed.*users\.username/i.test(`${msg} ${cause}`);
}

const DEAD_INVITE_ERRORS: Record<
  Exclude<AccessCodeStatus, 'active'>,
  { status: 409 | 410; code: string; error: string }
> = {
  revoked: { status: 410, code: 'invite_code_revoked', error: '该邀请码已作废' },
  expired: { status: 410, code: 'invite_code_expired', error: '该邀请码已过期' },
  exhausted: { status: 409, code: 'invite_code_exhausted', error: '该邀请码已用完' },
};

export async function registerUserWithInviteCode(
  env: WorkerBindings,
  request: Request,
  input: { username: string; displayName: string; password: string; inviteCode: string }
): Promise<
  | { ok: true; userId: number; passwordHash: string; passwordSalt: string }
  | { ok: false; status: 400 | 409 | 410 | 429; code: string; error: string; retryAfter?: number }
> {
  const ipHash = await sha256(clientIp(request));

  // PBKDF2 前原子预占限流槽（10次/15分钟/IP）；D1 限流表异常时回退进程内限流。
  let refund: () => Promise<void> = async () => {};
  try {
    refund = await withKeyStore(env, (d1) => claimSlot(d1, request, 'invite_redeem'));
  } catch (err) {
    if (err instanceof KeyRateLimitError) {
      return {
        ok: false,
        status: 429,
        code: 'rate_limited',
        error: err.message,
        retryAfter: err.retryAfter,
      };
    }
    const retry = rateLimitAll([[`invite-redeem-ip:${ipHash}`, 10, 15 * 60_000]]);
    if (retry) {
      return {
        ok: false,
        status: 429,
        code: 'rate_limited',
        error: '尝试次数过多，请稍后再试',
        retryAfter: retry,
      };
    }
  }

  let matchedSecret = false;
  try {
    const parsed = parseAccessCode(input.inviteCode);
    if (!parsed || parsed.kind !== 'invite') {
      return { ok: false, status: 400, code: 'invite_code_invalid', error: '邀请码格式无效' };
    }

    await ensureAccessControlTables(env.DB);
    const db = drizzle(env.DB);
    const codeRow = await db
      .select()
      .from(accessCodes)
      .where(and(eq(accessCodes.id, parsed.id), eq(accessCodes.kind, 'invite')))
      .get();

    if (!codeRow) {
      // 等量 PBKDF2 防通过响应时差枚举有效码 ID
      await verifyPassword(parsed.secret, '0'.repeat(32), '0'.repeat(64));
      return { ok: false, status: 400, code: 'invite_code_invalid', error: '邀请码无效' };
    }
    if (!(await verifyPassword(parsed.secret, codeRow.codeSalt, codeRow.codeHash))) {
      return { ok: false, status: 400, code: 'invite_code_invalid', error: '邀请码无效' };
    }
    matchedSecret = true;

    const status = computeAccessCodeStatus(codeRow);
    if (status !== 'active') {
      return { ok: false, ...DEAD_INVITE_ERRORS[status] };
    }

    const existingUser = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, input.username))
      .get();
    if (existingUser) {
      return {
        ok: false,
        status: 409,
        code: 'username_taken',
        error: '该用户名已被注册，请换一个或直接登录',
      };
    }

    const { saltHex, hashHex } = await hashPassword(input.password);
    const now = Date.now();
    const createdAtIso = new Date(now).toISOString();

    // 原子三步事务：条件建号 -> 按 (username, password_salt) 条件扣次 -> 写核销审计。
    // 同名并发触发 UNIQUE 回滚，绝不空烧邀请码；满次/作废/过期则零写入，绝不留孤儿账号。
    let batchResults: D1Result<unknown>[];
    try {
      batchResults = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO users (username, display_name, role, password_hash, password_salt, created_at)
           SELECT ?, ?, 'user', ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM access_codes
             WHERE id = ? AND kind = 'invite'
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
               AND use_count < max_uses
           )
           RETURNING id`
        ).bind(input.username, input.displayName, hashHex, saltHex, createdAtIso, parsed.id, now),
        env.DB.prepare(
          `UPDATE access_codes
           SET use_count = use_count + 1, last_used_at = ?
           WHERE id = ? AND kind = 'invite'
             AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)
             AND use_count < max_uses
             AND EXISTS (
               SELECT 1 FROM users WHERE username = ? AND password_salt = ?
             )`
        ).bind(now, parsed.id, now, input.username, saltHex),
        env.DB.prepare(
          `INSERT INTO access_code_redemptions (code_id, kind, user_id, username, redeemed_at, ip_hash)
           SELECT ?, 'invite', u.id, u.username, ?, ?
           FROM users u
           WHERE u.username = ? AND u.password_salt = ?`
        ).bind(parsed.id, now, ipHash, input.username, saltHex),
      ]);
    } catch (err) {
      if (isUniqueUsernameError(err)) {
        return {
          ok: false,
          status: 409,
          code: 'username_taken',
          error: '该用户名已被注册，请换一个或直接登录',
        };
      }
      throw err;
    }

    const inserted = (batchResults[0]?.results as Array<{ id: number }> | undefined)?.[0];
    if (!inserted?.id) {
      const fresh = await db.select().from(accessCodes).where(eq(accessCodes.id, parsed.id)).get();
      const freshStatus = fresh ? computeAccessCodeStatus(fresh) : 'revoked';
      const errInfo = freshStatus === 'active' ? DEAD_INVITE_ERRORS.exhausted : DEAD_INVITE_ERRORS[freshStatus];
      return { ok: false, ...errInfo };
    }

    return { ok: true, userId: inserted.id, passwordHash: hashHex, passwordSalt: saltHex };
  } finally {
    if (matchedSecret) await refund();
  }
}

// ---------------------------------------------------------------------------
// Atomic One-Time Privilege Code Redemption
// ---------------------------------------------------------------------------

const DEAD_PRIVILEGE_ERRORS: Record<
  Exclude<AccessCodeStatus, 'active'>,
  { status: 409 | 410; code: string; error: string }
> = {
  revoked: { status: 410, code: 'privilege_code_revoked', error: '该特权码已作废' },
  expired: { status: 410, code: 'privilege_code_expired', error: '该特权码已过期' },
  exhausted: { status: 409, code: 'privilege_code_exhausted', error: '该特权码已被使用' },
};

export async function redeemPrivilegeCode(
  env: WorkerBindings,
  request: Request,
  authUser: AuthUser,
  rawCode: string
): Promise<
  | { ok: true; user: PublicUser }
  | { ok: false; status: 400 | 404 | 409 | 410 | 429; code: string; error: string; retryAfter?: number }
> {
  if (isSuperAdminUser(authUser)) {
    return {
      ok: false,
      status: 400,
      code: 'already_super_admin',
      error: '超级管理员已自带备用通道权限，无需兑换特权码',
    };
  }
  if (authUser.fallbackEnabled) {
    return {
      ok: false,
      status: 409,
      code: 'already_has_privilege',
      error: '当前账号已拥有备用通道权限',
    };
  }

  const ipHash = await sha256(clientIp(request));
  const refunds: Array<() => Promise<void>> = [];
  try {
    const rIp = await withKeyStore(env, (d1) => claimSlot(d1, request, 'privilege_redeem'));
    refunds.push(rIp);
    const rUser = await withKeyStore(env, (d1) =>
      claimSlot(d1, request, 'privilege_redeem', `user:${authUser.id}`)
    );
    refunds.push(rUser);
  } catch (err) {
    if (err instanceof KeyRateLimitError) {
      // 第二维失败时退还第一维，避免误扣
      for (const fn of refunds) await fn();
      return {
        ok: false,
        status: 429,
        code: 'rate_limited',
        error: err.message,
        retryAfter: err.retryAfter,
      };
    }
    const retry = rateLimitAll([
      [`privilege-redeem-ip:${ipHash}`, 10, 15 * 60_000],
      [`privilege-redeem-user:${authUser.id}`, 10, 15 * 60_000],
    ]);
    if (retry) {
      return {
        ok: false,
        status: 429,
        code: 'rate_limited',
        error: '尝试次数过多，请稍后再试',
        retryAfter: retry,
      };
    }
  }

  let matchedSecret = false;
  try {
    const parsed = parseAccessCode(rawCode);
    if (!parsed || parsed.kind !== 'privilege') {
      return { ok: false, status: 400, code: 'privilege_code_invalid', error: '特权码格式无效' };
    }

    await ensureAccessControlTables(env.DB);
    const db = drizzle(env.DB);
    const codeRow = await db
      .select()
      .from(accessCodes)
      .where(and(eq(accessCodes.id, parsed.id), eq(accessCodes.kind, 'privilege')))
      .get();

    if (!codeRow) {
      await verifyPassword(parsed.secret, '0'.repeat(32), '0'.repeat(64));
      return { ok: false, status: 404, code: 'privilege_code_invalid', error: '特权码无效' };
    }
    if (!(await verifyPassword(parsed.secret, codeRow.codeSalt, codeRow.codeHash))) {
      return { ok: false, status: 404, code: 'privilege_code_invalid', error: '特权码无效' };
    }
    matchedSecret = true;

    const status = computeAccessCodeStatus(codeRow);
    if (status !== 'active') {
      return { ok: false, ...DEAD_PRIVILEGE_ERRORS[status] };
    }

    const policy = await getAuthPolicy(env, { fresh: true });
    const cap = policy.privilegeMaxUsers;
    const now = Date.now();

    // 原子绑定备用通道特权：保留已有子管理员 permissions_json，人数满帽/重复绑定/并发竞争绝不空烧特权码。
    const batchResults = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user_access_grants (
           user_id, permissions_json, fallback_enabled, fallback_granted_at, fallback_code_id, updated_at, updated_by
         )
         SELECT ?, '[]', 1, ?, ?, ?, 'privilege-code'
         WHERE NOT EXISTS (
           SELECT 1 FROM user_access_grants WHERE user_id = ? AND fallback_enabled = 1
         )
         AND (SELECT COUNT(*) FROM user_access_grants WHERE fallback_enabled = 1) < ?
         AND EXISTS (
           SELECT 1 FROM access_codes
           WHERE id = ? AND kind = 'privilege'
             AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)
             AND use_count < max_uses
         )
         ON CONFLICT(user_id) DO UPDATE SET
           fallback_enabled = 1,
           fallback_granted_at = excluded.fallback_granted_at,
           fallback_code_id = excluded.fallback_code_id,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by
         WHERE user_access_grants.fallback_enabled = 0
           AND (SELECT COUNT(*) FROM user_access_grants WHERE fallback_enabled = 1) < ?
           AND EXISTS (
             SELECT 1 FROM access_codes
             WHERE id = ? AND kind = 'privilege'
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
               AND use_count < max_uses
           )
         RETURNING user_id`
      ).bind(
        authUser.id, now, parsed.id, now,
        authUser.id, cap, parsed.id, now,
        cap, parsed.id, now
      ),
      env.DB.prepare(
        `UPDATE access_codes
         SET use_count = use_count + 1, last_used_at = ?
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM user_access_grants
             WHERE user_id = ? AND fallback_enabled = 1
               AND fallback_code_id = ? AND fallback_granted_at = ?
           )`
      ).bind(now, parsed.id, authUser.id, parsed.id, now),
      env.DB.prepare(
        `INSERT INTO access_code_redemptions (code_id, kind, user_id, username, redeemed_at, ip_hash)
         SELECT ?, 'privilege', ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM user_access_grants
           WHERE user_id = ? AND fallback_enabled = 1
             AND fallback_code_id = ? AND fallback_granted_at = ?
         )`
      ).bind(parsed.id, authUser.id, authUser.username, now, ipHash, authUser.id, parsed.id, now),
    ]);

    const granted = ((batchResults[0]?.results as Array<{ user_id: number }> | undefined)?.length ?? 0) > 0;
    if (!granted) {
      const existingGrant = await db
        .select({ fallbackEnabled: userAccessGrants.fallbackEnabled })
        .from(userAccessGrants)
        .where(eq(userAccessGrants.userId, authUser.id))
        .get();
      if (existingGrant?.fallbackEnabled) {
        return {
          ok: false,
          status: 409,
          code: 'already_has_privilege',
          error: '当前账号已拥有备用通道权限',
        };
      }
      const freshCode = await db.select().from(accessCodes).where(eq(accessCodes.id, parsed.id)).get();
      const freshStatus = freshCode ? computeAccessCodeStatus(freshCode) : 'revoked';
      if (freshStatus !== 'active') {
        return { ok: false, ...DEAD_PRIVILEGE_ERRORS[freshStatus] };
      }
      const currentCount = await countPrivilegeUsers(env.DB);
      if (currentCount >= cap) {
        return {
          ok: false,
          status: 409,
          code: 'privilege_cap_reached',
          error: '备用通道授权人数已达上限',
        };
      }
      return { ok: false, status: 409, code: 'privilege_redeem_conflict', error: '兑换未成功，请稍后重试' };
    }

    const fullUser = await db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        passwordHash: users.passwordHash,
        passwordSalt: users.passwordSalt,
        permissions: userAccessGrants.permissionsJson,
        fallbackEnabled: userAccessGrants.fallbackEnabled,
      })
      .from(users)
      .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
      .where(eq(users.id, authUser.id))
      .get();

    if (fullUser) {
      await upsertFallbackUserSnapshot(env, {
        id: fullUser.id,
        username: fullUser.username,
        displayName: fullUser.displayName,
        passwordHash: fullUser.passwordHash,
        passwordSalt: fullUser.passwordSalt,
        fallbackEnabled: true,
        updatedAt: now,
      }).catch(() => {});
      return { ok: true, user: toPublicUser(fullUser) };
    }

    return {
      ok: true,
      user: toPublicUser({ ...authUser, fallbackEnabled: true }),
    };
  } finally {
    if (matchedSecret) {
      for (const fn of refunds) await fn();
    }
  }
}

// ---------------------------------------------------------------------------
// RBAC Role & Direct Fallback Grant Management
// ---------------------------------------------------------------------------

export async function updateUserRoleAndPermissions(
  env: WorkerBindings,
  targetUserId: number,
  body: { role?: unknown; permissions?: unknown },
  principal: AdminPrincipal
): Promise<
  | { ok: true; user: { id: number; username: string; role: 'admin' | 'user'; permissions: AdminPermission[] } }
  | { ok: false; status: 400 | 403 | 404; error: string }
> {
  if (body.role === 'super_admin') {
    return { ok: false, status: 400, error: '不允许将其他账号设置为超级管理员' };
  }
  if (body.role !== 'admin' && body.role !== 'user') {
    return { ok: false, status: 400, error: '无效的角色值（仅支持 admin / user）' };
  }
  if (principal.user && principal.user.id === targetUserId) {
    return { ok: false, status: 400, error: '不能修改当前登录账号自己的角色' };
  }

  let permissions: AdminPermission[] = [];
  if (body.role === 'admin') {
    if (body.permissions !== undefined) {
      if (!Array.isArray(body.permissions)) {
        return { ok: false, status: 400, error: 'permissions 必须为字符串数组' };
      }
      for (const item of body.permissions) {
        if (typeof item !== 'string' || !VALID_PERMISSIONS.has(item)) {
          return { ok: false, status: 400, error: `包含未知权限标识：${String(item)}` };
        }
      }
      permissions = normalizeAdminPermissions(body.permissions);
    }
  } else {
    permissions = [];
  }

  await ensureAccessControlTables(env.DB);
  const db = drizzle(env.DB);
  const target = await db
    .select({ id: users.id, username: users.username, role: users.role })
    .from(users)
    .where(eq(users.id, targetUserId))
    .get();
  if (!target) {
    return { ok: false, status: 404, error: '未找到指定用户' };
  }
  if (isSuperAdminUser(target)) {
    return { ok: false, status: 403, error: '超级管理员角色与权限不可修改' };
  }

  const now = Date.now();
  const permissionsJson = JSON.stringify(permissions);
  const updatedBy = principal.label.slice(0, 64);

  // 注意：绝不触碰 fallback_enabled；提升为子管理员不会自动获得备用通道权限。
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(body.role, targetUserId),
    env.DB.prepare(
      `INSERT INTO user_access_grants (user_id, permissions_json, fallback_enabled, updated_at, updated_by)
       VALUES (?, ?, 0, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         permissions_json = excluded.permissions_json,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`
    ).bind(targetUserId, permissionsJson, now, updatedBy),
  ]);

  return {
    ok: true,
    user: {
      id: target.id,
      username: target.username,
      role: body.role,
      permissions,
    },
  };
}

export async function updateUserFallbackGrant(
  env: WorkerBindings,
  targetUserId: number,
  enabled: boolean,
  updatedBy: string
): Promise<
  | {
      ok: true;
      user: {
        id: number;
        username: string;
        fallbackEnabled: boolean;
        fallbackGrantedAt: number | null;
      };
    }
  | { ok: false; status: 400 | 403 | 404 | 409; code?: string; error: string }
> {
  await ensureAccessControlTables(env.DB);
  const db = drizzle(env.DB);
  const target = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      passwordHash: users.passwordHash,
      passwordSalt: users.passwordSalt,
    })
    .from(users)
    .where(eq(users.id, targetUserId))
    .get();
  if (!target) {
    return { ok: false, status: 404, error: '未找到指定用户' };
  }
  if (isSuperAdminUser(target)) {
    if (!enabled) {
      return { ok: false, status: 403, error: '超级管理员始终拥有备用通道权限，不能撤销' };
    }
    return {
      ok: true,
      user: {
        id: target.id,
        username: target.username,
        fallbackEnabled: true,
        fallbackGrantedAt: null,
      },
    };
  }

  const now = Date.now();
  const actor = updatedBy.slice(0, 64);

  if (enabled) {
    const policy = await getAuthPolicy(env, { fresh: true });
    const cap = policy.privilegeMaxUsers;
    const res = await env.DB.prepare(
      `INSERT INTO user_access_grants (
         user_id, permissions_json, fallback_enabled, fallback_granted_at, fallback_code_id, updated_at, updated_by
       )
       SELECT ?, '[]', 1, ?, NULL, ?, ?
       WHERE (
         EXISTS (SELECT 1 FROM user_access_grants WHERE user_id = ? AND fallback_enabled = 1)
         OR (SELECT COUNT(*) FROM user_access_grants WHERE fallback_enabled = 1) < ?
       )
       ON CONFLICT(user_id) DO UPDATE SET
         fallback_enabled = 1,
         fallback_granted_at = COALESCE(user_access_grants.fallback_granted_at, excluded.fallback_granted_at),
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by
       RETURNING fallback_granted_at`
    )
      .bind(targetUserId, now, now, actor, targetUserId, cap)
      .all<{ fallback_granted_at: number | null }>();

    const row = res.results?.[0];
    if (!row) {
      return {
        ok: false,
        status: 409,
        code: 'privilege_cap_reached',
        error: '备用通道授权人数已达上限',
      };
    }

    await upsertFallbackUserSnapshot(env, {
      id: target.id,
      username: target.username,
      displayName: target.displayName,
      passwordHash: target.passwordHash,
      passwordSalt: target.passwordSalt,
      fallbackEnabled: true,
      updatedAt: now,
    }).catch(() => {});

    return {
      ok: true,
      user: {
        id: target.id,
        username: target.username,
        fallbackEnabled: true,
        fallbackGrantedAt: row.fallback_granted_at ?? now,
      },
    };
  }

  // Revoke fallback privilege + immediately purge DO auth snapshot mirror & all DO sessions/devices.
  await env.DB.prepare(
    `UPDATE user_access_grants
     SET fallback_enabled = 0, fallback_granted_at = NULL, fallback_code_id = NULL,
         updated_at = ?, updated_by = ?
     WHERE user_id = ?`
  )
    .bind(now, actor, targetUserId)
    .run();

  await purgeFallbackUser(env, targetUserId).catch(() => {});

  return {
    ok: true,
    user: {
      id: target.id,
      username: target.username,
      fallbackEnabled: false,
      fallbackGrantedAt: null,
    },
  };
}
