import type {
  BankCatalog,
  BankLoadMode,
  BankLoadSource,
  CatalogBankEntry,
  CatalogSubject,
  ExamBank,
  Question,
  QuestionStateRecord,
  FilterQuestionType,
  SubjectActivation,
  StudyMode,
} from '../../shared/types';
import { ACTIVE_USER_KEY, LEGACY_SYNC_KEY, PREVIEW_PREFIX } from './sync-storage';
import { normalizeOptionKey, toDisplayKeys, type OptionKeys } from '../../shared/option-mapping';
import { FILTER_QUESTION_TYPES, normalizeQuestionType, questionFilterType } from './question-types';
import { deleteCachedBank, readCachedBank, writeCachedBank } from './bank-cache';
import { apiFetch, fetchBundledAsset, fetchPublicAsset, isAppShell } from './platform-adapter';
import { applyRenewedActivations, readSubjectActivations } from './subject-activation';
import { correctOptionKeys, normalizeObjectiveQuestions } from '../../shared/judge';

export type { BankCatalog, BankLoadMode, BankLoadSource, CatalogBankEntry, CatalogSubject };

export const AUTHORITATIVE_MOCK_ID = 'llm-mock-01';

export const QUESTION_TYPE_LABELS: Record<FilterQuestionType, string> = {
  single: '单选',
  multi: '多选',
  judge: '判断',
  blank: '填空',
  matching: '连线',
  short: '简答',
  application: '应用',
};

export const QUESTION_TYPE_FULL_LABELS: Record<FilterQuestionType, string> = {
  single: '单选题',
  multi: '多选题',
  judge: '判断题',
  blank: '填空题',
  matching: '连线题',
  short: '简答题',
  application: '应用题',
};

export const STUDY_MODE_LABELS: Record<StudyMode, string> = {
  practice: '刷题',
  recite: '背题',
  wrong: '错题',
  undone: '未做',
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

/** 书架固定结构：全量题库在首位，之后一个题型一本；题型种类全，数量为零不显示。连线单独成书。 */
export const QUESTION_TYPE_BOOK_COLORS: Record<FilterQuestionType, string> = {
  single: 'slate',
  multi: 'teal',
  judge: 'olive',
  blank: 'ochre',
  matching: 'plum',
  short: 'walnut',
  application: 'terracotta',
};

export const QUESTION_TYPE_BOOK_ORDER: readonly FilterQuestionType[] = FILTER_QUESTION_TYPES;

/** 原始题型顺序（导出分组、后台统计、模拟卷蓝图）：连线归 blank，不单列。 */
export { STANDARD_QUESTION_TYPES as QUESTION_TYPE_RAW_ORDER } from '../../shared/types';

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

/** 只给接近两个端点的进度保留小数，防止首题显示 0%、未做完提前显示 100%。 */
export function studyProgressPercent(answered: number, total: number): number {
  if (!(total > 0 && answered > 0)) return 0;
  if (answered >= total) return 100;
  const value = 100 * answered / total;
  return value < 1 || value > 99 ? Math.max(0.1, Math.min(99.9, Math.round(value * 10) / 10)) : Math.round(value);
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
    // 题库删题/改 id 后 question_states 里会留孤儿记录，getExamStats 按 examId
    // 全量计数；四项都按当前题数封顶，避免 correct/mistakes 超过总数。
    const answeredCap = Math.min(bank.questionCount, Math.max(0, s.answered));
    answered += answeredCap;
    correct += Math.min(answeredCap, Math.max(0, s.correct));
    mistakes += Math.min(bank.questionCount, Math.max(0, s.mistakes));
    mastered += Math.min(bank.questionCount, Math.max(0, s.mastered));
  }

  const pct = studyProgressPercent(answered, total);
  return { total, answered, correct, mistakes, mastered, pct };
}

