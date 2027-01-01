import { isFenluQuestion, validFenluPayload } from '../../shared/fenlu';
import {
  isBankAffectedByHiddenRules,
  normalizeHiddenQuestions,
  normalizePartialKeySubjects,
} from '../../shared/visibility';
import { logWorkerError } from './error-log';
import { and, desc, eq, inArray, max } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { STATIC_BANK_HASHES, STATIC_BANK_MANIFEST, STATIC_BANK_SUMMARIES } from '../../shared/bank-hashes.generated';
import { correctOptionKeys, normalizeJudgeQuestion, normalizeObjectiveQuestions } from '../../shared/judge';
import type {
  AdminBankBaseVersion,
  AdminGlobalConfig,
  BankCatalog,
  BankCatalogSummary,
  BankLoadMode,
  BankManifest,
  BankManifestEntry,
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
import { adminBankCatalog, adminBankHistory, adminBanks, adminConfig } from '../db/schema';
import type { WorkerBindings } from '../types';
import { budgetCacheTtlMs, getD1BudgetState, type D1BudgetLevel } from './d1-budget';
import { signBanksManifest } from './manifest-signing';
import { ACTIVATIONS_HEADER, listSubjectKeys, resolveSubjectActivations, resolveUnlockedSubjects } from './subject-keys';
import {
  getPrivateBank,
  PRIVATE_BANK_IDS,
  PRIVATE_CATALOG_SUBJECTS,
  PRIVATE_SUBJECT_IDS,
} from './private-banks';
import { normalizeOptionKey } from '../../shared/option-mapping';
import { isSuperAdminRequest } from './admin-auth';
import { readHiddenItemsMirror, syncHiddenItemsMirror } from './hidden-mirror';
import { isFeatureEnabled } from './feature-flags';
import { listSiteCopyOverrides } from './governance';
import { listPublishedSharedBankSummaries } from './shared-banks-store';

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
  'mobile-internet',
  'ids',
]);

const VALID_QUESTION_TYPES = new Set<string>([
  'single',
  'multi',
  'judge',
  'blank',
  'short',
  'application',
  'fenlu',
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

type AdminBankOverrideMeta = typeof adminBankCatalog.$inferSelect['summary'] & { bankId: string };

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
  baseVersion: AdminBankBaseVersion;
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
    hiddenQuestions: {},
    partialKeySubjects: [],
    defaultMockSources: {},
    preloadBankId: DEFAULT_PRELOAD_BANK_ID,
    subjectNames: {},
    subjectDescriptions: {},
    bankTitles: {},
    presetMeta: {},
  };
}

/** PUT 的四个集合必须显式提供，不能把漏传、类型错误当作清空。 */
export function isAdminConfigWrite(raw: unknown): raw is AdminGlobalConfig {
  const strings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === 'string');
  return isPlainObject(raw) && strings(raw.hiddenSubjects) && strings(raw.hiddenBanks) &&
    isPlainObject(raw.hiddenTopics) && Object.values(raw.hiddenTopics).every(strings) &&
    (raw.hiddenQuestions === undefined || (isPlainObject(raw.hiddenQuestions) &&
      Object.values(raw.hiddenQuestions).every(strings))) &&
    (raw.partialKeySubjects === undefined || strings(raw.partialKeySubjects)) &&
    isPlainObject(raw.defaultMockSources) && Object.values(raw.defaultMockSources).every((source) =>
      isPlainObject(source) &&
      (source.enabledBankIds === undefined || strings(source.enabledBankIds)) &&
      (source.disabledTopics === undefined || strings(source.disabledTopics))
    ) &&
    (raw.preloadBankId === undefined || raw.preloadBankId === null || typeof raw.preloadBankId === 'string') &&
    (raw.subjectNames === undefined || (isPlainObject(raw.subjectNames) &&
      Object.values(raw.subjectNames).every((name) => typeof name === 'string'))) &&
    (raw.subjectDescriptions === undefined || (isPlainObject(raw.subjectDescriptions) &&
      Object.values(raw.subjectDescriptions).every((d) => typeof d === 'string'))) &&
    (raw.bankTitles === undefined || (isPlainObject(raw.bankTitles) &&
      Object.values(raw.bankTitles).every((t) => typeof t === 'string'))) &&
    (raw.presetMeta === undefined || (isPlainObject(raw.presetMeta) &&
      Object.values(raw.presetMeta).every((m) => isPlainObject(m))));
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

  const hiddenQuestions = normalizeHiddenQuestions(raw.hiddenQuestions);
  const partialKeySubjects = normalizePartialKeySubjects(raw.partialKeySubjects);

  const subjectNames: Record<string, string> = {};
  if (isPlainObject(raw.subjectNames)) {
    for (const [id, name] of Object.entries(raw.subjectNames)) {
      const cleanId = id.trim();
      const cleanName = typeof name === 'string' ? name.trim().slice(0, 60) : '';
      if (cleanId && cleanName) subjectNames[cleanId] = cleanName;
    }
  }
  const subjectDescriptions: Record<string, string> = {};
  if (isPlainObject(raw.subjectDescriptions)) {
    for (const [id, desc] of Object.entries(raw.subjectDescriptions)) {
      const cleanId = id.trim();
      const cleanDesc = typeof desc === 'string' ? desc.trim().slice(0, 200) : '';
      if (cleanId && cleanDesc) subjectDescriptions[cleanId] = cleanDesc;
    }
  }
  const bankTitles: Record<string, string> = {};
  if (isPlainObject(raw.bankTitles)) {
    for (const [id, title] of Object.entries(raw.bankTitles)) {
      const cleanId = id.trim();
      const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 120) : '';
      if (cleanId && cleanTitle) bankTitles[cleanId] = cleanTitle;
    }
  }
  const presetMeta: Record<string, { title?: string; description?: string }> = {};
  if (isPlainObject(raw.presetMeta)) {
    for (const [key, meta] of Object.entries(raw.presetMeta)) {
      const cleanKey = key.trim();
      if (!cleanKey || !isPlainObject(meta)) continue;
      const title = typeof meta.title === 'string' ? meta.title.trim().slice(0, 120) : '';
      const description = typeof meta.description === 'string' ? meta.description.trim().slice(0, 200) : '';
      if (title || description) {
        presetMeta[cleanKey] = {
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
        };
      }
    }
  }
  return {
    hiddenSubjects,
    hiddenBanks,
    hiddenTopics,
    hiddenQuestions,
    partialKeySubjects,
    defaultMockSources,
    preloadBankId,
    subjectNames,
    subjectDescriptions,
    bankTitles,
    presetMeta,
  };
}

export function sortCatalogBanks<T extends { id: string }>(banks: readonly T[]): T[] {
  return [...banks].sort((a, b) => {
    if (a.id === AUTHORITATIVE_MOCK_ID && b.id !== AUTHORITATIVE_MOCK_ID) return -1;
    if (b.id === AUTHORITATIVE_MOCK_ID && a.id !== AUTHORITATIVE_MOCK_ID) return 1;
    return 0;
  });
}

/** 按章节合计，避免隐藏章节后退回静态题数，或把隐藏后的计数写回共享缓存。 */
function catalogCounts(summary: BankCatalogSummary, hidden?: ReadonlySet<string>) {
  let questionCount = 0;
  const typeCounts: Partial<Record<FilterQuestionType, number>> = {};
  for (const [topic, type, count] of summary.topicCounts) {
    if (hidden?.has(topic.trim())) continue;
    questionCount += count;
    typeCounts[type] = (typeCounts[type] ?? 0) + count;
  }
  return { questionCount, typeCounts, hasExamBlueprint: summary.hasExamBlueprint };
}

export function getHiddenTopicSetForBank(
  config: Pick<AdminGlobalConfig, 'hiddenTopics'>,
  bankId: string
): Set<string> {
  const set = new Set<string>();
  for (const t of config.hiddenTopics['*'] ?? []) set.add(t);
  for (const t of config.hiddenTopics[bankId] ?? []) set.add(t);
  return set;
}

export function getHiddenQuestionSetForBank(
  config: Pick<AdminGlobalConfig, 'hiddenQuestions'>,
  bankId: string
): Set<string> {
  return new Set(config.hiddenQuestions?.[bankId] ?? []);
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

/** 与客户端 `questionFilterType` / 构建脚本同口径：连线、分录单列，绝不降级。 */
function questionFilterType(question: Question, subjectId?: string): FilterQuestionType {
  if (subjectId === 'javaee' && question.tags?.includes('AI补充')) return 'ai-supplement';
  if (isFenluQuestion(subjectId, question)) return 'fenlu';
  if (normalizeQuestionType(question.type) === 'blank' && question.stem.includes('【连线匹配】')) {
    return 'matching';
  }
  return question.type === 'fenlu' ? 'application' : normalizeQuestionType(question.type);
}

export function filterBankByHiddenRules(
  bank: ExamBank,
  hiddenTopics: ReadonlySet<string>,
  hiddenQuestions: ReadonlySet<string>
): ExamBank {
  if (hiddenTopics.size === 0 && hiddenQuestions.size === 0) return bank;
  const questions = bank.questions.filter(
    (q) => !hiddenTopics.has((q.topic ?? '').trim()) && !hiddenQuestions.has(q.id)
  );
  if (questions.length === bank.questions.length) return bank;
  // 固定卷引用了被隐藏章节或单题时整套下线：只删题会让客户端静默少题、
  // 满分仍按原卷计算，学生分数不可比。随机蓝图保留，题池不足在组卷页明示。
  const keptIds = new Set(questions.map((q) => q.id));
  const presetPapers = (bank.presetPapers ?? []).filter((paper) =>
    paper.sections.every((sec) => sec.questionIds.every((qid) => keptIds.has(qid)))
  );
  const { presetPapers: _dropped, ...rest } = bank;
  return {
    ...rest,
    questions,
    ...(presetPapers.length > 0 ? { presetPapers } : {}),
  };
}

export function filterBankByHiddenTopics(bank: ExamBank, hiddenSet: ReadonlySet<string>): ExamBank {
  return filterBankByHiddenRules(bank, hiddenSet, EMPTY_STRING_SET);
}

// ---------------------------------------------------------------------------
// Static Asset Fallback Readers (Workers Static Assets `ASSETS` binding)
// ---------------------------------------------------------------------------

export class AdminStoreError extends Error {
  readonly code: 'bank_version_conflict' | 'config_version_conflict' | 'admin_read_failed';

  constructor(code: AdminStoreError['code']) {
    super(code === 'admin_read_failed' ? '读取后台数据失败，请稍后重试' :
      (code === 'bank_version_conflict' ? '题库' : '配置') + '版本冲突或缺少版本，请保留草稿并重新加载');
    this.code = code;
  }
}

async function fetchStaticAsset(request: Request, env: WorkerBindings, assetPath: string) {
  const res = await env.ASSETS.fetch(new Request(new URL(assetPath, request.url), {
    headers: { Accept: 'application/json' },
  }));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error();
  // SPA fallback can return index.html with status 200 for a missing file.
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) return null;
  if (!ct.includes('json')) throw new Error();
  return res;
}

