import { desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { validFenluPayload } from '../../shared/fenlu';
import type { EditLevel, EditTargetType, ExamBank, Question } from '../../shared/types';
import { contentEdits, sharedBanks } from '../db/schema';
import { requireAuth } from '../lib/auth';
import {
  loadAdminConfigWithMetaFromD1,
  resolveRawBankForAdmin,
  saveAdminConfigToD1,
  saveBankOverrideWithHistory,
} from '../lib/bank-store';
import {
  consumeGovernanceQuota,
  deleteSiteCopyOverride,
  ensureGovernanceTables,
  loadGovernanceConfig,
  refundGovernanceQuota,
  resolveUserEditCapabilities,
  upsertSiteCopyOverride,
} from '../lib/governance';
import { moderateEditSubmission, stripExternalMedia } from '../lib/moderation';
import { PRIVATE_SUBJECT_IDS } from '../lib/private-banks';
import { buildSharedSummary, getSharedBankById, SHARED_BANK_ID_RE } from '../lib/shared-banks-store';
import { listSubjectKeys } from '../lib/subject-keys';
import type { WorkerAppEnv, WorkerBindings } from '../types';

const limitEditBody = bodyLimit({
  maxSize: 128 * 1024,
  onError: (c) => c.json({ error: '编辑内容过大' }, 413),
});

const VALID_LEVELS = new Set<EditLevel>(['L1', 'L2', 'L3']);
const VALID_TARGETS = new Set<EditTargetType>([
  'question',
  'shared_question',
  'subject',
  'bank',
  'preset',
  'shared_bank',
  'site_copy',
]);

async function isPrivateSubject(env: WorkerBindings, subjectId: string): Promise<boolean> {
  if (!subjectId) return false;
  if (PRIVATE_SUBJECT_IDS.has(subjectId)) return true;
  const keys = await listSubjectKeys(env).catch(() => []);
  return keys.some((k) => k.subjectId === subjectId);
}

export function applyFieldToQuestion(q: Question, field: string, value: unknown): { ok: true; next: Question; beforeText: string; afterText: string } | { ok: false; error: string } {
  const next: Question = structuredClone(q);
  if (field === 'stem') {
    if (typeof value !== 'string' || !value.trim() || value.length > 20000) return { ok: false, error: '题干不能为空且不超过 20000 字' };
    const beforeText = q.stem;
    next.stem = value.trim();
    return { ok: true, next, beforeText, afterText: next.stem };
  }
  if (field === 'topic') {
    if (typeof value !== 'string' || value.length > 128) return { ok: false, error: '章节名不超过 128 字' };
    const beforeText = q.topic;
    next.topic = value.trim();
    return { ok: true, next, beforeText, afterText: next.topic };
  }
  if (field === 'examTag') {
    if (typeof value !== 'string' || value.length > 64) return { ok: false, error: '考点标签不超过 64 字' };
    const beforeText = q.examTag ?? '';
    next.examTag = value.trim() || undefined;
    return { ok: true, next, beforeText, afterText: next.examTag ?? '' };
  }
  if (field === 'tags') {
    const arr = Array.isArray(value)
      ? value.filter((x): x is string => typeof x === 'string').map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 12)
      : typeof value === 'string'
        ? value.split(/[,，、\n]/).map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 12)
        : null;
    if (!arr) return { ok: false, error: '标签格式无效' };
    const beforeText = (q.tags ?? []).join('、');
    next.tags = arr;
    return { ok: true, next, beforeText, afterText: arr.join('、') };
  }
  if (field === 'correctAnswer') {
    if (typeof value === 'string') {
      const cleaned = value.trim();
      if (!cleaned || cleaned.length > 12000) return { ok: false, error: '答案格式无效' };
      next.correctAnswer = cleaned;
    } else if (Array.isArray(value) && value.every((x) => typeof x === 'string')) {
      const arr = value.map((s) => s.trim()).filter(Boolean);
      if (!arr.length || arr.length > 64) return { ok: false, error: '答案数组无效' };
      next.correctAnswer = arr;
    } else {
      return { ok: false, error: '答案类型无效' };
    }
    return {
      ok: true,
      next,
      beforeText: JSON.stringify(q.correctAnswer),
      afterText: JSON.stringify(next.correctAnswer),
    };
  }
  if (field === 'brief') {
    if (typeof value !== 'string' || value.length > 4000) return { ok: false, error: '速记不超过 4000 字' };
    next.answerFormats = { ...next.answerFormats, brief: value.trim() };
    return { ok: true, next, beforeText: q.answerFormats?.brief ?? '', afterText: next.answerFormats.brief };
  }
  if (field === 'detail') {
    if (typeof value !== 'string' || value.length > 12000) return { ok: false, error: '解析不超过 12000 字' };
    next.answerFormats = { ...next.answerFormats, detail: value.trim() };
    return { ok: true, next, beforeText: q.answerFormats?.detail ?? '', afterText: next.answerFormats.detail };
  }
  if (field === 'points') {
    const arr = Array.isArray(value)
      ? value.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean).slice(0, 50)
      : typeof value === 'string'
        ? value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 50)
        : null;
    if (!arr) return { ok: false, error: '分点答案格式无效' };
    next.answerFormats = { ...next.answerFormats, points: arr };
    return {
      ok: true,
      next,
      beforeText: (q.answerFormats?.points ?? []).join('\n'),
      afterText: arr.join('\n'),
    };
  }
  if (field.startsWith('option:')) {
    const key = field.slice(7).trim();
    if (!next.options) return { ok: false, error: '该题没有选项' };
    const idx = next.options.findIndex((o) => o.key === key);
    if (idx === -1) return { ok: false, error: `找不到选项 ${key}` };
    if (typeof value !== 'string' || !value.trim() || value.length > 4000) {
      return { ok: false, error: '选项内容不能为空且不超过 4000 字' };
    }
    const beforeText = next.options[idx].text;
    next.options[idx] = { ...next.options[idx], text: value.trim() };
    return { ok: true, next, beforeText, afterText: next.options[idx].text };
  }
  return { ok: false, error: `不支持的字段：${field}` };
}

