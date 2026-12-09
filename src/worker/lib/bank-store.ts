import { desc, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type {
  AdminGlobalConfig,
  BankCatalog,
  CatalogBankEntry,
  CatalogSubject,
  ExamBank,
  ExamBlueprint,
  ExamBlueprintSection,
  MockSourceConfig,
  Question,
  QuestionType,
} from '../../shared/types';
import { adminBankHistory, adminBanks, adminConfig } from '../db/schema';
import type { WorkerBindings } from '../types';

export const AUTHORITATIVE_MOCK_ID = 'llm-mock-01';
export const GLOBAL_CONFIG_KEY = 'global';
export const MAX_HISTORY_PER_BANK = 3;

const VALID_QUESTION_TYPES = new Set<string>([
  'single',
  'multi',
  'judge',
  'blank',
  'short',
  'application',
]);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface AdminBankHistoryMeta {
  id: number;
  bankId: string;
  version: number;
  questionCount: number;
  summary: string;
  createdAt: number;
}

export interface AdminBankOverrideRecord {
  bankId: string;
  subjectId: string;
  title: string;
  bank: ExamBank;
  questionCount: number;
  version: number;
  updatedAt: number;
  updatedBy: string;
}

export interface BlueprintPoolCheckSection {
  sectionId: string;
  title: string;
  type: QuestionType;
  examTag: string;
  required: number;
  available: number;
  effectiveAvailable: number;
  ok: boolean;
}

export interface BlueprintPoolCheckResult {
  valid: boolean;
  totalRequired: number;
  computedTotalScore: number;
  sections: BlueprintPoolCheckSection[];
}

export interface AdminCatalogBankView extends CatalogBankEntry {
  subjectId: string;
  hidden: boolean;
  isOverridden: boolean;
  overrideVersion: number | null;
  overrideUpdatedAt: number | null;
  overrideUpdatedBy: string | null;
  hasStaticFallback: boolean;
  historyCount: number;
  topics: string[];
  hiddenTopics: string[];
}

export interface AdminCatalogSubjectView {
  id: string;
  name: string;
  shortName: string;
  description: string;
  hidden: boolean;
  banks: AdminCatalogBankView[];
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function normalizeQuestionType(raw: string): QuestionType {
  return VALID_QUESTION_TYPES.has(raw) ? (raw as QuestionType) : 'short';
}

export function emptyAdminConfig(): AdminGlobalConfig {
  return {
    hiddenSubjects: [],
    hiddenBanks: [],
    hiddenTopics: {},
    defaultMockSources: {},
    preloadBankId: null,
  };
}

export function sanitizeAdminConfig(raw: unknown): AdminGlobalConfig {
  if (!isPlainObject(raw)) return emptyAdminConfig();

  const hiddenSubjects = Array.isArray(raw.hiddenSubjects)
    ? Array.from(
        new Set(
          raw.hiddenSubjects
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean)
        )
      )
    : [];

  const hiddenBanks = Array.isArray(raw.hiddenBanks)
    ? Array.from(
        new Set(
          raw.hiddenBanks
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean)
        )
      )
    : [];

  const hiddenTopics: Record<string, string[]> = {};
  if (isPlainObject(raw.hiddenTopics)) {
    for (const [bankId, topics] of Object.entries(raw.hiddenTopics)) {
      const cleanBankId = bankId.trim();
      if (!cleanBankId || !Array.isArray(topics)) continue;
      const cleanTopics = Array.from(
        new Set(
          topics
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean)
        )
      );
      if (cleanTopics.length > 0) {
        hiddenTopics[cleanBankId] = cleanTopics;
      }
    }
  }

  const defaultMockSources: Record<string, MockSourceConfig> = {};
  if (isPlainObject(raw.defaultMockSources)) {
    for (const [subjectId, cfg] of Object.entries(raw.defaultMockSources)) {
      const cleanSubj = subjectId.trim();
      if (!cleanSubj || !isPlainObject(cfg)) continue;
      const enabledBankIds = Array.isArray(cfg.enabledBankIds)
        ? Array.from(
            new Set(
              cfg.enabledBankIds
                .filter((x): x is string => typeof x === 'string')
                .map((x) => x.trim())
                .filter(Boolean)
            )
          )
        : undefined;
      const disabledTopics = Array.isArray(cfg.disabledTopics)
        ? Array.from(
            new Set(
              cfg.disabledTopics
                .filter((x): x is string => typeof x === 'string')
                .map((x) => x.trim())
                .filter(Boolean)
            )
          )
        : undefined;
      if ((enabledBankIds && enabledBankIds.length > 0) || (disabledTopics && disabledTopics.length > 0)) {
        defaultMockSources[cleanSubj] = {
          ...(enabledBankIds && enabledBankIds.length > 0 ? { enabledBankIds } : {}),
          ...(disabledTopics && disabledTopics.length > 0 ? { disabledTopics } : {}),
        };
      }
    }
  }

  const preloadBankId =
    typeof raw.preloadBankId === 'string' && raw.preloadBankId.trim()
      ? raw.preloadBankId.trim()
      : null;

  return { hiddenSubjects, hiddenBanks, hiddenTopics, defaultMockSources, preloadBankId };
}