async function fetchStaticJson<T>(
  request: Request,
  env: WorkerBindings,
  assetPath: string,
  strict = false
): Promise<T | null> {
  try {
    const res = await fetchStaticAsset(request, env, assetPath);
    if (!res) return null;
    const value = (await res.json()) as T;
    if (!value) throw new Error();
    return value;
  } catch {
    if (strict) throw new AdminStoreError('admin_read_failed');
    return null;
  }
}

export async function fetchStaticCatalog(
  request: Request,
  env: WorkerBindings,
  strict = false
): Promise<BankCatalog> {
  const raw = await fetchStaticJson<BankCatalog>(request, env, '/banks/catalog.json', strict);
  if (!raw || !Array.isArray(raw.subjects) || (strict && raw.subjects.some((s) => !Array.isArray(s.banks)))) {
    if (strict) throw new AdminStoreError('admin_read_failed');
    return { version: 2, subjects: [] };
  }
  const version = typeof raw.version === 'number' ? raw.version : 2;
  // 公开静态目录绝不含密钥隐藏科目；即使误加回 public，运行时也以私有登记为准剔除，
  // 隐藏科目的目录项只从 Worker 打包的私有目录合并进来（loadMode 恒为 api）。
  const subjects: CatalogSubject[] = raw.subjects
    .filter((s) => !PRIVATE_SUBJECT_IDS.has(s.id))
    .map((s) => ({
      ...s,
      banks: sortCatalogBanks(
        (Array.isArray(s.banks) ? s.banks : [])
          .filter((b) => !PRIVATE_BANK_IDS.has(b.id))
          .map((b) => ({
            ...b,
            loadMode: 'static' as const,
            contentVersion: STATIC_BANK_HASHES[b.id] ?? `v${version}`,
          }))
      ),
    }));
  for (const priv of PRIVATE_CATALOG_SUBJECTS) {
    const { insertAfter, ...subject } = priv;
    const entry: CatalogSubject = {
      ...subject,
      banks: sortCatalogBanks(
        subject.banks.map((b) => ({
          ...b,
          file: `/api/banks/${encodeURIComponent(b.id)}`,
          loadMode: 'api' as const,
          contentVersion: STATIC_BANK_HASHES[b.id] ?? `v${version}`,
        }))
      ),
    };
    const at = insertAfter ? subjects.findIndex((s) => s.id === insertAfter) : -1;
    if (at >= 0) subjects.splice(at + 1, 0, entry);
    else subjects.push(entry);
  }
  return { version, subjects };
}