export function computeBankTypeStats(
  bank: ExamBank,
  getQuestionState: (examId: string, qid: string) => QuestionStateRecord | undefined
): Record<FilterQuestionType, ProgressStats> {
  const empty = (): ProgressStats => ({
    total: 0,
    answered: 0,
    correct: 0,
    mistakes: 0,
    mastered: 0,
    pct: 0,
  });
  const out: Record<FilterQuestionType, ProgressStats> = {
    single: empty(),
    multi: empty(),
    judge: empty(),
    blank: empty(),
    matching: empty(),
    short: empty(),
    application: empty(),
  };

  for (const q of bank.questions) {
    // 书架与筛选栏统一口径：连线题归 matching，不算进普通填空。
    const qType = questionFilterType(q);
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
    b.pct = studyProgressPercent(b.answered, b.total);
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

export function findCatalogBankEntry(
  examId: string | null,
  catalog: BankCatalog | null
): CatalogBankEntry | null {
  if (!examId || !catalog) return null;
  for (const subj of catalog.subjects) {
    const found = subj.banks.find((b) => b.id === examId);
    if (found) return found;
  }
  return null;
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

// ---------------------------------------------------------------------------
// 3-Tier Cache (Memory Map -> IndexedDB -> Static/API Network) + In-Flight Dedupe
// ---------------------------------------------------------------------------

interface MemoryBankEntry {
  bank: ExamBank;
  contentVersion: string;
}

export interface LoadedBankResult {
  bank: ExamBank;
  loadSource: BankLoadSource;
  waitMs: number;
  preloadHit: boolean;
}

interface InFlightLoad {
  promise: Promise<{ bank: ExamBank; loadSource: Exclude<BankLoadSource, 'memory'> }>;
  controller: AbortController | null;
  isBackground: boolean;
  promoted: boolean;
  startedByPreload: boolean;
}

const HOVER_PREFETCH_DEBOUNCE_MS = 80;
/** D1 宕机降级时允许公开显示的静态科目白名单（与 Worker 端保持一致，绝不暴露 dip）。 */
const DEGRADED_PUBLIC_SUBJECT_IDS: ReadonlySet<string> = new Set([
  'sqt',
  'coa',
  'javaee',
  'maogai',
  'cloud',
]);
const DEGRADED_CATALOG_TTL_MS = 60_000;

let cachedCatalog: BankCatalog | null = null;
let catalogDegraded = false;
let catalogBudgetLevel = 0;
let catalogDegradedAt = 0;

export function isCatalogDegraded(): boolean {
  return catalogDegraded;
}

export function getCatalogBudgetLevel(): number {
  return catalogBudgetLevel;
}
const cachedBanks = new Map<string, MemoryBankEntry>();
const inFlightLoads = new Map<string, InFlightLoad>();
/** Tracks bank IDs warmed by background preload before the user explicitly opened them. */
const preloadedBankIds = new Set<string>();
const hoverPrefetchTimers = new Map<string, ReturnType<typeof setTimeout>>();

let activeForegroundLoads = 0;
let idleQueueToken = 0;
let idleHandleId: number | null = null;
let idleUsesTimeout = false;
let visibilityListenerInstalled = false;

function nowPerf(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isValidExamBank(v: unknown): v is ExamBank {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as ExamBank).id === 'string' &&
    Array.isArray((v as ExamBank).questions)
  );
}

function buildStaticBankUrl(
  entry: CatalogBankEntry | null,
  examId: string,
  contentVersion: string
): string {
  const rawFile = entry?.file?.trim() || '';
  const basePath = rawFile.startsWith('/banks/')
    ? rawFile
    : rawFile && !rawFile.startsWith('/api/') && !rawFile.startsWith('/')
      ? `/banks/${rawFile}`
      : `/banks/${encodeURIComponent(examId)}.json`;
  return contentVersion ? `${basePath}?v=${encodeURIComponent(contentVersion)}` : basePath;
}

function buildApiBankUrl(examId: string, contentVersion: string): string {
  const base = `/api/banks/${encodeURIComponent(examId)}`;
  return contentVersion ? `${base}?v=${encodeURIComponent(contentVersion)}` : base;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function getNetworkConnection(): { saveData?: boolean; effectiveType?: string } | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  return nav.connection ?? null;
}

function isSlowOrSaveDataNetwork(): boolean {
  const conn = getNetworkConnection();
  if (!conn) return false;
  if (conn.saveData) return true;
  const eff = (conn.effectiveType ?? '').toLowerCase();
  return eff === 'slow-2g' || eff === '2g';
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function cancelIdleHandle(): void {
  if (idleHandleId === null) return;
  if (typeof window !== 'undefined') {
    if (!idleUsesTimeout && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleHandleId);
    } else {
      clearTimeout(idleHandleId);
    }
  }
  idleHandleId = null;
}

function scheduleIdleCallback(cb: () => void, timeoutMs = 1500): void {
  cancelIdleHandle();
  if (typeof window === 'undefined') return;
  if (typeof window.requestIdleCallback === 'function') {
    idleUsesTimeout = false;
    idleHandleId = window.requestIdleCallback(() => {
      idleHandleId = null;
      cb();
    }, { timeout: timeoutMs });
  } else {
    idleUsesTimeout = true;
    idleHandleId = window.setTimeout(() => {
      idleHandleId = null;
      cb();
    }, Math.min(timeoutMs, 1200));
  }
}

/**
 * Cancels pending/running background preloads (hover timers, P3 idle queue, unpromoted fetches).
 * Foreground user-initiated loads and press-promoted loads are never aborted.
 */
export function cancelBackgroundPreloads(): void {
  idleQueueToken += 1;
  cancelIdleHandle();

  for (const timer of hoverPrefetchTimers.values()) {
    clearTimeout(timer);
  }
  hoverPrefetchTimers.clear();

  for (const [bankId, entry] of inFlightLoads.entries()) {
    if (entry.isBackground && !entry.promoted && entry.controller) {
      entry.controller.abort();
      inFlightLoads.delete(bankId);
    }
  }
}

function ensureVisibilityPreloadGuard(): void {
  if (visibilityListenerInstalled || typeof document === 'undefined') return;
  visibilityListenerInstalled = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      cancelBackgroundPreloads();
    }
  });
}

