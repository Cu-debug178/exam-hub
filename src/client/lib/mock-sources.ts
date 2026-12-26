import type {
  CatalogSubject,
  ExamBank,
  ExamBlueprint,
  ExamBlueprintSection,
  MockSourceConfig,
  Question,
  QuestionType,
} from '../../shared/types';
import { STANDARD_QUESTION_TYPES } from '../../shared/types';

export interface SubjectMockSourcePref {
  enabledBankIds: string[];
  disabledTopics: string[];
}

export interface MergedPoolEntry {
  question: Question;
  bankId: string;
}

export interface MockSectionPoolStatus {
  sectionId: string;
  title: string;
  type: QuestionType;
  examTag: string;
  required: number;
  /** Questions matching this section's (type, examTag) in the filtered pool. */
  available: number;
  /** Effective available after accounting for earlier sections sharing the exact same (type, examTag) bucket. */
  effectiveAvailable: number;
  ok: boolean;
}

export interface MockPoolEvaluation {
  totalAvailable: number;
  totalRequired: number;
  typeCounts: Record<QuestionType, number>;
  sections: MockSectionPoolStatus[];
  shortages: MockSectionPoolStatus[];
  canGenerate: boolean;
  mergedEntries: MergedPoolEntry[];
}

export interface MockTopicStat {
  topic: string;
  count: number;
}

const STORAGE_KEY = 'exam_hub_v2_mock_sources';
const STORAGE_VERSION = 1;
const VALID_TYPES = new Set<string>(STANDARD_QUESTION_TYPES);

function normalizeType(raw: string): QuestionType {
  return VALID_TYPES.has(raw) ? (raw as QuestionType) : 'short';
}

function getStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readAllPrefs(): Record<string, SubjectMockSourcePref> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.version !== STORAGE_VERSION || !isPlainObject(parsed.bySubject)) {
      return {};
    }
    const out: Record<string, SubjectMockSourcePref> = {};
    for (const [subjectId, entry] of Object.entries(parsed.bySubject)) {
      if (!isPlainObject(entry)) continue;
      const enabledBankIds = Array.isArray(entry.enabledBankIds)
        ? entry.enabledBankIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const disabledTopics = Array.isArray(entry.disabledTopics)
        ? entry.disabledTopics.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      out[subjectId] = {
        enabledBankIds: Array.from(new Set(enabledBankIds)),
        disabledTopics: Array.from(new Set(disabledTopics)),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeAllPrefs(bySubject: Record<string, SubjectMockSourcePref>): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({ version: STORAGE_VERSION, bySubject })
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Computes default enabled banks for a subject:
 * 1) Admin server default (if configured and still valid in the catalog);
 * 2) Otherwise only banks with `hasExamBlueprint === true` (so supplementary banks start unchecked);
 * 3) Fallback to the first bank if none carries `hasExamBlueprint`.
 */
export function getDefaultMockSourcePref(
  subject: CatalogSubject,
  serverDefault?: MockSourceConfig | null
): SubjectMockSourcePref {
  const validBankIds = new Set(subject.banks.map((b) => b.id));

  if (serverDefault?.enabledBankIds && serverDefault.enabledBankIds.length > 0) {
    const filtered = serverDefault.enabledBankIds.filter((id) => validBankIds.has(id));
    if (filtered.length > 0) {
      return {
        enabledBankIds: Array.from(new Set(filtered)),
        disabledTopics: Array.from(new Set(serverDefault.disabledTopics ?? [])),
      };
    }
  }

  const blueprintIds = subject.banks.filter((b) => b.hasExamBlueprint).map((b) => b.id);
  const enabledBankIds =
    blueprintIds.length > 0
      ? blueprintIds
      : subject.banks[0]
        ? [subject.banks[0].id]
        : [];

  return {
    enabledBankIds,
    disabledTopics: Array.from(new Set(serverDefault?.disabledTopics ?? [])),
  };
}

/**
 * Loads persisted per-subject mock source toggles from `localStorage`, sanitizing against
 * the current catalog so removed/hidden banks never linger as ghost selections.
 */
export function loadSubjectMockSourcePref(
  subject: CatalogSubject,
  serverDefault?: MockSourceConfig | null
): SubjectMockSourcePref {
  const all = readAllPrefs();
  const saved = all[subject.id];
  if (!saved) {
    return getDefaultMockSourcePref(subject, serverDefault);
  }

  const validBankIds = new Set(subject.banks.map((b) => b.id));
  const enabledBankIds = saved.enabledBankIds.filter((id) => validBankIds.has(id));
  return {
    enabledBankIds,
    disabledTopics: saved.disabledTopics,
  };
}

export function saveSubjectMockSourcePref(
  subjectId: string,
  pref: SubjectMockSourcePref
): void {
  const all = readAllPrefs();
  all[subjectId] = {
    enabledBankIds: Array.from(new Set(pref.enabledBankIds)),
    disabledTopics: Array.from(new Set(pref.disabledTopics)),
  };
  writeAllPrefs(all);
}

/**
 * Collects ordered unique topics with total question counts across the selected banks.
 */
export function collectTopicsFromBanks(banks: readonly ExamBank[]): MockTopicStat[] {
  const seenIds = new Set<string>();
  const counts = new Map<string, number>();
  const order: string[] = [];

  for (const bank of banks) {
    for (const q of bank.questions) {
      if (seenIds.has(q.id)) continue;
      seenIds.add(q.id);
      const topic = (q.topic ?? '').trim() || '未分类章节';
      if (!counts.has(topic)) {
        order.push(topic);
        counts.set(topic, 0);
      }
      counts.set(topic, (counts.get(topic) ?? 0) + 1);
    }
  }

  return order.map((topic) => ({ topic, count: counts.get(topic) ?? 0 }));
}