export async function fetchStaticBank(
  request: Request,
  env: WorkerBindings,
  bankId: string,
  staticFileHint?: string,
  strict = false
): Promise<ExamBank | null> {
  if (!SAFE_ID_RE.test(bankId)) return null;
  // 密钥隐藏库不在 Static Assets 里，只从 Worker 打包的私有副本取（深拷贝）。
  const privateBank = getPrivateBank(bankId);
  if (privateBank) {
    if (strict && (privateBank.id !== bankId || !Array.isArray(privateBank.questions))) {
      throw new AdminStoreError('admin_read_failed');
    }
    return privateBank;
  }
  const candidatePath =
    staticFileHint && staticFileHint.startsWith('/banks/')
      ? staticFileHint
      : `/banks/${encodeURIComponent(bankId)}.json`;
  const raw = await fetchStaticJson<ExamBank>(request, env, candidatePath, strict);
  if (strict && (raw ? raw.id !== bankId || !Array.isArray(raw.questions) : Object.hasOwn(STATIC_BANK_HASHES, bankId))) {
    throw new AdminStoreError('admin_read_failed');
  }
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
  indexLabel?: string,
  subjectId?: string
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
      error: `${prefix}题目 ${id} 的题型 "${rawType}" 无效（仅支持 single/multi/judge/blank/short/application/fenlu）`,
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

  // 合并答案完整性与判分兼容校验：选项不能缺失/重复/空白，多选至少两项，
  // 空填空与无参考答案主观题拒绝；答案解析共用判分 helper，保留自定义键与旧判断格式。
  if (type === 'single' || type === 'multi' || type === 'judge') {
    const optionKeys = (options ?? []).map((o) => normalizeOptionKey(o.key));
    if (optionKeys.length < 2 || optionKeys.some((k) => !k) ||
        new Set(optionKeys).size !== optionKeys.length) {
      return { ok: false, error: `${prefix}题目 ${id} 的选项至少需 2 个且 key 不得重复` };
    }
    if (options?.some((o) => !o.text.trim())) {
      return { ok: false, error: `${prefix}题目 ${id} (${type}) 存在文案为空的选项` };
    }
  }
  if (type === 'judge') {
    const normalized = normalizeJudgeQuestion(question);
    if (normalized.correctAnswer !== 'T' && normalized.correctAnswer !== 'F') {
      return { ok: false, error: `${prefix}题目 ${id} 的判断题答案无法识别（需为 T/F、对/错或对应选项）` };
    }
  } else if (type === 'single' || type === 'multi') {
    const optionKeys = (options ?? []).map((o) => normalizeOptionKey(o.key));
    const answerKeys = correctOptionKeys(question);
    if ((type === 'single' ? answerKeys.length !== 1 : answerKeys.length < 2) ||
        answerKeys.some((k) => !optionKeys.includes(k))) {
      return {
        ok: false,
        error: `${prefix}题目 ${id} 的正确答案不在选项中（${type === 'single' ? '单选需恰好 1 个' : '多选至少 2 个'}）`,
      };
    }
  } else if (type === 'blank') {
    const blanks = Array.isArray(correctAnswer) ? correctAnswer : [correctAnswer];
    // 与客户端判分 normalizeBlankText 同口径：只剩空白/逗号/下划线的空永远判错。
    const gradable = (v: string) => v.normalize('NFKC').replace(/[\s,，_]/g, '').length > 0;
    if (blanks.length === 0 || blanks.some((v) => !gradable(v))) {
      return { ok: false, error: `${prefix}题目 ${id} 的填空答案不能为空（每一空都需可判分）` };
    }
  }

  if (type === 'fenlu' && (!Array.isArray(raw.correctAnswer) ||
      raw.correctAnswer.some((value) => typeof value !== 'string') ||
      !validFenluPayload(subjectId, question))) {
    return { ok: false, error: `${prefix}题目 ${id} 的分录题仅限 JavaWeb，须在代码块内连续编号，并逐空提供单行答案` };
  }

  if (type === 'short' || type === 'application') {
    const hasAnswer =
      (typeof correctAnswer === 'string' && correctAnswer.trim()) ||
      (Array.isArray(correctAnswer) && correctAnswer.some((v) => v.trim())) ||
      brief.trim() || detail.trim();
    if (!hasAnswer) {
      return { ok: false, error: `${prefix}题目 ${id} (${type}) 无参考答案` };
    }
  }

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
    const res = validateSingleQuestion(raw.questions[i], `第 ${i + 1} 题`, subjectId);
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
let configGeneration = 0;
let adminConfigCache: {
  at: number;
  value: { config: AdminGlobalConfig; updatedAt: number };
} | null = null;
let catalogGeneration = 0;
let adminBankMetaCache: {
  at: number;
  value: Map<string, AdminBankOverrideMeta>;
} | null = null;

interface FilteredCatalogCounts {
  questionCount: number;
  typeCounts: Partial<Record<FilterQuestionType, number>>;
  hasExamBlueprint: boolean;
}

const MAX_FILTERED_COUNTS_CACHE = 200;
const filteredCountsCache = new Map<string, FilteredCatalogCounts>();

function invalidateBankCatalog() {
  adminBankMetaCache = null;
  filteredCountsCache.clear();
  catalogGeneration++;
}

async function computeFilteredCatalogCounts(params: {
  request: Request;
  env: WorkerBindings;
  bankId: string;
  staticFile: string | null;
  hasOverride: boolean;
  baseVersion: string;
  configUpdatedAt: number;
  hiddenTopics: ReadonlySet<string>;
  hiddenQuestions: ReadonlySet<string>;
  fallbackSummary?: BankCatalogSummary;
  skipD1?: boolean;
}): Promise<FilteredCatalogCounts | null> {
  const {
    request,
    env,
    bankId,
    staticFile,
    hasOverride,
    baseVersion,
    configUpdatedAt,
    hiddenTopics,
    hiddenQuestions,
    fallbackSummary,
    skipD1,
  } = params;
  const stamp =
    configUpdatedAt > 0
      ? String(configUpdatedAt)
      : JSON.stringify([[...hiddenTopics].sort(), [...hiddenQuestions].sort()]);
  const cacheKey = `${bankId}:${baseVersion}:${stamp}`;
  const cached = filteredCountsCache.get(cacheKey);
  if (cached) {
    return {
      questionCount: cached.questionCount,
      typeCounts: { ...cached.typeCounts },
      hasExamBlueprint: cached.hasExamBlueprint,
    };
  }

  let bank: ExamBank | null = null;
  if (hasOverride && !skipD1) {
    const meta = await loadAdminBankWithMetaFromD1(env, bankId);
    bank = meta.record?.bank ?? null;
  }
  if (!bank) {
    bank = await fetchStaticBank(request, env, bankId, staticFile ?? undefined);
  }
  if (!bank) {
    return fallbackSummary ? catalogCounts(fallbackSummary, hiddenTopics) : null;
  }

  const filtered = filterBankByHiddenRules(bank, hiddenTopics, hiddenQuestions);
  const typeCounts: Partial<Record<FilterQuestionType, number>> = {};
  for (const q of filtered.questions) {
    const qType = questionFilterType(q, bank.subjectId);
    typeCounts[qType] = (typeCounts[qType] ?? 0) + 1;
  }
  const result: FilteredCatalogCounts = {
    questionCount: filtered.questions.length,
    typeCounts,
    hasExamBlueprint: Boolean(filtered.examBlueprint),
  };
  if (filteredCountsCache.size >= MAX_FILTERED_COUNTS_CACHE) {
    filteredCountsCache.clear();
  }
  filteredCountsCache.set(cacheKey, {
    questionCount: result.questionCount,
    typeCounts: { ...result.typeCounts },
    hasExamBlueprint: result.hasExamBlueprint,
  });
  return result;
}

function cloneAdminConfig(config: AdminGlobalConfig): AdminGlobalConfig {
  return structuredClone(config);
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table/i.test(msg);
}

// 清单只读且不能降级。保留这次目录读取的覆盖版本，防止正文缺失时误发同名静态库。
interface ManifestSnapshot {
  overrides?: ReadonlyMap<string, AdminBankOverrideMeta>;
}

export interface PublicResolveMeta {
  isSuperAdmin?: boolean;
  isPrivate?: boolean;
}

export interface PublicResolveOptions extends ManifestSnapshot {
  ignoreAdminBypass?: boolean;
  ignoreActivations?: boolean;
  staticFileHint?: string;
  meta?: PublicResolveMeta;
}

export async function buildDegradedPublicCatalog(
  request: Request,
  env: WorkerBindings,
  preloadedStatic?: BankCatalog,
  degradedLevel?: D1BudgetLevel,
  options?: PublicResolveOptions
): Promise<BankCatalog & { degraded: true; degradedLevel?: D1BudgetLevel }> {
  const [staticCatalog, mirror, isSuperAdmin] = await Promise.all([
    preloadedStatic ? Promise.resolve(preloadedStatic) : fetchStaticCatalog(request, env),
    readHiddenItemsMirror(env),
    options?.ignoreAdminBypass ? Promise.resolve(false) : isSuperAdminRequest(request, env),
  ]);

  const hiddenSubjects = new Set(mirror?.hiddenSubjects ?? []);
  const hiddenBanks = new Set(mirror?.hiddenBanks ?? []);
  const partialKeySubjects = new Set(mirror?.partialKeySubjects ?? []);
  const keyLockedSubjects = new Set(mirror?.keyLockedSubjects ?? []);
  const mirrorUpdatedAt = mirror?.updatedAt ?? 0;

  // 降级期无法查 D1 校验 subject_activations：仅 super_admin 免密钥可见，
  // 其余请求一律按未解锁处理并严格套用 OPS_KV 隐藏镜像，绝不泄漏隐藏题库/题目。
  const isWholeSubjectKeyLocked = (subjectId: string) =>
    PRIVATE_SUBJECT_IDS.has(subjectId) ||
    (keyLockedSubjects.has(subjectId) && !partialKeySubjects.has(subjectId));

  let hasPrivateOrHiddenEntry =
    isSuperAdmin || request.headers.has(ACTIVATIONS_HEADER) || Boolean(mirror && (
      mirror.hiddenSubjects.length > 0 ||
      mirror.hiddenBanks.length > 0 ||
      Object.keys(mirror.hiddenTopics).length > 0 ||
      Object.keys(mirror.hiddenQuestions).length > 0 ||
      mirror.keyLockedSubjects.length > 0
    ));

  const subjects: CatalogSubject[] = [];
  for (const s of staticCatalog.subjects) {
    const allowedSubject = isSuperAdmin
      ? DEGRADED_PUBLIC_SUBJECT_IDS.has(s.id) || PRIVATE_SUBJECT_IDS.has(s.id)
      : DEGRADED_PUBLIC_SUBJECT_IDS.has(s.id) &&
        !hiddenSubjects.has(s.id) &&
        !isWholeSubjectKeyLocked(s.id);
    if (!allowedSubject) continue;

    const banks: CatalogBankEntry[] = [];
    for (const b of s.banks) {
      if (!isSuperAdmin && hiddenBanks.has(b.id)) continue;

      const hiddenTopics = mirror ? getHiddenTopicSetForBank(mirror, b.id) : EMPTY_STRING_SET;
      const hiddenQuestions = mirror ? getHiddenQuestionSetForBank(mirror, b.id) : EMPTY_STRING_SET;
      const affectedByHidden = isBankAffectedByHiddenRules(mirror, s.id, b.id);
      const forceApi = PRIVATE_BANK_IDS.has(b.id) || isWholeSubjectKeyLocked(s.id);
      if (affectedByHidden || forceApi) hasPrivateOrHiddenEntry = true;

      const channel = resolveBankChannelMeta({
        bankId: b.id,
        staticFile: b.file,
        override: null,
        hasHiddenItems: hiddenTopics.size > 0 || hiddenQuestions.size > 0,
        affectedByHiddenRules: affectedByHidden,
        unlockedView: isSuperAdmin,
        configUpdatedAt: mirrorUpdatedAt,
        fallbackVersion: staticCatalog.version,
        forceApi,
        requiresActivation: forceApi,
      });

      let countsPatch: Partial<FilteredCatalogCounts> = {};
      if (!isSuperAdmin) {
        const summary = STATIC_BANK_SUMMARIES[b.id];
        if (hiddenQuestions.size > 0) {
          const computed = await computeFilteredCatalogCounts({
            request,
            env,
            bankId: b.id,
            staticFile: b.file,
            hasOverride: false,
            baseVersion: STATIC_BANK_HASHES[b.id] ?? `v${staticCatalog.version}`,
            configUpdatedAt: mirrorUpdatedAt,
            hiddenTopics,
            hiddenQuestions,
            fallbackSummary: summary,
            skipD1: true,
          });
          if (computed) countsPatch = computed;
        } else if (hiddenTopics.size > 0 && summary) {
          countsPatch = catalogCounts(summary, hiddenTopics);
        }
      }

      banks.push({
        ...b,
        ...channel,
        ...countsPatch,
      });
    }

    if (banks.length > 0) {
      subjects.push({
        ...s,
        banks: sortCatalogBanks(banks),
      });
    }
  }

  if (options?.meta) {
    options.meta.isSuperAdmin = isSuperAdmin;
    options.meta.isPrivate = hasPrivateOrHiddenEntry;
  }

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
  bankId: string,
  options?: PublicResolveOptions
): Promise<ExamBank | null> {
  const staticBank = await fetchStaticBank(request, env, bankId, options?.staticFileHint);
  if (!staticBank) return null;

  const [mirror, isSuperAdmin] = await Promise.all([
    readHiddenItemsMirror(env),
    options?.ignoreAdminBypass ? Promise.resolve(false) : isSuperAdminRequest(request, env),
  ]);

  if (PRIVATE_BANK_IDS.has(bankId) || PRIVATE_SUBJECT_IDS.has(staticBank.subjectId)) {
    if (options?.meta) {
      options.meta.isSuperAdmin = isSuperAdmin;
      options.meta.isPrivate = true;
    }
    return isSuperAdmin ? normalizeObjectiveQuestions(staticBank) : null;
  }
  if (!DEGRADED_PUBLIC_SUBJECT_IDS.has(staticBank.subjectId)) return null;

  const hiddenSubjects = new Set(mirror?.hiddenSubjects ?? []);
  const hiddenBanks = new Set(mirror?.hiddenBanks ?? []);
  const partialKeySubjects = new Set(mirror?.partialKeySubjects ?? []);
  const keyLockedSubjects = new Set(mirror?.keyLockedSubjects ?? []);
  const isWholeSubjectKeyLocked =
    keyLockedSubjects.has(staticBank.subjectId) && !partialKeySubjects.has(staticBank.subjectId);
  const affectedByHidden = isBankAffectedByHiddenRules(mirror, staticBank.subjectId, bankId);

  if (options?.meta) {
    options.meta.isSuperAdmin = isSuperAdmin;
    options.meta.isPrivate =
      isSuperAdmin ||
      request.headers.has(ACTIVATIONS_HEADER) ||
      affectedByHidden ||
      keyLockedSubjects.has(staticBank.subjectId);
  }

  if (isSuperAdmin) {
    return normalizeObjectiveQuestions(staticBank);
  }

  if (hiddenSubjects.has(staticBank.subjectId) || isWholeSubjectKeyLocked || hiddenBanks.has(bankId)) {
    return null;
  }

  const hiddenTopics = mirror ? getHiddenTopicSetForBank(mirror, bankId) : EMPTY_STRING_SET;
  const hiddenQuestions = mirror ? getHiddenQuestionSetForBank(mirror, bankId) : EMPTY_STRING_SET;
  return normalizeObjectiveQuestions(filterBankByHiddenRules(staticBank, hiddenTopics, hiddenQuestions));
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
  const generation = configGeneration;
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
    if (generation === configGeneration) adminConfigCache = {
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
  config: AdminGlobalConfig,
  baseVersion: unknown
) {
  await ensureAdminTables(env);
  // 不以 isolate 中可能过期的缓存合并旧客户端未传的可选字段。
  const current = await loadAdminConfigWithMetaFromD1(env, true);
  if (current.readFailed) throw new AdminStoreError('admin_read_failed');
  if (baseVersion !== current.updatedAt) throw new AdminStoreError('config_version_conflict');
  const defaultMockSources = Object.fromEntries(Object.entries(config.defaultMockSources).map(([id, source]) => [
    id, Object.keys(source).length ? { ...current.config.defaultMockSources[id], ...source } : {},
  ]));
  const clean = sanitizeAdminConfig({
    ...current.config,
    ...config,
    hiddenQuestions:
      config.hiddenQuestions !== undefined ? config.hiddenQuestions : current.config.hiddenQuestions,
    partialKeySubjects:
      config.partialKeySubjects !== undefined ? config.partialKeySubjects : current.config.partialKeySubjects,
    defaultMockSources,
  });
  const db = drizzle(env.DB);
  // 即使同一毫秒连续保存或时钟回拨，修订号也必须严格递增。
  const updatedAt = Math.max(Date.now(), baseVersion + 1);
  const values = { updatedAt, valueJson: JSON.stringify(clean) };
  const returning = { updatedAt: adminConfig.updatedAt };
  const write = baseVersion === 0
    ? db.insert(adminConfig).values({ key: GLOBAL_CONFIG_KEY, ...values }).onConflictDoNothing().returning(returning)
    : db.update(adminConfig).set(values).where(and(
        eq(adminConfig.key, GLOBAL_CONFIG_KEY), eq(adminConfig.updatedAt, baseVersion)
      )).returning(returning);
  const saved = await write.get();
  if (!saved) throw new AdminStoreError('config_version_conflict');
  configGeneration++;
  adminConfigCache = null;
  filteredCountsCache.clear();
  await syncHiddenItemsMirror(env).catch(() => {});
  return { config: clean, configVersion: updatedAt };
}

function parseOverride<T extends Pick<typeof adminBanks.$inferSelect, 'bankId' | 'version' | 'bankJson'>>(row: T) {
  const { bankJson, ...meta } = row;
  const bank = JSON.parse(bankJson) as ExamBank;
  if (!bank || bank.id !== row.bankId || !Array.isArray(bank.questions) ||
      !Number.isSafeInteger(row.version) || row.version < 1) {
    throw new Error('Invalid bank override');
  }
  return { ...meta, bank };
}

async function loadAllAdminBankMetasFromD1(env: WorkerBindings) {
  if (!env.DB) throw new AdminStoreError('admin_read_failed');
  if (adminBankMetaCache && Date.now() - adminBankMetaCache.at < budgetCacheTtlMs(60_000)) {
    return adminBankMetaCache.value;
  }
  const generation = catalogGeneration;
  const banks = new Map<string, AdminBankOverrideMeta>();
  // 0016 在迁移期回填，公开请求即使遇到冷缓存也不触发全量回填或解析正文。
  try {
    const rows = await drizzle(env.DB).select().from(adminBankCatalog).all();
    for (const { bankId, summary } of rows) {
      if (!Number.isSafeInteger(summary.version) || summary.version < 1 || !Array.isArray(summary.topicCounts)) {
        throw new Error('Invalid bank summary');
      }
      banks.set(bankId, { ...summary, bankId });
    }
  } catch (err) {
    logWorkerError('admin-banks-read', err);
    throw new AdminStoreError('admin_read_failed');
  }
  // 异步读取期间可能发生保存、回滚或恢复静态，不让旧值重新进入缓存。
  if (generation === catalogGeneration) adminBankMetaCache = { at: Date.now(), value: banks };
  return banks;
}

async function loadAdminBankWithMetaFromD1(
  env: WorkerBindings,
  bankId: string,
  strict = false
): Promise<{ record: AdminBankOverrideRecord | null; readFailed: boolean }> {
  if (!env.DB || !SAFE_ID_RE.test(bankId)) return { record: null, readFailed: strict };
  try {
    const db = drizzle(env.DB);
    const row = await db
      .select()
      .from(adminBanks)
      .where(eq(adminBanks.bankId, bankId))
      .get();
    if (adminBankMetaCache && adminBankMetaCache.value.get(bankId)?.version !== row?.version) {
      invalidateBankCatalog();
    }
    if (!row) return { record: null, readFailed: false };
    return { record: parseOverride(row), readFailed: false };
  } catch (err) {
    if (!strict && isMissingTableError(err)) return { record: null, readFailed: false };
    logWorkerError('admin-bank-read', err);
    return { record: null, readFailed: true };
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
    throw new AdminStoreError('admin_read_failed');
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
    throw new AdminStoreError('admin_read_failed');
  }
  return counts;
}

/** 从读到的同一份内容生成编辑基线，禁止用提交时的新版本替换客户端基线。 */
export async function resolveBankForWrite(
  request: Request, env: WorkerBindings, bankId: string, baseVersion: unknown
) {
  const current = await resolveRawBankForAdmin(request, env, bankId);
  if (baseVersion !== (current?.baseVersion ?? 0)) throw new AdminStoreError('bank_version_conflict');
  return {
    bankId, baseVersion,
    bank: current?.bank ?? null,
    override: current?.override ?? null,
    staticBank: current?.staticBank ?? null,
  };
}

type BankWriteBase = Awaited<ReturnType<typeof resolveBankForWrite>>;

/** 覆盖、回滚、恢复静态都从这里提交。bank 为 null 表示删除覆盖。 */
export async function saveBankOverrideWithHistory(
  env: WorkerBindings,
  base: BankWriteBase,
  bank: ExamBank | null,
  options: { summary: string; updatedBy: string }
) {
  const { bankId, override, staticBank, baseVersion } = base;
  if ((!bank && !override) || (bank && bank.id !== bankId)) throw new AdminStoreError('bank_version_conflict');
  const db = env.DB;
  const updatedAt = Math.max(Date.now(), (override?.updatedAt ?? 0) + 1);
  // 删除时也归档。重建从最后一次覆盖继续编号，避免旧标签页的 v1 再次命中。
  let previousVersion = override?.version;
  if (!override) {
    const last = await drizzle(db).select({ version: max(adminBankHistory.version) })
      .from(adminBankHistory).where(eq(adminBankHistory.bankId, bankId)).get()
      .catch(() => { throw new AdminStoreError('admin_read_failed'); });
    previousVersion = last?.version ?? 0;
  }
  const version = (previousVersion ?? 0) + 1;
  const statements: D1PreparedStatement[] = [];
  if (override) {
    // 与下方 UPDATE / DELETE 使用完全相同的条件，事务内没有其他写者可插队。
    statements.push(db.prepare(`INSERT INTO admin_bank_history
      (bank_id, version, bank_json, question_count, summary, created_at)
      SELECT bank_id, version, bank_json, question_count, ?, updated_at
      FROM admin_banks WHERE bank_id = ? AND version = ?`)
      .bind(options.summary, bankId, baseVersion));
  }
  const writeIndex = statements.length;
  if (!bank) {
    statements.push(db.prepare('DELETE FROM admin_banks WHERE bank_id = ? AND version = ? RETURNING version')
      .bind(bankId, baseVersion));
  } else {
    // 不用 onConflictDoUpdate：大 JSON 重复绑定会超过 D1 限制。旧覆盖直接在库内归档。
    const values = [bank.subjectId, bank.title, JSON.stringify({ ...bank, version }),
      bank.questions.length, version, updatedAt, options.updatedBy, bankId];
    if (override) {
      statements.push(db.prepare(`UPDATE admin_banks SET subject_id = ?, title = ?, bank_json = ?,
        question_count = ?, version = ?, updated_at = ?, updated_by = ?
        WHERE bank_id = ? AND version = ? RETURNING version`).bind(...values, baseVersion));
    } else {
      statements.push(db.prepare(`INSERT INTO admin_banks
        (subject_id, title, bank_json, question_count, version, updated_at, updated_by, bank_id)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE
          (SELECT COALESCE(MAX(version), 0) FROM admin_bank_history WHERE bank_id = ?) = ?
        ON CONFLICT(bank_id) DO NOTHING RETURNING version`).bind(...values, bankId, previousVersion));
      if (staticBank) {
        statements.push(db.prepare(`INSERT INTO admin_bank_history
          (bank_id, version, bank_json, question_count, summary, created_at)
          SELECT ?, 0, ?, ?, '静态基线版本', ? WHERE changes() = 1
            AND NOT EXISTS (SELECT 1 FROM admin_bank_history WHERE bank_id = ? AND version = 0)`)
          .bind(bankId, JSON.stringify(staticBank), staticBank.questions.length, updatedAt - 1, bankId));
      }
    }
  }
  // changes() 只看同一 batch 的上一条写入。冲突时即便库中原本超出三份，也不能裁剪。
  statements.push(db.prepare(`DELETE FROM admin_bank_history WHERE changes() = 1 AND bank_id = ?
    AND id NOT IN (SELECT id FROM admin_bank_history WHERE bank_id = ? ORDER BY id DESC LIMIT ?)`)
    .bind(bankId, bankId, MAX_HISTORY_PER_BANK));
  statements.push(db.prepare(`SELECT id, bank_id AS bankId, version, question_count AS questionCount,
    summary, created_at AS createdAt FROM admin_bank_history WHERE bank_id = ? ORDER BY id DESC LIMIT ?`)
    .bind(bankId, MAX_HISTORY_PER_BANK));
  const result = await db.batch(statements);
  if (!result[writeIndex].results.length) throw new AdminStoreError('bank_version_conflict');
  // 0016 的触发器或级联删除已在同一事务内更新摘要，提交成功后再失效本实例缓存。
  invalidateBankCatalog();
  return { version, updatedAt, history: result.at(-1)!.results as unknown as AdminBankHistoryMeta[] };
}

export async function rollbackBankOverride(
  env: WorkerBindings,
  base: BankWriteBase,
  historyId: number,
  updatedBy: string
): Promise<{ ok: true; bank: ExamBank; version: number; history: AdminBankHistoryMeta[] } | { ok: false; error: string }> {
  const target = await drizzle(env.DB).select().from(adminBankHistory)
    .where(and(eq(adminBankHistory.id, historyId), eq(adminBankHistory.bankId, base.bankId))).get()
    .catch(() => { throw new AdminStoreError('admin_read_failed'); });
  if (!target) {
    // 另一请求可能刚刚裁掉了目标快照。
    const latest = await loadAdminBankWithMetaFromD1(env, base.bankId, true);
    if (latest.readFailed) throw new AdminStoreError('admin_read_failed');
    if (latest.record?.version !== base.override?.version) throw new AdminStoreError('bank_version_conflict');
    return { ok: false, error: '未找到指定的历史版本记录' };
  }
  let parsed: ExamBank;
  try {
    parsed = JSON.parse(target.bankJson) as ExamBank;
    if (parsed.id !== base.bankId || !Array.isArray(parsed.questions)) throw new Error();
  } catch {
    throw new AdminStoreError('admin_read_failed');
  }
  const saved = await saveBankOverrideWithHistory(env, base, parsed, {
    summary: `回滚前自动备份（目标 v${target.version}）`,
    updatedBy,
  });
  return { ok: true, bank: { ...parsed, version: saved.version }, version: saved.version, history: saved.history };
}

// ---------------------------------------------------------------------------
// Public & Admin Resolved Views (D1 Override + Static Asset Fallback)
// ---------------------------------------------------------------------------

/**
 * Resolves the effective client loading channel (`static` vs `api`) and cache-busting
 * `contentVersion` for a bank:
 * - D1-overridden banks, banks affected by hidden rules (subject/bank/topic/question),
 *   and key-locked/private banks route through `/api/banks/:id`.
 * - Authorized unlocked views of hidden-affected banks carry `requiresActivation: true`
 *   so client `banks.ts` skips IDB/memory cache & preload and never leaks hidden items
 *   across logouts.
 * - Pure static public banks route to `/banks/<file>`.
 */
function resolveBankChannelMeta(params: {
  bankId: string;
  staticFile: string | null;
  override: Pick<AdminBankOverrideRecord, 'updatedAt'> | null;
  hasHiddenItems: boolean;
  affectedByHiddenRules?: boolean;
  unlockedView?: boolean;
  configUpdatedAt: number;
  fallbackVersion: number;
  /** 密钥隐藏科目或私有科目强制走 API 通道，服务端校验授权后才下发题库。 */
  forceApi?: boolean;
  requiresActivation?: boolean;
}): { file: string; loadMode: BankLoadMode; contentVersion: string; requiresActivation?: true } {
  const {
    bankId,
    staticFile,
    override,
    hasHiddenItems,
    affectedByHiddenRules,
    unlockedView,
    configUpdatedAt,
    fallbackVersion,
    forceApi,
    requiresActivation,
  } = params;
  const staticHash = STATIC_BANK_HASHES[bankId] ?? `v${fallbackVersion}`;
  const isAffected = Boolean(hasHiddenItems || affectedByHiddenRules);
  const baseVersion = override ? String(override.updatedAt) : staticHash;

  if (override || isAffected || forceApi) {
    let contentVersion: string;
    if (unlockedView && (isAffected || forceApi)) {
      contentVersion = `${baseVersion}-unlk-${configUpdatedAt}`;
    } else if ((isAffected || forceApi) && configUpdatedAt > 0) {
      contentVersion = `${baseVersion}-${configUpdatedAt}`;
    } else {
      contentVersion = baseVersion;
    }
    const needActivation = Boolean(requiresActivation || (unlockedView && (isAffected || forceApi)));
    return {
      file: `/api/banks/${encodeURIComponent(bankId)}`,
      loadMode: 'api',
      contentVersion,
      ...(needActivation ? { requiresActivation: true as const } : {}),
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
 * - Applies generalized visibility rules (`hiddenSubjects`, `hiddenBanks`, `hiddenTopics`,
 *   `hiddenQuestions`, `partialKeySubjects`) + subject key activations
 * - `super_admin` sees hidden items keyless; sub-admins (`admin`), privilege users,
 *   normal users, and guests see hidden items ONLY when activated via subject key
 * - Computes `loadMode` ('static' | 'api'), `requiresActivation`, and `contentVersion`
 */
export async function resolvePublicCatalog(
  request: Request,
  env: WorkerBindings,
  options?: PublicResolveOptions
): Promise<
  BankCatalog & {
    renewedActivations?: SubjectActivation[];
    activeSubjectIds?: string[];
    degraded?: boolean;
    degradedLevel?: D1BudgetLevel;
  }
> {
  const isManifestMode = Boolean(options && 'overrides' in options);
  const budget = await getD1BudgetState(env);
  if (budget.level >= 2) {
    return buildDegradedPublicCatalog(request, env, undefined, budget.level, options);
  }

  let staticCatalog: BankCatalog | undefined;
  try {
    const [fetchedStatic, configMeta, overrides, subjectKeyRecs, isSuperAdmin] = await Promise.all([
      fetchStaticCatalog(request, env, isManifestMode),
      loadAdminConfigWithMetaFromD1(env),
      loadAllAdminBankMetasFromD1(env),
      listSubjectKeys(env),
      options?.ignoreAdminBypass ? Promise.resolve(false) : isSuperAdminRequest(request, env),
    ]);
    staticCatalog = fetchedStatic;
    if (options && isManifestMode) options.overrides = overrides;

    if (configMeta.readFailed) {
      logWorkerError('catalog-fallback');
      return buildDegradedPublicCatalog(request, env, staticCatalog, undefined, options);
    }

    const { config, updatedAt: configUpdatedAt } = configMeta;

    const hiddenSubjects = new Set(config.hiddenSubjects);
    const hiddenBanks = new Set(config.hiddenBanks);
    const partialKeySubjects = new Set(config.partialKeySubjects ?? []);
    const keyLockedSubjects = new Set(subjectKeyRecs.map((r) => r.subjectId));
    const keyRecBySubject = new Map(subjectKeyRecs.map((r) => [r.subjectId, r]));

    const { unlocked: unlockedSubjects, renewed, activationIds } = options?.ignoreActivations
      ? { unlocked: new Set<string>(), renewed: [] as SubjectActivation[], activationIds: new Map<string, number>() }
      : await resolveSubjectActivations(request, env, subjectKeyRecs, !isManifestMode);

    const canSeeHidden = (subjectId: string) => isSuperAdmin || unlockedSubjects.has(subjectId);
    // 私有科目恒为整科密钥保护：即便 partialKeySubjects 包含它或密钥被删，也绝不公开。
    const isWholeSubjectKeyLocked = (subjectId: string) =>
      PRIVATE_SUBJECT_IDS.has(subjectId) ||
      (keyLockedSubjects.has(subjectId) && !partialKeySubjects.has(subjectId));
    const isSubjectHiddenForCaller = (subjectId: string) =>
      !canSeeHidden(subjectId) && (hiddenSubjects.has(subjectId) || isWholeSubjectKeyLocked(subjectId));

    let hasPrivateOrHidden =
      isSuperAdmin ||
      (!options?.ignoreActivations && request.headers.has(ACTIVATIONS_HEADER)) ||
      config.hiddenSubjects.length > 0 ||
      config.hiddenBanks.length > 0 ||
      Object.keys(config.hiddenTopics).length > 0 ||
      Object.keys(config.hiddenQuestions ?? {}).length > 0 ||
      keyLockedSubjects.size > 0;

    const subjectMap = new Map<string, CatalogSubject>();
    const subjectOrder: string[] = [];

    for (const subj of staticCatalog.subjects) {
      if (isSubjectHiddenForCaller(subj.id)) continue;
      subjectOrder.push(subj.id);
      subjectMap.set(subj.id, {
        ...subj,
        // 管理员 Shift+点击改的显示名与简介覆盖 catalog 原值，全站统一且不降级静态通道。
        name: config.subjectNames?.[subj.id] || subj.name,
        description: config.subjectDescriptions?.[subj.id] || subj.description,
        banks: [],
      });
    }

    const seenBankIds = new Set<string>();

    for (const staticSubj of staticCatalog.subjects) {
      if (isSubjectHiddenForCaller(staticSubj.id)) continue;
      const targetSubj = subjectMap.get(staticSubj.id)!;
      const subjectUnlocked = canSeeHidden(staticSubj.id);
      const subjectWholeKeyLocked = isWholeSubjectKeyLocked(staticSubj.id);

      for (const staticEntry of staticSubj.banks) {
        if (!subjectUnlocked && hiddenBanks.has(staticEntry.id)) continue;
        seenBankIds.add(staticEntry.id);

        const override = overrides.get(staticEntry.id) ?? null;
        const hiddenTopics = getHiddenTopicSetForBank(config, staticEntry.id);
        const hiddenQuestions = getHiddenQuestionSetForBank(config, staticEntry.id);
        const hasHiddenItems = hiddenTopics.size > 0 || hiddenQuestions.size > 0;
        const affectedByHiddenRules = isBankAffectedByHiddenRules(config, staticSubj.id, staticEntry.id);
        if (affectedByHiddenRules || subjectWholeKeyLocked) hasPrivateOrHidden = true;

        const channel = resolveBankChannelMeta({
          bankId: staticEntry.id,
          staticFile: staticEntry.file,
          override,
          hasHiddenItems,
          affectedByHiddenRules,
          unlockedView: subjectUnlocked,
          configUpdatedAt,
          fallbackVersion: staticCatalog.version,
          forceApi: subjectWholeKeyLocked,
          requiresActivation: subjectWholeKeyLocked,
        });

        const summary = override ?? STATIC_BANK_SUMMARIES[staticEntry.id];
        let countsPatch: Partial<FilteredCatalogCounts> = {};
        if (subjectUnlocked) {
          // 授权视图看全量题目，不做隐藏裁剪。
          if (override && summary) countsPatch = catalogCounts(summary);
        } else if (hiddenQuestions.size > 0) {
          const computed = await computeFilteredCatalogCounts({
            request,
            env,
            bankId: staticEntry.id,
            staticFile: staticEntry.file,
            hasOverride: Boolean(override),
            baseVersion: override ? String(override.updatedAt) : (STATIC_BANK_HASHES[staticEntry.id] ?? `v${staticCatalog.version}`),
            configUpdatedAt,
            hiddenTopics,
            hiddenQuestions,
            fallbackSummary: summary,
          });
          if (computed) countsPatch = computed;
        } else if (summary && (override || hiddenTopics.size > 0)) {
          countsPatch = catalogCounts(summary, hiddenTopics);
        }

        targetSubj.banks.push({
          ...staticEntry,
          ...channel,
          title: config.bankTitles?.[staticEntry.id] || override?.title || staticEntry.title,
          ...countsPatch,
        });
      }
    }

    // Append newly uploaded D1-only banks not present in static catalog.json.
    for (const override of overrides.values()) {
      if (seenBankIds.has(override.bankId)) continue;
      if (isSubjectHiddenForCaller(override.subjectId)) continue;
      const subjectUnlocked = canSeeHidden(override.subjectId);
      if (!subjectUnlocked && hiddenBanks.has(override.bankId)) continue;

      let subj = subjectMap.get(override.subjectId);
      if (!subj) {
        subj = {
          id: override.subjectId,
          name: config.subjectNames?.[override.subjectId] || override.subjectId.toUpperCase(),
          shortName: override.subjectId.slice(0, 6),
          description: override.title,
          banks: [],
        };
        subjectOrder.push(subj.id);
        subjectMap.set(subj.id, subj);
      }

      const hiddenTopics = getHiddenTopicSetForBank(config, override.bankId);
      const hiddenQuestions = getHiddenQuestionSetForBank(config, override.bankId);
      const hasHiddenItems = hiddenTopics.size > 0 || hiddenQuestions.size > 0;
      const affectedByHiddenRules = isBankAffectedByHiddenRules(config, override.subjectId, override.bankId);
      const subjectWholeKeyLocked = isWholeSubjectKeyLocked(override.subjectId);
      if (affectedByHiddenRules || subjectWholeKeyLocked) hasPrivateOrHidden = true;

      const channel = resolveBankChannelMeta({
        bankId: override.bankId,
        staticFile: null,
        override,
        hasHiddenItems,
        affectedByHiddenRules,
        unlockedView: subjectUnlocked,
        configUpdatedAt,
        fallbackVersion: staticCatalog.version,
        forceApi: subjectWholeKeyLocked,
        requiresActivation: subjectWholeKeyLocked,
      });

      let countsPatch: FilteredCatalogCounts = catalogCounts(override, subjectUnlocked ? undefined : hiddenTopics);
      if (!subjectUnlocked && hiddenQuestions.size > 0) {
        const computed = await computeFilteredCatalogCounts({
          request,
          env,
          bankId: override.bankId,
          staticFile: null,
          hasOverride: true,
          baseVersion: String(override.updatedAt),
          configUpdatedAt,
          hiddenTopics,
          hiddenQuestions,
          fallbackSummary: override,
        });
        if (computed) countsPatch = computed;
      }

      subj.banks.push({
        id: override.bankId,
        title: override.title,
        ...channel,
        ...countsPatch,
      });
    }

    // 整科密钥保护或已解锁的隐藏受影响库，追加密钥版本指纹防止密钥轮换/撤销后命中旧缓存。
    for (const [subjectId, subj] of subjectMap) {
      const rec = keyRecBySubject.get(subjectId);
      if (!rec) continue;
      const wholeLocked = isWholeSubjectKeyLocked(subjectId);
      const subjectUnlocked = canSeeHidden(subjectId);
      for (const bank of subj.banks) {
        const affected = isBankAffectedByHiddenRules(config, subjectId, bank.id);
        if (wholeLocked || (subjectUnlocked && affected)) {
          bank.contentVersion += '-locked-' + rec.updatedAt + '-' + rec.revokedAt;
          bank.requiresActivation = true;
        }
      }
    }

    const subjects = subjectOrder
      .map((id) => subjectMap.get(id)!)
      .filter((s) => s.banks.length > 0)
      .map((s) => ({
        ...s,
        ...(activationIds.has(s.id) ? { activationId: activationIds.get(s.id) } : {}),
        banks: sortCatalogBanks(s.banks),
      }));

    const visiblePreloadableBankIds = new Set<string>();
    for (const s of subjects) {
      for (const b of s.banks) {
        if (!b.requiresActivation) visiblePreloadableBankIds.add(b.id);
      }
    }
    const preloadBankId =
      config.preloadBankId && visiblePreloadableBankIds.has(config.preloadBankId)
        ? config.preloadBankId
        : null;

    const defaultMockSources = Object.fromEntries(
      Object.entries(config.defaultMockSources).filter(([id]) => !isSubjectHiddenForCaller(id))
    );
    const hasDefaultMock = Object.keys(defaultMockSources).length > 0;

    if (options?.meta) {
      options.meta.isSuperAdmin = isSuperAdmin;
      options.meta.isPrivate = hasPrivateOrHidden;
    }

    const [siteCopyOverrides, sharedEnabled] = await Promise.all([
      budget.level < 2 ? listSiteCopyOverrides(env).catch(() => ({})) : Promise.resolve({}),
      budget.level < 2 ? isFeatureEnabled(env, 'shared_banks_enabled').catch(() => true) : Promise.resolve(false),
    ]);
    const sharedBanks = sharedEnabled ? await listPublishedSharedBankSummaries(env).catch(() => []) : [];

    return {
      version: staticCatalog.version,
      subjects,
      ...(hasDefaultMock ? { defaultMockSources } : {}),
      ...(renewed.length ? { renewedActivations: renewed } : {}),
      // 临时「全局隐藏」并不撤销有效凭证，客户端不能仅按目录中是否显示来清理。
      ...(!options?.ignoreActivations && request.headers.has(ACTIVATIONS_HEADER)
        ? { activeSubjectIds: [...unlockedSubjects] }
        : {}),
      ...(preloadBankId ? { preloadBankId } : {}),
      ...(Object.keys(siteCopyOverrides).length ? { siteCopyOverrides } : {}),
      ...(sharedBanks.length ? { sharedBanks } : {}),
      degradedLevel: budget.level,
    };
  } catch (err) {
    logWorkerError('catalog-fallback', err);
    return buildDegradedPublicCatalog(request, env, staticCatalog, undefined, options);
  }
}

/**
 * Resolves a single ExamBank for `/api/banks/:id`:
 * - Checks generalized visibility (`hiddenSubjects`, `hiddenBanks`, `hiddenTopics`,
 *   `hiddenQuestions`, `partialKeySubjects`, `subject_keys`, `PRIVATE_SUBJECT_IDS`)
 * - `super_admin` sees hidden items keyless (unless `ignoreAdminBypass`); key-activated
 *   users unlock their subject's hidden items (unless `ignoreActivations`)
 * - Prefers D1 `admin_banks` override, falling back to static `/banks/:id.json`
 * - Falls back to `OPS_KV` hidden mirror when D1 is degraded/unavailable
 */
export async function resolvePublicBank(
  request: Request,
  env: WorkerBindings,
  bankId: string,
  options?: PublicResolveOptions
): Promise<ExamBank | null> {
  if (!SAFE_ID_RE.test(bankId)) return null;
  const isManifestMode = Boolean(options && 'overrides' in options);

  try {
    const budget = await getD1BudgetState(env);
    if (budget.level >= 2) {
      if (isManifestMode) return null;
      return buildDegradedPublicBank(request, env, bankId, options);
    }

    const [configMeta, overrideMeta, subjectKeyRecs] = await Promise.all([
      loadAdminConfigWithMetaFromD1(env),
      loadAdminBankWithMetaFromD1(env, bankId, isManifestMode),
      listSubjectKeys(env),
    ]);

    if (configMeta.readFailed || overrideMeta.readFailed) {
      if (isManifestMode) return null;
      logWorkerError('bank-fallback');
      return buildDegradedPublicBank(request, env, bankId, options);
    }

    const { config } = configMeta;
    const override = overrideMeta.record;
    if (isManifestMode && options?.overrides?.get(bankId)?.version !== override?.version) return null;

    let bank: ExamBank | null = override?.bank ?? null;
    if (!bank) {
      bank = await fetchStaticBank(request, env, bankId, options?.staticFileHint);
    }
    if (!bank) return null;

    const subjectId = bank.subjectId;
    const partialKeySubjects = new Set(config.partialKeySubjects ?? []);
    const keyLockedSubjects = new Set(subjectKeyRecs.map((r) => r.subjectId));
    const isWholeSubjectKeyLocked =
      PRIVATE_SUBJECT_IDS.has(subjectId) ||
      (keyLockedSubjects.has(subjectId) && !partialKeySubjects.has(subjectId));
    const affectedByHidden = isBankAffectedByHiddenRules(config, subjectId, bankId);
    const needsAuthCheck =
      affectedByHidden || isWholeSubjectKeyLocked || keyLockedSubjects.has(subjectId);

    const isSuperAdmin = options?.ignoreAdminBypass
      ? false
      : await isSuperAdminRequest(request, env);

    let unlockedSubjects: ReadonlySet<string> = EMPTY_STRING_SET;
    if (!isSuperAdmin && !options?.ignoreActivations && needsAuthCheck && keyLockedSubjects.has(subjectId)) {
      unlockedSubjects = await resolveUnlockedSubjects(request, env, subjectKeyRecs);
    }

    const canSeeHidden = isSuperAdmin || unlockedSubjects.has(subjectId);
    if (options?.meta) {
      options.meta.isSuperAdmin = isSuperAdmin;
      options.meta.isPrivate =
        isSuperAdmin ||
        (!options?.ignoreActivations && request.headers.has(ACTIVATIONS_HEADER)) ||
        affectedByHidden ||
        isWholeSubjectKeyLocked ||
        keyLockedSubjects.has(subjectId);
    }

    if (!canSeeHidden) {
      if (
        config.hiddenSubjects.includes(subjectId) ||
        isWholeSubjectKeyLocked ||
        config.hiddenBanks.includes(bankId)
      ) {
        return null;
      }
      const hiddenTopics = getHiddenTopicSetForBank(config, bankId);
      const hiddenQuestions = getHiddenQuestionSetForBank(config, bankId);
      return normalizeObjectiveQuestions(filterBankByHiddenRules(bank, hiddenTopics, hiddenQuestions));
    }

    return normalizeObjectiveQuestions(bank);
  } catch (err) {
    logWorkerError('bank-fallback', err);
    if (isManifestMode) return null;
    return buildDegradedPublicBank(request, env, bankId, options);
  }
}

const STATIC_BANK_FILE_RE = /^\/banks\/([a-zA-Z0-9_-]+)\.json$/;

/**
 * Worker interceptor for direct `GET /banks/*.json` (excluding `/banks/catalog.json`
 * and `PRIVATE_STATIC_PATHS`, handled separately in `src/worker/index.ts`):
 * - Private, whole-hidden, or whole-key-locked banks -> `404` `no-store` (even for
 *   `super_admin`, because authorized clients always use `/api/banks/:id`).
 * - Banks affected by `hiddenTopics`, `hiddenQuestions`, or D1 override -> strictly
 *   anonymous filtered public JSON with `Cache-Control: no-store`.
 * - Pure untouched public static banks -> proxy `ASSETS.fetch` with
 *   `public, max-age=300` (with `?v=`) or `no-cache` (without `?v=`).
 */
export async function resolveStaticBankRequest(
  request: Request,
  env: WorkerBindings,
  pathname: string
): Promise<Response> {
  const notFound = () =>
    Response.json(
      { error: '题库不存在或已隐藏' },
      { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }
    );

  const match = STATIC_BANK_FILE_RE.exec(pathname);
  if (!match) return notFound();
  const basename = match[1];
  if (PRIVATE_BANK_IDS.has(basename)) return notFound();

  const staticCatalog = await fetchStaticCatalog(request, env);
  let bankId: string | null = null;
  let subjectId: string | null = null;
  for (const subj of staticCatalog.subjects) {
    const found = subj.banks.find((b) => b.file === pathname);
    if (found) {
      bankId = found.id;
      subjectId = subj.id;
      break;
    }
  }
  if (!bankId || !subjectId) {
    // 兼容目录外遗留静态文件（如 coa-matching.json）：读静态元信息确定真实 id/subjectId。
    const raw = await fetchStaticJson<ExamBank>(request, env, pathname);
    if (!raw || typeof raw.id !== 'string' || typeof raw.subjectId !== 'string' || !Array.isArray(raw.questions)) {
      return notFound();
    }
    bankId = raw.id;
    subjectId = raw.subjectId;
  }

  if (PRIVATE_BANK_IDS.has(bankId) || PRIVATE_SUBJECT_IDS.has(subjectId)) {
    return notFound();
  }

  const serveFiltered = async (degraded: boolean): Promise<Response> => {
    const opts: PublicResolveOptions = {
      ignoreAdminBypass: true,
      ignoreActivations: true,
      staticFileHint: pathname,
    };
    const filtered = degraded
      ? await buildDegradedPublicBank(request, env, bankId!, opts)
      : await resolvePublicBank(request, env, bankId!, opts);
    if (!filtered) return notFound();
    return Response.json(filtered, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  };

  const proxyPureStatic = async (): Promise<Response> => {
    const res = await env.ASSETS.fetch(request);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || ct.includes('text/html') || !ct.includes('json')) {
      return notFound();
    }
    const url = new URL(request.url);
    const headers = new Headers(res.headers);
    headers.set('Cache-Control', url.searchParams.has('v') ? 'public, max-age=300' : 'no-cache');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(res.body, { status: res.status, headers });
  };

  const handleDegraded = async (): Promise<Response> => {
    if (!DEGRADED_PUBLIC_SUBJECT_IDS.has(subjectId!)) return notFound();
    const mirror = await readHiddenItemsMirror(env);
    const hiddenSubjects = new Set(mirror?.hiddenSubjects ?? []);
    const hiddenBanks = new Set(mirror?.hiddenBanks ?? []);
    const partialKeySubjects = new Set(mirror?.partialKeySubjects ?? []);
    const keyLockedSubjects = new Set(mirror?.keyLockedSubjects ?? []);
    const isWholeKeyLocked =
      keyLockedSubjects.has(subjectId!) && !partialKeySubjects.has(subjectId!);
    if (hiddenSubjects.has(subjectId!) || hiddenBanks.has(bankId!) || isWholeKeyLocked) {
      return notFound();
    }
    const hiddenTopics = mirror ? getHiddenTopicSetForBank(mirror, bankId!) : EMPTY_STRING_SET;
    const hiddenQuestions = mirror ? getHiddenQuestionSetForBank(mirror, bankId!) : EMPTY_STRING_SET;
    if (hiddenTopics.size > 0 || hiddenQuestions.size > 0) {
      return serveFiltered(true);
    }
    return proxyPureStatic();
  };

  try {
    const budget = await getD1BudgetState(env);
    if (budget.level >= 2) {
      return handleDegraded();
    }
    const [configMeta, overrides, subjectKeyRecs] = await Promise.all([
      loadAdminConfigWithMetaFromD1(env),
      loadAllAdminBankMetasFromD1(env),
      listSubjectKeys(env),
    ]);
    if (configMeta.readFailed) {
      return handleDegraded();
    }
    const { config } = configMeta;
    const partialKeySubjects = new Set(config.partialKeySubjects ?? []);
    const keyLockedSubjects = new Set(subjectKeyRecs.map((r) => r.subjectId));
    const isWholeKeyLocked =
      keyLockedSubjects.has(subjectId) && !partialKeySubjects.has(subjectId);

    if (
      config.hiddenSubjects.includes(subjectId) ||
      config.hiddenBanks.includes(bankId) ||
      isWholeKeyLocked
    ) {
      return notFound();
    }

    const hiddenTopics = getHiddenTopicSetForBank(config, bankId);
    const hiddenQuestions = getHiddenQuestionSetForBank(config, bankId);
    if (hiddenTopics.size > 0 || hiddenQuestions.size > 0 || overrides.has(bankId)) {
      return serveFiltered(false);
    }
    return proxyPureStatic();
  } catch (err) {
    logWorkerError('bank-fallback', err, '/banks/*.json');
    return handleDegraded();
  }
}

async function sha256Hex(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function staticBaseVersion(bank: ExamBank): Promise<string> {
  if (Object.hasOwn(STATIC_BANK_HASHES, bank.id)) return STATIC_BANK_HASHES[bank.id];
  return sha256Hex(new TextEncoder().encode(JSON.stringify(bank)));
}

export async function resolveBanksManifest(request: Request, env: WorkerBindings): Promise<{
  manifest: BankManifest;
  etag: string;
  isPrivate: boolean;
}> {
  const meta: PublicResolveMeta = {};
  const snapshot: PublicResolveOptions = { overrides: undefined, meta };
  const catalog = await resolvePublicCatalog(request, env, snapshot);
  if (catalog.degraded || (catalog.degradedLevel ?? 0) >= 2) throw new AdminStoreError('admin_read_failed');

  const encoder = new TextEncoder();
  const entries = await Promise.all(catalog.subjects.flatMap((s) => s.banks).map(async (entry): Promise<BankManifestEntry> => {
    const { id } = entry;
    const source = entry.loadMode === 'static' ? 'static' : 'override';
    const file = source === 'static' ? entry.file || '/banks/' + id + '.json' : '/api/banks/' + id;
    // 公开静态库的完整哈希/字节数/题数构建期已预计算（verify:banks 校验与文件一致）。
    // 清单是未登录可达的端点，逐请求重读+解析+哈希全部题库（约 5MB）是纯放大面；
    // 覆盖/隐藏章节/密钥库仍走下方实时路径，授权与新鲜度口径不变。
    const precomputed = source === 'static' ? STATIC_BANK_MANIFEST[id] : undefined;
    if (precomputed && precomputed.file === file) {
      return {
        id, source, file,
        sha256: precomputed.sha256,
        bytes: precomputed.bytes,
        questionCount: precomputed.questionCount,
        version: precomputed.sha256.slice(0, 12),
      };
    }
    let bank: ExamBank | null;
    let bytes: BufferSource;
    if (source === 'static') {
      const res = await fetchStaticAsset(request, env, file);
      if (!res) throw new AdminStoreError('admin_read_failed');
      // 静态文件保留缩进、换行等原始字节，只有 API 才按 Hono c.json 的方式序列化。
      bytes = new Uint8Array(await res.arrayBuffer());
      bank = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    } else {
      bank = await resolvePublicBank(request, env, id, snapshot);
      bytes = encoder.encode(JSON.stringify(bank));
    }
    if (bank?.id !== id || !Array.isArray(bank.questions)) throw new AdminStoreError('admin_read_failed');
    const sha256 = await sha256Hex(bytes);
    return { id, source, file, sha256, bytes: bytes.byteLength, questionCount: bank.questions.length, version: sha256.slice(0, 12) };
  }));

  // 生成时间和书架排序不影响缓存，但下载通道或签名密钥变化须击穿 304。
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const versions = entries.map((e) => e.id + ':' + e.sha256).sort().join('\n');
  const catalogVersion = (await sha256Hex(encoder.encode(versions))).slice(0, 12);
  const banks = Object.fromEntries(entries.map((e) => [e.id, e]));
  const manifest = await signBanksManifest({ schema: 1, generatedAt: new Date().toISOString(), catalogVersion, banks }, env);
  const etag = '"' + await sha256Hex(encoder.encode(JSON.stringify([manifest.signature?.keyId ?? '', entries]))) + '"';
  return { manifest, etag, isPrivate: Boolean(meta.isPrivate) };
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
  baseVersion: AdminBankBaseVersion;
  isOverridden: boolean;
  override: AdminBankOverrideRecord | null;
  staticBank: ExamBank | null;
} | null> {
  if (!SAFE_ID_RE.test(bankId)) return null;
  const [meta, staticBank] = await Promise.all([
    loadAdminBankWithMetaFromD1(env, bankId, true),
    fetchStaticBank(request, env, bankId, undefined, true),
  ]);
  if (meta.readFailed) throw new AdminStoreError('admin_read_failed');
  const override = meta.record;

  if (override) {
    return { bank: override.bank, baseVersion: override.version, isOverridden: true, override, staticBank };
  }
  if (staticBank) {
    return { bank: staticBank, baseVersion: await staticBaseVersion(staticBank), isOverridden: false, override: null, staticBank };
  }
  return null;
}

interface AdminBankSource {
  id: string;
  subjectId: string;
  shortName: string;
  title: string;
  questionCount: number;
  entry?: CatalogBankEntry;
  override?: AdminBankOverrideMeta;
}

/** 后台统计和检索保留全部题库（包括隐藏项），不需要读取历史、密钥或全局配置。 */
export async function loadAdminBankIndex(request: Request, env: WorkerBindings) {
  const [catalog, overrides] = await Promise.all([
    fetchStaticCatalog(request, env, true), loadAllAdminBankMetasFromD1(env),
  ]);
  const subjects = new Map(catalog.subjects.map((s) => [s.id, s.shortName]));
  const banks = new Map<string, AdminBankSource>();
  // 全库搜索沿用先静态目录、后新增覆盖库的顺序，分页不受并发完成顺序影响。
  for (const subject of catalog.subjects) {
    for (const entry of subject.banks) {
      const override = overrides.get(entry.id);
      const summary = override ?? STATIC_BANK_SUMMARIES[entry.id] ?? entry;
      banks.set(entry.id, {
        id: entry.id, subjectId: subject.id, shortName: subject.shortName,
        title: summary.title, questionCount: summary.questionCount, entry, override,
      });
    }
  }
  for (const override of overrides.values()) {
    const { bankId: id, subjectId, title, questionCount } = override;
    if (banks.has(id)) continue;
    const shortName = subjects.get(subjectId) ?? subjectId.slice(0, 6);
    subjects.set(subjectId, shortName);
    banks.set(id, { id, subjectId, shortName, title, questionCount, override });
  }
  return { catalog, banks, subjectCount: subjects.size };
}

async function loadOverrideBatch(env: WorkerBindings, ids: string[]) {
  if (!ids.length) return [];
  try {
    const rows = await drizzle(env.DB).select({
      bankId: adminBanks.bankId, bankJson: adminBanks.bankJson, version: adminBanks.version,
    }).from(adminBanks).where(inArray(adminBanks.bankId, ids)).all();
    return rows.map(parseOverride);
  } catch (err) {
    logWorkerError('admin-banks-read', err);
    throw new AdminStoreError('admin_read_failed');
  }
}

/** 同时解析至多三本，消费完一批即可释放正文。已有覆盖时不请求静态基线。 */
export async function* readAdminBanks(
  request: Request, env: WorkerBindings, sources: readonly AdminBankSource[]
) {
  const concurrency = 3;
  for (let i = 0; i < sources.length; i += concurrency) {
    const batch = sources.slice(i, i + concurrency);
    const ids = batch.filter((s) => s.override).map((s) => s.id);
    const overrides = loadOverrideBatch(env, ids);
    // IN 不保证行序，按原目录逐项消费，避免翻页时结果跳动。
    const loaded = await Promise.all(batch.map(async ({ id, entry, override, subjectId }) => {
      if (override) {
        const row = (await overrides).find((r) => r.bankId === id);
        // 其他实例可能已修改或删除覆盖。编辑基线必须和检索到的正文来自同一行。
        if (row?.version !== override.version) invalidateBankCatalog();
        if (row) return { bank: row.bank, subjectId, bankId: id, baseVersion: row.version };
      }
      if (!entry) return;
      const bank = await fetchStaticBank(request, env, id, entry.file, true);
      if (!bank) throw new AdminStoreError('admin_read_failed');
      return { bank, subjectId, bankId: id, baseVersion: await staticBaseVersion(bank) };
    }));
    for (const item of loaded) if (item) yield item;
  }
}

export async function* searchAdminBanks(request: Request, env: WorkerBindings, bankId: string) {
  if (!bankId) {
    const index = await loadAdminBankIndex(request, env);
    yield* readAdminBanks(request, env, [...index.banks.values()]);
    return;
  }
  // 指定题库只点查一次 D1。静态库必须在目录内，且可能使用与 id 不同的文件名。
  if (!SAFE_ID_RE.test(bankId)) return;
  const [catalog, meta] = await Promise.all([
    fetchStaticCatalog(request, env, true), loadAdminBankWithMetaFromD1(env, bankId, true),
  ]);
  if (meta.readFailed) throw new AdminStoreError('admin_read_failed');
  const subject = catalog.subjects.find((s) => s.banks.some((b) => b.id === bankId));
  const entry = subject?.banks.find((b) => b.id === bankId);
  if (!meta.record && !entry) return;
  const bank = meta.record?.bank ?? await fetchStaticBank(request, env, bankId, entry?.file, true);
  if (!bank) throw new AdminStoreError('admin_read_failed');
  const baseVersion = meta.record?.version ?? await staticBaseVersion(bank);
  yield { bank, bankId, subjectId: subject?.id ?? bank.subjectId, baseVersion };
}

/** 后台目录提供完整章节与模板，隐藏配置只影响公开目录。 */
export async function resolveAdminFullCatalog(request: Request, env: WorkerBindings) {
  const [index, configMeta, historyCounts, subjectKeys] = await Promise.all([
    loadAdminBankIndex(request, env),
    loadAdminConfigWithMetaFromD1(env, true),
    listAllBankHistoryCountsFromD1(env),
    listSubjectKeys(env),
  ]);
  if (configMeta.readFailed) throw new AdminStoreError('admin_read_failed');
  const { config, updatedAt: configUpdatedAt } = configMeta;
  const keys = new Map(subjectKeys.map((r) => [r.subjectId, r]));
  const subjects = new Map<string, AdminCatalogSubjectView>();
  function addSubject({ id, name, shortName, description }: Omit<CatalogSubject, 'banks'>) {
    const key = keys.get(id);
    const subject: AdminCatalogSubjectView = {
      id, name, shortName, description, hidden: config.hiddenSubjects.includes(id),
      hasKey: !!key, keyWeak: !!key?.keyWeak, keyUpdatedAt: key?.updatedAt ?? null, banks: [],
    };
    subjects.set(id, subject);
    return subject;
  }
  for (const subject of index.catalog.subjects) addSubject(subject);
  for (const { id, title, subjectId, shortName, questionCount, entry, override } of index.banks.values()) {
    const subject = subjects.get(subjectId) ?? addSubject({
      id: subjectId, name: config.subjectNames?.[subjectId] || subjectId.toUpperCase(), shortName, description: title,
    });
    const summary = override ?? STATIC_BANK_SUMMARIES[id];
    // 静态编辑基线是构建哈希，不能随隐藏章节等配置引起的 contentVersion 变化。
    const baseVersion = override?.version ?? STATIC_BANK_HASHES[id];
    if (!baseVersion) throw new AdminStoreError('admin_read_failed');
    const channel = resolveBankChannelMeta({
      bankId: id,
      staticFile: entry?.file ?? null,
      override: override ?? null,
      hasHiddenItems:
        getHiddenTopicSetForBank(config, id).size > 0 ||
        getHiddenQuestionSetForBank(config, id).size > 0,
      affectedByHiddenRules: isBankAffectedByHiddenRules(config, subjectId, id),
      configUpdatedAt,
      fallbackVersion: index.catalog.version,
      forceApi: PRIVATE_SUBJECT_IDS.has(subjectId),
    });
    subject.banks.push({
      id, subjectId, title, baseVersion, ...channel, file: entry?.file ?? channel.file,
      ...(summary ? catalogCounts(summary) : {
        questionCount, typeCounts: entry?.typeCounts, hasExamBlueprint: !!entry?.hasExamBlueprint,
      }),
      hidden: config.hiddenBanks.includes(id), isOverridden: !!override,
      overrideVersion: override?.version ?? null,
      overrideUpdatedAt: override?.updatedAt ?? null,
      overrideUpdatedBy: override?.updatedBy ?? null,
      // 静态文件存在性在构建时验证，覆盖库仍可恢复静态版本。
      hasStaticFallback: !!entry, historyCount: historyCounts.get(id) ?? 0,
      topics: [...new Set(summary?.topicCounts.map(([topic]) => topic.trim()).filter(Boolean))],
      hiddenTopics: config.hiddenTopics[id] ?? [],
      widgetKeys: summary?.widgetKeys ?? [],
    });
  }
  return {
    subjects: [...subjects.values()].map((s) => ({ ...s, banks: sortCatalogBanks(s.banks) })),
    config, configVersion: configUpdatedAt,
  };
}
