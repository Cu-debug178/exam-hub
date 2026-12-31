import { and, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { EditTrustMode, GovernanceConfig, SharedBankStatus } from '../../shared/types';
import { contentEdits, sharedBanks, userEditOverrides, users } from '../db/schema';
import { requireAdminPermission, requireSuperAdmin } from '../lib/admin-auth';
import {
  deleteSiteCopyOverride,
  ensureGovernanceTables,
  listSiteCopyRecords,
  loadGovernanceConfig,
  saveGovernanceConfig,
  setUserEditTrustMode,
  upsertSiteCopyOverride,
} from '../lib/governance';
import { getSharedBankById, SHARED_BANK_ID_RE } from '../lib/shared-banks-store';
import type { WorkerAppEnv } from '../types';
import { applyContentEditToTarget } from './edits';

const VALID_TRUST = new Set<EditTrustMode>(['default', 'trusted_direct', 'banned']);

export const adminGovernanceRoutes = new Hono<WorkerAppEnv>()
  .get('/config', requireSuperAdmin, async (c) => {
    const config = await loadGovernanceConfig(c.env, { fresh: true });
    return c.json({ config }, 200);
  })
  .put('/config', requireSuperAdmin, async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<GovernanceConfig> | null;
    if (!body || typeof body !== 'object') return c.json({ error: '请求格式错误' }, 400);
    const config = await saveGovernanceConfig(c.env, body, c.get('adminPrincipal').label);
    return c.json({ ok: true, config }, 200);
  })
  .get('/users', requireSuperAdmin, async (c) => {
    await ensureGovernanceTables(c.env.DB);
    const rows = await drizzle(c.env.DB)
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        trustMode: userEditOverrides.trustMode,
      })
      .from(users)
      .leftJoin(userEditOverrides, eq(userEditOverrides.userId, users.id));
    return c.json(
      {
        users: rows.map((r) => ({
          id: r.id,
          username: r.username,
          displayName: r.displayName,
          role: r.role,
          trustMode: (r.trustMode ?? 'default') as EditTrustMode,
        })),
      },
      200
    );
  })
  .put('/users/:id/trust', requireSuperAdmin, async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isSafeInteger(userId) || userId < 1) return c.json({ error: '用户 ID 无效' }, 400);
    const body = (await c.req.json().catch(() => null)) as { trustMode?: unknown } | null;
    const trustMode = body?.trustMode as EditTrustMode;
    if (!VALID_TRUST.has(trustMode)) return c.json({ error: '无效的信任模式' }, 400);
    await setUserEditTrustMode(c.env, userId, trustMode, c.get('adminPrincipal').label);
    return c.json({ ok: true, userId, trustMode }, 200);
  })
  .get('/edits', requireAdminPermission('edit:review'), async (c) => {
    await ensureGovernanceTables(c.env.DB);
    const principal = c.get('adminPrincipal');
    const isSuper = principal.role === 'super_admin';
    const statusParam = (c.req.query('status') ?? '').trim();
    const conditions = [];
    if (statusParam && ['pending', 'applied', 'rejected', 'reverted'].includes(statusParam)) {
      conditions.push(eq(contentEdits.status, statusParam as 'pending' | 'applied' | 'rejected' | 'reverted'));
    }
    if (!isSuper) {
      conditions.push(eq(contentEdits.isPrivateSubject, 0));
    }
    const rows = await drizzle(c.env.DB)
      .select()
      .from(contentEdits)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(contentEdits.createdAt))
      .limit(150);
    return c.json(
      {
        edits: rows.map((r) => ({ ...r, isPrivateSubject: Boolean(r.isPrivateSubject) })),
      },
      200
    );
  })
  .post('/edits/:id/approve', requireAdminPermission('edit:review'), async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: '无效的记录 ID' }, 400);
    await ensureGovernanceTables(c.env.DB);
    const row = await drizzle(c.env.DB).select().from(contentEdits).where(eq(contentEdits.id, id)).get();
    if (!row) return c.json({ error: '记录不存在' }, 404);
    const principal = c.get('adminPrincipal');
    if (row.isPrivateSubject && principal.role !== 'super_admin') {
      return c.json({ error: '私有科目修改仅限超级管理员审批' }, 403);
    }
    if (row.status !== 'pending') return c.json({ error: '仅待复核记录可通过' }, 409);

    const applied = await applyContentEditToTarget(
      c.env,
      {
        level: row.level,
        targetType: row.targetType,
        targetKey: row.targetKey,
        field: row.field,
        afterJson: row.afterJson,
        baseVersion: row.baseVersion,
      },
      principal.label
    );
    if (!applied.ok) return c.json({ error: applied.error }, 400);

    await drizzle(c.env.DB)
      .update(contentEdits)
      .set({
        status: 'applied',
        reviewedBy: principal.label,
        reviewedAt: Date.now(),
        moderationReason: row.moderationReason ? `${row.moderationReason}（已人工通过）` : '管理员审批通过',
      })
      .where(eq(contentEdits.id, id));
    return c.json({ ok: true, id, status: 'applied' }, 200);
  })
  .post('/edits/:id/reject', requireAdminPermission('edit:review'), async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: '无效的记录 ID' }, 400);
    const body = (await c.req.json().catch(() => null)) as { reason?: string } | null;
    await ensureGovernanceTables(c.env.DB);
    const row = await drizzle(c.env.DB).select().from(contentEdits).where(eq(contentEdits.id, id)).get();
    if (!row) return c.json({ error: '记录不存在' }, 404);
    const principal = c.get('adminPrincipal');
    if (row.isPrivateSubject && principal.role !== 'super_admin') {
      return c.json({ error: '私有科目修改仅限超级管理员驳回' }, 403);
    }
    await drizzle(c.env.DB)
      .update(contentEdits)
      .set({
        status: 'rejected',
        reviewedBy: principal.label,
        reviewedAt: Date.now(),
        moderationReason: (body?.reason?.trim() || '管理员驳回').slice(0, 240),
      })
      .where(eq(contentEdits.id, id));
    return c.json({ ok: true, id, status: 'rejected' }, 200);
  })
  // 精准单题/单字段回滚：直接把 beforeJson 打补丁到当前最新数据，不受 admin_bank_history 仅留 3 版限制。
  .post('/edits/:id/revert', requireAdminPermission('edit:review'), async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: '无效的记录 ID' }, 400);
    await ensureGovernanceTables(c.env.DB);
    const row = await drizzle(c.env.DB).select().from(contentEdits).where(eq(contentEdits.id, id)).get();
    if (!row) return c.json({ error: '记录不存在' }, 404);
    const principal = c.get('adminPrincipal');
    if ((row.isPrivateSubject || row.level === 'L3') && principal.role !== 'super_admin') {
      return c.json({ error: '该回滚操作仅限超级管理员' }, 403);
    }
    if (row.status !== 'applied') return c.json({ error: '仅已生效记录可回滚' }, 409);

    const applied = await applyContentEditToTarget(
      c.env,
      {
        level: row.level,
        targetType: row.targetType,
        targetKey: row.targetKey,
        field: row.field,
        afterJson: row.level === 'L3' ? 'null' : row.beforeJson,
      },
      principal.label
    );
    if (!applied.ok) return c.json({ error: applied.error }, 400);

    await drizzle(c.env.DB)
      .update(contentEdits)
      .set({ status: 'reverted', revertedAt: Date.now(), reviewedBy: principal.label })
      .where(eq(contentEdits.id, id));
    return c.json({ ok: true, id, status: 'reverted' }, 200);
  })
  .get('/shared-banks', requireAdminPermission('edit:review'), async (c) => {
    await ensureGovernanceTables(c.env.DB);
    const statusParam = (c.req.query('status') ?? '').trim();
    const cond =
      statusParam && ['pending', 'published', 'rejected', 'hidden'].includes(statusParam)
        ? eq(sharedBanks.status, statusParam as SharedBankStatus)
        : undefined;
    const rows = await drizzle(c.env.DB)
      .select({
        id: sharedBanks.id,
        sharedTitle: sharedBanks.sharedTitle,
        subjectId: sharedBanks.subjectId,
        placement: sharedBanks.placement,
        contributorUserId: sharedBanks.contributorUserId,
        contributorName: sharedBanks.contributorName,
        summaryJson: sharedBanks.summaryJson,
        status: sharedBanks.status,
        reviewNote: sharedBanks.reviewNote,
        aiConfidence: sharedBanks.aiConfidence,
        reviewedBy: sharedBanks.reviewedBy,
        version: sharedBanks.version,
        createdAt: sharedBanks.createdAt,
        updatedAt: sharedBanks.updatedAt,
      })
      .from(sharedBanks)
      .where(cond)
      .orderBy(desc(sharedBanks.updatedAt))
      .limit(200);
    return c.json({ banks: rows.map((r) => ({ ...r.summaryJson, ...r, aiConfidence: r.aiConfidence ?? null })) }, 200);
  })
  .post('/shared-banks/:id/:action', requireAdminPermission('edit:review'), async (c) => {
    const id = c.req.param('id').trim();
    const action = c.req.param('action');
    if (!SHARED_BANK_ID_RE.test(id)) return c.json({ error: '共享题库 ID 无效' }, 400);
    if (!['approve', 'reject', 'hide'].includes(action)) return c.json({ error: '无效操作' }, 400);
    const body = (await c.req.json().catch(() => null)) as { note?: string } | null;
    const existing = await getSharedBankById(c.env, id);
    if (!existing) return c.json({ error: '共享题库不存在' }, 404);
    const nextStatus: SharedBankStatus =
      action === 'approve' ? 'published' : action === 'reject' ? 'rejected' : 'hidden';
    const note = (body?.note?.trim() || (action === 'approve' ? '管理员审核通过' : action === 'hide' ? '管理员已下架' : '管理员驳回')).slice(0, 240);
    const now = Date.now();
    await drizzle(c.env.DB)
      .update(sharedBanks)
      .set({
        status: nextStatus,
        reviewNote: note,
        reviewedBy: c.get('adminPrincipal').label,
        summaryJson: { ...existing, status: nextStatus, reviewNote: note, reviewedBy: c.get('adminPrincipal').label, updatedAt: now },
        updatedAt: now,
      })
      .where(eq(sharedBanks.id, id));
    return c.json({ ok: true, id, status: nextStatus }, 200);
  })
  .delete('/shared-banks/:id', requireSuperAdmin, async (c) => {
    const id = c.req.param('id').trim();
    if (!SHARED_BANK_ID_RE.test(id)) return c.json({ error: '共享题库 ID 无效' }, 400);
    await drizzle(c.env.DB).delete(sharedBanks).where(eq(sharedBanks.id, id));
    return c.json({ ok: true }, 200);
  })
  .get('/site-copy', requireSuperAdmin, async (c) => {
    const records = await listSiteCopyRecords(c.env);
    return c.json({ items: records }, 200);
  })
  .put('/site-copy', requireSuperAdmin, async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      copyKey?: unknown;
      defaultText?: unknown;
      overrideText?: unknown;
    } | null;
    if (
      typeof body?.copyKey !== 'string' ||
      !body.copyKey.trim() ||
      typeof body.overrideText !== 'string' ||
      !body.overrideText.trim()
    ) {
      return c.json({ error: '请填写有效的文案键与覆写内容' }, 400);
    }
    await upsertSiteCopyOverride(
      c.env,
      body.copyKey.trim().slice(0, 128),
      typeof body.defaultText === 'string' ? body.defaultText.slice(0, 500) : '',
      body.overrideText.trim().slice(0, 500),
      c.get('adminPrincipal').label
    );
    return c.json({ ok: true }, 200);
  })
  .delete('/site-copy/:key', requireSuperAdmin, async (c) => {
    const key = decodeURIComponent(c.req.param('key')).trim();
    if (!key) return c.json({ error: '缺少文案键' }, 400);
    await deleteSiteCopyOverride(c.env, key);
    return c.json({ ok: true }, 200);
  });
