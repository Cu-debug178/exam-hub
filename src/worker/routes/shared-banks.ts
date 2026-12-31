import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { sharedBanks } from '../db/schema';
import { checkAccessGate } from '../lib/access-gate';
import { isSuperAdminRequest } from '../lib/admin-auth';
import { requireAuth, resolveAuthUser } from '../lib/auth';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
  consumeGovernanceQuota,
  ensureGovernanceTables,
  loadGovernanceConfig,
  refundGovernanceQuota,
} from '../lib/governance';
import { moderateSharedBankSubmission } from '../lib/moderation';
import {
  buildSharedExamBank,
  buildSharedSummary,
  countUserSharedBanks,
  getSharedBankById,
  listContributorSharedBankSummaries,
  listPublishedSharedBankSummaries,
  newSharedBankId,
  SHARED_BANK_ID_RE,
  validateSharedBankPayload,
} from '../lib/shared-banks-store';
import type { WorkerAppEnv } from '../types';

const limitSharedBody = bodyLimit({
  maxSize: 820 * 1024,
  onError: (c) => c.json({ error: '共享题库请求体超过 800 KiB 上限' }, 413),
});

export const sharedBankRoutes = new Hono<WorkerAppEnv>()
  .get('/', async (c) => {
    const gate = await checkAccessGate(c.req.raw, c.env);
    if (!gate.allowed) {
      return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401);
    }
    const enabled = await isFeatureEnabled(c.env, 'shared_banks_enabled').catch(() => true);
    if (!enabled) {
      return c.json({ banks: [], mine: [], enabled: false }, 200);
    }
    const subjectId = (c.req.query('subjectId') ?? '').trim() || undefined;
    const user = await resolveAuthUser(c.req.raw, c.env, { readOnly: true }).catch(() => null);
    const [banks, mine] = await Promise.all([
      listPublishedSharedBankSummaries(c.env, subjectId),
      user ? listContributorSharedBankSummaries(c.env, user.id).catch(() => []) : Promise.resolve([]),
    ]);
    return c.json({ banks, mine, enabled: true }, 200);
  })
  .get('/:id', async (c) => {
    const gate = await checkAccessGate(c.req.raw, c.env);
    if (!gate.allowed) {
      return c.json({ error: gate.error, code: 'auth_required', registrationMode: gate.registrationMode }, 401);
    }
    const id = c.req.param('id').trim();
    if (!SHARED_BANK_ID_RE.test(id)) return c.json({ error: '共享题库 ID 无效' }, 400);
    const item = await getSharedBankById(c.env, id);
    if (!item) return c.json({ error: '共享题库不存在' }, 404);
    if (item.status !== 'published') {
      const user = await resolveAuthUser(c.req.raw, c.env, { readOnly: true }).catch(() => null);
      const isOwner = user?.id === item.contributorUserId;
      const isSuper = await isSuperAdminRequest(c.req.raw, c.env, { allowBearer: true }).catch(() => false);
      if (!isOwner && !isSuper) return c.json({ error: '该共享题库暂未公开' }, 404);
    }
    return c.json(item.bank, 200);
  })
  .post('/', requireAuth, limitSharedBody, async (c) => {
    const user = c.get('authUser');
    const isSuper = user.role === 'super_admin';
    if (!isSuper && !(await isFeatureEnabled(c.env, 'shared_banks_enabled').catch(() => true))) {
      return c.json({ error: '共享题库功能已暂停' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: '请求格式错误' }, 400);

    const parsed = validateSharedBankPayload({
      sharedTitle: body.sharedTitle ?? body.title,
      subjectId: body.subjectId,
      placement: body.placement,
      questions: body.questions,
    });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);

    await ensureGovernanceTables(c.env.DB);
    const config = await loadGovernanceConfig(c.env);
    if (!isSuper) {
      const currentCount = await countUserSharedBanks(c.env, user.id);
      if (currentCount >= config.sharedBankMaxPerUser) {
        return c.json({ error: `每位用户最多共享 ${config.sharedBankMaxPerUser} 本题库，请先删除旧的后再上传` }, 429);
      }
      const quota = await consumeGovernanceQuota(c.env, user.id, 'shared_upload', false);
      if (!quota.ok) {
        return c.json({ error: `今日共享上传次数已达上限（${quota.limit} 次）` }, 429);
      }
    }

    const moderation = isSuper
      ? { decision: 'approve' as const, status: 'published' as const, reason: '超级管理员直发', confidence: 1 }
      : await moderateSharedBankSubmission(c.env, config, {
          sharedTitle: parsed.sharedTitle,
          questions: parsed.questions,
        });

    if (moderation.decision === 'reject') {
      await refundGovernanceQuota(c.env, user.id, 'shared_upload').catch(() => {});
      return c.json({ error: moderation.reason, status: 'rejected' }, 400);
    }

    const id = newSharedBankId();
    const now = Date.now();
    const bank = buildSharedExamBank(
      { id, sharedTitle: parsed.sharedTitle, subjectId: parsed.subjectId, version: 1 },
      parsed.questions
    );
    const summary = buildSharedSummary({
      id,
      sharedTitle: parsed.sharedTitle,
      subjectId: parsed.subjectId,
      placement: parsed.placement,
      contributorUserId: user.id,
      contributorName: user.displayName || user.username,
      questions: parsed.questions,
      status: moderation.status,
      reviewNote: moderation.reason,
      aiConfidence: moderation.confidence,
      reviewedBy: moderation.decision === 'approve' ? (isSuper ? user.username : 'AI') : '',
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    await drizzle(c.env.DB).insert(sharedBanks).values({
      id,
      sharedTitle: parsed.sharedTitle,
      subjectId: parsed.subjectId,
      placement: parsed.placement,
      contributorUserId: user.id,
      contributorName: user.displayName || user.username,
      bankJson: JSON.stringify(bank),
      summaryJson: summary,
      status: moderation.status,
      reviewNote: moderation.reason,
      aiConfidence: moderation.confidence,
      reviewedBy: moderation.decision === 'approve' ? (isSuper ? user.username : 'AI') : '',
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    return c.json({ ok: true, id, status: moderation.status, reason: moderation.reason, summary }, 201);
  })
  .put('/:id', requireAuth, limitSharedBody, async (c) => {
    const user = c.get('authUser');
    const id = c.req.param('id').trim();
    if (!SHARED_BANK_ID_RE.test(id)) return c.json({ error: '共享题库 ID 无效' }, 400);
    const existing = await getSharedBankById(c.env, id);
    if (!existing) return c.json({ error: '共享题库不存在' }, 404);
    const isSuper = user.role === 'super_admin';
    if (existing.contributorUserId !== user.id && !isSuper) {
      return c.json({ error: '只能更新自己上传的共享题库' }, 403);
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: '请求格式错误' }, 400);
    const parsed = validateSharedBankPayload({
      sharedTitle: body.sharedTitle ?? body.title ?? existing.sharedTitle,
      subjectId: body.subjectId ?? existing.subjectId,
      placement: body.placement ?? existing.placement,
      questions: body.questions ?? existing.bank.questions,
    });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);

    const config = await loadGovernanceConfig(c.env);
    const moderation = isSuper
      ? { decision: 'approve' as const, status: 'published' as const, reason: '超级管理员直改', confidence: 1 }
      : await moderateSharedBankSubmission(c.env, config, {
          sharedTitle: parsed.sharedTitle,
          questions: parsed.questions,
        });
    if (moderation.decision === 'reject') {
      return c.json({ error: moderation.reason, status: 'rejected' }, 400);
    }

    const nextVersion = existing.version + 1;
    const now = Date.now();
    const bank = buildSharedExamBank(
      { id, sharedTitle: parsed.sharedTitle, subjectId: parsed.subjectId, version: nextVersion },
      parsed.questions
    );
    const summary = buildSharedSummary({
      id,
      sharedTitle: parsed.sharedTitle,
      subjectId: parsed.subjectId,
      placement: parsed.placement,
      contributorUserId: existing.contributorUserId,
      contributorName: existing.contributorName,
      questions: parsed.questions,
      status: moderation.status,
      reviewNote: moderation.reason,
      aiConfidence: moderation.confidence,
      reviewedBy: moderation.decision === 'approve' ? (isSuper ? user.username : 'AI') : '',
      version: nextVersion,
      createdAt: existing.createdAt,
      updatedAt: now,
    });

    await drizzle(c.env.DB)
      .update(sharedBanks)
      .set({
        sharedTitle: parsed.sharedTitle,
        subjectId: parsed.subjectId,
        placement: parsed.placement,
        bankJson: JSON.stringify(bank),
        summaryJson: summary,
        status: moderation.status,
        reviewNote: moderation.reason,
        aiConfidence: moderation.confidence,
        reviewedBy: moderation.decision === 'approve' ? (isSuper ? user.username : 'AI') : '',
        version: nextVersion,
        updatedAt: now,
      })
      .where(eq(sharedBanks.id, id));

    return c.json({ ok: true, id, status: moderation.status, reason: moderation.reason, summary }, 200);
  })
  .delete('/:id', requireAuth, async (c) => {
    const user = c.get('authUser');
    const id = c.req.param('id').trim();
    if (!SHARED_BANK_ID_RE.test(id)) return c.json({ error: '共享题库 ID 无效' }, 400);
    const existing = await getSharedBankById(c.env, id);
    if (!existing) return c.json({ error: '共享题库不存在' }, 404);
    if (existing.contributorUserId !== user.id && user.role !== 'super_admin') {
      return c.json({ error: '只能删除自己上传的共享题库' }, 403);
    }
    await drizzle(c.env.DB).delete(sharedBanks).where(eq(sharedBanks.id, id));
    return c.json({ ok: true }, 200);
  });
