import type {
  BankCatalog,
  CatalogBankEntry,
  CatalogSubject,
  ExamBank,
  Question,
  QuestionStateRecord,
  QuestionType,
  StudyMode,
} from '../../shared/types';
import { normalizeQuestionType } from '../stores/quiz.svelte';

export type { BankCatalog, CatalogBankEntry, CatalogSubject };

export const AUTHORITATIVE_MOCK_ID = 'llm-mock-01';

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  single: '单选',
  multi: '多选',
  judge: '判断',
  blank: '填空',
  short: '简答',
  application: '应用',
};

export const QUESTION_TYPE_FULL_LABELS: Record<QuestionType, string> = {
  single: '单选题',
  multi: '多选题',
  judge: '判断题',
  blank: '填空题',
  short: '简答题',
  application: '应用题',
};

export const STUDY_MODE_LABELS: Record<StudyMode, string> = {
  practice: '刷题',
  recite: '背题',
  wrong: '错题',
  mock: '期末模拟卷',
};

const BOOK_COLOR_ROTATION = [
  'sage',
  'ochre',
  'slate',
  'teal',
  'olive',
  'walnut',
  'plum',
  'terracotta',
] as const;

export const QUESTION_TYPE_BOOK_COLORS: Record<QuestionType, string> = {
  single: 'slate',
  multi: 'teal',
  judge: 'olive',
  blank: 'ochre',
  short: 'walnut',
  application: 'terracotta',
};

export const QUESTION_TYPE_BOOK_ORDER: readonly QuestionType[] = [
  'single',
  'multi',
  'judge',
  'blank',
  'short',
  'application',
];

export function pickBookColor(index: number, explicit?: string): string {
  if (explicit) return explicit;
  return BOOK_COLOR_ROTATION[index % BOOK_COLOR_ROTATION.length];
}

export interface ProgressStats {
  total: number;
  answered: number;
  correct: number;
  mistakes: number;
  mastered: number;
  pct: number;
}

export function computeSubjectStats(
  subject: CatalogSubject,
  getExamStats: (examId: string) => {
    answered: number;
    correct: number;
    mistakes: number;
    mastered: number;
  }
): ProgressStats {
  let total = 0;
  let answered = 0;
  let correct = 0;
  let mistakes = 0;
  let mastered = 0;

  for (const bank of subject.banks) {
    total += bank.questionCount;
    const s = getExamStats(bank.id);
    answered += Math.min(bank.questionCount, s.answered);
    correct += s.correct;
    mistakes += s.mistakes;
    mastered += s.mastered;
  }

  const pct = total > 0 ? Math.min(100, Math.round((answered / total) * 100)) : 0;
  return { total, answered, correct, mistakes, mastered, pct };
}

export function computeBankTypeStats(
  bank: ExamBank,
  getQuestionState: (examId: string, qid: string) => QuestionStateRecord | undefined
): Record<QuestionType, ProgressStats> {
  const empty = (): ProgressStats => ({
    total: 0,
    answered: 0,
    correct: 0,
    mistakes: 0,
    mastered: 0,
    pct: 0,
  });
  const out: Record<QuestionType, ProgressStats> = {
    single: empty(),
    multi: empty(),
    judge: empty(),
    blank: empty(),
    short: empty(),
    application: empty(),
  };

  for (const q of bank.questions) {
    const qType = normalizeQuestionType(q.type);
    const bucket = out[qType];
    bucket.total += 1;
    const st = getQuestionState(bank.id, q.id);
    if (st) {
      bucket.answered += 1;
      if (st.result === 'correct') bucket.correct += 1;
      if (st.isMistake) bucket.mistakes += 1;
      if (st.isMastered) bucket.mastered += 1;
    }
  }

  for (const qType of QUESTION_TYPE_BOOK_ORDER) {
    const b = out[qType];
    b.pct = b.total > 0 ? Math.min(100, Math.round((b.answered / b.total) * 100)) : 0;
  }
  return out;
}

export function findSubjectById(
  subjectId: string | null,
  catalog: BankCatalog | null
): CatalogSubject | null {
  if (!subjectId || !catalog) return null;
  return catalog.subjects.find((s) => s.id === subjectId) ?? null;
}

export function findSubjectForBank(
  examId: string | null,
  catalog: BankCatalog | null
): CatalogSubject | null {
  if (!examId || !catalog) return null;
  return catalog.subjects.find((s) => s.banks.some((b) => b.id === examId)) ?? null;
}

/**
 * Ranks banks so the 41-question authoritative mock exam (`llm-mock-01`) always sits #1
 * ahead of larger banks whenever present in `catalog.json`.
 */