export function sortCatalogBanks<T extends { id: string }>(banks: readonly T[]): T[] {
  return [...banks].sort((a, b) => {
    if (a.id === AUTHORITATIVE_MOCK_ID && b.id !== AUTHORITATIVE_MOCK_ID) return -1;
    if (b.id === AUTHORITATIVE_MOCK_ID && a.id !== AUTHORITATIVE_MOCK_ID) return 1;
    return 0;
  });
}

export function computeTypeCounts(questions: readonly Question[]): Partial<Record<QuestionType, number>> {
  const counts: Partial<Record<QuestionType, number>> = {};
  for (const q of questions) {
    const t = normalizeQuestionType(q.type);
    counts[t] = (counts[t] ?? 0) + 1;
  }
  return counts;
}

export function extractUniqueTopics(questions: readonly Question[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of questions) {
    const t = (q.topic ?? '').trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function getHiddenTopicSetForBank(config: AdminGlobalConfig, bankId: string): Set<string> {
  const set = new Set<string>();
  for (const t of config.hiddenTopics['*'] ?? []) set.add(t);
  for (const t of config.hiddenTopics[bankId] ?? []) set.add(t);
  return set;
}

export function filterBankByHiddenTopics(bank: ExamBank, hiddenSet: ReadonlySet<string>): ExamBank {
  if (hiddenSet.size === 0) return bank;
  return {
    ...bank,
    questions: bank.questions.filter((q) => !hiddenSet.has((q.topic ?? '').trim())),
  };
}

// ---------------------------------------------------------------------------
// Static Asset Fallback Readers (Workers Static Assets `ASSETS` binding)
// ---------------------------------------------------------------------------

async function fetchStaticJson<T>(
  request: Request,
  env: WorkerBindings,
  assetPath: string
): Promise<T | null> {
  if (!env.ASSETS) return null;
  try {
    const targetUrl = new URL(assetPath, request.url);
    const res = await env.ASSETS.fetch(
      new Request(targetUrl.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
      })
    );
    if (!res.ok) return null;
    // Guard against `not_found_handling: "single-page-application"` returning `index.html` with 200 OK.
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('json')) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchStaticCatalog(
  request: Request,
  env: WorkerBindings
): Promise<BankCatalog> {
  const raw = await fetchStaticJson<BankCatalog>(request, env, '/banks/catalog.json');
  if (!raw || !Array.isArray(raw.subjects)) {
    return { version: 2, subjects: [] };
  }
  return {
    version: typeof raw.version === 'number' ? raw.version : 2,
    subjects: raw.subjects.map((s) => ({
      ...s,
      banks: sortCatalogBanks(Array.isArray(s.banks) ? s.banks : []),
    })),
  };
}

export async function fetchStaticBank(
  request: Request,
  env: WorkerBindings,
  bankId: string,
  staticFileHint?: string
): Promise<ExamBank | null> {
  if (!SAFE_ID_RE.test(bankId)) return null;
  const candidatePath =
    staticFileHint && staticFileHint.startsWith('/banks/')
      ? staticFileHint
      : `/banks/${encodeURIComponent(bankId)}.json`;
  const raw = await fetchStaticJson<ExamBank>(request, env, candidatePath);
  if (!raw || typeof raw.id !== 'string' || !Array.isArray(raw.questions)) {
    return null;
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Schema & Duplicate-ID Validation
// ---------------------------------------------------------------------------

export function validateSingleQuestion(
  raw: unknown,
  indexLabel?: string
): { ok: true; question: Question } | { ok: false; error: string } {
  const prefix = indexLabel ? `${indexLabel}: ` : '';
  if (!isPlainObject(raw)) {
    return { ok: false, error: `${prefix}题目必须是 JSON 对象` };
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 80) {
    return { ok: false, error: `${prefix}缺少有效的题目 ID` };
  }

  const rawType = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (!VALID_QUESTION_TYPES.has(rawType)) {
    return {
      ok: false,
      error: `${prefix}题目 ${id} 的题型 "${rawType}" 无效（仅支持 single/multi/judge/blank/short/application）`,
    };
  }
  const type = rawType as QuestionType;

  const topic = typeof raw.topic === 'string' ? raw.topic.trim() : '';
  if (!topic) {
    return { ok: false, error: `${prefix}题目 ${id} 缺少章节 topic` };
  }

  const stem = typeof raw.stem === 'string' ? raw.stem.trim() : '';
  if (!stem) {
    return { ok: false, error: `${prefix}题目 ${id} 缺少题干 stem` };
  }

  let options: { key: string; text: string }[] | undefined;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) {
      return { ok: false, error: `${prefix}题目 ${id} 的 options 必须是数组` };
    }
    const cleanOpts: { key: string; text: string }[] = [];
    for (const opt of raw.options) {
      if (!isPlainObject(opt)) {
        return { ok: false, error: `${prefix}题目 ${id} 包含格式错误的选项` };
      }
      const key = typeof opt.key === 'string' ? opt.key.trim() : '';
      const text = typeof opt.text === 'string' ? opt.text : '';
      if (!key) {
        return { ok: false, error: `${prefix}题目 ${id} 的选项缺少 key` };
      }
      cleanOpts.push({ key, text });
    }
    options = cleanOpts;
  }

  let correctAnswer: string | string[];
  if (Array.isArray(raw.correctAnswer)) {
    correctAnswer = raw.correctAnswer.map((v) => String(v ?? ''));
  } else if (typeof raw.correctAnswer === 'string' || typeof raw.correctAnswer === 'number') {
    correctAnswer = String(raw.correctAnswer);
  } else {
    correctAnswer = '';
  }

  const afRaw = isPlainObject(raw.answerFormats) ? raw.answerFormats : {};
  const points = Array.isArray(afRaw.points)
    ? afRaw.points.map((p) => String(p ?? '').trim()).filter(Boolean)
    : [];
  const brief = typeof afRaw.brief === 'string' ? afRaw.brief : '';
  const detail = typeof afRaw.detail === 'string' ? afRaw.detail : '';

  const examTag = typeof raw.examTag === 'string' && raw.examTag.trim() ? raw.examTag.trim() : undefined;
  const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : undefined;
  const tags = Array.isArray(raw.tags)
    ? Array.from(
        new Set(
          raw.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim())
            .filter(Boolean)
        )
      )
    : undefined;

  const question: Question = {
    id,
    type,
    topic,
    ...(examTag ? { examTag } : {}),
    ...(source ? { source } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    stem,
    ...(options !== undefined ? { options } : {}),
    correctAnswer,
    answerFormats: { points, brief, detail },
  };

  return { ok: true, question };
}

export function validateExamBlueprintPayload(
  raw: unknown
): { ok: true; blueprint: ExamBlueprint } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'examBlueprint 必须是 JSON 对象' };
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) {
    return { ok: false, error: '模拟卷蓝图缺少标题 title' };
  }
  const totalScore = Number(raw.totalScore);
  if (!Number.isFinite(totalScore) || totalScore <= 0) {
    return { ok: false, error: '模拟卷蓝图总分 totalScore 必须为正数' };
  }
  const durationMinutes = Number(raw.durationMinutes);
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    return { ok: false, error: '模拟卷蓝图时长 durationMinutes 必须为正数' };
  }
  if (!Array.isArray(raw.sections) || raw.sections.length === 0) {
    return { ok: false, error: '模拟卷蓝图至少需要 1 个大题 section' };
  }

  const seenSecIds = new Set<string>();
  const sections: ExamBlueprintSection[] = [];
  for (let i = 0; i < raw.sections.length; i++) {
    const s = raw.sections[i];
    if (!isPlainObject(s)) {
      return { ok: false, error: `第 ${i + 1} 个蓝图大题必须是对象` };
    }
    const id = typeof s.id === 'string' ? s.id.trim() : `sec-${i + 1}`;
    if (!id || seenSecIds.has(id)) {
      return { ok: false, error: `蓝图大题 ID "${id}" 为空或重复` };
    }
    seenSecIds.add(id);

    const secTitle = typeof s.title === 'string' ? s.title.trim() : '';
    if (!secTitle) {
      return { ok: false, error: `蓝图大题 ${id} 缺少标题 title` };
    }
    const rawType = typeof s.type === 'string' ? s.type.trim() : '';
    if (!VALID_QUESTION_TYPES.has(rawType)) {
      return { ok: false, error: `蓝图大题 ${id} 的题型 "${rawType}" 无效` };
    }
    const count = Math.floor(Number(s.count));
    if (!Number.isFinite(count) || count <= 0) {
      return { ok: false, error: `蓝图大题「${secTitle}」题量 count 必须为正整数` };
    }
    const scorePerQuestion = Number(s.scorePerQuestion);
    if (!Number.isFinite(scorePerQuestion) || scorePerQuestion < 0) {
      return { ok: false, error: `蓝图大题「${secTitle}」单题分值必须为非负数` };
    }
    const secTotal =
      s.totalScore !== undefined && Number.isFinite(Number(s.totalScore))
        ? Number(s.totalScore)
        : Math.round(count * scorePerQuestion * 10) / 10;
    const examTag = typeof s.examTag === 'string' ? s.examTag.trim() : '';
    const keepOrder = Boolean(s.keepOrder);

    sections.push({
      id,
      title: secTitle,
      type: rawType as QuestionType,
      examTag,
      count,
      scorePerQuestion,
      totalScore: secTotal,
      ...(keepOrder ? { keepOrder: true } : {}),
    });
  }

  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim()
      : undefined;

  return {
    ok: true,
    blueprint: {
      title,
      totalScore,
      durationMinutes: Math.floor(durationMinutes),
      ...(description ? { description } : {}),
      sections,
    },
  };
}

