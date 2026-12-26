import { logWorkerError } from './error-log';
import { desc, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { STATIC_BANK_HASHES } from '../../shared/bank-hashes.generated';
import { normalizeObjectiveQuestions } from '../../shared/judge';
import type {
  AdminGlobalConfig,
  BankCatalog,
  BankLoadMode,
  CatalogBankEntry,
  CatalogSubject,
  ExamBank,
  ExamBlueprint,
  ExamBlueprintSection,
  MockSourceConfig,
  PresetPaper,
  Question,
  QuestionType,
  FilterQuestionType,
  SubjectActivation,
} from '../../shared/types';
import { adminBankHistory, adminBanks, adminConfig } from '../db/schema';
import type { WorkerBindings } from '../types';
import { budgetCacheTtlMs, getD1BudgetState, type D1BudgetLevel } from './d1-budget';
import { listSubjectKeys, resolveSubjectActivations, resolveUnlockedSubjects } from './subject-keys';

export const AUTHORITATIVE_MOCK_ID = 'llm-mock-01';
export const GLOBAL_CONFIG_KEY = 'global';
export const MAX_HISTORY_PER_BANK = 3;
/** D1 宕机降级时允许公开下发的静态科目白名单（绝不包含密钥隐藏科目 dip）。 */
export const DEGRADED_PUBLIC_SUBJECT_IDS: ReadonlySet<string> = new Set([
  'sqt',
  'coa',
  'javaee',
  'maogai',
  'cloud',
]);

const VALID_QUESTION_TYPES = new Set<string>([
  'single',
  'multi',
  'judge',
  'blank',
  'short',
  'application',
]);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
// Entry-preload default when the admin has not picked a bank (see sanitizeAdminConfig).
const DEFAULT_PRELOAD_BANK_ID = 'coa-exam';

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
  widgetKeys: string[];
}

export interface AdminCatalogSubjectView {
  id: string;
  name: string;
  shortName: string;
  description: string;
  hidden: boolean;
  /** 是否设了密钥隐藏（只下发状态，密钥明文/哈希永不下发）。 */
  hasKey: boolean;
  keyWeak: boolean;
  keyUpdatedAt: number | null;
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
    preloadBankId: DEFAULT_PRELOAD_BANK_ID,
    subjectNames: {},
  };
}

/** PUT 的四个集合必须显式提供，不能把漏传、类型错误当作清空。 */
export function isAdminConfigWrite(raw: unknown): raw is AdminGlobalConfig {
  const strings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === 'string');
  return isPlainObject(raw) && strings(raw.hiddenSubjects) && strings(raw.hiddenBanks) &&
    isPlainObject(raw.hiddenTopics) && Object.values(raw.hiddenTopics).every(strings) &&
    isPlainObject(raw.defaultMockSources) && Object.values(raw.defaultMockSources).every((source) =>
      isPlainObject(source) &&
      (source.enabledBankIds === undefined || strings(source.enabledBankIds)) &&
      (source.disabledTopics === undefined || strings(source.disabledTopics))
    ) &&
    (raw.preloadBankId === undefined || raw.preloadBankId === null || typeof raw.preloadBankId === 'string') &&
    (raw.subjectNames === undefined || (isPlainObject(raw.subjectNames) &&
      Object.values(raw.subjectNames).every((name) => typeof name === 'string')));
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

  const rawPreload =
    typeof raw.preloadBankId === 'string' ? raw.preloadBankId.trim() : '';
  // Default entry preload: the COA bank carries the definitely-tested final
  // questions, so first-time visitors warm it immediately. An explicit admin
  // choice always wins; clearing the admin field falls back to this default
  // (there is no admin-side "disable preload" state by design).
  const preloadBankId =
    rawPreload && SAFE_ID_RE.test(rawPreload) ? rawPreload : DEFAULT_PRELOAD_BANK_ID;

  const subjectNames: Record<string, string> = {};
  if (isPlainObject(raw.subjectNames)) {
    for (const [id, name] of Object.entries(raw.subjectNames)) {
      const cleanId = id.trim();
      const cleanName = typeof name === 'string' ? name.trim().slice(0, 60) : '';
      if (cleanId && cleanName) subjectNames[cleanId] = cleanName;
    }
  }
  return { hiddenSubjects, hiddenBanks, hiddenTopics, defaultMockSources, preloadBankId, subjectNames };
}

export function sortCatalogBanks<T extends { id: string }>(banks: readonly T[]): T[] {
  return [...banks].sort((a, b) => {
    if (a.id === AUTHORITATIVE_MOCK_ID && b.id !== AUTHORITATIVE_MOCK_ID) return -1;
    if (b.id === AUTHORITATIVE_MOCK_ID && a.id !== AUTHORITATIVE_MOCK_ID) return 1;
    return 0;
  });
}

