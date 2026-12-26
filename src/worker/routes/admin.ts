import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { ExamBank, Question } from '../../shared/types';
import {
  adminBanks,
  aiQuota,
  aiUsage,
  passwordResetCodes,
  questionStates,
  sessions,
  userSettings,
  users,
} from '../db/schema';
import { getAiDefaults, setAiDefaults, todayUtc8 } from '../lib/ai-quota';
import { getFeatureFlags, isFeatureFlagKey, setFeatureFlag } from '../lib/feature-flags';
import {
  buildAdminCookieHeader,
  createAdminCookieHeader,
  isAdminSecretConfigured,
  requireAdminAuth,
  resolveAdminPrincipal,
  verifyAdminSecretInput,
} from '../lib/admin-auth';
import {
  createAnnouncement,
  deleteAnnouncement,
  isAnnouncementLiveAt,
  listActivePublicAnnouncements,
  listAllAdminAnnouncements,
  repushAnnouncement,
  updateAnnouncement,
  validateAnnouncementPayload,
} from '../lib/announcements';
import {
  ensureAdminTables,
  isAdminConfigWrite,
  isPlainObject,
  listBankHistoryFromD1,
  normalizeQuestionType,
  resolveAdminFullCatalog,
  resolveRawBankForAdmin,
  rollbackBankOverride,
  saveAdminConfigToD1,
  saveBankOverrideWithHistory,
  validateBankWidgetsMap,
  validateBlueprintPool,
  validateExamBankPayload,
  validateExamBlueprintPayload,
  validateQuestionWidgets,
  validateSingleQuestion,
} from '../lib/bank-store';
import {
  ensurePasswordResetTable,
  generateResetCode,
  hashResetCode,
  normalizeResetCode,
  RESET_CODE_TTL_MS,
} from '../lib/password-reset';
import { buildAdminTelemetryReport } from '../lib/telemetry';
import {
  createLimitedSubjectKey, getSubjectKeyAdminOverview, keySubjects,
  resetSubjectAccess, revokeLimitedSubjectKey, setSubjectKey,
} from '../lib/subject-key-admin';
import { randomKeyPart } from '../../shared/key-format';
import { claimSlot, withKeyStore } from '../lib/key-store';
import type { WorkerAppEnv } from '../types';
import { adminFeedbackRoutes } from './feedback';

interface AdminUserSummaryRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  created_at: string;
  synced_exams: number | null;
  question_states: number | null;
  mistake_count: number | null;
  mastered_count: number | null;
  last_sync_at: number | null;
  active_sessions?: number | null;
}

interface TopMistakeRow {
  exam_id: string;
  qid: string;
  mistake_users: number | null;
  total_attempts: number | null;
  last_updated: number | null;
}

const protectedAdminRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAdminAuth)
  .route('/feedback', adminFeedbackRoutes)
  // -------------------------------------------------------------------------
  // 1. Overview Dashboard: Catalog stats + D1 user/state stats + Top 10 Mistakes
  // -------------------------------------------------------------------------
  .get('/overview', async (c) => {
    const principal = c.get('adminPrincipal');
    const db = drizzle(c.env.DB);
    const now = Date.now();

    const [catalogData, dbStats, activeAnnouncements] = await Promise.all([
      resolveAdminFullCatalog(c.req.raw, c.env),
      db.batch([
        db.select({ count: sql<number>`count(*)` }).from(users),
        db
          .select({ count: sql<number>`count(*)` })
          .from(sessions)
          .where(gt(sessions.expiresAt, now)),
        db.select({ count: sql<number>`count(*)` }).from(questionStates),
        db
          .select({ count: sql<number>`count(*)` })
          .from(questionStates)
          .where(eq(questionStates.isMistake, 1)),
        db
          .select({ count: sql<number>`count(*)` })
          .from(questionStates)
          .where(eq(questionStates.isMastered, 1)),
      ]),
      listActivePublicAnnouncements(c.env, now),
    ]);

    const [
      totalUsersRes,
      activeSessionsRes,
      totalQuestionStatesRes,
      totalMistakeMarksRes,
      totalMasteredMarksRes,
    ] = dbStats;

    let totalProgressRows = 0;
    try {
      const legacyCount = await c.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM user_progress WHERE exam_id NOT LIKE '\\_eh\\_%' ESCAPE '\\'"
      ).first<{ cnt: number }>();
      totalProgressRows = Number(legacyCount?.cnt || 0);
    } catch {
      totalProgressRows = 0;
    }

    // 近 14 天活跃度：按北京时间（UTC+8）切日，用户群体在中国大陆，避免凌晨数据被算到前一天。
    const DAY_MS = 86_400_000;
    const TZ_OFFSET_MS = 8 * 3_600_000;
    const ACTIVITY_DAYS = 14;
    const todayIdx = Math.floor((now + TZ_OFFSET_MS) / DAY_MS);
    const activitySince = (todayIdx - (ACTIVITY_DAYS - 1)) * DAY_MS - TZ_OFFSET_MS;

    const [topMistakeRows, userRows, activityRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT exam_id, qid,
                SUM(CASE WHEN is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_users,
                COUNT(*) AS total_attempts,
                MAX(updated_at) AS last_updated
         FROM question_states
         GROUP BY exam_id, qid
         HAVING mistake_users > 0
         ORDER BY mistake_users DESC, last_updated DESC
         LIMIT 10`
      ).all<TopMistakeRow>(),
      c.env.DB.prepare(
        `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
                COUNT(DISTINCT qs.exam_id) AS synced_exams,
                COUNT(qs.qid) AS question_states,
                SUM(CASE WHEN qs.is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_count,
                SUM(CASE WHEN qs.is_mastered = 1 THEN 1 ELSE 0 END) AS mastered_count,
                MAX(
                  COALESCE(MAX(qs.updated_at), 0),
                  COALESCE(MAX(us.updated_at), 0)
                ) AS last_sync_at
         FROM users u
         LEFT JOIN question_states qs ON qs.user_id = u.id
         LEFT JOIN user_settings us ON us.user_id = u.id
         GROUP BY u.id
         ORDER BY u.id ASC
         LIMIT 200`
      ).all<AdminUserSummaryRow>(),
      c.env.DB.prepare(
        `SELECT CAST((updated_at + ?1) / ?2 AS INTEGER) AS day_idx,
                COUNT(*) AS records,
                COUNT(DISTINCT user_id) AS active_users
         FROM question_states
         WHERE updated_at >= ?3
         GROUP BY day_idx`
      )
        .bind(TZ_OFFSET_MS, DAY_MS, activitySince)
        .all<{ day_idx: number; records: number; active_users: number }>(),
    ]);

    const activityMap = new Map<number, { records: number; users: number }>();
    for (const row of activityRows.results || []) {
      activityMap.set(Number(row.day_idx), {
        records: Number(row.records || 0),
        users: Number(row.active_users || 0),
      });
    }
    const activity = Array.from({ length: ACTIVITY_DAYS }, (_, i) => {
      const idx = todayIdx - (ACTIVITY_DAYS - 1) + i;
      const hit = activityMap.get(idx);
      // 返回该日 00:00（UTC+8）对应的 UTC 毫秒，前端按本地时区格式化日期标签。
      return { dayStart: idx * DAY_MS - TZ_OFFSET_MS, records: hit?.records ?? 0, users: hit?.users ?? 0 };
    });

    let totalBanks = 0;
    let totalQuestions = 0;
    let overriddenBanks = 0;
    const bankTitleMap = new Map<string, string>();
    const questionLookup = new Map<string, Question>();

    for (const subj of catalogData.subjects) {
      for (const b of subj.banks) {
        totalBanks += 1;
        totalQuestions += b.questionCount;
        if (b.isOverridden) overriddenBanks += 1;
        bankTitleMap.set(b.id, b.title);
      }
    }
    for (const [bankId, bank] of catalogData.allBanks.entries()) {
      for (const q of bank.questions) {
        questionLookup.set(`${bankId}\u001f${q.id}`, q);
      }
    }

    const topMistakes = (topMistakeRows.results || []).map((row) => {
      const q = questionLookup.get(`${row.exam_id}\u001f${row.qid}`);
      return {
        bankId: row.exam_id,
        bankTitle: bankTitleMap.get(row.exam_id) ?? row.exam_id,
        qid: row.qid,
        type: q ? normalizeQuestionType(q.type) : 'short',
        topic: q?.topic ?? '未知章节',
        stem: q ? q.stem.slice(0, 120) : '(题库中未找到此题)',
        mistakeCount: Number(row.mistake_users || 0),
        totalAttempts: Number(row.total_attempts || 0),
        lastUpdatedAt: Number(row.last_updated || 0) || null,
      };
    });

    return c.json(
      {
        admin: principal.user,
        authMode: principal.mode,
        stats: {
          totalSubjects: catalogData.subjects.length,
          totalBanks,
          totalQuestions,
          overriddenBanks,
          totalUsers: Number(totalUsersRes[0]?.count || 0),
          totalProgressRows,
          totalQuestionStates: Number(totalQuestionStatesRes[0]?.count || 0),
          totalMistakeMarks: Number(totalMistakeMarksRes[0]?.count || 0),
          totalMasteredMarks: Number(totalMasteredMarksRes[0]?.count || 0),
          activeSessions: Number(activeSessionsRes[0]?.count || 0),
          activeAnnouncements: activeAnnouncements.length,
        },
        topMistakes,
        activity,
        users: (userRows.results || []).map((row) => {
          const lastSyncAt = Number(row.last_sync_at || 0);
          return {
            id: row.id,
            username: row.username,
            displayName: row.display_name,
            role: row.role || 'user',
            createdAt: row.created_at,
            syncedExams: Number(row.synced_exams || 0),
            questionStates: Number(row.question_states || 0),
            mistakeCount: Number(row.mistake_count || 0),
            masteredCount: Number(row.mastered_count || 0),
            lastSyncAt: lastSyncAt > 0 ? lastSyncAt : null,
          };
        }),
      },
      200
    );
  })
  // -------------------------------------------------------------------------
  // 2. Catalog, Visibility Config & Bank Override / History / Rollback
  // -------------------------------------------------------------------------
  .get('/catalog', async (c) => {
    const data = await resolveAdminFullCatalog(c.req.raw, c.env);
    return c.json(
      {
        subjects: data.subjects,
        config: data.config,
      },
      200
    );
  })
  .get('/subject-keys', async (c) => {
    const subjects = await withKeyStore(c.env, () => getSubjectKeyAdminOverview(c.req.raw, c.env));
    return c.json({ subjects });
  })
  .use('/subjects/:id/*', async (c, next) => {
    const id = c.req.param('id');
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !(await withKeyStore(c.env, () => keySubjects(c.req.raw, c.env))).has(id)) {
      return c.json({ error: '科目不存在' }, 404);
    }
    await next();
  })
  .put('/subjects/:id/key', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || typeof body.key !== 'string') return c.json({ error: '密钥无效' }, 400);
    const { key, keep = true, expectedUpdatedAt } = body;
    if (typeof keep !== 'boolean' && !(Array.isArray(keep) && keep.length &&
      keep.every((n) => Number.isSafeInteger(n) && n > 0) && new Set(keep).size === keep.length)) {
      return c.json({ error: '请检查需要保留的凭证编号' }, 400);
    }
    if (expectedUpdatedAt != null && (typeof expectedUpdatedAt !== 'number' || !Number.isSafeInteger(expectedUpdatedAt))) {
      return c.json({ error: '密钥版本无效' }, 400);
    }
    const result = await withKeyStore(c.env, () => setSubjectKey(c.env, c.req.param('id'), key.trim(), keep, expectedUpdatedAt));
    return result.ok ? c.json(result) : c.json({ error: result.error }, 400);
  })
  .post('/subjects/:id/key/generate', async (c) => {
    // 兼容旧管理页：无请求体的「重新生成」仍按其确认文案撤销旧授权。
    const text = await c.req.text();
    const body: unknown = text ? await Promise.resolve().then(() => JSON.parse(text)).catch(() => null) : { keep: false };
    if (!isPlainObject(body) || (body.keep !== undefined && typeof body.keep !== 'boolean')) {
      return c.json({ error: '保留选项无效' }, 400);
    }
    const key = randomKeyPart(12);
    const result = await withKeyStore(c.env, () => setSubjectKey(c.env, c.req.param('id'), key, body.keep !== false));
    return result.ok ? c.json({ ...result, key }) : c.json({ error: result.error }, 400);
  })
  .delete('/subjects/:id/key', async (c) => {
    const subjectId = c.req.param('id');
    await resetSubjectAccess(c.env, subjectId, 'clear');
    return c.json({ ok: true, subjectId, hasKey: false, keyUpdatedAt: null });
  })
  .post('/subjects/:id/key/revoke-all', async (c) => {
    const subjectId = c.req.param('id');
    const revokedAt = await resetSubjectAccess(c.env, subjectId, 'revoke');
    return c.json({ ok: true, subjectId, revokedAt });
  })
  .post('/subjects/:id/key/retire-legacy', async (c) => {
    const subjectId = c.req.param('id');
    await resetSubjectAccess(c.env, subjectId, 'retire');
    return c.json({ ok: true, subjectId });
  })
  .post('/subjects/:id/limited-keys', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) return c.json({ error: '请求格式错误' }, 400);
    const result = await withKeyStore(c.env, () => createLimitedSubjectKey(c.env, c.req.param('id'), body));
    return result.ok ? c.json(result) : c.json({ error: result.error }, 400);
  })
  .delete('/subjects/:id/limited-keys/:kid', async (c) => {
    const subjectId = c.req.param('id');
    const id = c.req.param('kid');
    const ok = await revokeLimitedSubjectKey(c.env, subjectId, id);
    return ok ? c.json({ ok, subjectId, id }) : c.json({ error: '密钥不存在' }, 404);
  })
  .put('/config', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体不是有效 JSON' }, 400);
    }
    if (!isAdminConfigWrite(body)) return c.json({ error: '全局配置缺少必填字段或字段类型错误' }, 400);
    const saved = await saveAdminConfigToD1(c.env, body);
    if (!saved) return c.json({ error: '无法读取原有配置，未保存更改' }, 503);
    return c.json({ ok: true, config: saved }, 200);
  })
  .get('/banks/:id', async (c) => {
    const bankId = c.req.param('id').trim();
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const history = await listBankHistoryFromD1(c.env, bankId);
    return c.json(
      {
        bank: resolved.bank,
        isOverridden: resolved.isOverridden,
        version: resolved.override?.version ?? resolved.bank.version,
        updatedAt: resolved.override?.updatedAt ?? null,
        updatedBy: resolved.override?.updatedBy ?? null,
        hasStaticFallback: Boolean(resolved.staticBank),
        history,
      },
      200
    );
  })
  .put('/banks/:id', async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '上传的内容不是有效的 JSON 格式' }, 400);
    }

    const payload = isPlainObject(body) && 'bank' in body ? body.bank : body;
    const summary =
      isPlainObject(body) && typeof body.summary === 'string' && body.summary.trim()
        ? body.summary.trim().slice(0, 80)
        : '上传覆盖题库 JSON';

    const validated = validateExamBankPayload(payload, bankId);
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }

    const existing = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    const saved = await saveBankOverrideWithHistory(c.env, validated.bank, {
      summary,
      updatedBy: principal.label,
      previousStaticBank: existing?.isOverridden ? null : (existing?.staticBank ?? null),
    });

    return c.json(
      {
        ok: true,
        bank: { ...validated.bank, version: saved.version },
        version: saved.version,
        updatedAt: saved.updatedAt,
        history: saved.history,
      },
      200
    );
  })
  .post('/banks/:id/rollback', async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const historyId = isPlainObject(body) ? Number(body.historyId) : NaN;
    if (!Number.isInteger(historyId) || historyId <= 0) {
      return c.json({ error: '请提供有效的历史版本 ID' }, 400);
    }

    const res = await rollbackBankOverride(c.env, bankId, historyId, principal.label);
    if (!res.ok) {
      return c.json({ error: res.error }, 404);
    }

    return c.json(
      {
        ok: true,
        bank: res.bank,
        version: res.version,
        history: res.history,
      },
      200
    );
  })
  .delete('/banks/:id/override', async (c) => {
    const bankId = c.req.param('id').trim();
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    if (!resolved.isOverridden) {
      return c.json({ ok: true, restoredStatic: true, message: '该题库当前已处于静态默认状态' }, 200);
    }

    await ensureAdminTables(c.env);
    const db = drizzle(c.env.DB);
    await db.delete(adminBanks).where(eq(adminBanks.bankId, bankId));
    return c.json(
      {
        ok: true,
        restoredStatic: Boolean(resolved.staticBank),
      },
      200
    );
  })
  // -------------------------------------------------------------------------
  // 3. Single-Question Search & Online CRUD
  // -------------------------------------------------------------------------
  .get('/questions', async (c) => {
    const bankIdFilter = (c.req.query('bankId') || '').trim();
    const topicFilter = (c.req.query('topic') || '').trim();
    const typeFilter = (c.req.query('type') || '').trim();
    const examTagFilter = (c.req.query('examTag') || '').trim();
    const tagFilter = (c.req.query('tag') || '').trim();
    const keyword = (c.req.query('q') || '').trim().toLowerCase();
    const limit = Math.min(200, Math.max(10, Number(c.req.query('limit') || 60)));
    const offset = Math.max(0, Number(c.req.query('offset') || 0));

    const catalogData = await resolveAdminFullCatalog(c.req.raw, c.env);
    const bankMetaMap = new Map<string, { title: string; subjectId: string }>();
    for (const subj of catalogData.subjects) {
      for (const b of subj.banks) {
        bankMetaMap.set(b.id, { title: b.title, subjectId: subj.id });
      }
    }

    const matches: Array<{
      bankId: string;
      bankTitle: string;
      subjectId: string;
      question: Question;
    }> = [];
    const topicSet = new Set<string>();
    const examTagSet = new Set<string>();
    const tagSet = new Set<string>();

    for (const [bankId, bank] of catalogData.allBanks.entries()) {
      if (bankIdFilter && bankId !== bankIdFilter) continue;
      const meta = bankMetaMap.get(bankId) ?? { title: bank.title, subjectId: bank.subjectId };

      for (const q of bank.questions) {
        if (q.topic) topicSet.add(q.topic);
        if (q.examTag?.trim()) examTagSet.add(q.examTag.trim());
        for (const t of q.tags ?? []) {
          if (t.trim()) tagSet.add(t.trim());
        }

        if (topicFilter && q.topic !== topicFilter) continue;
        if (typeFilter && normalizeQuestionType(q.type) !== typeFilter) continue;
        if (examTagFilter && (q.examTag ?? '').trim() !== examTagFilter) continue;
        if (tagFilter && !(q.tags ?? []).includes(tagFilter)) continue;

        if (keyword) {
          const hay = [
            q.id,
            q.stem,
            q.topic,
            q.examTag ?? '',
            q.source ?? '',
            ...(q.tags ?? []),
            q.answerFormats?.brief ?? '',
            q.answerFormats?.detail ?? '',
            ...(q.answerFormats?.points ?? []),
            ...(q.options ?? []).map((o) => `${o.key} ${o.text}`),
          ]
            .join('\n')
            .toLowerCase();
          if (!hay.includes(keyword)) continue;
        }

        matches.push({
          bankId,
          bankTitle: meta.title,
          subjectId: meta.subjectId,
          question: q,
        });
      }
    }

    return c.json(
      {
        total: matches.length,
        items: matches.slice(offset, offset + limit),
        facets: {
          topics: Array.from(topicSet),
          examTags: Array.from(examTagSet).sort(),
          tags: Array.from(tagSet).sort(),
        },
      },
      200
    );
  })
  .post('/banks/:id/questions/bulk', async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }
    if (!isPlainObject(body)) {
      return c.json({ error: '请求格式错误' }, 400);
    }

    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const rawQids = Array.isArray(body.qids) ? body.qids : [];
    const qidSet = new Set(
      rawQids
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean)
    );
    if (qidSet.size === 0) {
      return c.json({ error: '请至少选择 1 道题目' }, 400);
    }

    let nextQuestions: Question[];
    let affected = 0;
    let summary = '';

    if (action === 'delete') {
      nextQuestions = resolved.bank.questions.filter((q) => {
        if (qidSet.has(q.id)) {
          affected += 1;
          return false;
        }
        return true;
      });
      summary = `批量删除 ${affected} 题`;
    } else if (action === 'set_exam_tag') {
      const nextExamTag = typeof body.examTag === 'string' ? body.examTag.trim() : '';
      nextQuestions = resolved.bank.questions.map((q) => {
        if (!qidSet.has(q.id)) return q;
        affected += 1;
        const copy: Question = { ...q };
        if (nextExamTag) copy.examTag = nextExamTag;
        else delete copy.examTag;
        return copy;
      });
      summary = nextExamTag
        ? `批量设置考点「${nextExamTag}」(${affected} 题)`
        : `批量清空考点标签 (${affected} 题)`;
    } else if (action === 'set_topic') {
      const nextTopic = typeof body.topic === 'string' ? body.topic.trim() : '';
      if (!nextTopic) {
        return c.json({ error: '目标章节不能为空' }, 400);
      }
      nextQuestions = resolved.bank.questions.map((q) => {
        if (!qidSet.has(q.id)) return q;
        affected += 1;
        return { ...q, topic: nextTopic };
      });
      summary = `批量修改章节为「${nextTopic}」(${affected} 题)`;
    } else {
      return c.json({ error: '不支持的批量操作类型' }, 400);
    }

    if (affected === 0) {
      return c.json({ error: '未在当前题库中匹配到所选题目' }, 404);
    }

    const updatedBank: ExamBank = { ...resolved.bank, questions: nextQuestions };
    const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
      summary,
      updatedBy: principal.label,
      previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
    });

    return c.json(
      {
        ok: true,
        affected,
        version: saved.version,
      },
      200
    );
  })
  .post('/banks/:id/questions', async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const qRes = validateSingleQuestion(body);
    if (!qRes.ok) {
      return c.json({ error: qRes.error }, 400);
    }
    const widgetCheck = validateQuestionWidgets(qRes.question, resolved.bank.widgets);
    if (!widgetCheck.ok) {
      return c.json({ error: widgetCheck.error }, 400);
    }

    if (resolved.bank.questions.some((q) => q.id === qRes.question.id)) {
      return c.json({ error: `题目 ID "${qRes.question.id}" 在当前题库中已存在` }, 409);
    }

    const updatedBank: ExamBank = {
      ...resolved.bank,
      questions: [...resolved.bank.questions, qRes.question],
    };

    const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
      summary: `新增题目 ${qRes.question.id}`,
      updatedBy: principal.label,
      previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
    });

    return c.json(
      {
        ok: true,
        question: qRes.question,
        version: saved.version,
        questionCount: updatedBank.questions.length,
      },
      201
    );
  })
  .put('/banks/:id/questions/:qid', async (c) => {
    const bankId = c.req.param('id').trim();
    const targetQid = c.req.param('qid').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }

    const existingIdx = resolved.bank.questions.findIndex((q) => q.id === targetQid);
    if (existingIdx === -1) {
      return c.json({ error: `未找到题目 ${targetQid}` }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const qRes = validateSingleQuestion(body);
    if (!qRes.ok) {
      return c.json({ error: qRes.error }, 400);
    }
    const widgetCheck = validateQuestionWidgets(qRes.question, resolved.bank.widgets);
    if (!widgetCheck.ok) {
      return c.json({ error: widgetCheck.error }, 400);
    }

    if (
      qRes.question.id !== targetQid &&
      resolved.bank.questions.some((q) => q.id === qRes.question.id)
    ) {
      return c.json({ error: `目标题目 ID "${qRes.question.id}" 已被其他题目占用` }, 409);
    }

    const nextQuestions = [...resolved.bank.questions];
    nextQuestions[existingIdx] = qRes.question;
    const updatedBank: ExamBank = { ...resolved.bank, questions: nextQuestions };

    const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
      summary: `编辑题目 ${qRes.question.id}`,
      updatedBy: principal.label,
      previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
    });

    return c.json(
      {
        ok: true,
        question: qRes.question,
        version: saved.version,
      },
      200
    );
  })
  .delete('/banks/:id/questions/:qid', async (c) => {
    const bankId = c.req.param('id').trim();
    const targetQid = c.req.param('qid').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }

    const nextQuestions = resolved.bank.questions.filter((q) => q.id !== targetQid);
    if (nextQuestions.length === resolved.bank.questions.length) {
      return c.json({ error: `未找到题目 ${targetQid}` }, 404);
    }

    const updatedBank: ExamBank = { ...resolved.bank, questions: nextQuestions };
    const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
      summary: `删除题目 ${targetQid}`,
      updatedBy: principal.label,
      previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
    });

    return c.json(
      {
        ok: true,
        deletedQid: targetQid,
        version: saved.version,
        questionCount: nextQuestions.length,
      },
      200
    );
  })
  // -------------------------------------------------------------------------
  // 4. Mock Blueprint Management (Visual Editor + Pool Sufficiency Validation)
  // -------------------------------------------------------------------------
  .put('/banks/:id/blueprint', async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }

    const rawBlueprint = isPlainObject(body) && 'examBlueprint' in body ? body.examBlueprint : body;
    const allowUnderSupplied = isPlainObject(body) && Boolean(body.force);

    if (rawBlueprint === null) {
      const updatedBank: ExamBank = { ...resolved.bank };
      delete updatedBank.examBlueprint;
      const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
        summary: '清空模拟卷蓝图',
        updatedBy: principal.label,
        previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
      });
      return c.json({ ok: true, examBlueprint: null, version: saved.version }, 200);
    }

    const bpRes = validateExamBlueprintPayload(rawBlueprint);
    if (!bpRes.ok) {
      return c.json({ error: bpRes.error }, 400);
    }

    const poolCheck = validateBlueprintPool(bpRes.blueprint, resolved.bank.questions);
    if (!poolCheck.valid && !allowUnderSupplied) {
      const shortNames = poolCheck.sections
        .filter((s) => !s.ok)
        .map((s) => `「${s.title}」(需 ${s.required}，当前可用 ${s.effectiveAvailable})`)
        .join('、');
      return c.json(
        {
          error: `题池数量不足，无法保存蓝图：${shortNames}`,
          poolCheck,
        },
        400
      );
    }

    const updatedBank: ExamBank = {
      ...resolved.bank,
      examBlueprint: bpRes.blueprint,
    };

    const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
      summary: '更新模拟卷蓝图',
      updatedBy: principal.label,
      previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
    });

    return c.json(
      {
        ok: true,
        examBlueprint: bpRes.blueprint,
        poolCheck,
        version: saved.version,
      },
      200
    );
  })
  .put('/banks/:id/widgets', async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体不是有效 JSON' }, 400);
    }
    const rawWidgets = isPlainObject(body) && 'widgets' in body ? body.widgets : body;
    const widgetsRes = validateBankWidgetsMap(rawWidgets);
    if (!widgetsRes.ok) {
      return c.json({ error: widgetsRes.error }, 400);
    }

    // Ensure no existing question in this bank references a removed widget template key.
    for (const q of resolved.bank.questions) {
      const check = validateQuestionWidgets(q, widgetsRes.widgets);
      if (!check.ok) {
        return c.json({ error: check.error }, 400);
      }
    }

    const updatedBank: ExamBank = { ...resolved.bank };
    if (widgetsRes.widgets) {
      updatedBank.widgets = widgetsRes.widgets;
    } else {
      delete updatedBank.widgets;
    }

    const count = widgetsRes.widgets ? Object.keys(widgetsRes.widgets).length : 0;
    const saved = await saveBankOverrideWithHistory(c.env, updatedBank, {
      summary: count > 0 ? `更新图解模板字典（${count} 项）` : '清空图解模板字典',
      updatedBy: principal.label,
      previousStaticBank: resolved.isOverridden ? null : resolved.staticBank,
    });

    return c.json(
      {
        ok: true,
        widgets: updatedBank.widgets ?? null,
        version: saved.version,
      },
      200
    );
  })
  // -------------------------------------------------------------------------
  // 5. User & Learning Data Management (Summary + Reset)
  // -------------------------------------------------------------------------
  .get('/users', async (c) => {
    const rows = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?1) AS active_sessions,
              COUNT(DISTINCT qs.exam_id) AS synced_exams,
              COUNT(qs.qid) AS question_states,
              SUM(CASE WHEN qs.is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_count,
              SUM(CASE WHEN qs.is_mastered = 1 THEN 1 ELSE 0 END) AS mastered_count,
              MAX(
                COALESCE(MAX(qs.updated_at), 0),
                COALESCE(MAX(us.updated_at), 0)
              ) AS last_sync_at
       FROM users u
       LEFT JOIN question_states qs ON qs.user_id = u.id
       LEFT JOIN user_settings us ON us.user_id = u.id
       GROUP BY u.id
       ORDER BY u.id ASC
       LIMIT 500`
    )
      .bind(Date.now())
      .all<AdminUserSummaryRow>();

    return c.json(
      {
        users: (rows.results || []).map((row) => {
          const lastSyncAt = Number(row.last_sync_at || 0);
          return {
            id: row.id,
            username: row.username,
            displayName: row.display_name,
            role: row.role || 'user',
            createdAt: row.created_at,
            syncedExams: Number(row.synced_exams || 0),
            questionStates: Number(row.question_states || 0),
            mistakeCount: Number(row.mistake_count || 0),
            masteredCount: Number(row.mastered_count || 0),
            activeSessions: Number(row.active_sessions || 0),
            lastSyncAt: lastSyncAt > 0 ? lastSyncAt : null,
          };
        }),
      },
      200
    );
  })
  .get('/ai/overview', async (c) => {
    const db = drizzle(c.env.DB);
    const [defaults, userRows, quotaRows, usageRows] = await Promise.all([
      getAiDefaults(c.env),
      db
        .select({ id: users.id, username: users.username, displayName: users.displayName })
        .from(users)
        .all(),
      db.select().from(aiQuota).all(),
      db.select().from(aiUsage).where(eq(aiUsage.day, todayUtc8())).all(),
    ]);
    const quotaByUser = new Map(quotaRows.map((r) => [r.userId, r]));
    const usageByUser = new Map<number, { ask: number; grade: number; explain: number }>();
    for (const row of usageRows) {
      const entry = usageByUser.get(row.userId) ?? { ask: 0, grade: 0, explain: 0 };
      if (row.kind === 'ask' || row.kind === 'grade' || row.kind === 'explain') {
        entry[row.kind] = row.count;
      }
      usageByUser.set(row.userId, entry);
    }
    return c.json(
      {
        defaults,
        users: userRows.map((u) => {
          const override = quotaByUser.get(u.id);
          const overrides = {
            ask: override?.dailyAsk ?? null,
            grade: override?.dailyGrade ?? null,
            explain: override?.dailyExplain ?? null,
          };
          return {
            id: u.id,
            username: u.username,
            displayName: u.displayName,
            used: usageByUser.get(u.id) ?? { ask: 0, grade: 0, explain: 0 },
            overrides,
            limits: {
              ask: overrides.ask ?? defaults.ask,
              grade: overrides.grade ?? defaults.grade,
              explain: overrides.explain ?? defaults.explain,
            },
          };
        }),
      },
      200
    );
  })
  .put('/ai/defaults', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      ask?: number;
      grade?: number;
      explain?: number;
    } | null;
    if (!body) return c.json({ error: '请求格式错误' }, 400);
    const current = await getAiDefaults(c.env);
    const next = {
      ask: typeof body.ask === 'number' ? body.ask : current.ask,
      grade: typeof body.grade === 'number' ? body.grade : current.grade,
      explain: typeof body.explain === 'number' ? body.explain : current.explain,
    };
    await setAiDefaults(c.env, next);
    return c.json({ ok: true, defaults: await getAiDefaults(c.env) }, 200);
  })
  .put('/ai/quota/:userId', async (c) => {
    const userId = Number(c.req.param('userId'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    const body = (await c.req.json().catch(() => null)) as {
      ask?: number | null;
      grade?: number | null;
      explain?: number | null;
    } | null;
    if (!body) return c.json({ error: '请求格式错误' }, 400);
    const clean = (v: number | null | undefined): number | null =>
      typeof v === 'number' && Number.isFinite(v)
        ? Math.min(100_000, Math.max(0, Math.floor(v)))
        : null;
    const db = drizzle(c.env.DB);
    const target = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get();
    if (!target) return c.json({ error: '未找到指定用户' }, 404);
    const values = {
      userId,
      dailyAsk: clean(body.ask),
      dailyGrade: clean(body.grade),
      dailyExplain: clean(body.explain),
      updatedAt: Date.now(),
    };
    await db
      .insert(aiQuota)
      .values(values)
      .onConflictDoUpdate({
        target: aiQuota.userId,
        set: {
          dailyAsk: values.dailyAsk,
          dailyGrade: values.dailyGrade,
          dailyExplain: values.dailyExplain,
          updatedAt: values.updatedAt,
        },
      });
    return c.json({ ok: true }, 200);
  })
  // 管理员功能开关：注册表见 shared/types.ts FEATURE_FLAG_DEFS
  .get('/features', async (c) => {
    const { flags, updatedAt } = await getFeatureFlags(c.env);
    return c.json({ flags, updatedAt }, 200);
  })
  .put('/features/:key', async (c) => {
    const key = c.req.param('key');
    if (!isFeatureFlagKey(key)) {
      return c.json({ error: '未知功能开关' }, 400);
    }
    const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (!body || typeof body.enabled !== 'boolean') {
      return c.json({ error: '请求格式错误' }, 400);
    }
    await setFeatureFlag(c.env, key, body.enabled);
    const { flags, updatedAt } = await getFeatureFlags(c.env);
    return c.json({ ok: true, flags, updatedAt }, 200);
  })
  .get('/users/:id', async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    const db = drizzle(c.env.DB);
    const now = Date.now();
    const target = await db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!target) {
      return c.json({ error: '未找到指定用户' }, 404);
    }

    const [examRows, settingsRow, sessionRow, catalogData] = await Promise.all([
      c.env.DB.prepare(
        `SELECT exam_id,
                COUNT(*) AS total,
                SUM(CASE WHEN result = 'correct' THEN 1 ELSE 0 END) AS correct,
                SUM(CASE WHEN is_mistake = 1 THEN 1 ELSE 0 END) AS mistakes,
                SUM(CASE WHEN is_mastered = 1 THEN 1 ELSE 0 END) AS mastered,
                MAX(updated_at) AS last_updated
         FROM question_states
         WHERE user_id = ?1
         GROUP BY exam_id
         ORDER BY last_updated DESC`
      )
        .bind(userId)
        .all<{
          exam_id: string;
          total: number;
          correct: number;
          mistakes: number;
          mastered: number;
          last_updated: number;
        }>(),
      db
        .select({
          lastExamId: userSettings.lastExamId,
          lastMode: userSettings.lastMode,
          lastQid: userSettings.lastQid,
          updatedAt: userSettings.updatedAt,
        })
        .from(userSettings)
        .where(eq(userSettings.userId, userId))
        .get(),
      c.env.DB.prepare(
        'SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ?1 AND expires_at > ?2'
      )
        .bind(userId, now)
        .first<{ cnt: number }>(),
      resolveAdminFullCatalog(c.req.raw, c.env),
    ]);

    const bankMeta = new Map<string, { title: string; questionCount: number }>();
    for (const subj of catalogData.subjects) {
      for (const b of subj.banks) {
        bankMeta.set(b.id, { title: `${subj.shortName} · ${b.title}`, questionCount: b.questionCount });
      }
    }

    return c.json(
      {
        user: { ...target, role: target.role || 'user' },
        activeSessions: Number(sessionRow?.cnt || 0),
        resume: settingsRow
          ? {
              examId: settingsRow.lastExamId,
              examTitle: settingsRow.lastExamId
                ? bankMeta.get(settingsRow.lastExamId)?.title ?? settingsRow.lastExamId
                : null,
              mode: settingsRow.lastMode,
              qid: settingsRow.lastQid,
              updatedAt: settingsRow.updatedAt,
            }
          : null,
        exams: (examRows.results || []).map((row) => ({
          examId: row.exam_id,
          examTitle: bankMeta.get(row.exam_id)?.title ?? row.exam_id,
          bankQuestionCount: bankMeta.get(row.exam_id)?.questionCount ?? null,
          total: Number(row.total || 0),
          correct: Number(row.correct || 0),
          mistakes: Number(row.mistakes || 0),
          mastered: Number(row.mastered || 0),
          lastUpdatedAt: Number(row.last_updated || 0) || null,
        })),
      },
      200
    );
  })
  .post('/users/:id/sessions/revoke', async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    // 防止管理员把自己当前所用的账号会话踢掉，导致后台立刻失去权限。
    const principal = c.get('adminPrincipal');
    if (principal.user && principal.user.id === userId) {
      return c.json({ error: '不能强制下线当前登录的管理员账号' }, 400);
    }
    const db = drizzle(c.env.DB);
    const target = await db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!target) {
      return c.json({ error: '未找到指定用户' }, 404);
    }
    const removed = await db
      .delete(sessions)
      .where(eq(sessions.userId, userId))
      .returning({ token: sessions.token })
      .all();
    return c.json({ ok: true, userId, username: target.username, revoked: removed.length }, 200);
  })
  .post('/users/:id/reset', async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }

    const db = drizzle(c.env.DB);
    const target = await db
      .select({ id: users.id, username: users.username, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!target) {
      return c.json({ error: '未找到指定用户' }, 404);
    }

    const deletedStates = await db
      .delete(questionStates)
      .where(eq(questionStates.userId, userId))
      .returning({ qid: questionStates.qid })
      .all();

    await db
      .update(userSettings)
      .set({
        lastExamId: null,
        lastMode: null,
        lastQid: null,
        updatedAt: Date.now(),
      })
      .where(eq(userSettings.userId, userId));

    // Best-effort cleanup of legacy `user_progress` table if present.
    try {
      await c.env.DB.prepare('DELETE FROM user_progress WHERE user_id = ?').bind(userId).run();
    } catch {
      // Ignore if legacy table does not exist.
    }

    return c.json(
      {
        ok: true,
        userId: target.id,
        username: target.username,
        clearedStates: deletedStates.length,
      },
      200
    );
  })
  // 为指定账号生成一次性密码重置码（明文只在本次响应中返回，库中仅存摘要）
  .post('/users/:id/password-reset-code', async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    const db = drizzle(c.env.DB);
    await ensurePasswordResetTable(db);
    const target = await db
      .select({ id: users.id, username: users.username, role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    if (!target) {
      return c.json({ error: '未找到指定用户' }, 404);
    }

    const code = generateResetCode();
    const codeHash = await hashResetCode(userId, normalizeResetCode(code));
    const now = Date.now();
    const expiresAt = now + RESET_CODE_TTL_MS;
    const principal = c.get('adminPrincipal');
    // 新码写入失败时，旧码仍应有效。
    await db.batch([
      db.update(passwordResetCodes).set({ usedAt: now })
        .where(and(eq(passwordResetCodes.userId, userId), isNull(passwordResetCodes.usedAt))),
      db.insert(passwordResetCodes).values({
        userId, codeHash, createdAt: now, expiresAt, createdBy: principal.label,
      }),
    ]);

    return c.json(
      { ok: true, userId, username: target.username, code, expiresAt, createdAt: now },
      200
    );
  })
  // -------------------------------------------------------------------------
  // 6. Announcements & Site Notifications CRUD + Re-push
  // -------------------------------------------------------------------------
  .get('/announcements', async (c) => {
    const now = Date.now();
    const announcements = await listAllAdminAnnouncements(c.env);
    const activeCount = announcements.filter((a) => isAnnouncementLiveAt(a, now)).length;
    return c.json({ serverTime: now, announcements, activeCount }, 200);
  })
  .post('/announcements', async (c) => {
    const principal = c.get('adminPrincipal');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const validated = validateAnnouncementPayload(body);
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }
    const created = await createAnnouncement(c.env, validated.data, principal.label);
    return c.json({ ok: true, announcement: created }, 201);
  })
  .put('/announcements/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: '无效的公告 ID' }, 400);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const validated = validateAnnouncementPayload(body);
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }
    const updated = await updateAnnouncement(c.env, id, validated.data, validated.repush);
    if (!updated) {
      return c.json({ error: '未找到指定公告' }, 404);
    }
    return c.json({ ok: true, announcement: updated }, 200);
  })
  .post('/announcements/:id/repush', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: '无效的公告 ID' }, 400);
    }
    const updated = await repushAnnouncement(c.env, id);
    if (!updated) {
      return c.json({ error: '未找到指定公告' }, 404);
    }
    return c.json({ ok: true, announcement: updated }, 200);
  })
  .delete('/announcements/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: '无效的公告 ID' }, 400);
    }
    const removed = await deleteAnnouncement(c.env, id);
    if (!removed) {
      return c.json({ error: '未找到指定公告' }, 404);
    }
    return c.json({ ok: true, deletedId: id }, 200);
  })
  // -------------------------------------------------------------------------
  // 7. Visitor Devices, Multi-Account Alerts & Bank Load Performance Metrics
  // -------------------------------------------------------------------------
  .get('/telemetry', async (c) => {
    const rawDays = Number(c.req.query('days') || 14);
    const report = await buildAdminTelemetryReport(c.req.raw, c.env, rawDays);
    return c.json(report, 200);
  });