export function validateBlueprintPool(
  blueprint: ExamBlueprint,
  questions: readonly Question[]
): BlueprintPoolCheckResult {
  const bucketConsumed = new Map<string, number>();
  const sections: BlueprintPoolCheckSection[] = [];
  let totalRequired = 0;
  let computedTotalScore = 0;

  for (const sec of blueprint.sections) {
    const secType = normalizeQuestionType(sec.type);
    const targetTag = (sec.examTag ?? '').trim();
    const bucketKey = `${secType}\u001f${targetTag}`;

    let available = 0;
    for (const q of questions) {
      if (normalizeQuestionType(q.type) !== secType) continue;
      if (targetTag && (q.examTag ?? '').trim() !== targetTag) continue;
      available += 1;
    }

    const used = bucketConsumed.get(bucketKey) ?? 0;
    const effectiveAvailable = Math.max(0, available - used);
    const ok = effectiveAvailable >= sec.count;
    bucketConsumed.set(bucketKey, used + Math.min(effectiveAvailable, sec.count));
    totalRequired += sec.count;
    computedTotalScore = Math.round((computedTotalScore + sec.count * sec.scorePerQuestion) * 10) / 10;

    sections.push({
      sectionId: sec.id,
      title: sec.title,
      type: secType,
      examTag: targetTag,
      required: sec.count,
      available,
      effectiveAvailable,
      ok,
    });
  }

  return {
    valid: sections.every((s) => s.ok),
    totalRequired,
    computedTotalScore,
    sections,
  };
}