export function invalidateBankCache(bankId?: string): void {
  cachedCatalog = null;
  cancelBackgroundPreloads();
  if (bankId) {
    cachedBanks.delete(bankId);
    preloadedBankIds.delete(bankId);
    void deleteCachedBank(bankId);
  } else {
    cachedBanks.clear();
    preloadedBankIds.clear();
    void deleteCachedBank();
  }
}

/** 更新不触碰当前组持有的对象，也不取消前台加载。旧请求仍可完成，但不能再写回缓存。 */
export function invalidateUpdatedBank(bankId: string): Promise<void> {
  // 下次进科目须重取目录中的通道、题量和版本，当前组仍使用原题目对象。
  cachedCatalog = null;
  cachedBanks.delete(bankId);
  preloadedBankIds.delete(bankId);
  inFlightLoads.delete(bankId);
  return deleteCachedBank(bankId);
}

async function fetchJsonSafe<T>(
  read: () => Promise<Response>
): Promise<T | null> {
  try {
    const res = await read();
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) return null;
    return (await res.json()) as T;
  } catch (err) {
    if (isAbortError(err)) throw err;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Mainland relay (Beijing cache front-end) with direct-origin fallback
// ---------------------------------------------------------------------------
//
// Cloudflare's free anycast routes mainland visitors to LAX (measured
// 2026-12-10: /api/catalog TTFB 0.74-2.01s from Beijing). A small Beijing
// server mirrors the read-only catalog and static bank files with short
// cache TTLs (catalog 60s, banks 1h) over a keep-alive connection to the
// origin, so classmates get a domestic first hop. The relay is only a
// transport accelerator: the Worker/D1 remains the source of truth, bank
// `contentVersion` hashes still gate the IndexedDB cache, and every relay
// miss/failure falls back to the direct origin fetch. Admin and
// `/api/banks/:id` (D1 dynamic) traffic intentionally stays direct.

const RELAY_ORIGIN = 'https://relay.zhoushoutong.us.ci';
const RELAY_TIMEOUT_MS = 1500;
const RELAY_COOLDOWN_MS = 10 * 60 * 1000;
const RELAY_DOWN_UNTIL_KEY = 'exam_hub_relay_down_until';
// 2026-12-11: relay-first fetching was disabled while the Beijing host's
// traffic-billed bandwidth was suspended for a ¥0.01 arrears (guest was
// healthy; audit showed negligible traffic). Re-enabled 2026-12-12 after
// the account was topped up and the host verified reachable again. Flip to
// false to fall back to origin-direct reads (the pre-relay behavior).
const RELAY_ENABLED = true;

function relayApplicable(): boolean {
  // 只有生产站走中继。壳的 hostname 是 tauri.localhost 或 localhost，和本地开发一样直连源站。
  return RELAY_ENABLED && typeof location !== 'undefined' && location.hostname === 'exam.zhoushoutong.us.ci';
}

function relayCoolingDown(): boolean {
  try {
    const until = Number(sessionStorage.getItem(RELAY_DOWN_UNTIL_KEY) ?? 0);
    return Number.isFinite(until) && until > Date.now();
  } catch {
    return false;
  }
}

function markRelayDown(): void {
  try {
    sessionStorage.setItem(RELAY_DOWN_UNTIL_KEY, String(Date.now() + RELAY_COOLDOWN_MS));
  } catch {
    // sessionStorage unavailable (private mode): relay is retried per request.
  }
}

/**
 * Fetches JSON with a hard timeout. A timeout resolves to `null` (so callers
 * fall back), while a caller-initiated abort still propagates as AbortError.
 */
async function fetchJsonWithTimeout<T>(
  read: (signal: AbortSignal) => Promise<Response>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    signal.addEventListener('abort', forwardAbort, { once: true });
  }
  try {
    return await fetchJsonSafe<T>(() => read(controller.signal));
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

/**
 * Relay-first JSON fetch for read-only paths (`/api/catalog`, `/banks/*.json`).
 * Relay failures (DNS, TLS, timeout, non-JSON) set a 10-minute cooldown so a
 * dead relay adds at most one short timeout per session window, then the
 * direct origin fetch serves the request unchanged.
 */
async function fetchJsonRelayFirst<T>(
  path: string,
  direct: (path: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<T | null> {
  const headers = { Accept: 'application/json' };
  if (relayApplicable() && !relayCoolingDown()) {
    const viaRelay = await fetchJsonWithTimeout<T>(
      relaySignal => fetchPublicAsset(RELAY_ORIGIN + path, { headers, signal: relaySignal }), signal, RELAY_TIMEOUT_MS,
    );
    if (viaRelay !== null) return viaRelay;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    markRelayDown();
  }
  return fetchJsonSafe<T>(() => direct(path, { headers, signal }));
}

/**
 * Loads the active bank catalog, preferring `/api/catalog` (which merges D1 admin overrides,
 * visibility switches, `loadMode`, `contentVersion`, and `preloadBankId`) and falling back to
 * static `/banks/catalog.json` when running standalone without the Worker.
 */
export async function loadCatalog(
  signal?: AbortSignal,
  options: { forceRefresh?: boolean } = {}
): Promise<BankCatalog> {
  if (cachedCatalog && !options.forceRefresh) {
    if (!catalogDegraded || Date.now() - catalogDegradedAt < DEGRADED_CATALOG_TTL_MS) {
      return cachedCatalog;
    }
  }

  // 有密钥激活时目录是个性化的，必须直连源站带凭证头，不能走中继共享缓存。
  const sent = readSubjectActivations();
  const hasActivations = Object.keys(sent).length > 0;
  type CatalogResponse = BankCatalog & {
    activeSubjectIds?: string[];
    renewedActivations?: SubjectActivation[];
    degraded?: boolean;
    degradedLevel?: number;
  };
  const app = isAppShell();
  const readCatalog = (signal?: AbortSignal) => apiFetch('/api/catalog', {
    headers: { Accept: 'application/json' }, subjectActivations: sent, signal,
  });
  let raw = app
    ? await fetchJsonWithTimeout<CatalogResponse>(readCatalog, signal, 3000)
    : hasActivations
      ? await fetchJsonSafe<CatalogResponse>(() => readCatalog(signal))
      : await fetchJsonRelayFirst<CatalogResponse>('/api/catalog', apiFetch, signal);

  let degraded = false;
  let budgetLevel = 0;
  if (raw && Array.isArray(raw.subjects)) {
    budgetLevel =
      typeof raw.degradedLevel === 'number' && Number.isFinite(raw.degradedLevel)
        ? Math.max(0, Math.min(3, Math.floor(raw.degradedLevel)))
        : 0;
    degraded = raw.degraded === true || budgetLevel >= 2;
    if (!degraded && hasActivations && Array.isArray(raw.activeSubjectIds)) {
      applyRenewedActivations(sent, raw.activeSubjectIds, raw.renewedActivations ?? []);
    }
  } else {
    const staticRaw = app
      ? await fetchJsonSafe<BankCatalog>(() => fetchBundledAsset('banks/catalog.json', { signal }))
      : await fetchJsonRelayFirst<BankCatalog>('/banks/catalog.json', fetchPublicAsset, signal);
    if (!staticRaw || !Array.isArray(staticRaw.subjects)) throw new Error('加载题库目录失败');
    if (!app && import.meta.env.DEV) {
      if (cachedCatalog && cachedCatalog.subjects.length > staticRaw.subjects.length) return cachedCatalog;
      raw = staticRaw;
      degraded = false;
      budgetLevel = 0;
    } else {
      raw = {
        version: staticRaw.version,
        subjects: staticRaw.subjects.filter((s) => DEGRADED_PUBLIC_SUBJECT_IDS.has(s.id)),
      };
      degraded = true;
      budgetLevel = 0;
    }
  }

  const version = raw?.version ?? 2;
  const rawSubjects = degraded
    ? (raw?.subjects ?? []).filter((s) => DEGRADED_PUBLIC_SUBJECT_IDS.has(s.id))
    : (raw?.subjects ?? []);
  const subjects: CatalogSubject[] = rawSubjects.map((subj) => ({
    ...subj,
    banks: sortCatalogBanks(
      (subj.banks ?? []).map((b) => ({
        ...b,
        loadMode: degraded ? 'static' : b.loadMode === 'api' ? 'api' : 'static',
        contentVersion: typeof b.contentVersion === 'string' ? b.contentVersion : '',
      }))
    ),
  }));

  catalogDegraded = degraded;
  catalogBudgetLevel = budgetLevel;
  catalogDegradedAt = degraded ? Date.now() : 0;

  cachedCatalog = {
    version,
    subjects,
    ...(!degraded && raw?.defaultMockSources ? { defaultMockSources: raw.defaultMockSources } : {}),
    ...(!degraded && raw?.preloadBankId ? { preloadBankId: raw.preloadBankId } : {}),
  };
  return cachedCatalog;
}

export async function loadExamBankByFile(
  fileUrl: string,
  signal?: AbortSignal
): Promise<ExamBank> {
  const res = await fetchPublicAsset(fileUrl, {
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    throw new Error(`加载题库失败 (HTTP ${res.status})`);
  }
  const bank = (await res.json()) as ExamBank;
  const normalized = normalizeObjectiveQuestions(bank);
  cachedBanks.set(normalized.id, { bank: normalized, contentVersion: '' });
  return normalized;
}

export function getCachedExamBank(examId: string, expectedVersion?: string): ExamBank | null {
  const mem = cachedBanks.get(examId);
  if (!mem) return null;
  const entry = findCatalogBankEntry(examId, cachedCatalog);
  if (!entry || entry.requiresActivation) return null;
  if (expectedVersion !== undefined && (entry.contentVersion !== expectedVersion || mem.contentVersion !== expectedVersion)) {
    return null;
  }
  if (entry?.contentVersion && mem.contentVersion && mem.contentVersion !== entry.contentVersion) {
    return null;
  }
  return mem.bank;
}

/**
 * Returns whether an already-cached memory bank was warmed by background preloading,
 * consuming the one-shot preload flag so subsequent re-opens count as regular memory hits.
 */
export function consumeMemoryHitPreloadFlag(examId: string): boolean {
  if (!preloadedBankIds.has(examId)) return false;
  preloadedBankIds.delete(examId);
  return true;
}

function getMemoryHit(examId: string, expectedVersion: string): ExamBank | null {
  const mem = cachedBanks.get(examId);
  if (!mem) return null;
  if (expectedVersion && mem.contentVersion !== expectedVersion) {
    return null;
  }
  return mem.bank;
}

async function fetchBankFromNetwork(
  examId: string,
  entry: CatalogBankEntry | null,
  signal?: AbortSignal
): Promise<{ bank: ExamBank; loadSource: 'static' | 'api' }> {
  const contentVersion = entry?.contentVersion ?? '';
  const loadMode: BankLoadMode = entry?.requiresActivation || entry?.loadMode === 'api' ? 'api' : 'static';

  if (loadMode === 'static') {
    const staticUrl = buildStaticBankUrl(entry, examId, contentVersion);
    const staticBank = await fetchJsonRelayFirst<ExamBank>(staticUrl, fetchPublicAsset, signal);
    if (isValidExamBank(staticBank)) {
      return { bank: staticBank, loadSource: 'static' };
    }
  }

  // D1 覆盖与激活题库直连 API，静态路径缺失时也由 API 兜底。
  const apiBank = await fetchJsonSafe<ExamBank>(() => apiFetch(buildApiBankUrl(examId, contentVersion), {
    headers: { Accept: 'application/json' }, subjectActivations: readSubjectActivations(), signal,
  }));
  if (isValidExamBank(apiBank)) {
    return { bank: apiBank, loadSource: 'api' };
  }
  // API 拒绝或不可用时不退回未经授权的静态资源。
  throw new Error(`加载题库失败 (${examId})`);
}

/**
 * Loads an ExamBank using the cache pipeline:
 * 1. Memory Map (verified against `contentVersion`)
 *    App only: downloaded and bundled files before any browser/network fallback
 * 2. IndexedDB structured-clone cache (verified against `contentVersion`)
 * 3. Routed network fetch (`static` -> `/banks/<file>?v=<hash>`, `api` -> `/api/banks/:id?v=<ver>`)
 *    followed by non-blocking background write-back to IndexedDB.
 *
 * Returns `{ bank, loadSource, waitMs, preloadHit }` for accurate client telemetry.
 */
export async function loadExamBankWithMeta(
  examId: string,
  signal?: AbortSignal,
  options: { forceRefresh?: boolean; isPreload?: boolean } = {}
): Promise<LoadedBankResult> {
  const start = nowPerf();
  const isPreload = Boolean(options.isPreload);
  const forceRefresh = Boolean(options.forceRefresh);

  let catalog = cachedCatalog;
  if (!catalog) {
    try {
      catalog = await loadCatalog(signal);
    } catch {
      catalog = null;
    }
  }
  const entry = findCatalogBankEntry(examId, catalog);
  if (!entry) throw new Error('题库不存在或需要密钥激活');
  const expectedVersion = entry.contentVersion ?? '';
  const allowCache = !entry.requiresActivation;

  // Tier 1: Memory Map
  if (!forceRefresh && allowCache) {
    const memBank = getMemoryHit(examId, expectedVersion);
    if (memBank) {
      const preloadHit = !isPreload && preloadedBankIds.has(examId);
      if (!isPreload) preloadedBankIds.delete(examId);
      return {
        bank: memBank,
        loadSource: 'memory',
        waitMs: Math.round(nowPerf() - start),
        preloadHit,
      };
    }
  }

  // In-flight deduplication: share an existing fetch (promoting background preloads when opened).
  if (!forceRefresh && allowCache) {
    const existing = inFlightLoads.get(examId);
    if (existing) {
      if (!isPreload) {
        existing.promoted = true;
      }
      const res = await existing.promise;
      const preloadHit = !isPreload && existing.startedByPreload;
      if (!isPreload) preloadedBankIds.delete(examId);
      return {
        bank: res.bank,
        loadSource: res.loadSource,
        waitMs: Math.round(nowPerf() - start),
        preloadHit,
      };
    }
  }

  const controller = isPreload && !signal ? new AbortController() : null;
  const effectiveSignal = signal ?? controller?.signal;

  if (!isPreload) {
    activeForegroundLoads += 1;
    // Pause pending idle queue while foreground load is active so it has full bandwidth.
    cancelIdleHandle();
  }

  let fromLocalFile = false;
  const taskPromise = (async (): Promise<{
    bank: ExamBank;
    loadSource: Exclude<BankLoadSource, 'memory'>;
  }> => {
    // 本地文件沿用 static 上报，但不能把随包版按远端 contentVersion 写入 IndexedDB。
    if (allowCache && isAppShell()) {
      const local = await import('./app-bank-updates')
        .then(({ readLocalBank }) => readLocalBank(entry, effectiveSignal))
        .catch(() => null);
      if (effectiveSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (local) {
        fromLocalFile = true;
        return { bank: normalizeObjectiveQuestions(local), loadSource: 'static' };
      }
    }

    // Tier 2: IndexedDB (exact contentVersion match only)
    if (allowCache && !forceRefresh && expectedVersion) {
      const idbBank = await readCachedBank(examId, expectedVersion);
      if (effectiveSignal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (idbBank) {
        return { bank: normalizeObjectiveQuestions(idbBank), loadSource: 'idb' };
      }
    }

    // Tier 3: Network (static direct vs Worker API) + async IndexedDB write-back
    const netRes = await fetchBankFromNetwork(examId, entry, effectiveSignal);
    netRes.bank = normalizeObjectiveQuestions(netRes.bank);
    return netRes;
  })();

  const flight: InFlightLoad = {
    promise: taskPromise,
    controller,
    isBackground: isPreload,
    promoted: !isPreload,
    startedByPreload: isPreload,
  };
  inFlightLoads.set(examId, flight);

  try {
    const res = await taskPromise;
    if (allowCache && inFlightLoads.get(examId) === flight) {
      cachedBanks.set(res.bank.id, { bank: res.bank, contentVersion: expectedVersion });
      if (expectedVersion && res.loadSource !== 'idb' && !fromLocalFile) {
        void writeCachedBank(res.bank.id, expectedVersion, res.bank);
      }
    }
    if (isPreload && !flight.promoted && inFlightLoads.get(examId) === flight) {
      preloadedBankIds.add(res.bank.id);
    } else if (!isPreload) {
      preloadedBankIds.delete(res.bank.id);
    }
    return {
      bank: res.bank,
      loadSource: res.loadSource,
      waitMs: Math.round(nowPerf() - start),
      preloadHit: false,
    };
  } finally {
    if (inFlightLoads.get(examId) === flight) {
      inFlightLoads.delete(examId);
    }
    if (!isPreload) {
      activeForegroundLoads = Math.max(0, activeForegroundLoads - 1);
    }
  }
}

/**
 * Loads an ExamBank by ID through the 3-tier cache & static/API router.
 */
export async function loadExamBankById(
  examId: string,
  signal?: AbortSignal,
  options: { forceRefresh?: boolean; isPreload?: boolean } = {}
): Promise<ExamBank> {
  const res = await loadExamBankWithMeta(examId, signal, options);
  return res.bank;
}

// ---------------------------------------------------------------------------
// 4-Level Preloading Scheduler (P0 last_exam_id -> P1 preloadBankId -> P2 Intent -> P3 Idle)
// ---------------------------------------------------------------------------

/**
 * 预加载只读当前账号的预绘缓存，首次迁移前兼容旧快照。
 */
export function readLastExamIdFromStorage(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const owner = window.localStorage.getItem(ACTIVE_USER_KEY);
    const raw = window.localStorage.getItem(PREVIEW_PREFIX + (owner ?? '0')) ??
      (owner === null ? window.localStorage.getItem(LEGACY_SYNC_KEY) : null);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { settings?: { lastExamId?: unknown } } | null;
    const id = typeof parsed?.settings?.lastExamId === 'string' ? parsed.settings.lastExamId.trim() : '';
    return id || null;
  } catch {
    return null;
  }
}

function runSilentPreload(bankId: string, options: { allowOnSlowNetwork?: boolean } = {}): Promise<void> {
  ensureVisibilityPreloadGuard();
  if (!bankId) return Promise.resolve();
  if (isDocumentHidden()) return Promise.resolve();
  if (!options.allowOnSlowNetwork && isSlowOrSaveDataNetwork()) return Promise.resolve();

  const entry = findCatalogBankEntry(bankId, cachedCatalog);
  if (!entry || entry.requiresActivation) return Promise.resolve();
  if (getMemoryHit(bankId, entry.contentVersion)) return Promise.resolve();

  const existing = inFlightLoads.get(bankId);
  if (existing) {
    if (options.allowOnSlowNetwork) existing.promoted = true;
    return existing.promise.then(
      () => undefined,
      () => undefined
    );
  }

  return loadExamBankWithMeta(bankId, undefined, { isPreload: true }).then(
    () => undefined,
    () => undefined
  );
}

/**
 * Resolves the primary entry bank of a subject (blueprint holder or first bank).
 */
export function getSubjectPrimaryBankId(subject: CatalogSubject): string | null {
  const auth = subject.banks.find((b) => b.id === AUTHORITATIVE_MOCK_ID);
  if (auth) return auth.id;
  const bp = subject.banks.find((b) => b.hasExamBlueprint);
  return (bp ?? subject.banks[0])?.id ?? null;
}

/**
 * P0 -> P1 boot preload after catalog is loaded:
 * - P0: localStorage `last_exam_id` (if visible in current catalog)
 * - P1: admin-configured `catalog.preloadBankId` (fallback when visitor has no recent record)
 */
export function scheduleBootPreload(
  catalog: BankCatalog,
  explicitLastExamId?: string | null
): void {
  ensureVisibilityPreloadGuard();
  if (isDocumentHidden() || isSlowOrSaveDataNetwork()) return;

  const candidateP0 = explicitLastExamId?.trim() || readLastExamIdFromStorage();
  if (candidateP0 && findCatalogBankEntry(candidateP0, catalog)) {
    void runSilentPreload(candidateP0);
    return;
  }

  const candidateP1 = catalog.preloadBankId?.trim() || '';
  if (candidateP1 && findCatalogBankEntry(candidateP1, catalog)) {
    void runSilentPreload(candidateP1);
  }
}

/**
 * P2 interaction-intent prefetch:
 * - `'hover'` (`pointerenter` on mouse): 80ms debounce, skipped on Save-Data / 2G
 * - `'press'` (`pointerdown`, especially mobile touch): immediate high-priority prefetch
 */
export function prefetchBankOnIntent(bankId: string | null | undefined, trigger: 'hover' | 'press'): void {
  if (!bankId) return;
  ensureVisibilityPreloadGuard();

  const existingTimer = hoverPrefetchTimers.get(bankId);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    hoverPrefetchTimers.delete(bankId);
  }

  if (trigger === 'press') {
    // User is actively pressing this target: promote any in-flight request or start immediately.
    const existingFlight = inFlightLoads.get(bankId);
    if (existingFlight) {
      existingFlight.promoted = true;
      return;
    }
    void runSilentPreload(bankId, { allowOnSlowNetwork: true });
    return;
  }

  if (isDocumentHidden() || isSlowOrSaveDataNetwork()) return;
  const entry = findCatalogBankEntry(bankId, cachedCatalog);
  if (entry && getMemoryHit(bankId, entry.contentVersion)) return;

  const timer = setTimeout(() => {
    hoverPrefetchTimers.delete(bankId);
    if (!isDocumentHidden() && !isSlowOrSaveDataNetwork()) {
      void runSilentPreload(bankId);
    }
  }, HOVER_PREFETCH_DEBOUNCE_MS);
  hoverPrefetchTimers.set(bankId, timer);
}

export function cancelBankIntentPrefetch(bankId: string | null | undefined): void {
  if (!bankId) return;
  const timer = hoverPrefetchTimers.get(bankId);
  if (timer !== undefined) {
    clearTimeout(timer);
    hoverPrefetchTimers.delete(bankId);
  }
}

export function prefetchSubjectOnIntent(subject: CatalogSubject, trigger: 'hover' | 'press'): void {
  const primaryId = getSubjectPrimaryBankId(subject);
  if (primaryId) prefetchBankOnIntent(primaryId, trigger);
}

export function cancelSubjectIntentPrefetch(subject: CatalogSubject): void {
  const primaryId = getSubjectPrimaryBankId(subject);
  if (primaryId) cancelBankIntentPrefetch(primaryId);
}

/**
 * P3 idle serial preload: uses `requestIdleCallback` to warm remaining sibling banks
 * inside the *current subject only*, one at a time, respecting Save-Data / 2G and tab visibility.
 */
export function scheduleIdleSubjectPreload(
  subject: CatalogSubject | null,
  excludeBankIds: readonly string[] = []
): void {
  ensureVisibilityPreloadGuard();
  idleQueueToken += 1;
  cancelIdleHandle();
  if (!subject || isDocumentHidden() || isSlowOrSaveDataNetwork()) return;

  const excludeSet = new Set(excludeBankIds);
  const queue = subject.banks
    .filter((b) => !excludeSet.has(b.id) && !getMemoryHit(b.id, b.contentVersion))
    .map((b) => b.id);

  if (queue.length === 0) return;
  const myToken = idleQueueToken;

  const runNext = () => {
    if (myToken !== idleQueueToken) return;
    if (isDocumentHidden() || isSlowOrSaveDataNetwork()) return;

    // Defer while a foreground bank open is in flight so P3 never steals bandwidth.
    if (activeForegroundLoads > 0) {
      scheduleIdleCallback(runNext, 1200);
      return;
    }

    const nextId = queue.shift();
    if (!nextId) return;

    void runSilentPreload(nextId).then(() => {
      if (myToken !== idleQueueToken || queue.length === 0) return;
      scheduleIdleCallback(runNext, 1500);
    });
  };

  scheduleIdleCallback(runNext, 1500);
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

  if (qType === 'multi' || qType === 'single') {
    return correctOptionKeys(question).join('、');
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

export interface DisplayedAnswerResolution {
  /** Answer text matching the currently rendered option labels (e.g. `C` or `A、D`). */
  displayText: string;
  /** Canonical answer text from the question bank (e.g. `B` or `A、B`). */
  originalText: string;
  /** True when option shuffling moved at least one correct option to a different display key. */
  isRemapped: boolean;
}

/**
 * Resolves the standard answer text against the active displayed option order so the
 * highlighted option badges on the card and the "标准答案" line always agree.
 */
export function resolveDisplayedCorrectAnswer(
  question: Question,
  displayOptions?: readonly OptionKeys[]
): DisplayedAnswerResolution {
  const originalText = formatCorrectAnswerText(question).trim();
  if (!displayOptions || displayOptions.length === 0) {
    return { displayText: originalText, originalText, isRemapped: false };
  }

  const qType = normalizeQuestionType(question.type);
  if (qType !== 'single' && qType !== 'multi') {
    return { displayText: originalText, originalText, isRemapped: false };
  }

  const expected = correctOptionKeys(question);
  const displayed = toDisplayKeys(displayOptions, expected);
  return {
    displayText: displayed.join('、') || originalText,
    originalText,
    // 只改变多选答案的排列或大小写，不应提示「原选项」。
    isRemapped: displayed.some((key) => !expected.includes(normalizeOptionKey(key))),
  };
}
