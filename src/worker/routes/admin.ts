import { eq, gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type { ExamBank, Question } from '../../shared/types';
import { adminBanks, questionStates, sessions, userSettings, users } from '../db/schema';
import {
  buildAdminCookieHeader,
  createAdminCookieHeader,
  isAdminSecretConfigured,
  requireAdminAuth,
  resolveAdminPrincipal,
  verifyAdminSecretInput,
} from '../lib/admin-auth';
import {
  isPlainObject,
  listBankHistoryFromD1,
  normalizeQuestionType,
  resolveAdminFullCatalog,
  resolveRawBankForAdmin,
  rollbackBankOverride,
  sanitizeAdminConfig,
  saveAdminConfigToD1,
  saveBankOverrideWithHistory,
  validateBlueprintPool,
  validateExamBankPayload,
  validateExamBlueprintPayload,
  validateSingleQuestion,
} from '../lib/bank-store';
import type { WorkerAppEnv } from '../types';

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
  // -------------------------------------------------------------------------
  // 1. Overview Dashboard: Catalog stats + D1 user/state stats + Top 10 Mistakes
  // -------------------------------------------------------------------------
  .get('/overview', async (c) => {
    const principal = c.get('adminPrincipal');
    const db = drizzle(c.env.DB);
    const now = Date.now();

    const [catalogData, dbStats] = await Promise.all([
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

    const [topMistakeRows, userRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT exam_id, qid,
                SUM(CASE WHEN is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_users,
                COUNT(*) AS total_attempts,
                MAX(updated_at) AS last_updated
         FROM question_states
         WHERE is_mistake = 1
         GROUP BY exam_id, qid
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
    ]);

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
        },
        topMistakes,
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
  .put('/config', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体不是有效 JSON' }, 400);
    }
    const sanitized = sanitizeAdminConfig(body);
    const saved = await saveAdminConfigToD1(c.env, sanitized);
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
    const tagSet = new Set<string>();

    for (const [bankId, bank] of catalogData.allBanks.entries()) {
      if (bankIdFilter && bankId !== bankIdFilter) continue;
      const meta = bankMetaMap.get(bankId) ?? { title: bank.title, subjectId: bank.subjectId };

      for (const q of bank.questions) {
        if (q.topic) topicSet.add(q.topic);
        for (const t of q.tags ?? []) {
          if (t.trim()) tagSet.add(t.trim());
        }

        if (topicFilter && q.topic !== topicFilter) continue;
        if (typeFilter && normalizeQuestionType(q.type) !== typeFilter) continue;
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
          tags: Array.from(tagSet).sort(),
        },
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
  // -------------------------------------------------------------------------
  // 5. User & Learning Data Management (Summary + Reset)
  // -------------------------------------------------------------------------
  .get('/users', async (c) => {
    const rows = await c.env.DB.prepare(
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
    ).all<AdminUserSummaryRow>();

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
            lastSyncAt: lastSyncAt > 0 ? lastSyncAt : null,
          };
        }),
      },
      200
    );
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
  });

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

    const valid = await verifyAdminSecretInput(secret, c.env);
    if (!valid) {
      return c.json({ error: '管理员密钥错误' }, 401);
    }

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