export function validateExamBankPayload(
  raw: unknown,
  expectedBankId?: string
): { ok: true; bank: ExamBank } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: '题库文件内容必须是 JSON 对象' };
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !SAFE_ID_RE.test(id)) {
    return { ok: false, error: '题库 id 必须为 1–64 位字母、数字、下划线或短横线' };
  }
  if (expectedBankId && id !== expectedBankId) {
    return {
      ok: false,
      error: `题库 JSON 中的 id ("${id}") 与目标题库 ("${expectedBankId}") 不一致`,
    };
  }

  const subjectId = typeof raw.subjectId === 'string' ? raw.subjectId.trim() : '';
  if (!subjectId || !SAFE_ID_RE.test(subjectId)) {
    return { ok: false, error: '题库缺少有效的 subjectId' };
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) {
    return { ok: false, error: '题库缺少标题 title' };
  }

  if (!Array.isArray(raw.questions)) {
    return { ok: false, error: '题库缺少 questions 数组' };
  }

  const seenIds = new Set<string>();
  const duplicateIds: string[] = [];
  const questions: Question[] = [];

  for (let i = 0; i < raw.questions.length; i++) {
    const res = validateSingleQuestion(raw.questions[i], `第 ${i + 1} 题`);
    if (!res.ok) return res;
    if (seenIds.has(res.question.id)) {
      duplicateIds.push(res.question.id);
    } else {
      seenIds.add(res.question.id);
    }
    questions.push(res.question);
  }

  if (duplicateIds.length > 0) {
    const sample = Array.from(new Set(duplicateIds)).slice(0, 8).join(', ');
    return {
      ok: false,
      error: `检测到重复题目 ID（共 ${duplicateIds.length} 处）：${sample}`,
    };
  }

  let examBlueprint: ExamBlueprint | undefined;
  if (raw.examBlueprint !== undefined && raw.examBlueprint !== null) {
    const bpRes = validateExamBlueprintPayload(raw.examBlueprint);
    if (!bpRes.ok) return bpRes;
    examBlueprint = bpRes.blueprint;
  }

  const version =
    typeof raw.version === 'number' && Number.isFinite(raw.version) && raw.version >= 1
      ? Math.floor(raw.version)
      : 2;

  return {
    ok: true,
    bank: {
      id,
      subjectId,
      title,
      version,
      ...(examBlueprint ? { examBlueprint } : {}),
      questions,
    },
  };
}

// ---------------------------------------------------------------------------
// D1 Override Read / Write / History Rollback
// ---------------------------------------------------------------------------

// 按 D1 实例缓存建表确认，避免每次写操作重复执行 DDL；同时兜底线上未手工执行
// `0002_admin_tables.sql` 时保存蓝图 / 纠错 / 全局配置直接 500 的问题。
const ensuredAdminDbs = new WeakSet<object>();

export async function ensureAdminTables(env: WorkerBindings): Promise<void> {
  if (!env.DB || ensuredAdminDbs.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS admin_banks (
        bank_id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL,
        title TEXT NOT NULL,
        bank_json TEXT NOT NULL,
        question_count INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL DEFAULT 'admin'
      )`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS admin_bank_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        bank_json TEXT NOT NULL,
        question_count INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_admin_bank_history_bank_created
        ON admin_bank_history (bank_id, created_at)`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS admin_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    ),
  ]);
  ensuredAdminDbs.add(env.DB);
}

export async function loadAdminConfigFromD1(env: WorkerBindings): Promise<AdminGlobalConfig> {
  if (!env.DB) return emptyAdminConfig();
  try {
    const db = drizzle(env.DB);
    const row = await db
      .select({ valueJson: adminConfig.valueJson })
      .from(adminConfig)
      .where(eq(adminConfig.key, GLOBAL_CONFIG_KEY))
      .get();
    if (!row?.valueJson) return emptyAdminConfig();
    return sanitizeAdminConfig(JSON.parse(row.valueJson));
  } catch {
    // Gracefully fall back if D1 admin tables have not been migrated yet.
    return emptyAdminConfig();
  }
}

