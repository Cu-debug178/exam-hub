import { Hono } from 'hono';
import type {
  AccessCodeKind,
  AccessCodeStatus,
  AdminQuotaInspectionResponse,
  D1DegradePolicyMode,
  D1QuotaMetric,
  QuotaAlertLevel,
  SyncStorageMode,
} from '../../shared/types';
import {
  countPrivilegeUsers,
  createAccessCode,
  getAccessCodeById,
  getAuthPolicy,
  listAccessCodes,
  listCodeRedemptions,
  listPrivilegeUsers,
  revokeAccessCode,
  saveAuthPolicy,
  updateUserFallbackGrant,
  updateUserRoleAndPermissions,
} from '../lib/access-codes';
import {
  hasAdminPermission,
  requireAdminPermission,
  requireSuperAdmin,
} from '../lib/admin-auth';
import { getFallbackStatus } from '../lib/admin-fallback-session';
import { triggerManualDrain } from '../lib/auto-drain';
import { getBackupStatus } from '../lib/backup-stash';
import {
  getD1BudgetState,
  getSyncStorageModeInfo,
  setDegradeOverride,
  setSyncStorageMode,
} from '../lib/d1-budget';
import type { AdminPrincipal, WorkerAppEnv } from '../types';

const VALID_CODE_KINDS = new Set<string>(['all', 'invite', 'privilege']);
const VALID_CODE_STATUSES = new Set<string>(['all', 'active', 'exhausted', 'expired', 'revoked']);
const VALID_DEGRADE_MODES = new Set<string>(['auto', 'normal', 'saver', 'local_only']);
const VALID_STORAGE_MODES = new Set<string>(['bucket', 'legacy']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function allowedCodeKinds(principal: AdminPrincipal): AccessCodeKind[] {
  const out: AccessCodeKind[] = [];
  if (hasAdminPermission(principal, 'invite:create')) out.push('invite');
  if (hasAdminPermission(principal, 'privilege:grant')) out.push('privilege');
  return out;
}

function requiredPermissionForKind(kind: AccessCodeKind) {
  return kind === 'invite' ? ('invite:create' as const) : ('privilege:grant' as const);
}

function buildQuotaMetric(
  used: number,
  limit: number,
  level: 0 | 1 | 2 | 3,
  known: boolean
): D1QuotaMetric {
  const ratio = limit > 0 ? Math.round((used / limit) * 10000) / 10000 : 0;
  return { used, limit, ratio, level, known };
}

function computeAlertLevel(
  reachable: boolean | null,
  budgetLevel: number,
  readLevel: number,
  writeLevel: number
): QuotaAlertLevel {
  if (reachable === false) return 'exhausted';
  const max = Math.max(budgetLevel, readLevel, writeLevel);
  if (max >= 3) return 'critical';
  if (max === 2) return 'tight';
  if (max === 1) return 'elevated';
  return 'normal';
}

export const adminCodesRoutes = new Hono<WorkerAppEnv>()
  // -------------------------------------------------------------------------
  // Registration Policy & Privilege Cap
  // -------------------------------------------------------------------------
  .get('/registration-policy', requireAdminPermission('invite:create', 'privilege:grant'), async (c) => {
    const [policy, privilegeUsersCount] = await Promise.all([
      getAuthPolicy(c.env, { fresh: true }),
      countPrivilegeUsers(c.env.DB),
    ]);
    return c.json(
      {
        registrationMode: policy.registrationMode,
        privilegeMaxUsers: policy.privilegeMaxUsers,
        requireLoginToAccess: Boolean(policy.requireLoginToAccess),
        accessNotice: policy.accessNotice ?? '',
        privilegeUsersCount,
        updatedAt: policy.updatedAt,
        updatedBy: policy.updatedBy,
      },
      200
    );
  })
  .put('/registration-policy', requireSuperAdmin, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainRecord(body)) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const principal = c.get('adminPrincipal');
    const saved = await saveAuthPolicy(
      c.env,
      {
        registrationMode: body.registrationMode,
        privilegeMaxUsers: body.privilegeMaxUsers,
        requireLoginToAccess: body.requireLoginToAccess,
        accessNotice: body.accessNotice,
      },
      principal.label
    );
    if (!saved.ok) {
      return c.json({ error: saved.error }, 400);
    }
    const privilegeUsersCount = await countPrivilegeUsers(c.env.DB);
    return c.json(
      {
        ok: true,
        policy: {
          ...saved.policy,
          privilegeUsersCount,
        },
      },
      200
    );
  })
  // -------------------------------------------------------------------------
  // Unified Invite / Privilege Access Codes (Kind-Scoped RBAC)
  // -------------------------------------------------------------------------
  .get('/codes', requireAdminPermission('invite:create', 'privilege:grant'), async (c) => {
    const principal = c.get('adminPrincipal');
    const rawKind = (c.req.query('kind') || 'all').trim();
    const rawStatus = (c.req.query('status') || 'all').trim();
    if (!VALID_CODE_KINDS.has(rawKind)) {
      return c.json({ error: '无效的 kind 参数' }, 400);
    }
    if (!VALID_CODE_STATUSES.has(rawStatus)) {
      return c.json({ error: '无效的 status 参数' }, 400);
    }

    const kind = rawKind as 'all' | AccessCodeKind;
    const allowed = allowedCodeKinds(principal);
    if (kind !== 'all' && !allowed.includes(kind)) {
      return c.json(
        {
          error: '当前账号缺少对应类型的码管理权限',
          requiredPermissions: [requiredPermissionForKind(kind)],
        },
        403
      );
    }

    const codes = await listAccessCodes(c.env, {
      kind,
      status: rawStatus as 'all' | AccessCodeStatus,
      allowedKinds: allowed,
    });
    return c.json({ codes }, 200);
  })
  .post('/codes', requireAdminPermission('invite:create', 'privilege:grant'), async (c) => {
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainRecord(body)) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const kind = body.kind;
    if (kind !== 'invite' && kind !== 'privilege') {
      return c.json({ error: '无效的码类型（仅支持 invite / privilege）' }, 400);
    }
    const required = requiredPermissionForKind(kind);
    if (!hasAdminPermission(principal, required)) {
      return c.json(
        {
          error: '当前账号缺少生成该类型码的管理权限',
          requiredPermissions: [required],
        },
        403
      );
    }

    const created = await createAccessCode(
      c.env,
      {
        kind,
        maxUses: body.maxUses,
        expiresInHours: body.expiresInHours,
        expiresInDays: body.expiresInDays,
        note: body.note,
      },
      principal
    );
    if (!created.ok) {
      return c.json({ error: created.error }, created.status);
    }
    return c.json({ ok: true, plaintext: created.plaintext, code: created.code }, 201);
  })
  .post('/codes/:id/revoke', requireAdminPermission('invite:create', 'privilege:grant'), async (c) => {
    const principal = c.get('adminPrincipal');
    const id = c.req.param('id').trim();
    if (!id) return c.json({ error: '无效的码 ID' }, 400);

    const existing = await getAccessCodeById(c.env, id);
    if (!existing) return c.json({ error: '未找到指定码' }, 404);

    const required = requiredPermissionForKind(existing.kind);
    if (!hasAdminPermission(principal, required)) {
      return c.json(
        {
          error: '当前账号缺少作废该类型码的管理权限',
          requiredPermissions: [required],
        },
        403
      );
    }

    const rawText = await c.req.text().catch(() => '');
    let body: Record<string, unknown> = {};
    if (rawText.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json({ error: '请求格式错误' }, 400);
      }
      if (!isPlainRecord(parsed)) return c.json({ error: '请求格式错误' }, 400);
      body = parsed;
    }

    const revokeBoundUser =
      body.revokeBoundUser === true || c.req.query('revokeBoundUser') === '1';
    const updated = await revokeAccessCode(c.env, id, {
      revokeBoundUser,
      updatedBy: principal.label,
    });
    if (!updated) return c.json({ error: '未找到指定码' }, 404);
    return c.json({ ok: true, code: updated }, 200);
  })
  .get('/codes/:id/redemptions', requireAdminPermission('invite:create', 'privilege:grant'), async (c) => {
    const principal = c.get('adminPrincipal');
    const id = c.req.param('id').trim();
    if (!id) return c.json({ error: '无效的码 ID' }, 400);

    const existing = await getAccessCodeById(c.env, id);
    if (!existing) return c.json({ error: '未找到指定码' }, 404);

    const required = requiredPermissionForKind(existing.kind);
    if (!hasAdminPermission(principal, required)) {
      return c.json(
        {
          error: '当前账号缺少查看该类型码核销记录的权限',
          requiredPermissions: [required],
        },
        403
      );
    }

    const redemptions = await listCodeRedemptions(c.env, { codeId: existing.id });
    return c.json({ redemptions }, 200);
  })
  .get('/code-redemptions', requireAdminPermission('invite:create', 'privilege:grant'), async (c) => {
    const principal = c.get('adminPrincipal');
    const rawKind = (c.req.query('kind') || 'all').trim();
    if (!VALID_CODE_KINDS.has(rawKind)) {
      return c.json({ error: '无效的 kind 参数' }, 400);
    }
    const kind = rawKind as 'all' | AccessCodeKind;
    const allowed = allowedCodeKinds(principal);
    if (kind !== 'all' && !allowed.includes(kind)) {
      return c.json(
        {
          error: '当前账号缺少查看该类型核销记录的权限',
          requiredPermissions: [requiredPermissionForKind(kind)],
        },
        403
      );
    }
    const rawLimit = Number(c.req.query('limit') || 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 100;
    const redemptions = await listCodeRedemptions(c.env, {
      kind,
      allowedKinds: allowed,
      limit,
    });
    return c.json({ redemptions }, 200);
  })
  .get('/privilege-users', requireAdminPermission('privilege:grant'), async (c) => {
    const [users, policy] = await Promise.all([
      listPrivilegeUsers(c.env),
      getAuthPolicy(c.env, { fresh: true }),
    ]);
    return c.json({ users, maxUsers: policy.privilegeMaxUsers }, 200);
  })
  // -------------------------------------------------------------------------
  // User RBAC Role & Direct Fallback Privilege Grant
  // -------------------------------------------------------------------------
  .put('/users/:id/role', requireSuperAdmin, async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainRecord(body)) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const res = await updateUserRoleAndPermissions(
      c.env,
      userId,
      { role: body.role, permissions: body.permissions },
      c.get('adminPrincipal')
    );
    if (!res.ok) {
      return c.json({ error: res.error }, res.status);
    }
    return c.json({ ok: true, user: res.user }, 200);
  })
  .put('/users/:id/fallback', requireAdminPermission('privilege:grant'), async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainRecord(body) || typeof body.enabled !== 'boolean') {
      return c.json({ error: '请求体必须包含布尔值 enabled' }, 400);
    }
    const principal = c.get('adminPrincipal');
    const res = await updateUserFallbackGrant(c.env, userId, body.enabled, principal.label);
    if (!res.ok) {
      return c.json(
        { error: res.error, ...(res.code ? { code: res.code } : {}) },
        res.status
      );
    }
    return c.json({ ok: true, user: res.user }, 200);
  })
  // -------------------------------------------------------------------------
  // Ops Quota Inspection & Manual Auto-Drain Trigger (Never 500 when D1 down!)
  // -------------------------------------------------------------------------
  .get('/ops/quota', requireAdminPermission('ops:refresh'), async (c) => {
    const refreshGraphQL = c.req.query('refresh') === '1';
    const [budget, storageInfo] = await Promise.all([
      getD1BudgetState(c.env, { fresh: true, refreshGraphQL }),
      getSyncStorageModeInfo(c.env, { fresh: true }),
    ]);

    let reachable: boolean | null = null;
    if (budget.level < 3 && budget.degrade.effectiveMode !== 'local_only') {
      try {
        if (c.env.DB) {
          await c.env.DB.prepare('SELECT 1').first();
          reachable = true;
        } else {
          reachable = false;
        }
      } catch {
        reachable = false;
      }
    }

    const [staging, fbStatus, policy] = await Promise.all([
      getBackupStatus(c.env.OPS_KV).catch(() => ({
        config: { providers: [] },
        kvBound: Boolean(c.env.OPS_KV),
        pendingCount: 0,
        oldestAt: null,
        lastStash: null,
        lastReplay: null,
      })),
      getFallbackStatus(c.env).catch(() => null),
      getAuthPolicy(c.env, { kvFirst: true }).catch(() => ({
        registrationMode: 'open' as const,
        privilegeMaxUsers: 20,
        updatedAt: 0,
        updatedBy: '',
      })),
    ]);

    let privilegeUsersBound = fbStatus?.mirrorUsers ?? 0;
    if (reachable !== false && budget.level < 3 && budget.degrade.effectiveMode !== 'local_only' && c.env.DB) {
      try {
        privilegeUsersBound = await countPrivilegeUsers(c.env.DB);
      } catch {
        // D1 异常时退回 DO 镜像计数，绝不让巡检接口 500。
      }
    }

    const readMetric = buildQuotaMetric(
      budget.rowsRead,
      budget.readLimit,
      budget.readLevel,
      budget.readKnown
    );
    const writeMetric = buildQuotaMetric(
      budget.rowsWritten ?? 0,
      budget.writeLimit,
      budget.writeLevel,
      budget.writeKnown
    );
    const alertLevel = computeAlertLevel(
      reachable,
      budget.level,
      readMetric.level,
      writeMetric.level
    );

    const payload: AdminQuotaInspectionResponse = {
      serverTime: Date.now(),
      alertLevel,
      d1: {
        date: budget.date,
        updatedAt: budget.updatedAt,
        reachable,
        budgetLevel: budget.level,
        read: readMetric,
        write: writeMetric,
        source: budget.source,
        degrade: budget.degrade,
        storageMode: storageInfo.mode,
        storageUpdatedAt: storageInfo.updatedAt,
        storageUpdatedBy: storageInfo.updatedBy,
        graphqlConfigured: budget.graphqlConfigured,
      },
      staging: {
        kvBound: staging.kvBound,
        pendingCount: staging.pendingCount,
        oldestAt: staging.oldestAt,
        lastStash: staging.lastStash,
        lastReplay: staging.lastReplay,
      },
      fallback: {
        coordinatorBound: Boolean(c.env.BACKUP_COORDINATOR),
        active: Boolean(
          fbStatus &&
            (fbStatus.pendingSyncUsers > 0 ||
              fbStatus.pendingCheckpoints > 0 ||
              fbStatus.activeSessions > 0 ||
              fbStatus.activeDevices > 0 ||
              fbStatus.drain?.pending)
        ),
        pendingSyncUsers: fbStatus?.pendingSyncUsers ?? 0,
        pendingSyncChanges: fbStatus?.pendingSyncChanges ?? 0,
        pendingCheckpoints: fbStatus?.pendingCheckpoints ?? 0,
        activeSessions: fbStatus?.activeSessions ?? 0,
        activeDevices: fbStatus?.activeDevices ?? 0,
        mirrorUsers: fbStatus?.mirrorUsers ?? 0,
        privilegeUsersBound,
        privilegeMaxUsers: policy.privilegeMaxUsers,
        drain: fbStatus?.drain ?? null,
      },
    };
    return c.json(payload, 200);
  })
  .put('/ops/degrade', requireSuperAdmin, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainRecord(body) || typeof body.mode !== 'string' || !VALID_DEGRADE_MODES.has(body.mode)) {
      return c.json({ error: '无效的降级档位（可选 auto / normal / saver / local_only）' }, 400);
    }
    try {
      const budget = await setDegradeOverride(
        c.env,
        body.mode as D1DegradePolicyMode,
        c.get('adminPrincipal').label
      );
      return c.json({ ok: true, degrade: budget.degrade, budgetLevel: budget.level }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '保存降级档位失败' }, 503);
    }
  })
  .put('/ops/storage-mode', requireSuperAdmin, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainRecord(body) || typeof body.mode !== 'string' || !VALID_STORAGE_MODES.has(body.mode)) {
      return c.json({ error: '无效的存储引擎（可选 bucket / legacy）' }, 400);
    }
    try {
      const info = await setSyncStorageMode(
        c.env,
        body.mode as SyncStorageMode,
        c.get('adminPrincipal').label
      );
      return c.json(
        { ok: true, storageMode: info.mode, updatedAt: info.updatedAt, updatedBy: info.updatedBy },
        200
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '切换存储引擎失败' }, 503);
    }
  })
  .post('/ops/drain', requireSuperAdmin, async (c) => {
    const scheduled = await triggerManualDrain(c.env);
    return c.json({ ok: true, scheduled }, 200);
  });