/**
 * Checks whether a question qualifies for a given blueprint section.
 * Matches BOTH normalized `type` AND `examTag` (when `sec.examTag` is non-empty) so subjects
 * whose single/judge pools share one `examTag` (e.g. COA `客观高频考点`) stay strictly separated.
 */
export function matchesBlueprintSection(question: Question, sec: ExamBlueprintSection): boolean {
  if (normalizeType(question.type) !== normalizeType(sec.type)) {
    return false;
  }
  const targetTag = (sec.examTag ?? '').trim();
  if (!targetTag) return true;
  return (question.examTag ?? '').trim() === targetTag;
}

/**
 * Evaluates merged source banks after applying topic exclusions against an `ExamBlueprint`.
 * Computes live per-type availability, per-section pool sufficiency (accounting for shared
 * `(type, examTag)` buckets across sections), and whether drawing is allowed.
 */
export function evaluateMockPool(
  blueprint: ExamBlueprint | null,
  sourceBanks: readonly ExamBank[],
  disabledTopics: Iterable<string> = []
): MockPoolEvaluation {
  const disabledSet = new Set<string>();
  for (const t of disabledTopics) {
    const clean = t.trim();
    if (clean) disabledSet.add(clean);
  }

  const seenIds = new Set<string>();
  const mergedEntries: MergedPoolEntry[] = [];
  const typeCounts: Record<QuestionType, number> = {
    single: 0,
    multi: 0,
    judge: 0,
    blank: 0,
    short: 0,
    application: 0,
  };

  for (const bank of sourceBanks) {
    for (const q of bank.questions) {
      if (seenIds.has(q.id)) continue;
      seenIds.add(q.id);
      const topic = (q.topic ?? '').trim() || '未分类章节';
      if (disabledSet.has(topic)) continue;
      mergedEntries.push({ question: q, bankId: bank.id });
      typeCounts[normalizeType(q.type)] += 1;
    }
  }

  if (!blueprint || blueprint.sections.length === 0) {
    return {
      totalAvailable: mergedEntries.length,
      totalRequired: 0,
      typeCounts,
      sections: [],
      shortages: [],
      canGenerate: false,
      mergedEntries,
    };
  }

  // Sections overlap when one targets a whole type (empty examTag) and another
  // targets a tag inside that type: exact-bucket accounting double-counts the
  // tagged questions, so canGenerate passed while the draw starved a section.
  // Allocate constrained (tagged) sections first, then whole-type sections draw
  // from what remains of the type pool; tagged buckets are disjoint per type,
  // so this greedy order is exact for the (type, examTag-or-any) section shape.
  const remainingByType = new Map<QuestionType, number>();
  const remainingByBucket = new Map<string, number>();
  for (const entry of mergedEntries) {
    const t = normalizeType(entry.question.type);
    remainingByType.set(t, (remainingByType.get(t) ?? 0) + 1);
    const bucketKey = `${t}\u001f${(entry.question.examTag ?? '').trim()}`;
    remainingByBucket.set(bucketKey, (remainingByBucket.get(bucketKey) ?? 0) + 1);
  }

  const sectionMeta = blueprint.sections.map((sec, index) => {
    const secType = normalizeType(sec.type);
    const targetTag = (sec.examTag ?? '').trim();
    let rawAvailable = 0;
    for (const entry of mergedEntries) {
      if (matchesBlueprintSection(entry.question, sec)) {
        rawAvailable += 1;
      }
    }
    return {
      index,
      sec,
      secType,
      targetTag,
      rawAvailable,
      required: Math.max(0, Math.floor(sec.count)),
    };
  });

  const sections: MockSectionPoolStatus[] = new Array(sectionMeta.length);
  let totalRequired = 0;
  const allocationOrder = [...sectionMeta].sort((a, b) => {
    const aTagged = a.targetTag ? 0 : 1;
    const bTagged = b.targetTag ? 0 : 1;
    return aTagged - bTagged || a.index - b.index;
  });

  for (const meta of allocationOrder) {
    const bucketKey = `${meta.secType}\u001f${meta.targetTag}`;
    const typeRemaining = remainingByType.get(meta.secType) ?? 0;
    const effectiveAvailable = meta.targetTag
      ? Math.min(remainingByBucket.get(bucketKey) ?? 0, typeRemaining)
      : typeRemaining;
    const ok = meta.required > 0 ? effectiveAvailable >= meta.required : true;
    const allocated = Math.min(effectiveAvailable, meta.required);

    remainingByType.set(meta.secType, typeRemaining - allocated);
    if (meta.targetTag) {
      remainingByBucket.set(bucketKey, (remainingByBucket.get(bucketKey) ?? 0) - allocated);
    }
    totalRequired += meta.required;

    sections[meta.index] = {
      sectionId: meta.sec.id,
      title: meta.sec.title,
      type: meta.secType,
      examTag: meta.targetTag,
      required: meta.required,
      available: meta.rawAvailable,
      effectiveAvailable,
      ok,
    };
  }

  const shortages = sections.filter((s) => !s.ok);
  const canGenerate =
    sourceBanks.length > 0 &&
    totalRequired > 0 &&
    mergedEntries.length >= totalRequired &&
    shortages.length === 0;

  return {
    totalAvailable: mergedEntries.length,
    totalRequired,
    typeCounts,
    sections,
    shortages,
    canGenerate,
    mergedEntries,
  };
}