export async function saveAdminConfigToD1(
  env: WorkerBindings,
  config: AdminGlobalConfig
): Promise<AdminGlobalConfig> {
  await ensureAdminTables(env);
  const clean = sanitizeAdminConfig(config);
  const db = drizzle(env.DB);
  const now = Date.now();
  await db
    .insert(adminConfig)
    .values({
      key: GLOBAL_CONFIG_KEY,
      valueJson: JSON.stringify(clean),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: adminConfig.key,
      set: {
        valueJson: JSON.stringify(clean),
        updatedAt: now,
      },
    });
  return clean;
}

export async function loadAllAdminBanksFromD1(
  env: WorkerBindings
): Promise<Map<string, AdminBankOverrideRecord>> {
  const out = new Map<string, AdminBankOverrideRecord>();
  if (!env.DB) return out;
  try {
    const db = drizzle(env.DB);
    const rows = await db.select().from(adminBanks).all();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.bankJson) as ExamBank;
        if (!parsed || !Array.isArray(parsed.questions)) continue;
        out.set(row.bankId, {
          bankId: row.bankId,
          subjectId: row.subjectId,
          title: row.title,
          bank: parsed,
          questionCount: row.questionCount,
          version: row.version,
          updatedAt: row.updatedAt,
          updatedBy: row.updatedBy,
        });
      } catch {
        // Skip malformed override row rather than breaking the whole catalog.
      }
    }
  } catch {
    // Table may not exist before running 0002_admin_tables.sql.
  }
  return out;
}

export async function loadAdminBankFromD1(
  env: WorkerBindings,
  bankId: string
): Promise<AdminBankOverrideRecord | null> {
  if (!env.DB || !SAFE_ID_RE.test(bankId)) return null;
  try {
    const db = drizzle(env.DB);
    const row = await db
      .select()
      .from(adminBanks)
      .where(eq(adminBanks.bankId, bankId))
      .get();
    if (!row) return null;
    const parsed = JSON.parse(row.bankJson) as ExamBank;
    if (!parsed || !Array.isArray(parsed.questions)) return null;
    return {
      bankId: row.bankId,
      subjectId: row.subjectId,
      title: row.title,
      bank: parsed,
      questionCount: row.questionCount,
      version: row.version,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    };
  } catch {
    return null;
  }
}

export async function listBankHistoryFromD1(
  env: WorkerBindings,
  bankId: string
): Promise<AdminBankHistoryMeta[]> {
  if (!env.DB || !SAFE_ID_RE.test(bankId)) return [];
  try {
    const db = drizzle(env.DB);
    const rows = await db
      .select({
        id: adminBankHistory.id,
        bankId: adminBankHistory.bankId,
        version: adminBankHistory.version,
        questionCount: adminBankHistory.questionCount,
        summary: adminBankHistory.summary,
        createdAt: adminBankHistory.createdAt,
      })
      .from(adminBankHistory)
      .where(eq(adminBankHistory.bankId, bankId))
      .orderBy(desc(adminBankHistory.id))
      .limit(MAX_HISTORY_PER_BANK)
      .all();
    return rows;
  } catch {
    return [];
  }
}

export async function listAllBankHistoryCountsFromD1(
  env: WorkerBindings
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!env.DB) return counts;
  try {
    const rows = await env.DB.prepare(
      'SELECT bank_id, COUNT(*) AS cnt FROM admin_bank_history GROUP BY bank_id'
    ).all<{ bank_id: string; cnt: number }>();
    for (const r of rows.results || []) {
      counts.set(r.bank_id, Number(r.cnt || 0));
    }
  } catch {
    // Ignore if table not migrated yet.
  }
  return counts;
}

async function pruneBankHistory(env: WorkerBindings, bankId: string): Promise<void> {
  const db = drizzle(env.DB);
  const allRows = await db
    .select({ id: adminBankHistory.id })
    .from(adminBankHistory)
    .where(eq(adminBankHistory.bankId, bankId))
    .orderBy(desc(adminBankHistory.id))
    .all();

  if (allRows.length <= MAX_HISTORY_PER_BANK) return;
  const idsToDelete = allRows.slice(MAX_HISTORY_PER_BANK).map((r) => r.id);
  if (idsToDelete.length > 0) {
    await db.delete(adminBankHistory).where(inArray(adminBankHistory.id, idsToDelete));
  }
}

/**
 * Upserts a validated ExamBank into `admin_banks`, recording the previous snapshot into
 * `admin_bank_history` and pruning so each bank keeps at most 3 rollback snapshots.
 */