export async function applyContentEditToTarget(
  env: WorkerBindings,
  edit: {
    level: EditLevel;
    targetType: EditTargetType;
    targetKey: string;
    field: string;
    afterJson: string;
    baseVersion?: string;
  },
  actor: string
): Promise<{ ok: true; newVersion?: string } | { ok: false; error: string }> {
  const afterVal: unknown = JSON.parse(edit.afterJson);

  if (edit.targetType === 'question') {
    const sep = edit.targetKey.indexOf(':');
    if (sep <= 0) return { ok: false, error: 'targetKey 格式无效' };
    const bankId = edit.targetKey.slice(0, sep);
    const qid = edit.targetKey.slice(sep + 1);
    const req = new Request('https://exam.local/internal-edit');
    const resolved = await resolveRawBankForAdmin(req, env, bankId);
    if (!resolved) return { ok: false, error: '题库不存在' };
    const idx = resolved.bank.questions.findIndex((q) => q.id === qid);
    if (idx === -1) return { ok: false, error: '题目不存在' };
    const updatedQ = afterVal as Question;
    if (updatedQ.type === 'fenlu' && !validFenluPayload(resolved.bank.subjectId, updatedQ)) {
      return { ok: false, error: '分录题修改后不符合代码块空位与答案数组规范' };
    }
    const nextBank: ExamBank = {
      ...resolved.bank,
      questions: resolved.bank.questions.map((q, i) => (i === idx ? updatedQ : q)),
    };
    const saved = await saveBankOverrideWithHistory(
      env,
      {
        bankId: resolved.bank.id,
        bank: resolved.bank,
        override: resolved.override,
        staticBank: resolved.staticBank,
        baseVersion: resolved.baseVersion,
      },
      nextBank,
      { summary: `共创纠错 ${qid}`, updatedBy: actor }
    );
    return { ok: true, newVersion: String(saved.version) };
  }

  if (edit.targetType === 'shared_question') {
    const sep = edit.targetKey.indexOf(':');
    if (sep <= 0) return { ok: false, error: 'targetKey 格式无效' };
    const bankId = edit.targetKey.slice(0, sep);
    const qid = edit.targetKey.slice(sep + 1);
    const item = await getSharedBankById(env, bankId);
    if (!item) return { ok: false, error: '共享题库不存在' };
    const idx = item.bank.questions.findIndex((q) => q.id === qid);
    if (idx === -1) return { ok: false, error: '题目不存在' };
    const updatedQ = afterVal as Question;
    if (updatedQ.type === 'fenlu' && !validFenluPayload(item.subjectId || item.id, updatedQ, { allowAnySubject: true })) {
      return { ok: false, error: '分录题修改后不符合规范' };
    }
    const nextQuestions = item.bank.questions.map((q, i) => (i === idx ? updatedQ : q));
    const nextVersion = item.version + 1;
    const now = Date.now();
    const nextBank: ExamBank = { ...item.bank, version: nextVersion, questions: nextQuestions };
    const nextSummary = buildSharedSummary({
      id: item.id,
      sharedTitle: item.sharedTitle,
      subjectId: item.subjectId,
      placement: item.placement,
      contributorUserId: item.contributorUserId,
      contributorName: item.contributorName,
      questions: nextQuestions,
      status: item.status,
      reviewNote: item.reviewNote,
      aiConfidence: item.aiConfidence,
      reviewedBy: item.reviewedBy,
      version: nextVersion,
      createdAt: item.createdAt,
      updatedAt: now,
    });
    await drizzle(env.DB)
      .update(sharedBanks)
      .set({ bankJson: JSON.stringify(nextBank), summaryJson: nextSummary, version: nextVersion, updatedAt: now })
      .where(eq(sharedBanks.id, bankId));
    return { ok: true, newVersion: String(nextVersion) };
  }

  if (edit.targetType === 'shared_bank') {
    const item = await getSharedBankById(env, edit.targetKey);
    if (!item) return { ok: false, error: '共享题库不存在' };
    const text = typeof afterVal === 'string' ? afterVal.trim().slice(0, 40) : '';
    if (text.length < 2) return { ok: false, error: '共享书名需为 2–40 字' };
    const nextVersion = item.version + 1;
    const now = Date.now();
    const nextBank: ExamBank = { ...item.bank, title: text, version: nextVersion };
    const nextSummary = buildSharedSummary({
      ...item,
      sharedTitle: text,
      questions: item.bank.questions,
      version: nextVersion,
      updatedAt: now,
    });
    await drizzle(env.DB)
      .update(sharedBanks)
      .set({ sharedTitle: text, bankJson: JSON.stringify(nextBank), summaryJson: nextSummary, version: nextVersion, updatedAt: now })
      .where(eq(sharedBanks.id, item.id));
    return { ok: true, newVersion: String(nextVersion) };
  }

  if (edit.targetType === 'subject' || edit.targetType === 'bank' || edit.targetType === 'preset') {
    const text = typeof afterVal === 'string' ? afterVal.trim().slice(0, 200) : '';
    const { config, updatedAt } = await loadAdminConfigWithMetaFromD1(env);
    const nextConfig = structuredClone(config);
    if (edit.targetType === 'subject') {
      if (edit.field === 'name') {
        if (!text) return { ok: false, error: '科目名称不能为空' };
        nextConfig.subjectNames = { ...(nextConfig.subjectNames ?? {}), [edit.targetKey]: text };
      } else if (edit.field === 'description') {
        nextConfig.subjectDescriptions = { ...(nextConfig.subjectDescriptions ?? {}), [edit.targetKey]: text };
      } else return { ok: false, error: '不支持的科目字段' };
    } else if (edit.targetType === 'bank') {
      if (!text) return { ok: false, error: '题库标题不能为空' };
      nextConfig.bankTitles = { ...(nextConfig.bankTitles ?? {}), [edit.targetKey]: text };
    } else {
      const prev = nextConfig.presetMeta?.[edit.targetKey] ?? {};
      nextConfig.presetMeta = {
        ...(nextConfig.presetMeta ?? {}),
        [edit.targetKey]: edit.field === 'title' ? { ...prev, title: text } : { ...prev, description: text },
      };
    }
    const saved = await saveAdminConfigToD1(env, nextConfig, updatedAt);
    return { ok: true, newVersion: String(saved.configVersion) };
  }

  if (edit.targetType === 'site_copy') {
    if (afterVal === null) {
      await deleteSiteCopyOverride(env, edit.targetKey);
      return { ok: true };
    }
    const payload = afterVal as { defaultText?: string; overrideText?: string };
    if (typeof payload?.overrideText !== 'string') return { ok: false, error: '文案内容无效' };
    await upsertSiteCopyOverride(
      env,
      edit.targetKey,
      typeof payload.defaultText === 'string' ? payload.defaultText : '',
      payload.overrideText,
      actor
    );
    return { ok: true };
  }

  return { ok: false, error: '未知目标类型' };
}