export function sortCatalogBanks(banks: readonly CatalogBankEntry[]): CatalogBankEntry[] {
  return [...banks].sort((a, b) => {
    if (a.id === AUTHORITATIVE_MOCK_ID && b.id !== AUTHORITATIVE_MOCK_ID) return -1;
    if (b.id === AUTHORITATIVE_MOCK_ID && a.id !== AUTHORITATIVE_MOCK_ID) return 1;
    return 0;
  });
}

let cachedCatalog: BankCatalog | null = null;
const cachedBanks = new Map<string, ExamBank>();

export function invalidateBankCache(bankId?: string): void {
  cachedCatalog = null;
  // Pending idle preloads target the old catalog; the caller re-schedules after refetch.
  cancelBankPreload();
  if (bankId) {
    cachedBanks.delete(bankId);
  } else {
    cachedBanks.clear();
  }
}

async function fetchJsonSafe<T>(
  url: string,
  signal?: AbortSignal,
  priority?: RequestPriority
): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal,
      ...(priority ? { priority } : {}),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) return null;
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    return null;
  }
}

/**
 * Loads the active bank catalog, preferring `/api/catalog` (which merges D1 admin overrides
 * and global visibility switches) and automatically falling back to static `/banks/catalog.json`.
 */
export async function loadCatalog(
  signal?: AbortSignal,
  options: { forceRefresh?: boolean } = {}
): Promise<BankCatalog> {
  if (cachedCatalog && !options.forceRefresh) return cachedCatalog;

  let raw = await fetchJsonSafe<BankCatalog>('/api/catalog', signal);
  if (!raw || !Array.isArray(raw.subjects)) {
    const res = await fetch('/banks/catalog.json', {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) {
      throw new Error(`加载题库目录失败 (HTTP ${res.status})`);
    }
    raw = (await res.json()) as BankCatalog;
  }

  const subjects = (raw.subjects ?? []).map((subj) => ({
    ...subj,
    banks: sortCatalogBanks(subj.banks ?? []),
  }));
  cachedCatalog = {
    version: raw.version ?? 2,
    subjects,
    ...(raw.defaultMockSources ? { defaultMockSources: raw.defaultMockSources } : {}),
    ...(raw.preloadBankId ? { preloadBankId: raw.preloadBankId } : {}),
  };
  return cachedCatalog;
}

export async function loadExamBankByFile(
  fileUrl: string,
  signal?: AbortSignal,
  priority?: RequestPriority
): Promise<ExamBank> {
  const res = await fetch(fileUrl, {
    headers: { Accept: 'application/json' },
    signal,
    ...(priority ? { priority } : {}),
  });
  if (!res.ok) {
    throw new Error(`加载题库失败 (HTTP ${res.status})`);
  }
  const bank = (await res.json()) as ExamBank;
  cachedBanks.set(bank.id, bank);
  return bank;
}

export function getCachedExamBank(examId: string): ExamBank | null {
  return cachedBanks.get(examId) ?? null;
}

/**
 * In-flight bank loads keyed by examId. Preload and an explicit user open of the same
 * bank share one fetch instead of downloading the JSON twice; only signal-less calls
 * join the shared promise so per-call abort semantics stay intact.
 */
const inFlightBanks = new Map<string, Promise<ExamBank>>();

/**
 * Loads an ExamBank by ID, preferring `/api/banks/:id` (D1 override + hidden-topic filtering
 * with server-side static fallback) and falling back directly to static `/banks/*.json` if
 * running without the Worker API (e.g. standalone `vite dev`).
 */
export async function loadExamBankById(
  examId: string,
  signal?: AbortSignal,
  options: { forceRefresh?: boolean; priority?: RequestPriority } = {}
): Promise<ExamBank> {
  if (!options.forceRefresh) {
    const cached = cachedBanks.get(examId);
    if (cached) return cached;
    if (!signal) {
      const inFlight = inFlightBanks.get(examId);
      if (inFlight) return inFlight;
    }
  }

  const load = (async (): Promise<ExamBank> => {
    const apiBank = await fetchJsonSafe<ExamBank>(
      `/api/banks/${encodeURIComponent(examId)}`,
      signal,
      options.priority
    );
    if (apiBank && typeof apiBank.id === 'string' && Array.isArray(apiBank.questions)) {
      cachedBanks.set(apiBank.id, apiBank);
      return apiBank;
    }

    const catalog = await loadCatalog(signal);
    for (const subj of catalog.subjects) {
      const match = subj.banks.find((b) => b.id === examId);
      if (match) {
        const staticUrl = match.file.startsWith('/api/')
          ? `/banks/${encodeURIComponent(examId)}.json`
          : match.file;
        return loadExamBankByFile(staticUrl, signal, options.priority);
      }
    }

    return loadExamBankByFile(`/banks/${encodeURIComponent(examId)}.json`, signal, options.priority);
  })();

  if (!signal && !options.forceRefresh) {
    inFlightBanks.set(examId, load);
    // Release the slot once settled; the parsed bank stays in `cachedBanks`.
    void load.then(
      () => inFlightBanks.delete(examId),
      () => inFlightBanks.delete(examId)
    );
  }
  return load;
}

/**
 * Entry preload scheduler.
 *
 * Loading strategy (admin picks the entry bank in 后台 → 题库与目录管理）:
 * 1. The catalog's `preloadBankId` bank starts loading as soon as the catalog arrives,
 *    so the most-used bank opens instantly on first click.
 * 2. Every remaining bank then loads one at a time during browser idle time
 *    (`requestIdleCallback`, `setTimeout` fallback), so opening any bank later is
 *    usually a cache hit instead of a fresh download + JSON parse.
 * 3. Banks are still loaded on demand when opened before their idle slot runs;
 *    the in-flight map makes that click join the preload fetch instead of duplicating it.
 *
 * Data-saver connections (`saveData`, 2g) skip preloading entirely — those users
 * explicitly asked the browser to save bytes, and on-demand loading still works.
 */
let preloadGeneration = 0;

function shouldSkipPreloadForConnection(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  return conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g';
}

function runWhenIdle(task: () => void): void {
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    window.requestIdleCallback(() => task(), { timeout: 3000 });
  } else {
    setTimeout(task, 200);
  }
}