export async function saveBankOverrideWithHistory(
  env: WorkerBindings,
  bank: ExamBank,
  options: {
    summary: string;
    updatedBy: string;
    previousStaticBank?: ExamBank | null;
  }
): Promise<{ version: number; updatedAt: number; history: AdminBankHistoryMeta[] }> {
  await ensureAdminTables(env);
  const db = drizzle(env.DB);
  const now = Date.now();
  const existing = await db
    .select()
    .from(adminBanks)
    .where(eq(adminBanks.bankId, bank.id))
    .get();

  if (existing) {
    await db.insert(adminBankHistory).values({
      bankId: bank.id,
      version: existing.version,
      bankJson: existing.bankJson,
      questionCount: existing.questionCount,
      summary: options.summary || `v${existing.version} 备份`,
      createdAt: existing.updatedAt || now,
    });
  } else if (options.previousStaticBank) {
    await db.insert(adminBankHistory).values({
      bankId: bank.id,
      version: 0,
      bankJson: JSON.stringify(options.previousStaticBank),
      questionCount: options.previousStaticBank.questions.length,
      summary: '静态基线版本',
      createdAt: now - 1,
    });
  }

  await pruneBankHistory(env, bank.id);

  const nextVersion = existing ? existing.version + 1 : 1;
  const normalizedBank: ExamBank = { ...bank, version: nextVersion };
  const serialized = JSON.stringify(normalizedBank);

  // 不用 onConflictDoUpdate：它会把整本题库 JSON 作为参数绑定两次（insert + set），
  // 大题库单条语句会超出 D1 限制并触发 500。拆成 UPDATE / INSERT，JSON 只绑定一次。
  const row = {
    subjectId: bank.subjectId,
    title: bank.title,
    bankJson: serialized,
    questionCount: normalizedBank.questions.length,
    version: nextVersion,
    updatedAt: now,
    updatedBy: options.updatedBy,
  };
  if (existing) {
    await db.update(adminBanks).set(row).where(eq(adminBanks.bankId, bank.id));
  } else {
    await db.insert(adminBanks).values({ bankId: bank.id, ...row });
  }

  const history = await listBankHistoryFromD1(env, bank.id);
  return { version: nextVersion, updatedAt: now, history };
}

export async function rollbackBankOverride(
  env: WorkerBindings,
  bankId: string,
  historyId: number,
  updatedBy: string
): Promise<{ ok: true; bank: ExamBank; version: number; history: AdminBankHistoryMeta[] } | { ok: false; error: string }> {
  await ensureAdminTables(env);
  const db = drizzle(env.DB);
  const target = await db
    .select()
    .from(adminBankHistory)
    .where(eq(adminBankHistory.id, historyId))
    .get();

  if (!target || target.bankId !== bankId) {
    return { ok: false, error: '未找到指定的历史版本记录' };
  }

  let parsed: ExamBank;
  try {
    parsed = JSON.parse(target.bankJson) as ExamBank;
  } catch {
    return { ok: false, error: '历史快照 JSON 已损坏，无法回滚' };
  }

  const saved = await saveBankOverrideWithHistory(env, parsed, {
    summary: `回滚前自动备份（目标 v${target.version}）`,
    updatedBy,
  });

  return {
    ok: true,
    bank: { ...parsed, version: saved.version },
    version: saved.version,
    history: saved.history,
  };
}

// ---------------------------------------------------------------------------
// Public & Admin Resolved Views (D1 Override + Static Asset Fallback)
// ---------------------------------------------------------------------------

/**
 * Resolves the public catalog for `/api/catalog`:
 * - Merges D1 `admin_banks` overrides on top of static `/banks/catalog.json`
 * - Applies global visibility rules (`hiddenSubjects`, `hiddenBanks`, `hiddenTopics`)
 * - Exposes `defaultMockSources` and the entry `preloadBankId` from `admin_config`
 */