export const editsRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth)
  .get('/mine', async (c) => {
    await ensureGovernanceTables(c.env.DB);
    const user = c.get('authUser');
    const rows = await drizzle(c.env.DB)
      .select()
      .from(contentEdits)
      .where(eq(contentEdits.submitterUserId, user.id))
      .orderBy(desc(contentEdits.createdAt))
      .limit(50);
    return c.json(
      {
        items: rows.map((r) => ({ ...r, isPrivateSubject: Boolean(r.isPrivateSubject) })),
      },
      200
    );
  })
  .post('/', limitEditBody, async (c) => {
    const user = c.get('authUser');
    const isSuper = user.role === 'super_admin';
    const body = (await c.req.json().catch(() => null)) as {
      level?: unknown;
      targetType?: unknown;
      targetKey?: unknown;
      field?: unknown;
      value?: unknown;
      defaultText?: unknown;
      revertToDefault?: unknown;
      reason?: unknown;
    } | null;
    if (!body) return c.json({ error: '请求格式错误' }, 400);

    const level = body.level as EditLevel;
    const targetType = body.targetType as EditTargetType;
    const targetKey = typeof body.targetKey === 'string' ? body.targetKey.trim().slice(0, 200) : '';
    const field = typeof body.field === 'string' ? body.field.trim().slice(0, 64) : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    if (!VALID_LEVELS.has(level) || !VALID_TARGETS.has(targetType) || !targetKey || !field) {
      return c.json({ error: '编辑参数无效' }, 400);
    }

    const caps = await resolveUserEditCapabilities(c.env, user);
    const perm = isSuper ? 'direct' : caps[level];
    if (perm === 'off') {
      return c.json({ error: caps.trustMode === 'banned' ? '你的就地编辑权限已被暂停' : `当前账号无权编辑 ${level} 级内容` }, 403);
    }

    await ensureGovernanceTables(c.env.DB);
    const config = await loadGovernanceConfig(c.env);

    let beforeJson = '""';
    let afterJson = '""';
    let beforeText = '';
    let afterText = '';
    let contextSnippet = '';
    let baseVersion = '';
    let privateFlag = false;

    if (targetType === 'question' || targetType === 'shared_question') {
      if (level !== 'L1') return c.json({ error: '题目修改必须使用 L1 级别' }, 400);
      const sep = targetKey.indexOf(':');
      if (sep <= 0) return c.json({ error: 'targetKey 必须为 bankId:qid' }, 400);
      const bankId = targetKey.slice(0, sep);
      const qid = targetKey.slice(sep + 1);

      let bank: ExamBank | null = null;
      let subjectId = '';
      if (targetType === 'shared_question') {
        if (!SHARED_BANK_ID_RE.test(bankId)) return c.json({ error: '共享题库 ID 无效' }, 400);
        const item = await getSharedBankById(c.env, bankId);
        if (!item) return c.json({ error: '共享题库不存在' }, 404);
        if (!isSuper && !config.allowUserEditSharedBanks && item.contributorUserId !== user.id) {
          return c.json({ error: '当前策略暂不允许他人编辑共享题库' }, 403);
        }
        bank = item.bank;
        subjectId = item.subjectId || item.id;
        baseVersion = String(item.version);
      } else {
        const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
        if (!resolved) return c.json({ error: '题库不存在' }, 404);
        bank = resolved.bank;
        subjectId = bank.subjectId;
        baseVersion = String(resolved.baseVersion);
        privateFlag = await isPrivateSubject(c.env, subjectId);
        if (privateFlag && !isSuper && !config.allowUserEditPrivateSubjects) {
          return c.json({ error: '当前策略不允许修改私有科目题目' }, 403);
        }
      }
      const q = bank.questions.find((item) => item.id === qid);
      if (!q) return c.json({ error: '题目不存在' }, 404);

      const safeValue =
        !isSuper && typeof body.value === 'string'
          ? stripExternalMedia(body.value)
          : !isSuper && Array.isArray(body.value)
            ? body.value.map((v) => (typeof v === 'string' ? stripExternalMedia(v) : v))
            : body.value;
      const applied = applyFieldToQuestion(q, field, safeValue);
      if (!applied.ok) return c.json({ error: applied.error }, 400);
      if (applied.next.type === 'fenlu' && !validFenluPayload(subjectId, applied.next, { allowAnySubject: targetType === 'shared_question' })) {
        return c.json({ error: '分录题修改不符合代码块连续空位与单行答案数组规范' }, 400);
      }
      beforeJson = JSON.stringify(q);
      afterJson = JSON.stringify(applied.next);
      beforeText = applied.beforeText;
      afterText = applied.afterText;
      contextSnippet = `题干：${q.stem.slice(0, 400)}`;
    } else if (targetType === 'subject' || targetType === 'bank' || targetType === 'preset' || targetType === 'shared_bank') {
      if (level !== 'L2') return c.json({ error: '目录与元信息修改必须使用 L2 级别' }, 400);
      if (typeof body.value !== 'string' || body.value.length > 200) {
        return c.json({ error: '文案无效或超过 200 字' }, 400);
      }
      const val = stripExternalMedia(body.value.trim());
      if (targetType === 'shared_bank') {
        const item = await getSharedBankById(c.env, targetKey);
        if (!item) return c.json({ error: '共享题库不存在' }, 404);
        beforeText = item.sharedTitle;
        baseVersion = String(item.version);
      } else {
        const meta = await loadAdminConfigWithMetaFromD1(c.env);
        baseVersion = String(meta.updatedAt);
        if (targetType === 'subject') {
          beforeText = field === 'description'
            ? (meta.config.subjectDescriptions?.[targetKey] ?? '')
            : (meta.config.subjectNames?.[targetKey] ?? '');
          privateFlag = await isPrivateSubject(c.env, targetKey);
        } else if (targetType === 'bank') {
          beforeText = meta.config.bankTitles?.[targetKey] ?? '';
        } else {
          const prev = meta.config.presetMeta?.[targetKey];
          beforeText = (field === 'title' ? prev?.title : prev?.description) ?? '';
        }
      }
      afterText = val;
      beforeJson = JSON.stringify(beforeText);
      afterJson = JSON.stringify(afterText);
    } else {
      if (level !== 'L3') return c.json({ error: '界面文案修改必须使用 L3 级别' }, 400);
      const defaultText = typeof body.defaultText === 'string' ? body.defaultText.slice(0, 500) : '';
      if (body.revertToDefault === true) {
        beforeJson = JSON.stringify(defaultText);
        afterJson = 'null';
        beforeText = '';
        afterText = defaultText;
      } else {
        if (typeof body.value !== 'string' || !body.value.trim() || body.value.length > 500) {
          return c.json({ error: '文案内容不能为空且不超过 500 字' }, 400);
        }
        afterText = stripExternalMedia(body.value.trim());
        beforeText = defaultText;
        beforeJson = JSON.stringify(defaultText);
        afterJson = JSON.stringify({ defaultText, overrideText: afterText });
      }
    }

    if (!isSuper) {
      const quota = await consumeGovernanceQuota(c.env, user.id, 'inline_edit', false);
      if (!quota.ok) {
        return c.json({ error: `今日编辑提交次数已达上限（${quota.limit} 次）` }, 429);
      }
    }

    const moderation =
      perm === 'direct'
        ? { decision: 'approve' as const, status: 'applied' as const, reason: isSuper ? '超级管理员直改' : '授权直改', confidence: 1 }
        : await moderateEditSubmission(c.env, config, {
            level,
            targetType,
            field,
            beforeText,
            afterText,
            reason,
            contextSnippet,
          });

    let finalStatus = moderation.status;
    let finalReason = moderation.reason;
    if (moderation.decision === 'approve') {
      const applyRes = await applyContentEditToTarget(
        c.env,
        { level, targetType, targetKey, field, afterJson, baseVersion },
        isSuper ? user.username : `user:${user.username}`
      );
      if (!applyRes.ok) {
        await refundGovernanceQuota(c.env, user.id, 'inline_edit').catch(() => {});
        return c.json({ error: applyRes.error }, 400);
      }
    } else if (moderation.decision === 'reject') {
      finalStatus = 'rejected';
    } else {
      finalStatus = 'pending';
    }

    const now = Date.now();
    const inserted = await drizzle(c.env.DB)
      .insert(contentEdits)
      .values({
        level,
        targetType,
        targetKey,
        field,
        beforeJson,
        afterJson,
        reason,
        submitterUserId: user.id,
        submitterName: user.displayName || user.username,
        submitterRole: user.role,
        status: finalStatus,
        moderationDecision: moderation.decision,
        moderationReason: finalReason,
        aiConfidence: moderation.confidence,
        baseVersion,
        reviewedBy: moderation.decision === 'approve' ? (perm === 'direct' ? user.username : 'AI') : '',
        isPrivateSubject: privateFlag ? 1 : 0,
        createdAt: now,
        reviewedAt: moderation.decision === 'approve' || moderation.decision === 'reject' ? now : null,
      })
      .returning({ id: contentEdits.id })
      .get();

    return c.json(
      {
        ok: true,
        id: inserted?.id ?? 0,
        status: finalStatus,
        decision: moderation.decision,
        reason: finalReason,
        aiConfidence: moderation.confidence,
      },
      finalStatus === 'rejected' ? 200 : 201
    );
  });
