import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  ADMIN_PERMISSIONS,
  type AdminBankBaseVersion,
  type AdminGlobalConfig,
  type AdminPermission,
  type ExamBank,
  type Question,
  type QuestionHiddenReason,
} from '../../shared/types';
import {
  getQuestionHiddenReason,
  hasHiddenConfigDiff,
  hasNonHiddenConfigDiff,
  normalizeAdminPermissions,
  normalizeHiddenQuestions,
  normalizePartialKeySubjects,
} from '../../shared/visibility';
import {
  aiQuota,
  aiUsage,
  deviceTokens,
  legacyProgress,
  userSync,
  passwordResetCodes,
  questionStates,
  quizCheckpoints,
  sessions,
  userAccessGrants,
  userSettings,
  users,
} from '../db/schema';
import {
  ensureDeviceTokensTable,
  normalizeUserRole,
  readBearerToken,
  requireAuth,
  requireAdminRole,
  SUPER_ADMIN_USERNAME,
} from '../lib/auth';
import { ensureAccessControlTables } from '../lib/access-codes';
import { clearUserFallbackData, purgeFallbackUser } from '../lib/admin-fallback-session';
import { getAiDefaults, setAiDefaults, todayUtc8 } from '../lib/ai-quota';
import { getFeatureFlags, isFeatureFlagKey, setFeatureFlag } from '../lib/feature-flags';
import {
  buildAdminCookieHeader,
  createAdminCookieHeader,
  hasAdminPermission,
  isAdminSecretConfigured,
  requireAdminAuth,
  requireAdminPermission,
  requireSuperAdmin,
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
  AdminStoreError,
  isAdminConfigWrite,
  isPlainObject,
  listBankHistoryFromD1,
  loadAdminBankIndex,
  loadAdminConfigWithMetaFromD1,
  normalizeQuestionType,
  readAdminBanks,
  resolveAdminFullCatalog,
  resolveBankForWrite,
  resolveRawBankForAdmin,
  rollbackBankOverride,
  saveAdminConfigToD1,
  saveBankOverrideWithHistory,
  searchAdminBanks,
  validateBankWidgetsMap,
  validateBlueprintPool,
  validateExamBankPayload,
  validateExamBlueprintPayload,
  validateQuestionWidgets,
  validateSingleQuestion,
} from '../lib/bank-store';
import { syncHiddenItemsMirror } from '../lib/hidden-mirror';
import {
  ensurePasswordResetTable,
  generateResetCode,
  hashResetCode,
  normalizeResetCode,
  RESET_CODE_TTL_MS,
} from '../lib/password-reset';
import { PRIVATE_BANK_IDS, PRIVATE_SUBJECT_IDS } from '../lib/private-banks';
import { listSubjectKeys } from '../lib/subject-keys';
import { buildAdminTelemetryReport } from '../lib/telemetry';
import {
  createLimitedSubjectKey, getSubjectKeyAdminOverview, keySubjects,
  resetSubjectAccess, revokeLimitedSubjectKey, setSubjectKey,
} from '../lib/subject-key-admin';
import { randomKeyPart } from '../../shared/key-format';
import { claimSlot, KeyRateLimitError, withKeyStore } from '../lib/key-store';
import { clientIp, rateLimitAll } from '../lib/rate-limit';
import type { AdminPrincipal, WorkerAppEnv, WorkerBindings } from '../types';
import { adminCodesRoutes } from './admin-codes';
import { adminOpsRoutes } from './admin-ops';
import { adminVisibilityRoutes } from './admin-visibility';
import { adminBackupRoutes } from './backup';
import { adminFeedbackRoutes } from './feedback';

interface AdminUserSummaryRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  created_at: string;
  permissions_json?: string | null;
  fallback_enabled?: number | null;
  fallback_granted_at?: number | null;
  fallback_code_id?: string | null;
  synced_exams: number | null;
  question_states: number | null;
  mistake_count: number | null;
  mastered_count: number | null;
  last_sync_at: number | null;
  active_sessions?: number | null;
}

// 概览与用户列表共用同一统计口径。先按用户汇总题目，再关联会话，避免两侧多行相乘。
const userSummarySql = (where = '') => `SELECT u.id, u.username, u.display_name, u.role, u.created_at,
       g.permissions_json,
       g.fallback_enabled,
       g.fallback_granted_at,
       g.fallback_code_id,
       COUNT(DISTINCT qs.exam_id) AS synced_exams,
       COUNT(qs.qid) AS question_states,
       SUM(CASE WHEN qs.is_mistake = 1 THEN 1 ELSE 0 END) AS mistake_count,
       SUM(CASE WHEN qs.is_mastered = 1 THEN 1 ELSE 0 END) AS mastered_count,
       MAX(COALESCE(MAX(qs.updated_at), 0), COALESCE(MAX(us.updated_at), 0)) AS last_sync_at
FROM users u
LEFT JOIN user_access_grants g ON g.user_id = u.id
LEFT JOIN user_settings us ON us.user_id = u.id
LEFT JOIN question_states qs ON qs.user_id = u.id
${where}
GROUP BY u.id
ORDER BY u.id ASC`;