export async function resolvePublicCatalog(
  request: Request,
  env: WorkerBindings
): Promise<BankCatalog> {
  const [staticCatalog, config, overrides] = await Promise.all([
    fetchStaticCatalog(request, env),
    loadAdminConfigFromD1(env),
    loadAllAdminBanksFromD1(env),
  ]);

  const hiddenSubjects = new Set(config.hiddenSubjects);
  const hiddenBanks = new Set(config.hiddenBanks);

  const subjectMap = new Map<string, CatalogSubject>();
  const subjectOrder: string[] = [];

  for (const subj of staticCatalog.subjects) {
    if (hiddenSubjects.has(subj.id)) continue;
    subjectOrder.push(subj.id);
    subjectMap.set(subj.id, {
      ...subj,
      banks: [],
    });
  }

  const seenBankIds = new Set<string>();

  for (const staticSubj of staticCatalog.subjects) {
    if (hiddenSubjects.has(staticSubj.id)) continue;
    const targetSubj = subjectMap.get(staticSubj.id)!;

    for (const staticEntry of staticSubj.banks) {
      if (hiddenBanks.has(staticEntry.id)) continue;
      seenBankIds.add(staticEntry.id);

      const override = overrides.get(staticEntry.id);
      const hiddenTopics = getHiddenTopicSetForBank(config, staticEntry.id);

      if (override) {
        const visibleBank = filterBankByHiddenTopics(override.bank, hiddenTopics);
        targetSubj.banks.push({
          ...staticEntry,
          title: override.bank.title,
          file: `/api/banks/${encodeURIComponent(staticEntry.id)}`,
          questionCount: visibleBank.questions.length,
          typeCounts: computeTypeCounts(visibleBank.questions),
          hasExamBlueprint: Boolean(
            visibleBank.examBlueprint && visibleBank.examBlueprint.sections.length > 0
          ),
        });
      } else if (hiddenTopics.size > 0) {
        // When static bank has hidden topics configured, compute exact visible counts.
        const staticBank = await fetchStaticBank(request, env, staticEntry.id, staticEntry.file);
        if (staticBank) {
          const visibleBank = filterBankByHiddenTopics(staticBank, hiddenTopics);
          targetSubj.banks.push({
            ...staticEntry,
            file: `/api/banks/${encodeURIComponent(staticEntry.id)}`,
            questionCount: visibleBank.questions.length,
            typeCounts: computeTypeCounts(visibleBank.questions),
            hasExamBlueprint: Boolean(
              visibleBank.examBlueprint && visibleBank.examBlueprint.sections.length > 0
            ),
          });
        } else {
          targetSubj.banks.push({
            ...staticEntry,
            file: `/api/banks/${encodeURIComponent(staticEntry.id)}`,
          });
        }
      } else {
        targetSubj.banks.push({
          ...staticEntry,
          file: `/api/banks/${encodeURIComponent(staticEntry.id)}`,
        });
      }
    }
  }

  // Append newly uploaded D1-only banks not present in static catalog.json.
  for (const override of overrides.values()) {
    if (seenBankIds.has(override.bankId)) continue;
    if (hiddenBanks.has(override.bankId) || hiddenSubjects.has(override.subjectId)) continue;

    let subj = subjectMap.get(override.subjectId);
    if (!subj) {
      subj = {
        id: override.subjectId,
        name: override.subjectId.toUpperCase(),
        shortName: override.subjectId.slice(0, 6),
        description: `${override.bank.title}`,
        banks: [],
      };
      subjectOrder.push(subj.id);
      subjectMap.set(subj.id, subj);
    }

    const hiddenTopics = getHiddenTopicSetForBank(config, override.bankId);
    const visibleBank = filterBankByHiddenTopics(override.bank, hiddenTopics);
    subj.banks.push({
      id: override.bankId,
      title: override.bank.title,
      file: `/api/banks/${encodeURIComponent(override.bankId)}`,
      questionCount: visibleBank.questions.length,
      typeCounts: computeTypeCounts(visibleBank.questions),
      hasExamBlueprint: Boolean(
        visibleBank.examBlueprint && visibleBank.examBlueprint.sections.length > 0
      ),
    });
  }

  const subjects = subjectOrder
    .map((id) => subjectMap.get(id)!)
    .filter((s) => s.banks.length > 0)
    .map((s) => ({
      ...s,
      banks: sortCatalogBanks(s.banks),
    }));

  const hasDefaultMock = Object.keys(config.defaultMockSources).length > 0;
  // Only expose the entry preload bank while it is still publicly visible; a hidden or
  // removed bank must never make clients fetch a bank they cannot open.
  const preloadBankId =
    config.preloadBankId &&
    subjects.some((s) => s.banks.some((b) => b.id === config.preloadBankId))
      ? config.preloadBankId
      : null;
  return {
    version: staticCatalog.version,
    subjects,
    ...(hasDefaultMock ? { defaultMockSources: config.defaultMockSources } : {}),
    ...(preloadBankId ? { preloadBankId } : {}),
  };
}

/**
 * Resolves a single ExamBank for `/api/banks/:id`:
 * - Checks global visibility (`hiddenBanks` / `hiddenSubjects`)
 * - Prefers D1 `admin_banks` override, automatically falling back to static `/banks/:id.json`
 * - Applies `hiddenTopics` filtering
 */
export async function resolvePublicBank(
  request: Request,
  env: WorkerBindings,
  bankId: string
): Promise<ExamBank | null> {
  if (!SAFE_ID_RE.test(bankId)) return null;

  const [config, override] = await Promise.all([
    loadAdminConfigFromD1(env),
    loadAdminBankFromD1(env, bankId),
  ]);

  if (config.hiddenBanks.includes(bankId)) {
    return null;
  }

  let bank: ExamBank | null = override?.bank ?? null;
  if (!bank) {
    bank = await fetchStaticBank(request, env, bankId);
  }
  if (!bank) return null;

  if (config.hiddenSubjects.includes(bank.subjectId)) {
    return null;
  }

  const hiddenTopics = getHiddenTopicSetForBank(config, bankId);
  return filterBankByHiddenTopics(bank, hiddenTopics);
}

/**
 * Resolves the raw unfiltered ExamBank for admin inspection/editing (D1 override or static).
 */