export function computeTypeCounts(
  questions: readonly Question[]
): Partial<Record<FilterQuestionType, number>> {
  const counts: Partial<Record<FilterQuestionType, number>> = {};
  for (const q of questions) {
    // 与书架/筛选栏统一口径：连线题（blank + 【连线匹配】）单列 matching，不计入普通填空。
    const t: FilterQuestionType =
      normalizeQuestionType(q.type) === 'blank' && q.stem.includes('【连线匹配】')
        ? 'matching'
        : normalizeQuestionType(q.type);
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
  const version = typeof raw.version === 'number' ? raw.version : 2;
  return {
    version,
    subjects: raw.subjects.map((s) => ({
      ...s,
      banks: sortCatalogBanks(
        (Array.isArray(s.banks) ? s.banks : []).map((b) => ({
          ...b,
          loadMode: 'static' as const,
          contentVersion: STATIC_BANK_HASHES[b.id] ?? `v${version}`,
        }))
      ),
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

/**
 * Validates optional fixed preset papers (teacher-issued papers with exact
 * question order). Every referenced question must exist in the bank, appear
 * once per paper, and section scores must add up to the paper total so the
 * client never renders a paper it cannot grade.
 */
export function validatePresetPapersPayload(
  raw: unknown,
  questionIds: ReadonlySet<string>
): { ok: true; presetPapers?: PresetPaper[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'presetPapers 必须是数组' };
  }
  if (raw.length === 0) return { ok: true };

  const seenPaperIds = new Set<string>();
  const papers: PresetPaper[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    if (!isPlainObject(p)) {
      return { ok: false, error: `第 ${i + 1} 套预置试卷必须是对象` };
    }
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!id || !SAFE_ID_RE.test(id) || seenPaperIds.has(id)) {
      return { ok: false, error: `预置试卷 ID "${id}" 无效或重复` };
    }
    seenPaperIds.add(id);
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    if (!title) {
      return { ok: false, error: `预置试卷 ${id} 缺少标题 title` };
    }
    const durationMinutes = Number(p.durationMinutes);
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      return { ok: false, error: `预置试卷「${title}」时长 durationMinutes 必须为正数` };
    }
    if (!Array.isArray(p.sections) || p.sections.length === 0) {
      return { ok: false, error: `预置试卷「${title}」至少需要 1 个大题 section` };
    }

    const seenSecIds = new Set<string>();
    const seenQids = new Set<string>();
    const sections: PresetPaper['sections'] = [];
    let computedTotal = 0;
    for (let j = 0; j < p.sections.length; j++) {
      const s = p.sections[j];
      if (!isPlainObject(s)) {
        return { ok: false, error: `预置试卷「${title}」第 ${j + 1} 个大题必须是对象` };
      }
      const secId = typeof s.id === 'string' ? s.id.trim() : `sec-${j + 1}`;
      if (!secId || seenSecIds.has(secId)) {
        return { ok: false, error: `预置试卷「${title}」大题 ID "${secId}" 为空或重复` };
      }
      seenSecIds.add(secId);
      const secTitle = typeof s.title === 'string' ? s.title.trim() : '';
      if (!secTitle) {
        return { ok: false, error: `预置试卷「${title}」大题 ${secId} 缺少标题 title` };
      }
      const scorePerQuestion = Number(s.scorePerQuestion);
      if (!Number.isFinite(scorePerQuestion) || scorePerQuestion < 0) {
        return { ok: false, error: `预置试卷「${title}」大题「${secTitle}」单题分值必须为非负数` };
      }
      if (!Array.isArray(s.questionIds) || s.questionIds.length === 0) {
        return { ok: false, error: `预置试卷「${title}」大题「${secTitle}」缺少 questionIds` };
      }
      const qids: string[] = [];
      for (const rawQid of s.questionIds) {
        const qid = typeof rawQid === 'string' ? rawQid.trim() : '';
        if (!qid || !questionIds.has(qid)) {
          return { ok: false, error: `预置试卷「${title}」引用了不存在的题目 "${qid}"` };
        }
        if (seenQids.has(qid)) {
          return { ok: false, error: `预置试卷「${title}」题目 "${qid}" 重复出现` };
        }
        seenQids.add(qid);
        qids.push(qid);
      }
      computedTotal = Math.round((computedTotal + qids.length * scorePerQuestion) * 10) / 10;
      sections.push({ id: secId, title: secTitle, scorePerQuestion, questionIds: qids });
    }

    const totalScore = Number(p.totalScore);
    if (!Number.isFinite(totalScore) || Math.abs(totalScore - computedTotal) > 0.01) {
      return {
        ok: false,
        error: `预置试卷「${title}」总分 totalScore (${p.totalScore}) 与大题分值之和 (${computedTotal}) 不一致`,
      };
    }
    const description =
      typeof p.description === 'string' && p.description.trim() ? p.description.trim() : undefined;
    papers.push({
      id,
      title,
      ...(description ? { description } : {}),
      durationMinutes: Math.floor(durationMinutes),
      totalScore,
      sections,
    });
  }

  return { ok: true, presetPapers: papers };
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

const WIDGET_FENCE_RE = /```eh-widget[ \t]*\r?\n?([\s\S]*?)```/gi;

function validateResolvedWidgetPayload(
  resolved: Record<string, unknown>,
  label: string
): { ok: true } | { ok: false; error: string } {
  const kind = typeof resolved.kind === 'string' ? resolved.kind.trim().toLowerCase() : '';
  if (kind === 'cfg') {
    if (!Array.isArray(resolved.nodes) || resolved.nodes.length === 0) {
      return { ok: false, error: `${label}：cfg 组件缺少非空 nodes 数组` };
    }
    const nodeIds = new Set<string>();
    for (let i = 0; i < resolved.nodes.length; i++) {
      const n = resolved.nodes[i];
      if (!isPlainObject(n)) return { ok: false, error: `${label}：nodes[${i}] 必须是对象` };
      const nid = typeof n.id === 'string' || typeof n.id === 'number' ? String(n.id).trim() : '';
      if (!nid) return { ok: false, error: `${label}：nodes[${i}] 缺少 id` };
      if (nodeIds.has(nid)) return { ok: false, error: `${label}：节点 id "${nid}" 重复` };
      nodeIds.add(nid);
    }
    if (Array.isArray(resolved.edges)) {
      for (let i = 0; i < resolved.edges.length; i++) {
        const e = resolved.edges[i];
        if (!isPlainObject(e)) return { ok: false, error: `${label}：edges[${i}] 必须是对象` };
        const from = typeof e.from === 'string' || typeof e.from === 'number' ? String(e.from).trim() : '';
        const to = typeof e.to === 'string' || typeof e.to === 'number' ? String(e.to).trim() : '';
        if (!nodeIds.has(from) || !nodeIds.has(to)) {
          return { ok: false, error: `${label}：edges[${i}] (${from} → ${to}) 引用了不存在的节点` };
        }
      }
    }
    const pathIds = new Set<string>();
    if (Array.isArray(resolved.paths)) {
      resolved.paths.forEach((p, idx) => {
        if (!isPlainObject(p)) return;
        const pid = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `p${idx + 1}`;
        pathIds.add(pid);
      });
    }
    if (typeof resolved.activePath === 'string' && resolved.activePath.trim()) {
      const ap = resolved.activePath.trim();
      if (ap !== 'all' && !pathIds.has(ap)) {
        return { ok: false, error: `${label}：activePath "${ap}" 在 paths 中不存在` };
      }
    }
    return { ok: true };
  }

  if (kind === 'grid-stepper') {
    if (!Array.isArray(resolved.modes) || resolved.modes.length === 0) {
      return { ok: false, error: `${label}：grid-stepper 缺少非空 modes 数组` };
    }
    const modeSteps = new Map<string, Array<{ id?: string; label: string }>>();
    for (let mIdx = 0; mIdx < resolved.modes.length; mIdx++) {
      const m = resolved.modes[mIdx];
      if (!isPlainObject(m)) return { ok: false, error: `${label}：modes[${mIdx}] 必须是对象` };
      const modeId = typeof m.id === 'string' || typeof m.id === 'number' ? String(m.id).trim() : '';
      if (!modeId) return { ok: false, error: `${label}：modes[${mIdx}] 缺少 id` };
      if (modeSteps.has(modeId)) return { ok: false, error: `${label}：模式 id "${modeId}" 重复` };
      if (typeof m.label !== 'string' || !m.label.trim()) {
        return { ok: false, error: `${label}：模式 "${modeId}" 缺少 label` };
      }
      if (!Array.isArray(m.columns) || m.columns.length === 0) {
        return { ok: false, error: `${label}：模式 "${modeId}" 缺少非空 columns 数组` };
      }
      const colIds = new Set<string>();
      const cellIds = new Set<string>();
      for (let cIdx = 0; cIdx < m.columns.length; cIdx++) {
        const col = m.columns[cIdx];
        if (!isPlainObject(col)) {
          return { ok: false, error: `${label}：模式 "${modeId}" columns[${cIdx}] 必须是对象` };
        }
        const colId = typeof col.id === 'string' || typeof col.id === 'number' ? String(col.id).trim() : '';
        if (!colId) return { ok: false, error: `${label}：模式 "${modeId}" 第 ${cIdx + 1} 列缺少 id` };
        if (colIds.has(colId)) return { ok: false, error: `${label}：模式 "${modeId}" 列 "${colId}" 重复` };
        colIds.add(colId);
        if (typeof col.title !== 'string' || !col.title.trim()) {
          return { ok: false, error: `${label}：模式 "${modeId}" 列 "${colId}" 缺少 title` };
        }
        if (!Array.isArray(col.cells) || col.cells.length === 0) {
          return { ok: false, error: `${label}：模式 "${modeId}" 列 "${colId}" 缺少非空 cells 数组` };
        }
        for (let ci = 0; ci < col.cells.length; ci++) {
          const cell = col.cells[ci];
          if (!isPlainObject(cell)) {
            return { ok: false, error: `${label}：模式 "${modeId}" 列 "${colId}" cells[${ci}] 必须是对象` };
          }
          const cellId =
            typeof cell.id === 'string' || typeof cell.id === 'number' ? String(cell.id).trim() : '';
          if (!cellId) return { ok: false, error: `${label}：模式 "${modeId}" 列 "${colId}" 格子缺少 id` };
          if (cellIds.has(cellId)) return { ok: false, error: `${label}：模式 "${modeId}" 格子 "${cellId}" 重复` };
          cellIds.add(cellId);
          if (typeof cell.title !== 'string' || !cell.title.trim()) {
            return { ok: false, error: `${label}：模式 "${modeId}" 格子 "${cellId}" 缺少 title` };
          }
        }
      }

      if (!Array.isArray(m.steps) || m.steps.length === 0) {
        return { ok: false, error: `${label}：模式 "${modeId}" 缺少非空 steps 数组` };
      }
      const stepsMeta: Array<{ id?: string; label: string }> = [];
      for (let sIdx = 0; sIdx < m.steps.length; sIdx++) {
        const st = m.steps[sIdx];
        if (!isPlainObject(st)) {
          return { ok: false, error: `${label}：模式 "${modeId}" steps[${sIdx}] 必须是对象` };
        }
        const sLabel = typeof st.label === 'string' ? st.label.trim() : '';
        if (!sLabel) return { ok: false, error: `${label}：模式 "${modeId}" 第 ${sIdx + 1} 步缺少 label` };
        stepsMeta.push({
          id: typeof st.id === 'string' && st.id.trim() ? st.id.trim() : undefined,
          label: sLabel,
        });
        if (st.activeCol !== undefined && st.activeCol !== null && st.activeCol !== '') {
          const colRef =
            typeof st.activeCol === 'string' || typeof st.activeCol === 'number'
              ? String(st.activeCol).trim()
              : '';
          if (!colRef || !colIds.has(colRef)) {
            return {
              ok: false,
              error: `${label}：模式 "${modeId}" 第 ${sIdx + 1} 步的 activeCol "${colRef}" 不存在`,
            };
          }
        }
        if (st.activeCells !== undefined && st.activeCells !== null) {
          if (!Array.isArray(st.activeCells)) {
            return { ok: false, error: `${label}：模式 "${modeId}" 第 ${sIdx + 1} 步 activeCells 必须是数组` };
          }
          for (const rawRef of st.activeCells) {
            const ref =
              typeof rawRef === 'string' || typeof rawRef === 'number' ? String(rawRef).trim() : '';
            if (!ref || !cellIds.has(ref)) {
              return {
                ok: false,
                error: `${label}：模式 "${modeId}" 第 ${sIdx + 1} 步 activeCells 引用了不存在的格子 "${ref}"`,
              };
            }
          }
        }
      }
      modeSteps.set(modeId, stepsMeta);
    }

    const firstModeId = String((resolved.modes[0] as Record<string, unknown>).id ?? '').trim();
    let targetModeId = firstModeId;
    if (resolved.activeMode !== undefined && resolved.activeMode !== null && resolved.activeMode !== '') {
      const am = typeof resolved.activeMode === 'string' ? resolved.activeMode.trim() : '';
      if (!am || !modeSteps.has(am)) {
        return { ok: false, error: `${label}：activeMode "${am}" 在 modes 中不存在` };
      }
      targetModeId = am;
    }
    if (resolved.activeStep !== undefined && resolved.activeStep !== null && resolved.activeStep !== '') {
      const steps = modeSteps.get(targetModeId) ?? [];
      if (typeof resolved.activeStep === 'number') {
        if (!Number.isInteger(resolved.activeStep) || resolved.activeStep < 0 || resolved.activeStep >= steps.length) {
          return {
            ok: false,
            error: `${label}：activeStep (${resolved.activeStep}) 超出范围（0–${Math.max(0, steps.length - 1)}）`,
          };
        }
      } else if (typeof resolved.activeStep === 'string') {
        const ref = resolved.activeStep.trim();
        if (!steps.some((s) => s.id === ref || s.label === ref)) {
          return { ok: false, error: `${label}：activeStep "${ref}" 在对应 steps 中不存在` };
        }
      } else {
        return { ok: false, error: `${label}：activeStep 必须是整数索引或步骤 label` };
      }
    }
    return { ok: true };
  }

  return {
    ok: false,
    error: `${label}：不支持的 eh-widget 类型 "${kind || '(空)'}"（支持 cfg / grid-stepper）`,
  };
}

export function validateBankWidgetsMap(
  raw: unknown
): { ok: true; widgets: Record<string, unknown> | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, widgets: undefined };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, error: '题库 widgets 必须是 JSON 对象' };
  }
  const cleanWidgets: Record<string, unknown> = {};
  for (const [wKey, wVal] of Object.entries(raw)) {
    const cleanKey = wKey.trim();
    if (!cleanKey) {
      return { ok: false, error: '题库 widgets 存在空模板键名' };
    }
    if (!isPlainObject(wVal)) {
      return { ok: false, error: `题库 widgets["${cleanKey}"] 必须是 JSON 对象` };
    }
    const checked = validateResolvedWidgetPayload(wVal, `widgets["${cleanKey}"]`);
    if (!checked.ok) return checked;
    cleanWidgets[cleanKey] = wVal;
  }
  return {
    ok: true,
    widgets: Object.keys(cleanWidgets).length > 0 ? cleanWidgets : undefined,
  };
}

export function validateQuestionWidgets(
  question: Question,
  bankWidgets?: Record<string, unknown>
): { ok: true } | { ok: false; error: string } {
  const texts: Array<{ field: string; value: string }> = [
    { field: 'stem', value: question.stem },
    { field: 'brief', value: question.answerFormats?.brief ?? '' },
    { field: 'detail', value: question.answerFormats?.detail ?? '' },
    ...(question.answerFormats?.points ?? []).map((p, i) => ({ field: `points[${i}]`, value: p })),
  ];

  for (const item of texts) {
    if (!item.value || !item.value.includes('eh-widget')) continue;
    WIDGET_FENCE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    let blockIdx = 0;
    while ((match = WIDGET_FENCE_RE.exec(item.value)) !== null) {
      blockIdx += 1;
      const label = `题目 ${question.id} (${item.field} eh-widget #${blockIdx})`;
      const rawJson = (match[1] ?? '').trim();
      if (!rawJson) {
        return { ok: false, error: `${label}：代码块为空` };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        return {
          ok: false,
          error: `${label}：JSON 语法错误 (${err instanceof Error ? err.message : 'invalid JSON'})`,
        };
      }
      if (!isPlainObject(parsed)) {
        return { ok: false, error: `${label}：根节点必须是 JSON 对象` };
      }
      let resolved: Record<string, unknown> = parsed;
      if ('use' in parsed) {
        const useKey = typeof parsed.use === 'string' ? parsed.use.trim() : '';
        if (!useKey) {
          return { ok: false, error: `${label}："use" 必须是非空字符串` };
        }
        const base =
          bankWidgets && Object.prototype.hasOwnProperty.call(bankWidgets, useKey)
            ? bankWidgets[useKey]
            : undefined;
        if (!isPlainObject(base)) {
          return { ok: false, error: `${label}：引用的模板 "${useKey}" 在题库 widgets 中不存在` };
        }
        const { use: _ignored, ...overrides } = parsed;
        resolved = { ...base, ...overrides };
      }
      const checked = validateResolvedWidgetPayload(resolved, label);
      if (!checked.ok) return checked;
    }
  }
  return { ok: true };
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

  // Validate & preserve optional fixed preset papers so D1 overrides never strip them.
  const presetRes = validatePresetPapersPayload(raw.presetPapers, seenIds);
  if (!presetRes.ok) return presetRes;
  const presetPapers = presetRes.presetPapers;

  // Validate & preserve optional root-level `widgets` dictionary so D1 overrides never strip templates.
  const widgetsRes = validateBankWidgetsMap(raw.widgets);
  if (!widgetsRes.ok) return widgetsRes;
  const widgets = widgetsRes.widgets;

  for (const q of questions) {
    const qWidgetCheck = validateQuestionWidgets(q, widgets);
    if (!qWidgetCheck.ok) return qWidgetCheck;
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
      ...(presetPapers ? { presetPapers } : {}),
      ...(widgets ? { widgets } : {}),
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

// 管理员改配置后其它 isolate 最多延迟 60s（按 D1 额度等级动态拉长）生效；本 isolate 写操作主动失效。
let adminConfigCache: {
  at: number;
  value: { config: AdminGlobalConfig; updatedAt: number };
} | null = null;
// 管理员改配置后其它 isolate 最多延迟 60s（按 D1 额度等级动态拉长）生效；本 isolate 写操作主动失效。
let adminBanksCache: {
  at: number;
  value: Map<string, AdminBankOverrideRecord>;
} | null = null;

function cloneAdminConfig(config: AdminGlobalConfig): AdminGlobalConfig {
  return structuredClone(config);
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table/i.test(msg);
}

export async function buildDegradedPublicCatalog(
  request: Request,
  env: WorkerBindings,
  preloadedStatic?: BankCatalog,
  degradedLevel?: D1BudgetLevel
): Promise<BankCatalog & { degraded: true; degradedLevel?: D1BudgetLevel }> {
  const staticCatalog = preloadedStatic ?? (await fetchStaticCatalog(request, env));
  const subjects: CatalogSubject[] = staticCatalog.subjects
    .filter((s) => DEGRADED_PUBLIC_SUBJECT_IDS.has(s.id))
    .map((s) => ({
      ...s,
      banks: sortCatalogBanks(
        s.banks.map((b) => ({
          ...b,
          loadMode: 'static' as const,
          contentVersion: STATIC_BANK_HASHES[b.id] ?? '',
        }))
      ),
    }))
    .filter((s) => s.banks.length > 0);
  return {
    version: staticCatalog.version,
    subjects,
    degraded: true,
    ...(degradedLevel !== undefined ? { degradedLevel } : {}),
  };
}

async function buildDegradedPublicBank(
  request: Request,
  env: WorkerBindings,
  bankId: string
): Promise<ExamBank | null> {
  const staticBank = await fetchStaticBank(request, env, bankId);
  if (!staticBank || !DEGRADED_PUBLIC_SUBJECT_IDS.has(staticBank.subjectId)) {
    return null;
  }
  return normalizeObjectiveQuestions(staticBank);
}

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

export async function loadAdminConfigWithMetaFromD1(
  env: WorkerBindings,
  fresh = false
): Promise<{ config: AdminGlobalConfig; updatedAt: number; readFailed?: boolean }> {
  if (!env.DB) return { config: emptyAdminConfig(), updatedAt: 0, readFailed: true };
  if (!fresh && adminConfigCache && Date.now() - adminConfigCache.at < budgetCacheTtlMs(60_000)) {
    return {
      config: cloneAdminConfig(adminConfigCache.value.config),
      updatedAt: adminConfigCache.value.updatedAt,
    };
  }
  try {
    const db = drizzle(env.DB);
    const row = await db
      .select({ valueJson: adminConfig.valueJson, updatedAt: adminConfig.updatedAt })
      .from(adminConfig)
      .where(eq(adminConfig.key, GLOBAL_CONFIG_KEY))
      .get();
    let result: { config: AdminGlobalConfig; updatedAt: number };
    if (row) {
      const raw: unknown = JSON.parse(row.valueJson);
      // 旧记录可缺字段，但已存在的字段损坏时不能把默认值交给后台回写。
      if (!isPlainObject(raw) || !isAdminConfigWrite({ ...emptyAdminConfig(), ...raw })) {
        throw new Error('Invalid stored admin config');
      }
      result = { config: sanitizeAdminConfig(raw), updatedAt: Number(row.updatedAt || 0) };
    } else {
      result = { config: emptyAdminConfig(), updatedAt: 0 };
    }
    adminConfigCache = {
      at: Date.now(),
      value: {
        config: cloneAdminConfig(result.config),
        updatedAt: result.updatedAt,
      },
    };
    return result;
  } catch (err) {
    if (!fresh && isMissingTableError(err)) {
      // Gracefully fall back if D1 admin tables have not been migrated yet.
      return { config: emptyAdminConfig(), updatedAt: 0 };
    }
    logWorkerError('admin-config-read', err);
    return { config: emptyAdminConfig(), updatedAt: 0, readFailed: true };
  }
}

export async function loadAdminConfigFromD1(env: WorkerBindings): Promise<AdminGlobalConfig> {
  const { config } = await loadAdminConfigWithMetaFromD1(env);
  return config;
}

export async function saveAdminConfigToD1(
  env: WorkerBindings,
  config: AdminGlobalConfig
): Promise<AdminGlobalConfig | null> {
  await ensureAdminTables(env);
  // 不以 isolate 中可能过期的缓存合并旧客户端未传的可选字段。
  const current = await loadAdminConfigWithMetaFromD1(env, true);
  if (current.readFailed) return null;
  const defaultMockSources = Object.fromEntries(Object.entries(config.defaultMockSources).map(([id, source]) => [
    id, Object.keys(source).length ? { ...current.config.defaultMockSources[id], ...source } : {},
  ]));
  const clean = sanitizeAdminConfig({ ...current.config, ...config, defaultMockSources });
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
  adminConfigCache = null;
  return clean;
}

async function loadAllAdminBanksWithMetaFromD1(
  env: WorkerBindings
): Promise<{ banks: Map<string, AdminBankOverrideRecord>; readFailed: boolean }> {
  if (!env.DB) return { banks: new Map<string, AdminBankOverrideRecord>(), readFailed: false };
  if (adminBanksCache && Date.now() - adminBanksCache.at < budgetCacheTtlMs(60_000)) {
    return { banks: new Map(adminBanksCache.value), readFailed: false };
  }
  const out = new Map<string, AdminBankOverrideRecord>();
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
    adminBanksCache = { at: Date.now(), value: new Map(out) };
    return { banks: out, readFailed: false };
  } catch (err) {
    if (isMissingTableError(err)) {
      // Table may not exist before running 0002_admin_tables.sql.
      return { banks: out, readFailed: false };
    }
    logWorkerError('admin-banks-read', err);
    return { banks: out, readFailed: true };
  }
}

export async function loadAllAdminBanksFromD1(
  env: WorkerBindings
): Promise<Map<string, AdminBankOverrideRecord>> {
  const { banks } = await loadAllAdminBanksWithMetaFromD1(env);
  return banks;
}

async function loadAdminBankWithMetaFromD1(
  env: WorkerBindings,
  bankId: string
): Promise<{ record: AdminBankOverrideRecord | null; readFailed: boolean }> {
  if (!env.DB || !SAFE_ID_RE.test(bankId)) return { record: null, readFailed: false };
  try {
    const db = drizzle(env.DB);
    const row = await db
      .select()
      .from(adminBanks)
      .where(eq(adminBanks.bankId, bankId))
      .get();
    if (!row) return { record: null, readFailed: false };
    let parsed: ExamBank;
    try {
      parsed = JSON.parse(row.bankJson) as ExamBank;
    } catch {
      return { record: null, readFailed: false };
    }
    if (!parsed || !Array.isArray(parsed.questions)) return { record: null, readFailed: false };
    return {
      record: {
        bankId: row.bankId,
        subjectId: row.subjectId,
        title: row.title,
        bank: parsed,
        questionCount: row.questionCount,
        version: row.version,
        updatedAt: row.updatedAt,
        updatedBy: row.updatedBy,
      },
      readFailed: false,
    };
  } catch (err) {
    if (isMissingTableError(err)) return { record: null, readFailed: false };
    logWorkerError('admin-bank-read', err);
    return { record: null, readFailed: true };
  }
}

export async function loadAdminBankFromD1(
  env: WorkerBindings,
  bankId: string
): Promise<AdminBankOverrideRecord | null> {
  const { record } = await loadAdminBankWithMetaFromD1(env, bankId);
  return record;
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
  adminBanksCache = null;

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
 * Resolves the effective client loading channel (`static` vs `api`) and cache-busting
 * `contentVersion` for a bank:
 * - Only D1-overridden banks or banks filtered by `hiddenTopics` route through `/api/banks/:id`.
 * - Pure static banks route directly to `/banks/<file>` so Cloudflare Static Assets serves them
 *   with immutable caching at zero Worker invocation cost.
 */
function resolveBankChannelMeta(params: {
  bankId: string;
  staticFile: string | null;
  override: AdminBankOverrideRecord | null;
  hasHiddenTopics: boolean;
  configUpdatedAt: number;
  fallbackVersion: number;
  /** 密钥隐藏科目强制走 API 通道，服务端校验激活凭证后才下发题库。 */
  forceApi?: boolean;
}): { file: string; loadMode: BankLoadMode; contentVersion: string } {
  const { bankId, staticFile, override, hasHiddenTopics, configUpdatedAt, fallbackVersion, forceApi } = params;
  const staticHash = STATIC_BANK_HASHES[bankId] ?? `v${fallbackVersion}`;

  if (override) {
    const contentVersion =
      hasHiddenTopics && configUpdatedAt > 0
        ? `${override.updatedAt}-${configUpdatedAt}`
        : String(override.updatedAt);
    return {
      file: `/api/banks/${encodeURIComponent(bankId)}`,
      loadMode: 'api',
      contentVersion,
    };
  }

  if (hasHiddenTopics || forceApi) {
    return {
      file: `/api/banks/${encodeURIComponent(bankId)}`,
      loadMode: 'api',
      contentVersion: configUpdatedAt > 0 ? `${staticHash}-${configUpdatedAt}` : staticHash,
    };
  }

  const directFile =
    staticFile && staticFile.startsWith('/banks/')
      ? staticFile
      : `/banks/${encodeURIComponent(bankId)}.json`;
  return {
    file: directFile,
    loadMode: 'static',
    contentVersion: staticHash,
  };
}

/**
 * Resolves the public catalog for `/api/catalog`:
 * - Merges D1 `admin_banks` overrides on top of static `/banks/catalog.json`
 * - Applies global visibility rules (`hiddenSubjects`, `hiddenBanks`, `hiddenTopics`)
 * - Computes `loadMode` ('static' | 'api') and `contentVersion` per bank
 * - Exposes `defaultMockSources` and `preloadBankId` from `admin_config`
 */
export async function resolvePublicCatalog(
  request: Request,
  env: WorkerBindings
): Promise<
  BankCatalog & {
    renewedActivations?: SubjectActivation[];
    activeSubjectIds?: string[];
    degraded?: boolean;
    degradedLevel?: D1BudgetLevel;
  }
> {
  const budget = await getD1BudgetState(env);
  if (budget.level >= 2) {
    return buildDegradedPublicCatalog(request, env, undefined, budget.level);
  }

  let staticCatalog: BankCatalog | undefined;
  try {
    const [fetchedStatic, configMeta, allBanksMeta, subjectKeyRecs] = await Promise.all([
      fetchStaticCatalog(request, env),
      loadAdminConfigWithMetaFromD1(env),
      loadAllAdminBanksWithMetaFromD1(env),
      listSubjectKeys(env),
    ]);
    staticCatalog = fetchedStatic;

    if (configMeta.readFailed || allBanksMeta.readFailed) {
      logWorkerError('catalog-fallback');
      return buildDegradedPublicCatalog(request, env, staticCatalog);
    }

    const { config, updatedAt: configUpdatedAt } = configMeta;
    const overrides = allBanksMeta.banks;

    const hiddenSubjects = new Set(config.hiddenSubjects);
    const hiddenBanks = new Set(config.hiddenBanks);
    // 密钥隐藏：设了密钥且本机未激活（凭证校验不过）的科目，目录里直接不下发。
    const keyLockedSubjects = new Set(subjectKeyRecs.map((r) => r.subjectId));
    const { unlocked: unlockedSubjects, renewed, activationIds } = await resolveSubjectActivations(request, env, subjectKeyRecs, true);
    const isKeyHidden = (id: string) => keyLockedSubjects.has(id) && !unlockedSubjects.has(id);

    const subjectMap = new Map<string, CatalogSubject>();
    const subjectOrder: string[] = [];

    for (const subj of staticCatalog.subjects) {
      if (hiddenSubjects.has(subj.id) || isKeyHidden(subj.id)) continue;
      subjectOrder.push(subj.id);
      subjectMap.set(subj.id, {
        ...subj,
        // 管理员 Shift+点击改的显示名覆盖 catalog 原名，全站统一。
        name: config.subjectNames?.[subj.id] || subj.name,
        banks: [],
      });
    }

    const seenBankIds = new Set<string>();

    for (const staticSubj of staticCatalog.subjects) {
      if (hiddenSubjects.has(staticSubj.id) || isKeyHidden(staticSubj.id)) continue;
      const targetSubj = subjectMap.get(staticSubj.id)!;

      for (const staticEntry of staticSubj.banks) {
        if (hiddenBanks.has(staticEntry.id)) continue;
        seenBankIds.add(staticEntry.id);

        const override = overrides.get(staticEntry.id) ?? null;
        const hiddenTopics = getHiddenTopicSetForBank(config, staticEntry.id);
        const channel = resolveBankChannelMeta({
          bankId: staticEntry.id,
          staticFile: staticEntry.file,
          override,
          hasHiddenTopics: hiddenTopics.size > 0,
          configUpdatedAt,
          fallbackVersion: staticCatalog.version,
          forceApi: keyLockedSubjects.has(staticSubj.id),
        });

        if (override) {
          const visibleBank = filterBankByHiddenTopics(override.bank, hiddenTopics);
          targetSubj.banks.push({
            ...staticEntry,
            title: override.bank.title,
            file: channel.file,
            loadMode: channel.loadMode,
            contentVersion: channel.contentVersion,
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
              file: channel.file,
              loadMode: channel.loadMode,
              contentVersion: channel.contentVersion,
              questionCount: visibleBank.questions.length,
              typeCounts: computeTypeCounts(visibleBank.questions),
              hasExamBlueprint: Boolean(
                visibleBank.examBlueprint && visibleBank.examBlueprint.sections.length > 0
              ),
            });
          } else {
            targetSubj.banks.push({
              ...staticEntry,
              file: channel.file,
              loadMode: channel.loadMode,
              contentVersion: channel.contentVersion,
            });
          }
        } else {
          targetSubj.banks.push({
            ...staticEntry,
            file: channel.file,
            loadMode: channel.loadMode,
            contentVersion: channel.contentVersion,
          });
        }
      }
    }

    // Append newly uploaded D1-only banks not present in static catalog.json.
    for (const override of overrides.values()) {
      if (seenBankIds.has(override.bankId)) continue;
      if (hiddenBanks.has(override.bankId) || hiddenSubjects.has(override.subjectId) || isKeyHidden(override.subjectId)) continue;

      let subj = subjectMap.get(override.subjectId);
      if (!subj) {
        subj = {
          id: override.subjectId,
          name: config.subjectNames?.[override.subjectId] || override.subjectId.toUpperCase(),
          shortName: override.subjectId.slice(0, 6),
          description: `${override.bank.title}`,
          banks: [],
        };
        subjectOrder.push(subj.id);
        subjectMap.set(subj.id, subj);
      }

      const hiddenTopics = getHiddenTopicSetForBank(config, override.bankId);
      const visibleBank = filterBankByHiddenTopics(override.bank, hiddenTopics);
      const channel = resolveBankChannelMeta({
        bankId: override.bankId,
        staticFile: null,
        override,
        hasHiddenTopics: hiddenTopics.size > 0,
        configUpdatedAt,
        fallbackVersion: staticCatalog.version,
        forceApi: keyLockedSubjects.has(override.subjectId),
      });
      subj.banks.push({
        id: override.bankId,
        title: override.bank.title,
        file: channel.file,
        loadMode: channel.loadMode,
        contentVersion: channel.contentVersion,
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
        ...(activationIds.has(s.id) ? { activationId: activationIds.get(s.id) } : {}),
        banks: sortCatalogBanks(s.banks),
      }));

    const visibleBankIds = new Set<string>();
    for (const s of subjects) {
      for (const b of s.banks) visibleBankIds.add(b.id);
    }
    const preloadBankId =
      config.preloadBankId && visibleBankIds.has(config.preloadBankId)
        ? config.preloadBankId
        : null;

    for (const rec of subjectKeyRecs) {
      for (const bank of subjectMap.get(rec.subjectId)?.banks ?? []) {
        bank.contentVersion += '-locked-' + rec.updatedAt + '-' + rec.revokedAt;
        bank.requiresActivation = true;
      }
    }
    const defaultMockSources = Object.fromEntries(Object.entries(config.defaultMockSources)
      .filter(([id]) => !isKeyHidden(id)));
    const hasDefaultMock = Object.keys(defaultMockSources).length > 0;
    return {
      version: staticCatalog.version,
      subjects,
      ...(hasDefaultMock ? { defaultMockSources } : {}),
      ...(renewed.length ? { renewedActivations: renewed } : {}),
      // 临时「全局隐藏」并不撤销有效凭证，客户端不能仅按目录中是否显示来清理。
      ...(request.headers.has('x-subject-activations') ? { activeSubjectIds: [...unlockedSubjects] } : {}),
      ...(preloadBankId ? { preloadBankId } : {}),
      degradedLevel: budget.level,
    };
  } catch (err) {
    logWorkerError('catalog-fallback', err);
    return buildDegradedPublicCatalog(request, env, staticCatalog);
  }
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

  try {
    const [configMeta, overrideMeta] = await Promise.all([
      loadAdminConfigWithMetaFromD1(env),
      loadAdminBankWithMetaFromD1(env, bankId),
    ]);

    if (configMeta.readFailed || overrideMeta.readFailed) {
      logWorkerError('bank-fallback');
      return buildDegradedPublicBank(request, env, bankId);
    }

    const { config } = configMeta;
    const override = overrideMeta.record;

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

    // 密钥隐藏科目：没有有效激活凭证不下发题库（与目录过滤同一口径）。
    const subjectKeyRecs = await listSubjectKeys(env);
    if (subjectKeyRecs.some((r) => r.subjectId === bank.subjectId)) {
      const unlocked = await resolveUnlockedSubjects(request, env, subjectKeyRecs);
      if (!unlocked.has(bank.subjectId)) return null;
    }

    const hiddenTopics = getHiddenTopicSetForBank(config, bankId);
    return normalizeObjectiveQuestions(filterBankByHiddenTopics(bank, hiddenTopics));
  } catch (err) {
    logWorkerError('bank-fallback', err);
    return buildDegradedPublicBank(request, env, bankId);
  }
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
  const [staticCatalog, configMeta, overrides, historyCounts, subjectKeyRecs] = await Promise.all([
    fetchStaticCatalog(request, env),
    loadAdminConfigWithMetaFromD1(env, true),
    loadAllAdminBanksFromD1(env),
    listAllBankHistoryCountsFromD1(env),
    listSubjectKeys(env),
  ]);
  if (configMeta.readFailed) throw new Error('读取全局配置失败');
  const keyStatusBySubject = new Map(subjectKeyRecs.map((r) => [r.subjectId, r.updatedAt]));
  const { config, updatedAt: configUpdatedAt } = configMeta;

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
      hasKey: keyStatusBySubject.has(subj.id),
      keyWeak: !!subjectKeyRecs.find((r) => r.subjectId === subj.id)?.keyWeak,
      keyUpdatedAt: keyStatusBySubject.get(subj.id) ?? null,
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
      const hiddenTopics = getHiddenTopicSetForBank(config, entry.id);
      const channel = resolveBankChannelMeta({
        bankId: entry.id,
        staticFile: entry.file,
        override,
        hasHiddenTopics: hiddenTopics.size > 0,
        configUpdatedAt,
        fallbackVersion: staticCatalog.version,
      });

      targetSubj.banks.push({
        id: entry.id,
        subjectId: staticSubj.id,
        title: activeBank?.title ?? entry.title,
        file: entry.file,
        loadMode: channel.loadMode,
        contentVersion: channel.contentVersion,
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
        widgetKeys: activeBank?.widgets ? Object.keys(activeBank.widgets) : [],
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
        name: config.subjectNames?.[override.subjectId] || override.subjectId.toUpperCase(),
        shortName: override.subjectId.slice(0, 6),
        description: override.bank.title,
        hidden: hiddenSubjects.has(override.subjectId),
        hasKey: keyStatusBySubject.has(override.subjectId),
        keyWeak: !!subjectKeyRecs.find((r) => r.subjectId === override.subjectId)?.keyWeak,
        keyUpdatedAt: keyStatusBySubject.get(override.subjectId) ?? null,
        banks: [],
      };
      subjectOrder.push(subj.id);
      subjectMap.set(subj.id, subj);
    }

    const hiddenTopics = getHiddenTopicSetForBank(config, override.bankId);
    const channel = resolveBankChannelMeta({
      bankId: override.bankId,
      staticFile: null,
      override,
      hasHiddenTopics: hiddenTopics.size > 0,
      configUpdatedAt,
      fallbackVersion: staticCatalog.version,
    });

    subj.banks.push({
      id: override.bankId,
      subjectId: override.subjectId,
      title: override.bank.title,
      file: channel.file,
      loadMode: channel.loadMode,
      contentVersion: channel.contentVersion,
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
      widgetKeys: override.bank.widgets ? Object.keys(override.bank.widgets) : [],
    });
  }

  const subjects = subjectOrder.map((id) => {
    const s = subjectMap.get(id)!;
    return { ...s, banks: sortCatalogBanks(s.banks) };
  });

  return { subjects, config, allBanks };
}