/** Stops any pending idle preloads (e.g. entering the admin portal or cache invalidation). */
export function cancelBankPreload(): void {
  preloadGeneration += 1;
}

/**
 * Schedules entry preloading for a freshly loaded catalog. Safe to call repeatedly:
 * each call supersedes the previous schedule, and cached/in-flight banks are skipped.
 */
export function scheduleBankPreload(catalog: BankCatalog): void {
  const generation = ++preloadGeneration;
  if (shouldSkipPreloadForConnection()) return;

  const allBankIds: string[] = [];
  for (const subj of catalog.subjects) {
    for (const bank of subj.banks) {
      allBankIds.push(bank.id);
    }
  }
  if (allBankIds.length === 0) return;

  const entryBankId =
    catalog.preloadBankId && allBankIds.includes(catalog.preloadBankId)
      ? catalog.preloadBankId
      : null;

  const queue = allBankIds.filter((id) => id !== entryBankId);

  const loadNextIdle = (): void => {
    if (generation !== preloadGeneration) return;
    const nextId = queue.find((id) => !cachedBanks.has(id) && !inFlightBanks.has(id));
    if (!nextId) return;
    runWhenIdle(() => {
      if (generation !== preloadGeneration) return;
      // Re-check at fire time: the user may have opened (and loaded) this bank meanwhile.
      if (cachedBanks.has(nextId) || inFlightBanks.has(nextId)) {
        loadNextIdle();
        return;
      }
      void loadExamBankById(nextId, undefined, { priority: 'low' })
        .catch(() => {
          // Idle preload is best-effort; on-demand loading surfaces real errors.
        })
        .finally(() => {
          loadNextIdle();
        });
    });
  };

  if (entryBankId && !cachedBanks.has(entryBankId)) {
    void loadExamBankById(entryBankId, undefined, { priority: 'high' })
      .catch(() => {
        // Best-effort: opening the bank later retries through the normal path.
      })
      .finally(() => {
        loadNextIdle();
      });
  } else {
    loadNextIdle();
  }
}

export function resolveBankTitleFromCatalog(
  examId: string | null,
  catalog: BankCatalog | null
): string {
  if (!examId) return '';
  if (catalog) {
    for (const subj of catalog.subjects) {
      const found = subj.banks.find((b) => b.id === examId);
      if (found) return found.title;
    }
  }
  return examId;
}

export function formatCorrectAnswerText(question: Question): string {
  const qType = normalizeQuestionType(question.type);
  const raw = question.correctAnswer;

  if (qType === 'judge') {
    const token = (Array.isArray(raw) ? raw[0] : raw) ?? '';
    const norm = String(token).trim().toUpperCase();
    if (norm === 'T' || norm === 'TRUE' || norm === '对' || norm === '正确') return '正确';
    if (norm === 'F' || norm === 'FALSE' || norm === '错' || norm === '错误') return '错误';
    return String(token);
  }

  if (qType === 'multi') {
    const list = Array.isArray(raw) ? raw : [String(raw ?? '')];
    return list
      .map((k) => String(k).trim().toUpperCase())
      .filter(Boolean)
      .join('、');
  }

  if (qType === 'blank') {
    const list = Array.isArray(raw) ? raw : [String(raw ?? '')];
    return list.map((s) => String(s)).join('；');
  }

  if (Array.isArray(raw)) {
    return raw.join('、');
  }
  return String(raw ?? '');
}