export async function resolveRawBankForAdmin(
  request: Request,
  env: WorkerBindings,
  bankId: string
): Promise<{
  bank: ExamBank;
  isOverridden: boolean;
  override: AdminBankOverrideRecord | null;
  staticBank: ExamBank | null;
} | null> {
  if (!SAFE_ID_RE.test(bankId)) return null;
  const [override, staticBank] = await Promise.all([
    loadAdminBankFromD1(env, bankId),
    fetchStaticBank(request, env, bankId),
  ]);

  if (override) {
    return { bank: override.bank, isOverridden: true, override, staticBank };
  }
  if (staticBank) {
    return { bank: staticBank, isOverridden: false, override: null, staticBank };
  }
  return null;
}

/**
 * Resolves the complete unfiltered catalog + override/topic metadata for the `/admin` portal.
 */
export async function resolveAdminFullCatalog(
  request: Request,
  env: WorkerBindings
): Promise<{
  subjects: AdminCatalogSubjectView[];
  config: AdminGlobalConfig;
  allBanks: Map<string, ExamBank>;
}> {
  const [staticCatalog, config, overrides, historyCounts] = await Promise.all([
    fetchStaticCatalog(request, env),
    loadAdminConfigFromD1(env),
    loadAllAdminBanksFromD1(env),
    listAllBankHistoryCountsFromD1(env),
  ]);

  const hiddenSubjects = new Set(config.hiddenSubjects);
  const hiddenBanks = new Set(config.hiddenBanks);
  const allBanks = new Map<string, ExamBank>();

  const subjectMap = new Map<string, AdminCatalogSubjectView>();
  const subjectOrder: string[] = [];

  for (const subj of staticCatalog.subjects) {
    subjectOrder.push(subj.id);
    subjectMap.set(subj.id, {
      id: subj.id,
      name: subj.name,
      shortName: subj.shortName,
      description: subj.description,
      hidden: hiddenSubjects.has(subj.id),
      banks: [],
    });
  }

  const seenBankIds = new Set<string>();

  for (const staticSubj of staticCatalog.subjects) {
    const targetSubj = subjectMap.get(staticSubj.id)!;
    for (const entry of staticSubj.banks) {
      seenBankIds.add(entry.id);
      const override = overrides.get(entry.id) ?? null;
      const staticBank = await fetchStaticBank(request, env, entry.id, entry.file);
      const activeBank = override?.bank ?? staticBank;
      if (activeBank) allBanks.set(entry.id, activeBank);

      targetSubj.banks.push({
        id: entry.id,
        subjectId: staticSubj.id,
        title: activeBank?.title ?? entry.title,
        file: entry.file,
        questionCount: activeBank ? activeBank.questions.length : entry.questionCount,
        typeCounts: activeBank ? computeTypeCounts(activeBank.questions) : entry.typeCounts,
        hasExamBlueprint: activeBank
          ? Boolean(activeBank.examBlueprint && activeBank.examBlueprint.sections.length > 0)
          : Boolean(entry.hasExamBlueprint),
        hidden: hiddenBanks.has(entry.id),
        isOverridden: Boolean(override),
        overrideVersion: override?.version ?? null,
        overrideUpdatedAt: override?.updatedAt ?? null,
        overrideUpdatedBy: override?.updatedBy ?? null,
        hasStaticFallback: Boolean(staticBank),
        historyCount: historyCounts.get(entry.id) ?? 0,
        topics: activeBank ? extractUniqueTopics(activeBank.questions) : [],
        hiddenTopics: config.hiddenTopics[entry.id] ?? [],
      });
    }
  }

  // Include D1-only uploaded banks that are not in static catalog.json.
  for (const override of overrides.values()) {
    if (seenBankIds.has(override.bankId)) continue;
    allBanks.set(override.bankId, override.bank);

    let subj = subjectMap.get(override.subjectId);
    if (!subj) {
      subj = {
        id: override.subjectId,
        name: override.subjectId.toUpperCase(),
        shortName: override.subjectId.slice(0, 6),
        description: override.bank.title,
        hidden: hiddenSubjects.has(override.subjectId),
        banks: [],
      };
      subjectOrder.push(subj.id);
      subjectMap.set(subj.id, subj);
    }

    subj.banks.push({
      id: override.bankId,
      subjectId: override.subjectId,
      title: override.bank.title,
      file: `/api/banks/${encodeURIComponent(override.bankId)}`,
      questionCount: override.bank.questions.length,
      typeCounts: computeTypeCounts(override.bank.questions),
      hasExamBlueprint: Boolean(
        override.bank.examBlueprint && override.bank.examBlueprint.sections.length > 0
      ),
      hidden: hiddenBanks.has(override.bankId),
      isOverridden: true,
      overrideVersion: override.version,
      overrideUpdatedAt: override.updatedAt,
      overrideUpdatedBy: override.updatedBy,
      hasStaticFallback: false,
      historyCount: historyCounts.get(override.bankId) ?? 0,
      topics: extractUniqueTopics(override.bank.questions),
      hiddenTopics: config.hiddenTopics[override.bankId] ?? [],
    });
  }

  const subjects = subjectOrder.map((id) => {
    const s = subjectMap.get(id)!;
    return { ...s, banks: sortCatalogBanks(s.banks) };
  });

  return { subjects, config, allBanks };
}