function userSummary(row: AdminUserSummaryRow) {
  const lastSyncAt = Number(row.last_sync_at || 0);
  const role = normalizeUserRole({ username: row.username, role: row.role });
  const permissions: AdminPermission[] =
    role === 'super_admin'
      ? [...ADMIN_PERMISSIONS]
      : role === 'admin'
        ? normalizeAdminPermissions(row.permissions_json)
        : [];
  const fallbackEnabled = role === 'super_admin' || Boolean(row.fallback_enabled);
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role,
    permissions,
    fallbackEnabled,
    fallbackGrantedAt: row.fallback_granted_at ?? null,
    fallbackCodeId: row.fallback_code_id ?? null,
    createdAt: row.created_at,
    syncedExams: Number(row.synced_exams || 0),
    questionStates: Number(row.question_states || 0),
    mistakeCount: Number(row.mistake_count || 0),
    masteredCount: Number(row.mastered_count || 0),
    lastSyncAt: lastSyncAt > 0 ? lastSyncAt : null,
  };
}

/** 子管理员禁止触及私有科目（dip / javaee-ai）与已设密钥锁定科目，防止借后台接口旁路泄露隐藏题库。 */
async function restrictedSubjectsForPrincipal(
  principal: AdminPrincipal,
  env: WorkerBindings
): Promise<Set<string> | null> {
  if (principal.role === 'super_admin') return null;
  const restricted = new Set<string>(PRIVATE_SUBJECT_IDS);
  const keys = await listSubjectKeys(env);
  for (const rec of keys) restricted.add(rec.subjectId);
  return restricted;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringListMap(value: unknown): value is Record<string, string[]> {
  return isPlainObject(value) && Object.values(value).every(isStringArray);
}

function sameSortedStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function touchesRestrictedVisibility(
  prev: AdminGlobalConfig,
  next: AdminGlobalConfig,
  restrictedSubjects: ReadonlySet<string>
): boolean {
  const filterSubj = (list: readonly string[] | undefined) =>
    Array.from(new Set((list ?? []).filter((s) => restrictedSubjects.has(s)))).sort();
  if (!sameSortedStrings(filterSubj(prev.hiddenSubjects), filterSubj(next.hiddenSubjects))) {
    return true;
  }
  if (!sameSortedStrings(filterSubj(prev.partialKeySubjects), filterSubj(next.partialKeySubjects))) {
    return true;
  }
  const filterPrivBanks = (list: readonly string[] | undefined) =>
    Array.from(new Set((list ?? []).filter((b) => PRIVATE_BANK_IDS.has(b)))).sort();
  if (!sameSortedStrings(filterPrivBanks(prev.hiddenBanks), filterPrivBanks(next.hiddenBanks))) {
    return true;
  }
  for (const bankId of PRIVATE_BANK_IDS) {
    const prevTopics = Array.from(new Set(prev.hiddenTopics?.[bankId] ?? [])).sort();
    const nextTopics = Array.from(new Set(next.hiddenTopics?.[bankId] ?? [])).sort();
    if (!sameSortedStrings(prevTopics, nextTopics)) return true;
    const prevQs = Array.from(new Set(prev.hiddenQuestions?.[bankId] ?? [])).sort();
    const nextQs = Array.from(new Set(next.hiddenQuestions?.[bankId] ?? [])).sort();
    if (!sameSortedStrings(prevQs, nextQs)) return true;
  }
  return false;
}

interface TopMistakeRow {
  exam_id: string;
  qid: string;
  mistake_users: number | null;
  total_attempts: number | null;
  last_updated: number | null;
}

/** 固定卷引用的题目不许删/改 id：整库上传校验引用完整性，单题 CRUD 也须守同一口径，
 * 否则固定卷静默少题、满分虚高。返回引用了这些题的固定卷标题。 */
function presetPaperTitlesReferencing(bank: ExamBank, qids: ReadonlySet<string>): string[] {
  return (bank.presetPapers ?? [])
    .filter((paper) => paper.sections.some((sec) => sec.questionIds.some((qid) => qids.has(qid))))
    .map((paper) => paper.title);
}

const protectedAdminRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAdminAuth)
  .route('/', adminCodesRoutes)
  .route('/', adminOpsRoutes)
  .route('/', adminVisibilityRoutes)
  .use('/backup', requireSuperAdmin)
  .use('/backup/*', requireSuperAdmin)
  .route('/backup', adminBackupRoutes)
  .use('/feedback', requireSuperAdmin)
  .use('/feedback/*', requireSuperAdmin)
  .route('/feedback', adminFeedbackRoutes)
  // -------------------------------------------------------------------------
  // 1. Overview Dashboard: Catalog stats + D1 user/state stats + Top 10 Mistakes
  // -------------------------------------------------------------------------
  .get('/overview', requireSuperAdmin, async (c) => {
    const principal = c.get('adminPrincipal');
    await ensureAccessControlTables(c.env.DB);
    const db = drizzle(c.env.DB);
    const now = Date.now();

    const [catalogData, dbStats, activeAnnouncements] = await Promise.all([
      loadAdminBankIndex(c.req.raw, c.env),
      db.batch([
        db.select({ count: sql<number>`count(*)` }).from(users),
        db
          .select({ count: sql<number>`count(*)` })
          .from(sessions)
          .where(gt(sessions.expiresAt, now)),
        db.select({
          total: sql<number>`count(*)`,
          mistakes: sql<number>`coalesce(sum(${questionStates.isMistake} = 1), 0)`,
          mastered: sql<number>`coalesce(sum(${questionStates.isMastered} = 1), 0)`,
        }).from(questionStates),
      ]),
      listActivePublicAnnouncements(c.env, now),
    ]);

    const [totalUsersRes, activeSessionsRes, [stateTotals]] = dbStats;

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
      c.env.DB.prepare(`${userSummarySql()} LIMIT 200`).all<AdminUserSummaryRow>(),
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

    let totalQuestions = 0;
    let overriddenBanks = 0;
    for (const bank of catalogData.banks.values()) {
      totalQuestions += bank.questionCount;
      if (bank.override) overriddenBanks++;
    }

    // 只加载榜单涉及且仍在目录中的题库。同库多题一次解析，保留最多十条题目引用。
    const wanted = new Map<string, Set<string>>();
    for (const { exam_id, qid } of topMistakeRows.results) {
      if (!wanted.has(exam_id)) wanted.set(exam_id, new Set());
      wanted.get(exam_id)!.add(qid);
    }
    const sources = [...catalogData.banks.values()].filter((bank) => wanted.has(bank.id));
    const questionLookup = new Map<string, Question>();
    for await (const { bankId, bank } of readAdminBanks(c.req.raw, c.env, sources)) {
      const ids = wanted.get(bankId)!;
      for (const q of bank.questions) {
        if (ids.has(q.id)) questionLookup.set(`${bankId}\u001f${q.id}`, q);
      }
    }

    const topMistakes = (topMistakeRows.results || []).map((row) => {
      const q = questionLookup.get(`${row.exam_id}\u001f${row.qid}`);
      return {
        bankId: row.exam_id,
        bankTitle: catalogData.banks.get(row.exam_id)?.title ?? row.exam_id,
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
          totalSubjects: catalogData.subjectCount,
          totalBanks: catalogData.banks.size,
          totalQuestions,
          overriddenBanks,
          totalUsers: Number(totalUsersRes[0]?.count || 0),
          totalProgressRows,
          totalQuestionStates: Number(stateTotals.total || 0),
          totalMistakeMarks: Number(stateTotals.mistakes || 0),
          totalMasteredMarks: Number(stateTotals.mastered || 0),
          activeSessions: Number(activeSessionsRes[0]?.count || 0),
          activeAnnouncements: activeAnnouncements.length,
        },
        topMistakes,
        activity,
        users: userRows.results.map(userSummary),
      },
      200
    );
  })
  // -------------------------------------------------------------------------
  // 2. Catalog, Visibility Config & Bank Override / History / Rollback
  // -------------------------------------------------------------------------
  .get('/catalog', requireAdminPermission('bank:edit', 'bank:hide'), async (c) => {
    const principal = c.get('adminPrincipal');
    const data = await resolveAdminFullCatalog(c.req.raw, c.env);
    const subjects =
      principal.role === 'super_admin'
        ? data.subjects
        : data.subjects.filter((s) => !PRIVATE_SUBJECT_IDS.has(s.id) && !s.hasKey);
    return c.json(
      {
        subjects,
        config: data.config,
        configVersion: data.configVersion,
      },
      200
    );
  })
  .get('/subject-keys', requireSuperAdmin, async (c) => {
    const subjects = await withKeyStore(c.env, () => getSubjectKeyAdminOverview(c.req.raw, c.env));
    return c.json({ subjects });
  })
  .use('/subjects/:id/*', requireSuperAdmin, async (c, next) => {
    const id = c.req.param('id') ?? '';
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
  .put('/config', requireAdminPermission('bank:edit', 'bank:hide'), async (c) => {
    const principal = c.get('adminPrincipal');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体不是有效 JSON' }, 400);
    }
    if (!isAdminConfigWrite(body)) return c.json({ error: '全局配置缺少必填字段或字段类型错误' }, 400);
    if (body.hiddenQuestions !== undefined && !isStringListMap(body.hiddenQuestions)) {
      return c.json({ error: 'hiddenQuestions 字段格式错误' }, 400);
    }
    if (body.partialKeySubjects !== undefined && !isStringArray(body.partialKeySubjects)) {
      return c.json({ error: 'partialKeySubjects 字段格式错误' }, 400);
    }

    const currentMeta = await loadAdminConfigWithMetaFromD1(c.env, true);
    if (currentMeta.readFailed) throw new AdminStoreError('admin_read_failed');

    const mergedDefaultMockSources = Object.fromEntries(
      Object.entries(body.defaultMockSources).map(([id, source]) => [
        id,
        Object.keys(source).length ? { ...currentMeta.config.defaultMockSources[id], ...source } : {},
      ])
    );
    const nextConfig: AdminGlobalConfig = {
      ...currentMeta.config,
      ...body,
      defaultMockSources: mergedDefaultMockSources,
      ...(body.hiddenQuestions !== undefined
        ? { hiddenQuestions: normalizeHiddenQuestions(body.hiddenQuestions) }
        : currentMeta.config.hiddenQuestions !== undefined
          ? { hiddenQuestions: currentMeta.config.hiddenQuestions }
          : {}),
      ...(body.partialKeySubjects !== undefined
        ? { partialKeySubjects: normalizePartialKeySubjects(body.partialKeySubjects) }
        : currentMeta.config.partialKeySubjects !== undefined
          ? { partialKeySubjects: currentMeta.config.partialKeySubjects }
          : {}),
    };

    if (principal.role !== 'super_admin') {
      if (hasHiddenConfigDiff(currentMeta.config, nextConfig)) {
        if (!hasAdminPermission(principal, 'bank:hide')) {
          return c.json(
            { error: '当前账号缺少内容隐藏管理权限', requiredPermissions: ['bank:hide'] },
            403
          );
        }
        const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
        if (restricted && touchesRestrictedVisibility(currentMeta.config, nextConfig, restricted)) {
          return c.json({ error: '无权修改私有或密钥保护科目的隐藏规则' }, 403);
        }
      }
      if (hasNonHiddenConfigDiff(currentMeta.config, nextConfig)) {
        if (!hasAdminPermission(principal, 'bank:edit')) {
          return c.json(
            { error: '当前账号缺少题库编辑权限', requiredPermissions: ['bank:edit'] },
            403
          );
        }
      }
    }

    const saved = await saveAdminConfigToD1(c.env, nextConfig, 'baseVersion' in body ? body.baseVersion : undefined);
    await syncHiddenItemsMirror(c.env).catch(() => {});
    return c.json({ ok: true, ...saved }, 200);
  })
  .get('/banks/:id', requireAdminPermission('bank:edit', 'bank:hide'), async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const resolved = await resolveRawBankForAdmin(c.req.raw, c.env, bankId);
    if (!resolved) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权访问私有或密钥保护科目的题库' }, 403);
    }
    const history = await listBankHistoryFromD1(c.env, bankId);
    return c.json(
      {
        bank: resolved.bank,
        baseVersion: resolved.baseVersion,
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
  .put('/banks/:id', requireAdminPermission('bank:edit'), async (c) => {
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

    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(validated.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }

    const base = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (restricted && base.bank && restricted.has(base.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }
    const saved = await saveBankOverrideWithHistory(c.env, base, validated.bank, {
      summary,
      updatedBy: principal.label,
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
  .post('/banks/:id/rollback', requireAdminPermission('bank:edit'), async (c) => {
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

    const base = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted && base.bank && restricted.has(base.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }
    const res = await rollbackBankOverride(c.env, base, historyId, principal.label);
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
  .delete('/banks/:id/override', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted && resolved.bank && restricted.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }
    await saveBankOverrideWithHistory(c.env, resolved, null, {
      summary: '删除覆盖前自动备份', updatedBy: principal.label,
    });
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
  .get('/questions', requireAdminPermission('bank:edit', 'bank:hide'), async (c) => {
    const principal = c.get('adminPrincipal');
    const bankIdFilter = (c.req.query('bankId') || '').trim();
    const topicFilter = (c.req.query('topic') || '').trim();
    const typeFilter = (c.req.query('type') || '').trim();
    const examTagFilter = (c.req.query('examTag') || '').trim();
    const tagFilter = (c.req.query('tag') || '').trim();
    const hiddenFilter = (c.req.query('hidden') || 'all').trim();
    const keyword = (c.req.query('q') || '').trim().toLowerCase();
    const rawLimit = Number(c.req.query('limit') || 60);
    const rawOffset = Number(c.req.query('offset') || 0);
    const limit = Math.min(200, Math.max(10, Number.isFinite(rawLimit) ? rawLimit : 60));
    const offset = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);
    const start = Math.trunc(offset);
    const end = Math.trunc(offset + limit);

    const [configMeta, restricted] = await Promise.all([
      loadAdminConfigWithMetaFromD1(c.env, true),
      restrictedSubjectsForPrincipal(principal, c.env),
    ]);
    if (configMeta.readFailed) throw new AdminStoreError('admin_read_failed');
    const config = configMeta.config;

    let total = 0;
    const matches: Array<{
      baseVersion: AdminBankBaseVersion;
      bankId: string;
      bankTitle: string;
      subjectId: string;
      question: Question;
      hidden: boolean;
      hiddenReason: QuestionHiddenReason | null;
    }> = [];
    const topicSet = new Set<string>();
    const examTagSet = new Set<string>();
    const tagSet = new Set<string>();

    for await (const { bankId, bank, subjectId, baseVersion } of searchAdminBanks(c.req.raw, c.env, bankIdFilter)) {
      if (restricted?.has(subjectId)) {
        if (bankIdFilter) {
          return c.json({ error: '无权访问私有或密钥保护科目的题库' }, 403);
        }
        continue;
      }
      for (const q of bank.questions) {
        if (q.topic) topicSet.add(q.topic);
        if (q.examTag?.trim()) examTagSet.add(q.examTag.trim());
        for (const t of q.tags ?? []) {
          if (t.trim()) tagSet.add(t.trim());
        }

        const hiddenReason = getQuestionHiddenReason(config, subjectId, bankId, q.topic, q.id);
        const hidden = hiddenReason !== null;
        if (hiddenFilter === 'only' && !hidden) continue;
        if (hiddenFilter === 'visible' && hidden) continue;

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

        // 仍遍历全部命中计算总数和筛选项，仅保存当前页的正文。
        if (total >= start && total < end) {
          matches.push({
            bankId,
            bankTitle: bank.title,
            subjectId,
            baseVersion,
            question: q,
            hidden,
            hiddenReason,
          });
        }
        total++;
      }
    }

    return c.json(
      {
        total,
        items: matches,
        facets: {
          topics: Array.from(topicSet),
          examTags: Array.from(examTagSet).sort(),
          tags: Array.from(tagSet).sort(),
        },
      },
      200
    );
  })
  .post('/banks/:id/questions/bulk', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (!resolved.bank) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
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
    if (action === 'delete') {
      const referencing = presetPaperTitlesReferencing(resolved.bank, qidSet);
      if (referencing.length > 0) {
        return c.json(
          { error: `所选题目被固定卷「${referencing.join('」「')}」引用，不能删除；请先整库上传移除固定卷引用` },
          409
        );
      }
    }

    const updatedBank: ExamBank = { ...resolved.bank, questions: nextQuestions };
    const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
      summary,
      updatedBy: principal.label,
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
  .post('/banks/:id/questions', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (!resolved.bank) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }

    const qRes = validateSingleQuestion(body, undefined, resolved.bank.subjectId);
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

    const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
      summary: `新增题目 ${qRes.question.id}`,
      updatedBy: principal.label,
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
  .put('/banks/:id/questions/:qid', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const targetQid = c.req.param('qid').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (!resolved.bank) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }

    const existingIdx = resolved.bank.questions.findIndex((q) => q.id === targetQid);
    if (existingIdx === -1) {
      return c.json({ error: `未找到题目 ${targetQid}` }, 404);
    }

    const qRes = validateSingleQuestion(body, undefined, resolved.bank.subjectId);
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
    if (qRes.question.id !== targetQid) {
      const referencing = presetPaperTitlesReferencing(resolved.bank, new Set([targetQid]));
      if (referencing.length > 0) {
        return c.json(
          { error: `题目被固定卷「${referencing.join('」「')}」引用，不能改 ID；请先整库上传移除固定卷引用` },
          409
        );
      }
    }

    const nextQuestions = [...resolved.bank.questions];
    nextQuestions[existingIdx] = qRes.question;
    const updatedBank: ExamBank = { ...resolved.bank, questions: nextQuestions };

    const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
      summary: `编辑题目 ${qRes.question.id}`,
      updatedBy: principal.label,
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
  .delete('/banks/:id/questions/:qid', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const targetQid = c.req.param('qid').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (!resolved.bank) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }

    const nextQuestions = resolved.bank.questions.filter((q) => q.id !== targetQid);
    if (nextQuestions.length === resolved.bank.questions.length) {
      return c.json({ error: `未找到题目 ${targetQid}` }, 404);
    }
    const referencing = presetPaperTitlesReferencing(resolved.bank, new Set([targetQid]));
    if (referencing.length > 0) {
      return c.json(
        { error: `题目被固定卷「${referencing.join('」「')}」引用，不能删除；请先整库上传移除固定卷引用` },
        409
      );
    }

    const updatedBank: ExamBank = { ...resolved.bank, questions: nextQuestions };
    const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
      summary: `删除题目 ${targetQid}`,
      updatedBy: principal.label,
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
  .put('/banks/:id/blueprint', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (!resolved.bank) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
    }


    const rawBlueprint = isPlainObject(body) && 'examBlueprint' in body ? body.examBlueprint : body;
    const allowUnderSupplied = isPlainObject(body) && Boolean(body.force);

    if (rawBlueprint === null) {
      const updatedBank: ExamBank = { ...resolved.bank };
      delete updatedBank.examBlueprint;
      const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
        summary: '清空模拟卷蓝图',
        updatedBy: principal.label,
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

    const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
      summary: '更新模拟卷蓝图',
      updatedBy: principal.label,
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
  .put('/banks/:id/widgets', requireAdminPermission('bank:edit'), async (c) => {
    const bankId = c.req.param('id').trim();
    const principal = c.get('adminPrincipal');
    const body: unknown = await c.req.json().catch(() => null);
    const resolved = await resolveBankForWrite(c.req.raw, c.env, bankId, isPlainObject(body) ? body.baseVersion : undefined);
    if (!resolved.bank) {
      return c.json({ error: '未找到指定题库' }, 404);
    }
    const restricted = await restrictedSubjectsForPrincipal(principal, c.env);
    if (restricted?.has(resolved.bank.subjectId)) {
      return c.json({ error: '无权修改私有或密钥保护科目的题库' }, 403);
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
    const saved = await saveBankOverrideWithHistory(c.env, resolved, updatedBank, {
      summary: count > 0 ? `更新图解模板字典（${count} 项）` : '清空图解模板字典',
      updatedBy: principal.label,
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
  .get('/users', requireSuperAdmin, async (c) => {
    await ensureAccessControlTables(c.env.DB);
    // 列表上限 500 且按 id 升序：不带搜索时最新注册用户会被静默截掉，
    // 搜索与角色筛选必须下推服务端，total 让前端明示截断而不是把单页上限当总数。
    const q = (c.req.query('q') ?? '').trim().slice(0, 64);
    const roleFilter = (c.req.query('role') ?? 'all').trim();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (q) {
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      conditions.push(`(u.username LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\' OR u.id = ?)`);
      params.push(like, like, /^\d+$/.test(q) ? Number(q) : -1);
    }
    if (roleFilter === 'super_admin') {
      conditions.push(`(lower(u.username) = ? AND u.role IN ('super_admin', 'admin'))`);
      params.push(SUPER_ADMIN_USERNAME);
    } else if (roleFilter === 'admin') {
      conditions.push(`(u.role = 'admin' AND lower(u.username) != ?)`);
      params.push(SUPER_ADMIN_USERNAME);
    } else if (roleFilter === 'privilege') {
      conditions.push(`COALESCE(g.fallback_enabled, 0) = 1`);
    } else if (roleFilter === 'user') {
      conditions.push(`(u.role = 'user' AND lower(u.username) != ?)`);
      params.push(SUPER_ADMIN_USERNAME);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rawPage = c.req.query('page');
    const rawPageSize = c.req.query('pageSize');
    const hasPagination = rawPage !== undefined || rawPageSize !== undefined;
    const pageSize = hasPagination
      ? Math.min(500, Math.max(1, Math.floor(Number(rawPageSize || 30) || 30)))
      : 500;
    const page = hasPagination ? Math.max(1, Math.floor(Number(rawPage || 1) || 1)) : 1;
    const offset = (page - 1) * pageSize;

    // 只对本页用户按 (user_id, expires_at) 查询有效会话。零会话用户保留，COUNT 忽略 NULL。
    const [rows, totalRow] = await Promise.all([
      c.env.DB.prepare(
        `WITH page AS (${userSummarySql(where)} LIMIT ? OFFSET ?)
         SELECT p.*, COUNT(s.user_id) AS active_sessions
         FROM page p
         LEFT JOIN sessions s ON s.user_id = p.id AND s.expires_at > ?
         GROUP BY p.id
         ORDER BY p.id ASC`
      ).bind(...params, pageSize, offset, Date.now()).all<AdminUserSummaryRow>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS n
         FROM users u
         LEFT JOIN user_access_grants g ON g.user_id = u.id
         ${where}`
      )
        .bind(...params).first<{ n: number }>(),
    ]);
    return c.json({
      users: rows.results.map((row) => ({ ...userSummary(row), activeSessions: Number(row.active_sessions || 0) })),
      total: Number(totalRow?.n || 0),
    });
  })
  .get('/ai/overview', requireSuperAdmin, async (c) => {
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
  .put('/ai/defaults', requireSuperAdmin, async (c) => {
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
  .put('/ai/quota/:userId', requireSuperAdmin, async (c) => {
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
  .get('/features', requireSuperAdmin, async (c) => {
    const { flags, updatedAt } = await getFeatureFlags(c.env);
    return c.json({ flags, updatedAt }, 200);
  })
  .put('/features/:key', requireSuperAdmin, async (c) => {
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
  .get('/users/:id', requireSuperAdmin, async (c) => {
    const userId = Number(c.req.param('id'));
    if (!Number.isInteger(userId) || userId <= 0) {
      return c.json({ error: '无效的用户 ID' }, 400);
    }
    await ensureAccessControlTables(c.env.DB);
    const db = drizzle(c.env.DB);
    const now = Date.now();
    const target = await db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        createdAt: users.createdAt,
        permissionsJson: userAccessGrants.permissionsJson,
        fallbackEnabled: userAccessGrants.fallbackEnabled,
        fallbackGrantedAt: userAccessGrants.fallbackGrantedAt,
        fallbackCodeId: userAccessGrants.fallbackCodeId,
      })
      .from(users)
      .leftJoin(userAccessGrants, eq(userAccessGrants.userId, users.id))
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
      loadAdminBankIndex(c.req.raw, c.env),
    ]);

    const bankMeta = catalogData.banks;
    function examTitle(id: string) {
      const bank = bankMeta.get(id);
      return bank ? `${bank.shortName} · ${bank.title}` : id;
    }

    const targetRole = normalizeUserRole({ username: target.username, role: target.role });
    const targetPermissions: AdminPermission[] =
      targetRole === 'super_admin'
        ? [...ADMIN_PERMISSIONS]
        : targetRole === 'admin'
          ? normalizeAdminPermissions(target.permissionsJson)
          : [];

    return c.json(
      {
        user: {
          id: target.id,
          username: target.username,
          displayName: target.displayName,
          role: targetRole,
          permissions: targetPermissions,
          fallbackEnabled: targetRole === 'super_admin' || Boolean(target.fallbackEnabled),
          fallbackGrantedAt: target.fallbackGrantedAt ?? null,
          fallbackCodeId: target.fallbackCodeId ?? null,
          createdAt: target.createdAt,
        },
        activeSessions: Number(sessionRow?.cnt || 0),
        resume: settingsRow
          ? {
              examId: settingsRow.lastExamId,
              examTitle: settingsRow.lastExamId
                ? examTitle(settingsRow.lastExamId)
                : null,
              mode: settingsRow.lastMode,
              qid: settingsRow.lastQid,
              updatedAt: settingsRow.updatedAt,
            }
          : null,
        exams: (examRows.results || []).map((row) => ({
          examId: row.exam_id,
          examTitle: examTitle(row.exam_id),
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
  .post('/users/:id/sessions/revoke', requireSuperAdmin, async (c) => {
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
    await ensureDeviceTokensTable(c.env.DB);
    const [removed, revoked] = await db.batch([
      db.delete(sessions).where(eq(sessions.userId, userId)),
      db.update(deviceTokens).set({ revokedAt: Date.now() })
        .where(and(eq(deviceTokens.userId, userId), isNull(deviceTokens.revokedAt))),
    ]);
    await purgeFallbackUser(c.env, userId, { keepMirror: true }).catch(() => {});
    const count = Number(removed.meta.changes) + Number(revoked.meta.changes);
    return c.json({ ok: true, userId, username: target.username, revoked: count }, 200);
  })
  // 该操作会让离线设备丢弃待发进度，必须绑定指定超级管理员的账号会话。
  .post('/users/:id/reset', requireSuperAdmin, requireAuth, requireAdminRole, async (c) => {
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

    const legacy = await db.get(
      sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_progress'`
    );
    // 节点快照含重置前的题态/错题/掌握标记，不清掉则用户恢复节点即可把旧进度带回
    // 新代次（答题落账时 overlay 状态随之写入），与「已清空」口径矛盾。表未建时跳过。
    const checkpointTable = await db.get(
      sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quiz_checkpoints'`
    );
    const resetAt = Date.now();
    // 只有明确缺表才略过旧库。任一句失败时整个清空（含代次）回滚。
    const [deleted, [reset]] = await db.batch([
      db.delete(questionStates).where(eq(questionStates.userId, userId)),
      db.insert(userSync).values({ userId, resetGeneration: 1, resetAt }).onConflictDoUpdate({
        target: userSync.userId,
        set: { resetGeneration: sql`${userSync.resetGeneration} + 1`, resetAt },
      }).returning({ resetGeneration: userSync.resetGeneration }),
      db.update(userSettings).set({
        lastExamId: null, lastMode: null, lastQid: null,
        updatedAt: sql`MAX(${userSettings.updatedAt} + 1, ${resetAt})`,
      }).where(eq(userSettings.userId, userId)),
      ...(legacy ? [db.delete(legacyProgress).where(eq(legacyProgress.userId, userId))] : []),
      ...(checkpointTable ? [db.delete(quizCheckpoints).where(eq(quizCheckpoints.userId, userId))] : []),
    ]);

    await clearUserFallbackData(c.env, userId).catch(() => {});

    return c.json(
      {
        ok: true,
        userId: target.id,
        username: target.username,
        clearedStates: deleted.meta.changes,
        resetGeneration: reset.resetGeneration,
        resetAt,
      },
      200
    );
  })
  // 为指定账号生成一次性密码重置码（明文只在本次响应中返回，库中仅存摘要）
  .post('/users/:id/password-reset-code', requireSuperAdmin, async (c) => {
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
  .get('/announcements', requireSuperAdmin, async (c) => {
    const now = Date.now();
    const announcements = await listAllAdminAnnouncements(c.env);
    const activeCount = announcements.filter((a) => isAnnouncementLiveAt(a, now)).length;
    return c.json({ serverTime: now, announcements, activeCount }, 200);
  })
  .post('/announcements', requireSuperAdmin, async (c) => {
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
  .put('/announcements/:id', requireSuperAdmin, async (c) => {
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
  .post('/announcements/:id/repush', requireSuperAdmin, async (c) => {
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
  .delete('/announcements/:id', requireSuperAdmin, async (c) => {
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
  .get('/telemetry', requireSuperAdmin, async (c) => {
    const rawDays = Number(c.req.query('days') || 14);
    const report = await buildAdminTelemetryReport(c.req.raw, c.env, rawDays);
    return c.json(report, 200);
  });

let warnedSecret = false;

export const adminRoutes = new Hono<WorkerAppEnv>()
  .use('*', async (c, next) => {
    // 后台只信任 Web 会话，混带有效 cookie 的 Bearer 请求也不能进入。
    if (readBearerToken(c.req.raw) !== null) return c.json({ error: '请使用网页登录后台' }, 401);
    await next();
  })
  // 未登录入口：claimSlot 限流在解析之后，超大 body 必须在 JSON 解析前拒绝，
  // 否则脚本可不限次强制全量解析并对超长 secret 做 SHA-256，限流计数永不触发。
  .post('/login', bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }), async (c) => {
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
    // 限流槽在 D1 里：读/写额度用完时它先抛错，会把管理员密钥登录
    // 一起打死（2026-12-31 凌晨）。此时退到进程内限流（同维度同上限），
    // 密钥校验本身不依赖 D1，后台应急入口必须独立可用。
    let refund: () => Promise<void> = async () => {};
    try {
      refund = await withKeyStore(c.env, (db) => claimSlot(db, c.req.raw, 'admin'));
    } catch (err) {
      if (err instanceof KeyRateLimitError) throw err;
      const retry = rateLimitAll([[`admin-login:${clientIp(c.req.raw)}`, 10, 15 * 60_000]]);
      if (retry) {
        return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
      }
    }
    const valid = await verifyAdminSecretInput(secret, c.env);
    if (!valid) {
      return c.json({ error: '管理员密钥错误' }, 401);
    }

    await refund();
    c.header('Set-Cookie', await createAdminCookieHeader(c.env.ADMIN_SECRET!, c.req.raw));
    return c.json(
      {
        ok: true,
        authenticated: true,
        mode: 'secret' as const,
        authMode: 'secret' as const,
        role: 'super_admin' as const,
        permissions: [...ADMIN_PERMISSIONS],
      },
      200
    );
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
        mode: principal?.mode ?? null,
        authMode: principal?.mode ?? null,
        label: principal?.label ?? null,
        role: principal?.role ?? null,
        permissions: principal?.permissions ?? [],
        admin: principal?.user ?? null,
        secretConfigured: isAdminSecretConfigured(c.env),
      },
      200
    );
  })
  .route('/', protectedAdminRoutes);