let warnedSecret = false;

export const adminRoutes = new Hono<WorkerAppEnv>()
  .post('/login', async (c) => {
    if (!isAdminSecretConfigured(c.env)) {
      return c.json(
        { error: '服务端尚未配置 ADMIN_SECRET 环境变量，请先通过 wrangler secret put ADMIN_SECRET 设置' },
        503
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }

    const secret = isPlainObject(body) && typeof body.secret === 'string' ? body.secret : '';
    if (!secret.trim()) {
      return c.json({ error: '请输入管理员密钥' }, 400);
    }

    if (!warnedSecret && c.env.ADMIN_SECRET!.length < 24) {
      warnedSecret = true;
      console.warn('建议将 ADMIN_SECRET 更新为至少 24 位的随机值');
    }
    const refund = await withKeyStore(c.env, (db) => claimSlot(db, c.req.raw, 'admin'));
    const valid = await verifyAdminSecretInput(secret, c.env);
    if (!valid) {
      return c.json({ error: '管理员密钥错误' }, 401);
    }

    await refund();
    c.header('Set-Cookie', await createAdminCookieHeader(c.env.ADMIN_SECRET!, c.req.raw));
    return c.json({ ok: true, authenticated: true, authMode: 'secret' as const }, 200);
  })
  .post('/logout', async (c) => {
    c.header('Set-Cookie', buildAdminCookieHeader('', 0, c.req.raw));
    return c.json({ ok: true }, 200);
  })
  .get('/me', async (c) => {
    const principal = await resolveAdminPrincipal(c.req.raw, c.env);
    return c.json(
      {
        authenticated: Boolean(principal),
        authMode: principal?.mode ?? null,
        label: principal?.label ?? null,
        admin: principal?.user ?? null,
        secretConfigured: isAdminSecretConfigured(c.env),
      },
      200
    );
  })
  .route('/', protectedAdminRoutes);
