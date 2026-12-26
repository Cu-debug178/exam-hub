import { hc } from 'hono/client';
import type {
  AnswerFormat,
  DisplayNameStatus,
  FilterConfig,
  FilterQuestionType,
  IncrementalSyncRequest,
  IncrementalSyncResponse,
  MasteryThreshold,
  PracticeOrder,
  QuestionResult,
  QuestionStateRecord,
  ShortcutAction,
  ShortcutMap,
  StudyMode,
  UserSettingsRecord,
} from '../../shared/types';
import type { AppType } from '../../worker/index';
import {
  DEFAULT_SHORTCUTS,
  loadLocalShortcuts,
  normalizeShortcutKey,
  resolveShortcutMap,
  sanitizeShortcutOverrides,
  saveLocalShortcuts,
} from '../lib/shortcuts';
import { reportAuthLink } from '../lib/telemetry';
import { savePkName } from '../lib/pk';
import { sanitizeShelfIds, sanitizeShelfSortMode } from '../lib/shelf-order';

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
}

export interface RemoteResumeAnchor {
  lastExamId: string | null;
  lastMode: StudyMode | null;
  lastQid: string | null;
  updatedAt: number;
}

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

export type SyncTrigger =
  | 'debounce'
  | 'visibility'
  | 'pageshow'
  | 'pagehide'
  | 'init'
  | 'login'
  | 'register'
  | 'manual';

export interface QuestionStatePatch {
  result?: QuestionResult;
  isMistake?: boolean;
  isMastered?: boolean;
}

export type AuthActionResult =
  | { ok: true; user: AuthUser }
  | { ok: false; error: string };

type RenameResult =
  | { ok: true; status: DisplayNameStatus }
  | { ok: false; error: string; status?: DisplayNameStatus };

export interface SyncStoreOptions {
  /** Base URL passed to Hono `hc<AppType>(baseUrl)`. Defaults to `'/'`. */
  baseUrl?: string;
  /** Custom fetch implementation for tests or SSR isolation. */
  fetch?: typeof globalThis.fetch;
  /** Custom Storage implementation (defaults to `window.localStorage` when available). */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** Custom document target for `visibilitychange` testing. */
  documentTarget?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | null;
  /** Custom window target for `pageshow` testing. */
  windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  /** Debounce window in ms before pushing local mutations (default 8000ms; throttled to reduce D1 row reads without affecting immediate pagehide/visibilitychange flush). */
  debounceMs?: number;
  /** Minimum gap in ms to coalesce back-to-back visibilitychange/pageshow pulls (default 30_000ms; 切回前台拉取合并窗口，省 D1 行读取). */
  foregroundCoalesceMs?: number;
  /** Clock provider for deterministic unit tests. */
  now?: () => number;
  /** Whether to attach browser lifecycle listeners immediately (default true in browser). */
  autoAttachListeners?: boolean;
}

const STORAGE_KEY = 'exam_hub_v2_sync_store';
const STORAGE_VERSION = 2;
// 为降低 D1 行读取而降频至 8s；pagehide/visibilitychange 即时 flush 不受影响。
const DEFAULT_DEBOUNCE_MS = 8000;
// 切回前台（visibilitychange/pageshow）拉取合并窗口，设为 30s 以减少切屏触发的 D1 行读取。
const DEFAULT_FOREGROUND_COALESCE_MS = 30_000;
// 同步失败指数退避参数（30s → 60s → 120s → 240s → 上限 300s），避免 D1 宕机时重试风暴刷额度。
const SYNC_BACKOFF_BASE_MS = 30_000;
const SYNC_BACKOFF_MAX_MS = 300_000;
const AUTO_SYNC_TRIGGERS = new Set<SyncTrigger>(['debounce', 'visibility', 'pageshow', 'init']);
// Keep `keepalive` payloads safely below the 64 KiB browser quota when flushing on tab hide.
const KEEPALIVE_MAX_BYTES = 56 * 1024;
// 与服务端 validateSyncRequest 的 MAX_CHANGES_PER_SYNC 一致：单次最多推 2000 条，
// 超出部分留待下一轮。匿名刷了 >2000 题再登录时整包发送会被 413 永久拒绝。
const MAX_CHANGES_PER_SYNC = 2000;
const STATE_KEY_SEPARATOR = '\u001f';
const ADMIN_USERNAME = 'zhoushoutong';
const ADMIN_OPTIONS_KEY = 'exam_hub_v2_admin_options_';
type AdminOptions = { autoAnswer: boolean; highlight: boolean };

const VALID_QUESTION_TYPES = new Set<FilterQuestionType>([
  'single',
  'multi',
  'judge',
  'blank',
  'matching',
  'short',
  'application',
]);
const VALID_ANSWER_FORMATS = new Set<AnswerFormat>(['points', 'brief', 'detail']);
const VALID_THEMES = new Set<UserSettingsRecord['theme']>(['light', 'dark', 'eink']);
const VALID_STUDY_MODES = new Set<StudyMode>(['practice', 'recite', 'wrong', 'undone', 'mock']);
const VALID_PRACTICE_ORDERS = new Set<PracticeOrder>(['by-type', 'by-type-topic', 'random']);
const VALID_RESULTS = new Set<QuestionResult>(['correct', 'other']);
const VALID_MASTERY_THRESHOLDS = new Set<MasteryThreshold>([0, 1, 2, 3]);
export const DEFAULT_MASTERY_THRESHOLD: MasteryThreshold = 2;
export const DEFAULT_BATCH_SIZE = 10;
export const MAX_BATCH_SIZE = 9999;
export const DEFAULT_PRACTICE_ORDER: PracticeOrder = 'by-type';

interface PersistedSyncSnapshot {
  version: number;
  syncedUserId: number | null;
  lastSyncSince: number;
  dismissedResumeUpdatedAt: number;
  settingsDirty: boolean;
  settings: UserSettingsRecord;
  questionStates: Record<string, QuestionStateRecord>;
  pendingChanges: Record<string, QuestionStateRecord>;
}

export function createDefaultFilter(): FilterConfig {
  return {
    includeTypes: [],
    excludeTypes: [],
    examTags: [],
    topics: [],
    skipMastered: false,
    masteryThreshold: DEFAULT_MASTERY_THRESHOLD,
    batchSize: DEFAULT_BATCH_SIZE,
    practiceOrder: DEFAULT_PRACTICE_ORDER,
    crossDeviceResume: true,
    autoNextOnCorrect: true,
    shuffleOptions: true,
    cursorGlow: true,
    widgetsEnabled: false,
    shelfSortMode: 'recent',
    shelfOrder: [],
    shelfPinned: [],
  };
}

export function createDefaultSettings(): UserSettingsRecord {
  return {
    answerFormat: 'points',
    theme: 'light',
    lastExamId: null,
    lastMode: null,
    lastQid: null,
    filter: createDefaultFilter(),
    updatedAt: 0,
  };
}

export function makeQuestionStateKey(examId: string, qid: string): string {
  return `${examId}${STATE_KEY_SEPARATOR}${qid}`;
}

function sanitizeMasteryThreshold(raw: unknown): MasteryThreshold {
  if (typeof raw === 'number' && VALID_MASTERY_THRESHOLDS.has(raw as MasteryThreshold)) {
    return raw as MasteryThreshold;
  }
  return DEFAULT_MASTERY_THRESHOLD;
}

/** 0 represents "全部" (all eligible questions); positive integers represent explicit batch sizes. */
function sanitizeBatchSize(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= MAX_BATCH_SIZE) {
    return Math.floor(raw);
  }
  return DEFAULT_BATCH_SIZE;
}

function sanitizePracticeOrder(raw: unknown): PracticeOrder {
  if (typeof raw === 'string' && VALID_PRACTICE_ORDERS.has(raw as PracticeOrder)) {
    return raw as PracticeOrder;
  }
  return DEFAULT_PRACTICE_ORDER;
}

function cloneFilter(filter: FilterConfig): FilterConfig {
  const shortcuts = sanitizeShortcutOverrides(filter.shortcuts);
  return {
    includeTypes: [...filter.includeTypes],
    excludeTypes: [...filter.excludeTypes],
    examTags: [...(filter.examTags ?? [])],
    topics: [...filter.topics],
    skipMastered: Boolean(filter.skipMastered),
    masteryThreshold: sanitizeMasteryThreshold(filter.masteryThreshold),
    batchSize: sanitizeBatchSize(filter.batchSize),
    practiceOrder: sanitizePracticeOrder(filter.practiceOrder),
    crossDeviceResume: filter.crossDeviceResume !== false,
    autoNextOnCorrect: filter.autoNextOnCorrect !== false,
    shuffleOptions: filter.shuffleOptions !== false,
    cursorGlow: filter.cursorGlow !== false,
    widgetsEnabled: filter.widgetsEnabled === true,
    shelfSortMode: sanitizeShelfSortMode(filter.shelfSortMode),
    shelfOrder: sanitizeShelfIds(filter.shelfOrder),
    shelfPinned: sanitizeShelfIds(filter.shelfPinned),
    ...(Object.keys(shortcuts).length > 0 ? { shortcuts } : {}),
  };
}

function cloneSettings(settings: UserSettingsRecord): UserSettingsRecord {
  return {
    answerFormat: settings.answerFormat,
    theme: settings.theme,
    lastExamId: settings.lastExamId,
    lastMode: settings.lastMode,
    lastQid: settings.lastQid,
    filter: cloneFilter(settings.filter),
    updatedAt: settings.updatedAt,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeFilter(raw: unknown): FilterConfig {
  if (!isPlainObject(raw)) return createDefaultFilter();

  const includeTypes: FilterQuestionType[] = [];
  if (Array.isArray(raw.includeTypes)) {
    for (const item of raw.includeTypes) {
      if (
        typeof item === 'string' &&
        VALID_QUESTION_TYPES.has(item as FilterQuestionType) &&
        !includeTypes.includes(item as FilterQuestionType)
      ) {
        includeTypes.push(item as FilterQuestionType);
      }
    }
  }

  const excludeTypes: FilterQuestionType[] = [];
  if (Array.isArray(raw.excludeTypes)) {
    for (const item of raw.excludeTypes) {
      if (
        typeof item === 'string' &&
        VALID_QUESTION_TYPES.has(item as FilterQuestionType) &&
        !excludeTypes.includes(item as FilterQuestionType) &&
        !includeTypes.includes(item as FilterQuestionType)
      ) {
        excludeTypes.push(item as FilterQuestionType);
      }
    }
  }

  const examTags: string[] = [];
  if (Array.isArray(raw.examTags)) {
    for (const item of raw.examTags) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed && !examTags.includes(trimmed)) {
          examTags.push(trimmed);
        }
      }
    }
  }

  const topics: string[] = [];
  if (Array.isArray(raw.topics)) {
    for (const item of raw.topics) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed && !topics.includes(trimmed)) {
          topics.push(trimmed);
        }
      }
    }
  }

  const shortcuts = sanitizeShortcutOverrides(raw.shortcuts);

  return {
    includeTypes,
    excludeTypes,
    examTags,
    topics,
    skipMastered: Boolean(raw.skipMastered),
    masteryThreshold: sanitizeMasteryThreshold(raw.masteryThreshold),
    batchSize: sanitizeBatchSize(raw.batchSize),
    practiceOrder: sanitizePracticeOrder(raw.practiceOrder),
    crossDeviceResume: raw.crossDeviceResume !== false,
    autoNextOnCorrect: raw.autoNextOnCorrect !== false,
    shuffleOptions: raw.shuffleOptions !== false,
    cursorGlow: raw.cursorGlow !== false,
    widgetsEnabled: raw.widgetsEnabled === true,
    shelfSortMode: sanitizeShelfSortMode(raw.shelfSortMode),
    shelfOrder: sanitizeShelfIds(raw.shelfOrder),
    shelfPinned: sanitizeShelfIds(raw.shelfPinned),
    ...(Object.keys(shortcuts).length > 0 ? { shortcuts } : {}),
  };
}

function sanitizeSettings(raw: unknown): UserSettingsRecord {
  if (!isPlainObject(raw)) return createDefaultSettings();

  const answerFormat: AnswerFormat =
    typeof raw.answerFormat === 'string' &&
    VALID_ANSWER_FORMATS.has(raw.answerFormat as AnswerFormat)
      ? (raw.answerFormat as AnswerFormat)
      : 'detail';

  const theme: UserSettingsRecord['theme'] =
    typeof raw.theme === 'string' && VALID_THEMES.has(raw.theme as UserSettingsRecord['theme'])
      ? (raw.theme as UserSettingsRecord['theme'])
      : 'light';

  const lastExamId =
    typeof raw.lastExamId === 'string' && raw.lastExamId.trim() ? raw.lastExamId.trim() : null;

  const lastMode: StudyMode | null =
    typeof raw.lastMode === 'string' && VALID_STUDY_MODES.has(raw.lastMode as StudyMode)
      ? (raw.lastMode as StudyMode)
      : null;

  const lastQid = typeof raw.lastQid === 'string' && raw.lastQid.trim() ? raw.lastQid.trim() : null;

  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
      ? Math.floor(raw.updatedAt)
      : 0;

  return {
    answerFormat,
    theme,
    lastExamId,
    lastMode,
    lastQid,
    filter: sanitizeFilter(raw.filter),
    updatedAt,
  };
}

function sanitizeQuestionState(raw: unknown): QuestionStateRecord | null {
  if (!isPlainObject(raw)) return null;
  const examId = typeof raw.examId === 'string' ? raw.examId.trim() : '';
  const qid = typeof raw.qid === 'string' ? raw.qid.trim() : '';
  if (!examId || !qid) return null;

  const result: QuestionResult =
    typeof raw.result === 'string' && VALID_RESULTS.has(raw.result as QuestionResult)
      ? (raw.result as QuestionResult)
      : 'other';

  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
      ? Math.floor(raw.updatedAt)
      : 0;

  return {
    examId,
    qid,
    result,
    isMistake: Boolean(raw.isMistake),
    isMastered: Boolean(raw.isMastered),
    updatedAt,
  };
}

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

async function extractErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data: unknown = await response.json();
    if (isPlainObject(data) && typeof data.error === 'string' && data.error.trim()) {
      return data.error;
    }
  } catch {
    // Response may be empty or non-JSON on gateway/network errors.
  }
  return fallback;
}

/**
 * Local-First cloud synchronization & authentication store (Svelte 5 Runes).
 *
 * Design invariants:
 * - Every local edit mutates reactive memory and `localStorage` immediately so clicks
 *   remain zero-latency offline and on e-ink devices.
 * - Cloud writes batch into an 8s debounced `POST /api/sync` via Hono RPC (`hc<AppType>`)
 *   (throttled to reduce D1 row reads; immediate `pagehide`/`visibilitychange` flush is unaffected);
 *   when unauthenticated, the store stays 100% local without errors or network chatter.
 * - Local timestamps are strictly monotonic (`max(now, prev + 1)`) because the worker's
 *   LWW upsert uses strict `excluded.updated_at > existing.updated_at`.
 * - Page lifecycle listens only to `visibilitychange` and `pageshow` (never `unload` /
 *   `beforeunload`) to preserve bfcache eligibility on mobile/Safari.
 */
export class SyncStore {
  user = $state<AuthUser | null>(null);
  authReady = $state(false);
  settings = $state<UserSettingsRecord>(createDefaultSettings());
  questionStates = $state<Record<string, QuestionStateRecord>>({});
  syncStatus = $state<SyncStatus>('idle');
  lastSyncedAt = $state<number | null>(null);
  #syncError = $state<string | null>(null);
  // 云端同步成功不能掩盖本机快照写入失败，两者分别在各自成功后清除。
  storageError = $state<string | null>(null);
  lastError = $derived(this.storageError ?? this.#syncError);
  pendingChangeCount = $state(0);
  pendingRemoteResume = $state<RemoteResumeAnchor | null>(null);

  isAuthenticated = $derived(this.user !== null);
  isAdmin = $derived(
    this.user !== null &&
      this.user.role === 'admin' &&
      this.user.username.toLowerCase() === ADMIN_USERNAME
  );
  // 与 settings / 同步快照完全分开。切换账号或撤权时即使本机有缓存也不能继续使用。
  #localAdminOptions = $state<(AdminOptions & { userId: number }) | null>(null);
  #adminOptions = $derived.by(() => {
    if (!this.isAdmin || !this.user) return null;
    const userId = this.user.id;
    if (this.#localAdminOptions?.userId === userId) return this.#localAdminOptions;
    try {
      const saved = JSON.parse(this.#storage?.getItem(ADMIN_OPTIONS_KEY + userId) ?? 'null');
      return { userId, autoAnswer: saved?.autoAnswer === true, highlight: saved?.highlight === true };
    } catch {
      return { userId, autoAnswer: false, highlight: false };
    }
  });
  get adminAutoAnswer(): boolean { return this.#adminOptions?.autoAnswer === true; }
  get adminHighlight(): boolean { return this.#adminOptions?.highlight === true; }

  setAdminOption(option: keyof AdminOptions, enabled: boolean): void {
    const current = this.#adminOptions;
    if (!current) return;
    const { userId, autoAnswer, highlight } = current;
    const options = { autoAnswer, highlight, [option]: enabled };
    this.#localAdminOptions = { userId, ...options };
    try {
      this.#storage?.setItem(ADMIN_OPTIONS_KEY + userId, JSON.stringify(options));
    } catch { /* 禁用存储时只在本页生效。 */ }
  }

  answerFormat = $derived<AnswerFormat>(this.settings.answerFormat);
  theme = $derived<UserSettingsRecord['theme']>(this.settings.theme);
  masteryThreshold = $derived<MasteryThreshold>(
    sanitizeMasteryThreshold(this.settings.filter.masteryThreshold)
  );
  preferredBatchSize = $derived<number>(sanitizeBatchSize(this.settings.filter.batchSize));
  practiceOrder = $derived<PracticeOrder>(sanitizePracticeOrder(this.settings.filter.practiceOrder));
  crossDeviceResumeEnabled = $derived<boolean>(this.settings.filter.crossDeviceResume !== false);
  autoNextOnCorrect = $derived<boolean>(this.settings.filter.autoNextOnCorrect !== false);
  shuffleOptions = $derived<boolean>(this.settings.filter.shuffleOptions !== false);
  cursorGlowEnabled = $derived<boolean>(this.settings.filter.cursorGlow !== false);
  widgetsEnabled = $derived<boolean>(this.settings.filter.widgetsEnabled === true);
  shortcuts = $derived<ShortcutMap>(resolveShortcutMap(this.settings.filter.shortcuts));

  readonly #api;
  readonly #storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  readonly #doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | null;
  readonly #win: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  readonly #debounceMs: number;
  readonly #foregroundCoalesceMs: number;
  readonly #now: () => number;

  #syncedUserId: number | null = null;
  #lastSyncSince = 0;
  // 本机已发出的最大题目 updatedAt：同毫秒连改多题也要严格递增，
  // 否则分片同步时后一片与前一片同时间戳，其它设备游标推进后会漏拉后一片。
  #lastIssuedQuestionUpdatedAt = 0;
  #dismissedResumeUpdatedAt = 0;
  #settingsDirty = false;
  #pendingChanges = new Map<string, QuestionStateRecord>();

  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #persistTimer: ReturnType<typeof setTimeout> | null = null;
  #persistDirty = false;
  #inFlightSync: Promise<boolean> | null = null;
  #queuedResync = false;
  #lastForegroundSyncAt = 0;
  // 连续同步失败计数与下次允许自动同步时间，用于 D1 宕机时指数退避，避免重试风暴刷额度。
  #consecutiveSyncFailures = 0;
  #nextAutoSyncAllowedAt = 0;
  #listenersAttached = false;
  #resumeListeners = new Set<(anchor: RemoteResumeAnchor) => void>();

  constructor(options: SyncStoreOptions = {}) {
    const baseUrl = options.baseUrl ?? '/';
    const customFetch = options.fetch;
    this.#api = hc<AppType>(baseUrl, {
      init: { credentials: 'same-origin' },
      ...(customFetch ? { fetch: customFetch } : {}),
    });

    this.#storage = options.storage !== undefined ? options.storage : getDefaultStorage();
    this.#doc =
      options.documentTarget !== undefined
        ? options.documentTarget
        : typeof document !== 'undefined'
          ? document
          : null;
    this.#win =
      options.windowTarget !== undefined
        ? options.windowTarget
        : typeof window !== 'undefined'
          ? window
          : null;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#foregroundCoalesceMs = options.foregroundCoalesceMs ?? DEFAULT_FOREGROUND_COALESCE_MS;
    this.#now = options.now ?? (() => Date.now());

    this.#hydrateFromStorage();

    if (options.autoAttachListeners ?? (this.#doc !== null || this.#win !== null)) {
      this.startLifecycleListeners();
    }
  }

  get lastSyncSince(): number {
    return this.#lastSyncSince;
  }

  get hasPendingSync(): boolean {
    return this.#pendingChanges.size > 0 || this.#settingsDirty;
  }

  /**
   * Returns a read-only snapshot of queued unsynced question changes (useful for diagnostics/tests).
   */
  getPendingChanges(): QuestionStateRecord[] {
    return Array.from(this.#pendingChanges.values(), (item) => ({ ...item }));
  }

  getQuestionState(examId: string, qid: string): QuestionStateRecord | undefined {
    return this.questionStates[makeQuestionStateKey(examId, qid)];
  }

  /** 是否有任何作答记录（做过一次即有记录）；未做过 = 无记录。 */
  hasQuestionRecord(examId: string, qid: string): boolean {
    return Boolean(this.getQuestionState(examId, qid));
  }

  isMistake(examId: string, qid: string): boolean {
    return Boolean(this.getQuestionState(examId, qid)?.isMistake);
  }

  isMastered(examId: string, qid: string): boolean {
    return Boolean(this.getQuestionState(examId, qid)?.isMastered);
  }

  getExamMistakeQids(examId: string): string[] {
    const qids: string[] = [];
    for (const record of Object.values(this.questionStates)) {
      if (record.examId === examId && record.isMistake) {
        qids.push(record.qid);
      }
    }
    return qids;
  }

  getExamStats(examId: string): {
    answered: number;
    correct: number;
    mistakes: number;
    mastered: number;
  } {
    let answered = 0;
    let correct = 0;
    let mistakes = 0;
    let mastered = 0;

    for (const record of Object.values(this.questionStates)) {
      if (record.examId !== examId) continue;
      answered += 1;
      if (record.result === 'correct') correct += 1;
      if (record.isMistake) mistakes += 1;
      if (record.isMastered) mastered += 1;
    }

    return { answered, correct, mistakes, mastered };
  }

  /**
   * Optimistically writes a minimal per-question progress record to memory + localStorage
   * and schedules an 8s debounced incremental sync when signed in
   * (throttled to reduce D1 row reads; immediate pagehide/visibilitychange flush is unaffected).
   */
  updateQuestionState(
    examId: string,
    qid: string,
    patch: QuestionStatePatch
  ): QuestionStateRecord {
    const key = makeQuestionStateKey(examId, qid);
    const existing = this.questionStates[key];
    // 还要越过已拉取的增量游标：本机时钟偏慢时，新编辑若 <= 其它设备已推进的
    // since 游标，对方按 updated_at > since 永远拉不到这条（LWW 也应让最新动作胜）。
    const updatedAt = Math.max(
      Math.floor(this.#now()),
      (existing?.updatedAt ?? 0) + 1,
      this.#lastSyncSince + 1,
      this.#lastIssuedQuestionUpdatedAt + 1
    );
    this.#lastIssuedQuestionUpdatedAt = updatedAt;

    const record: QuestionStateRecord = {
      examId,
      qid,
      result: patch.result ?? existing?.result ?? 'other',
      isMistake: patch.isMistake ?? existing?.isMistake ?? false,
      isMastered: patch.isMastered ?? existing?.isMastered ?? false,
      updatedAt,
    };

    this.questionStates[key] = record;
    this.#pendingChanges.set(key, record);
    this.pendingChangeCount = this.#pendingChanges.size;

    this.#persistToStorage();
    this.#scheduleDebouncedSync();
    return record;
  }

  /**
   * Optimistically updates user preferences / filter / resume anchor in memory + localStorage
   * and queues an incremental sync when signed in.
   */
  updateSettings(patch: Partial<Omit<UserSettingsRecord, 'updatedAt'>>): UserSettingsRecord {
    const updatedAt = Math.max(Math.floor(this.#now()), this.settings.updatedAt + 1);

    const next: UserSettingsRecord = {
      answerFormat: patch.answerFormat ?? this.settings.answerFormat,
      theme: patch.theme ?? this.settings.theme,
      lastExamId: patch.lastExamId !== undefined ? patch.lastExamId : this.settings.lastExamId,
      lastMode: patch.lastMode !== undefined ? patch.lastMode : this.settings.lastMode,
      lastQid: patch.lastQid !== undefined ? patch.lastQid : this.settings.lastQid,
      // Preserve existing filter object identity when `patch.filter` is omitted so toggling
      // `answerFormat` or `theme` never invalidates `quizStore.filter` / `eligibleQuestions`.
      filter: patch.filter !== undefined ? sanitizeFilter(patch.filter) : this.settings.filter,
      updatedAt,
    };

    this.settings = next;
    this.#settingsDirty = true;

    if (next.filter.crossDeviceResume === false && this.pendingRemoteResume) {
      this.pendingRemoteResume = null;
    }

    // If the user already navigated manually to the same target advertised by the banner, dismiss it.
    if (
      this.pendingRemoteResume &&
      this.pendingRemoteResume.lastExamId === next.lastExamId &&
      this.pendingRemoteResume.lastQid === next.lastQid
    ) {
      this.#dismissedResumeUpdatedAt = Math.max(
        this.#dismissedResumeUpdatedAt,
        this.pendingRemoteResume.updatedAt
      );
      this.pendingRemoteResume = null;
    }

    this.#persistToStorage();
    this.#scheduleDebouncedSync();
    return next;
  }

  /**
   * Partially merges preference or filter fields inside `user_settings.filter_json`
   * without clobbering sibling fields (e.g. `masteryThreshold`, `batchSize`, `cursorGlow`, `shortcuts`).
   */
  updateFilter(patch: Partial<FilterConfig>): UserSettingsRecord {
    return this.updateSettings({
      filter: {
        ...this.settings.filter,
        ...patch,
      },
    });
  }

  /**
   * Binds a custom key to a shortcut action, saving both to dedicated localStorage and
   * `settings.filter.shortcuts` for automatic cloud sync.
   */
  setShortcut(action: ShortcutAction, rawKey: string): void {
    const norm = normalizeShortcutKey(rawKey);
    if (!norm) return;
    const nextOverrides: Partial<ShortcutMap> = {
      ...sanitizeShortcutOverrides(this.settings.filter.shortcuts),
    };
    if (norm === DEFAULT_SHORTCUTS[action]) {
      delete nextOverrides[action];
    } else {
      nextOverrides[action] = norm;
    }
    saveLocalShortcuts(nextOverrides, this.#storage);
    this.updateFilter({ shortcuts: nextOverrides });
  }

  /**
   * Resolves a key binding conflict by swapping the keys assigned to two actions.
   */
  swapShortcuts(targetAction: ShortcutAction, conflictAction: ShortcutAction, newKey: string): void {
    const norm = normalizeShortcutKey(newKey);
    if (!norm) return;
    const currentMap = this.shortcuts;
    const previousTargetKey = currentMap[targetAction];
    const nextOverrides: Partial<ShortcutMap> = {
      ...sanitizeShortcutOverrides(this.settings.filter.shortcuts),
    };

    if (norm === DEFAULT_SHORTCUTS[targetAction]) {
      delete nextOverrides[targetAction];
    } else {
      nextOverrides[targetAction] = norm;
    }

    if (previousTargetKey === DEFAULT_SHORTCUTS[conflictAction]) {
      delete nextOverrides[conflictAction];
    } else {
      nextOverrides[conflictAction] = previousTargetKey;
    }

    saveLocalShortcuts(nextOverrides, this.#storage);
    this.updateFilter({ shortcuts: nextOverrides });
  }

  resetShortcuts(): void {
    saveLocalShortcuts({}, this.#storage);
    this.updateFilter({ shortcuts: {} });
  }

  /**
   * Records the current study position as the cross-device resume anchor.
   * Skips no-op updates so revisiting the same question does not churn `updatedAt`.
   */
  recordResumeAnchor(
    examId: string | null,
    mode: StudyMode | null,
    qid: string | null
  ): void {
    if (
      this.settings.lastExamId === examId &&
      this.settings.lastMode === mode &&
      this.settings.lastQid === qid
    ) {
      return;
    }
    this.updateSettings({
      lastExamId: examId,
      lastMode: mode,
      lastQid: qid,
    });
  }

  /**
   * Subscribe to explicit user acceptance of `pendingRemoteResume` (e.g., from the top banner).
   */
  onApplyRemoteResume(listener: (anchor: RemoteResumeAnchor) => void): () => void {
    this.#resumeListeners.add(listener);
    return () => {
      this.#resumeListeners.delete(listener);
    };
  }

  /**
   * Applies the pending remote resume anchor onto local settings and notifies subscribers
   * to navigate. Does not trigger a redundant push since the server already has this anchor.
   */
  applyRemoteResume(): RemoteResumeAnchor | null {
    const anchor = this.pendingRemoteResume;
    if (!anchor) return null;

    this.settings = {
      ...cloneSettings(this.settings),
      lastExamId: anchor.lastExamId,
      lastMode: anchor.lastMode,
      lastQid: anchor.lastQid,
      updatedAt: Math.max(this.settings.updatedAt, anchor.updatedAt),
    };
    this.#dismissedResumeUpdatedAt = Math.max(this.#dismissedResumeUpdatedAt, anchor.updatedAt);
    this.pendingRemoteResume = null;
    this.#persistToStorage();

    for (const listener of this.#resumeListeners) {
      listener(anchor);
    }

    return anchor;
  }

  /**
   * Dismisses the current remote resume banner without navigating.
   * Remembers the remote timestamp so subsequent foreground polls do not re-prompt for it.
   */
  dismissRemoteResume(): void {
    if (!this.pendingRemoteResume) return;
    this.#dismissedResumeUpdatedAt = Math.max(
      this.#dismissedResumeUpdatedAt,
      this.pendingRemoteResume.updatedAt
    );
    this.pendingRemoteResume = null;
    this.#persistToStorage();
  }

  async checkSession(): Promise<AuthUser | null> {
    try {
      const res = await this.#api.api.auth.me.$get();
      if (!res.ok) {
        const status = res.status as number;
        // 仅在明确未认证/无权限（401/403）时清除登录态；
        // D1 宕机导致的 503/5xx 或其它临时错误保留现有 user（降级到本地模式继续刷题），避免把已登录用户踢出。
        if (status === 401 || status === 403) {
          this.user = null;
        }
        this.authReady = true;
        return this.user;
      }
      const data = await res.json();
      const authUser = data.user ?? null;
      this.user = authUser;
      this.authReady = true;

      if (authUser) {
        this.#prepareForAuthenticatedUser(authUser.id);
        void this.syncNow('init');
      }
      return authUser;
    } catch {
      this.authReady = true;
      return this.user;
    }
  }

  async login(username: string, password: string): Promise<AuthActionResult> {
    try {
      const res = await this.#api.api.auth.login.$post({
        json: { username, password },
      });
      if (!res.ok) {
        const error = await extractErrorMessage(res, '登录失败，请检查用户名和密码');
        return { ok: false, error };
      }
      const data = await res.json();
      this.user = data.user;
      this.authReady = true;
      this.#prepareForAuthenticatedUser(data.user.id);
      reportAuthLink();
      await this.syncNow('login');
      return { ok: true, user: data.user };
    } catch {
      return { ok: false, error: '网络连接失败，请稍后重试' };
    }
  }

  async register(
    username: string,
    password: string,
    displayName?: string
  ): Promise<AuthActionResult> {
    try {
      const res = await this.#api.api.auth.register.$post({
        json: {
          username,
          password,
          ...(displayName !== undefined ? { displayName } : {}),
        },
      });
      if (!res.ok) {
        const error = await extractErrorMessage(res, '注册失败，请重试');
        return { ok: false, error };
      }
      const data = await res.json();
      this.user = data.user;
      this.authReady = true;
      this.#prepareForAuthenticatedUser(data.user.id);
      reportAuthLink();
      await this.syncNow('register');
      return { ok: true, user: data.user };
    } catch {
      return { ok: false, error: '网络连接失败，请稍后重试' };
    }
  }

  #applyDisplayName(status: DisplayNameStatus): boolean {
    if (this.user?.id !== status.userId) return false;
    // 只在账号昵称变动时更新 PK 保存名，平时打开设置保留用户自选的 PK 昵称。
    if (this.user.displayName !== status.displayName) {
      this.user.displayName = status.displayName;
      savePkName(status.displayName, this.#storage);
    }
    return true;
  }

  async getDisplayNameStatus(signal: AbortSignal): Promise<DisplayNameStatus | null> {
    try {
      const res = await this.#api.api.auth['display-name'].$get({}, { init: { signal } });
      if (!res.ok) return null;
      const status = await res.json();
      return !signal.aborted && this.#applyDisplayName(status) ? status : null;
    } catch {
      return null;
    }
  }

  async renameDisplayName(displayName: string): Promise<RenameResult> {
    if (!this.user) return { ok: false, error: '请先登录' };
    try {
      const res = await this.#api.api.auth['display-name'].$post({ json: { displayName } });
      if (!res.ok && res.status !== 429) {
        return { ok: false, error: await extractErrorMessage(res, '改名失败，请重试') };
      }
      const status = await res.json();
      if (!this.#applyDisplayName(status)) return { ok: false, error: '账号已切换，请刷新' };
      if ('error' in status && typeof status.error === 'string') {
        return { ok: false, error: status.error, status };
      }
      return { ok: true, status };
    } catch {
      return { ok: false, error: '网络连接失败，请稍后重试' };
    }
  }

  /** 使用管理员发放的一次性重置码设置新密码；成功后服务端会直接登录当前设备。 */
  async resetPassword(
    username: string,
    code: string,
    newPassword: string
  ): Promise<AuthActionResult> {
    try {
      const res = await this.#api.api.auth['reset-password'].$post({
        json: { username, code, newPassword },
      });
      if (!res.ok) {
        const error = await extractErrorMessage(res, '重置密码失败，请稍后重试');
        return { ok: false, error };
      }
      const data = await res.json();
      this.user = data.user;
      this.authReady = true;
      this.#prepareForAuthenticatedUser(data.user.id);
      reportAuthLink();
      await this.syncNow('login');
      return { ok: true, user: data.user };
    } catch {
      return { ok: false, error: '网络连接失败，请稍后重试' };
    }
  }

  async logout(): Promise<void> {
    this.#clearDebounceTimer();
    this.#flushPendingPersist();
    if (this.user && this.hasPendingSync) {
      await this.syncNow('manual');
    }
    try {
      await this.#api.api.auth.logout.$post();
    } catch {
      // Clear local auth session even if offline.
    }
    this.user = null;
    this.pendingRemoteResume = null;
    this.syncStatus = 'idle';
    this.#syncError = null;
  }

  /**
   * Executes an incremental push + pull against `POST /api/sync`.
   * Safe to call when signed out (no-ops cleanly and returns `false`).
   */
  async syncNow(trigger: SyncTrigger = 'manual'): Promise<boolean> {
    if (!this.user) {
      return false;
    }

    // 为避免 D1 宕机时重试风暴刷额度，自动触发（debounce/visibility/pageshow/init）在退避期内直接返回 false 不发请求；
    // manual / login / register / pagehide 不受退避限制（pagehide 是页面退出前最后一次 flush 机会）。
    if (AUTO_SYNC_TRIGGERS.has(trigger) && this.#now() < this.#nextAutoSyncAllowedAt) {
      return false;
    }

    this.#clearDebounceTimer();

    if (this.#inFlightSync) {
      this.#queuedResync = true;
      return this.#inFlightSync;
    }

    const useKeepalive = trigger === 'pagehide';
    const promise = this.#performSync(useKeepalive);
    this.#inFlightSync = promise;

    try {
      return await promise;
    } finally {
      this.#inFlightSync = null;
      if (this.#queuedResync && this.user) {
        this.#queuedResync = false;
        void this.syncNow('debounce');
      }
    }
  }

  startLifecycleListeners(): () => void {
    if (!this.#listenersAttached) {
      this.#doc?.addEventListener('visibilitychange', this.#handleVisibilityChange);
      this.#win?.addEventListener('pageshow', this.#handlePageShow);
      this.#win?.addEventListener('pagehide', this.#handlePageHide);
      this.#listenersAttached = true;
    }
    return () => this.stopLifecycleListeners();
  }

  stopLifecycleListeners(): void {
    if (!this.#listenersAttached) return;
    this.#doc?.removeEventListener('visibilitychange', this.#handleVisibilityChange);
    this.#win?.removeEventListener('pageshow', this.#handlePageShow);
    this.#win?.removeEventListener('pagehide', this.#handlePageHide);
    this.#listenersAttached = false;
  }

  destroy(): void {
    this.#clearDebounceTimer();
    this.#flushPendingPersist();
    this.stopLifecycleListeners();
    this.#resumeListeners.clear();
  }

  #handleVisibilityChange = (): void => {
    if (!this.#doc) return;
    if (this.#doc.visibilityState === 'visible') {
      this.#triggerForegroundPull('visibility');
    } else if (this.#doc.visibilityState === 'hidden') {
      this.#flushPendingPersist();
      if (this.user && this.hasPendingSync) {
        // Flush dirty local edits on tab hide using keepalive so mobile/backgrounded tabs
        // deliver changes without registering bfcache-breaking `unload` listeners.
        void this.syncNow('pagehide');
      }
    }
  };

  #handlePageShow = (): void => {
    this.#triggerForegroundPull('pageshow');
  };

  #handlePageHide = (): void => {
    this.#flushPendingPersist();
  };

  #triggerForegroundPull(trigger: 'visibility' | 'pageshow'): void {
    if (!this.user) return;
    const now = this.#now();
    if (!this.hasPendingSync && now - this.#lastForegroundSyncAt < this.#foregroundCoalesceMs) {
      return;
    }
    this.#lastForegroundSyncAt = now;
    void this.syncNow(trigger);
  }

  #scheduleDebouncedSync(): void {
    if (!this.user) return;
    this.#clearDebounceTimer();
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      void this.syncNow('debounce');
    }, this.#debounceMs);
  }

  #clearDebounceTimer(): void {
    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    }
  }

  #prepareForAuthenticatedUser(userId: number): void {
    if (this.#syncedUserId !== null && this.#syncedUserId !== userId) {
      // Switching to a different account on the same device: isolate previous account's cache
      // so neither question states nor pending changes bleed across accounts.
      this.questionStates = {};
      this.settings = createDefaultSettings();
      this.#pendingChanges.clear();
      this.pendingChangeCount = 0;
      this.#settingsDirty = false;
      this.#lastSyncSince = 0;
      this.#dismissedResumeUpdatedAt = 0;
      this.pendingRemoteResume = null;
    } else if (this.#syncedUserId === null) {
      // First sign-in from anonymous local usage: pull full history (`since = 0`) and merge LWW
      // while preserving any local offline edits queued before sign-in.
      this.#lastSyncSince = 0;
    }

    this.#syncedUserId = userId;
    this.#persistToStorage();
  }

  #recordSyncFailure(): void {
    this.#consecutiveSyncFailures += 1;
    // 指数退避 30s → 60s → 120s → 240s → 上限 300s，避免 D1 宕机时重试风暴刷额度。
    const backoffMs = Math.min(
      SYNC_BACKOFF_BASE_MS * 2 ** Math.min(this.#consecutiveSyncFailures - 1, 10),
      SYNC_BACKOFF_MAX_MS
    );
    this.#nextAutoSyncAllowedAt = this.#now() + backoffMs;
  }

  #resetSyncBackoff(): void {
    this.#consecutiveSyncFailures = 0;
    this.#nextAutoSyncAllowedAt = 0;
  }

  async #performSync(useKeepalive: boolean): Promise<boolean> {
    const capped = this.#pendingChanges.size > MAX_CHANGES_PER_SYNC;
    const sentChanges: Array<[string, QuestionStateRecord]> = Array.from(
      this.#pendingChanges.entries(),
      ([key, record]): [string, QuestionStateRecord] => [key, { ...record }]
    ).slice(0, MAX_CHANGES_PER_SYNC);
    const sentSettingsSnapshot = this.#settingsDirty ? cloneSettings(this.settings) : null;

    const payload: IncrementalSyncRequest = {
      since: this.#lastSyncSince,
      changes: sentChanges.map(([, record]) => record),
      ...(sentSettingsSnapshot !== null ? { settings: sentSettingsSnapshot } : {}),
    };

    const requestInit: RequestInit = { credentials: 'same-origin' };
    if (useKeepalive) {
      try {
        const approxBytes = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
        if (approxBytes <= KEEPALIVE_MAX_BYTES) {
          requestInit.keepalive = true;
        }
      } catch {
        // Proceed with normal fetch if size estimation fails.
      }
    }

    this.syncStatus = 'syncing';
    this.#syncError = null;

    try {
      const res = await this.#api.api.sync.$post({ json: payload }, { init: requestInit });

      // `401` is returned by the `requireAuth` middleware and therefore omitted from
      // Hono's handler-level status union on `sync.$post`.
      if ((res.status as number) === 401) {
        // Session expired: fall back smoothly to local-only mode without discarding pending work.
        this.user = null;
        this.syncStatus = 'idle';
        this.#syncError = '登录已过期';
        return false;
      }

      if (!res.ok) {
        this.#recordSyncFailure();
        this.syncStatus = 'error';
        this.#syncError = await extractErrorMessage(res, '同步失败');
        return false;
      }

      const data = (await res.json()) as IncrementalSyncResponse;
      this.#resetSyncBackoff();

      // Clear only the exact queued records that were not superseded during the flight.
      for (const [key, sentRecord] of sentChanges) {
        const currentPending = this.#pendingChanges.get(key);
        if (currentPending && currentPending.updatedAt <= sentRecord.updatedAt) {
          this.#pendingChanges.delete(key);
        }
      }
      this.pendingChangeCount = this.#pendingChanges.size;

      if (
        sentSettingsSnapshot !== null &&
        this.settings.updatedAt <= sentSettingsSnapshot.updatedAt
      ) {
        this.#settingsDirty = false;
      }

      this.#mergeRemoteChanges(data.changes);
      if (data.settings) {
        this.#mergeRemoteSettings(data.settings);
      }

      this.lastSyncedAt =
        typeof data.serverTime === 'number' && Number.isFinite(data.serverTime)
          ? data.serverTime
          : this.#now();
      this.syncStatus = 'synced';
      this.#persistToStorage();

      // 分片截断时剩余变更立即续推（不等 8s 防抖），syncNow 的 finally 会接力下一轮。
      if (capped && this.#pendingChanges.size > 0 && this.user) {
        this.#queuedResync = true;
      } else if (this.hasPendingSync && this.user) {
        // If new local edits landed while the previous request was in flight, schedule another push.
        this.#scheduleDebouncedSync();
      }

      return true;
    } catch {
      this.#recordSyncFailure();
      this.syncStatus = 'error';
      this.#syncError = '网络异常，稍后重试';
      return false;
    }
  }

  #mergeRemoteChanges(remoteChanges: QuestionStateRecord[]): void {
    let maxUpdatedAt = this.#lastSyncSince;

    for (const rawChange of remoteChanges) {
      const remote = sanitizeQuestionState(rawChange);
      if (!remote) continue;

      if (remote.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = remote.updatedAt;
      }

      const key = makeQuestionStateKey(remote.examId, remote.qid);
      const local = this.questionStates[key];
      if (!local || remote.updatedAt > local.updatedAt) {
        this.questionStates[key] = remote;
      }
    }

    // Track cursor by highest observed `updatedAt` rather than `serverTime` so clock skew
    // on another device does not cause rows with slightly earlier client timestamps to be skipped.
    this.#lastSyncSince = maxUpdatedAt;
  }

  #mergeRemoteSettings(rawRemote: UserSettingsRecord): void {
    const remote = sanitizeSettings(rawRemote);
    const local = this.settings;

    if (remote.updatedAt <= local.updatedAt) {
      return;
    }

    const hasRemoteNavTarget = remote.lastExamId !== null || remote.lastQid !== null;
    const anchorChanged =
      remote.lastQid !== local.lastQid || remote.lastExamId !== local.lastExamId;

    if (hasRemoteNavTarget && anchorChanged) {
      // Adopt non-navigational preferences immediately, but hold the remote exam/qid anchor
      // in `pendingRemoteResume` so the UI offers a non-intrusive banner instead of force-jumping.
      this.settings = {
        answerFormat: remote.answerFormat,
        theme: remote.theme,
        lastExamId: local.lastExamId,
        lastMode: local.lastMode,
        lastQid: local.lastQid,
        filter: cloneFilter(remote.filter),
        updatedAt: remote.updatedAt,
      };

      if (remote.filter.crossDeviceResume !== false && remote.updatedAt > this.#dismissedResumeUpdatedAt) {
        this.pendingRemoteResume = {
          lastExamId: remote.lastExamId,
          lastMode: remote.lastMode,
          lastQid: remote.lastQid,
          updatedAt: remote.updatedAt,
        };
      }
      saveLocalShortcuts(this.settings.filter.shortcuts ?? {}, this.#storage);
      return;
    }

    this.settings = cloneSettings(remote);
    saveLocalShortcuts(this.settings.filter.shortcuts ?? {}, this.#storage);
  }

  #hydrateFromStorage(): void {
    if (!this.#storage) return;
    try {
      const raw = this.#storage.getItem(STORAGE_KEY);
      if (!raw) {
        const localShortcuts = loadLocalShortcuts(this.#storage);
        if (Object.keys(localShortcuts).length > 0) {
          this.settings = {
            ...this.settings,
            filter: {
              ...this.settings.filter,
              shortcuts: localShortcuts,
            },
          };
        }
        return;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed) || parsed.version !== STORAGE_VERSION) return;

      this.#syncedUserId =
        typeof parsed.syncedUserId === 'number' && Number.isFinite(parsed.syncedUserId)
          ? parsed.syncedUserId
          : null;
      this.#lastSyncSince =
        typeof parsed.lastSyncSince === 'number' &&
        Number.isFinite(parsed.lastSyncSince) &&
        parsed.lastSyncSince >= 0
          ? Math.floor(parsed.lastSyncSince)
          : 0;
      this.#dismissedResumeUpdatedAt =
        typeof parsed.dismissedResumeUpdatedAt === 'number' &&
        Number.isFinite(parsed.dismissedResumeUpdatedAt) &&
        parsed.dismissedResumeUpdatedAt >= 0
          ? Math.floor(parsed.dismissedResumeUpdatedAt)
          : 0;
      this.#settingsDirty = Boolean(parsed.settingsDirty);
      this.settings = sanitizeSettings(parsed.settings);

      // Hydrate standalone shortcuts localStorage if present and filter.shortcuts was not yet populated.
      const localShortcuts = loadLocalShortcuts(this.#storage);
      if (
        Object.keys(localShortcuts).length > 0 &&
        (!this.settings.filter.shortcuts || Object.keys(this.settings.filter.shortcuts).length === 0)
      ) {
        this.settings = {
          ...this.settings,
          filter: {
            ...this.settings.filter,
            shortcuts: localShortcuts,
          },
        };
      }

      const loadedStates: Record<string, QuestionStateRecord> = {};
      if (isPlainObject(parsed.questionStates)) {
        for (const value of Object.values(parsed.questionStates)) {
          const item = sanitizeQuestionState(value);
          if (item) {
            loadedStates[makeQuestionStateKey(item.examId, item.qid)] = item;
          }
        }
      }
      this.questionStates = loadedStates;
      this.#lastIssuedQuestionUpdatedAt = Math.max(
        this.#lastSyncSince,
        ...Object.values(loadedStates).map((s) => s.updatedAt)
      );

      this.#pendingChanges.clear();
      if (isPlainObject(parsed.pendingChanges)) {
        for (const value of Object.values(parsed.pendingChanges)) {
          const item = sanitizeQuestionState(value);
          if (item) {
            this.#pendingChanges.set(makeQuestionStateKey(item.examId, item.qid), item);
          }
        }
      }
      this.pendingChangeCount = this.#pendingChanges.size;
    } catch {
      // Ignore malformed localStorage snapshots and start with clean defaults.
    }
  }

  #persistToStorage(): void {
    this.#persistDirty = true;
    // In browser sessions, yield past the current input paint frame and coalesce rapid updates
    // (e.g. grading + resume anchor) into a single localStorage write; flush synchronously on hide/pagehide.
    if (this.#win === null) {
      this.#persistToStorageNow();
      return;
    }
    if (this.#persistTimer !== null) return;
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null;
      this.#flushPendingPersist();
    }, 0);
  }

  #flushPendingPersist(): void {
    if (this.#persistTimer !== null) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = null;
    }
    if (!this.#persistDirty) return;
    this.#persistToStorageNow();
  }

  #persistToStorageNow(): void {
    try {
      if (!this.#storage) throw new Error('Storage unavailable');
      const pendingChangesObj: Record<string, QuestionStateRecord> = {};
      for (const [key, value] of this.#pendingChanges.entries()) {
        pendingChangesObj[key] = value;
      }

      const snapshot: PersistedSyncSnapshot = {
        version: STORAGE_VERSION,
        syncedUserId: this.#syncedUserId,
        lastSyncSince: this.#lastSyncSince,
        dismissedResumeUpdatedAt: this.#dismissedResumeUpdatedAt,
        settingsDirty: this.#settingsDirty,
        settings: cloneSettings(this.settings),
        questionStates: this.questionStates,
        pendingChanges: pendingChangesObj,
      };
      this.#storage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
      this.#persistDirty = false;
      this.storageError = null;
    } catch {
      this.storageError = '学习记录未保存到本机，未同步的更改在刷新后会丢失。';
    }
  }
}

export function createSyncStore(options?: SyncStoreOptions): SyncStore {
  return new SyncStore(options);
}

export const syncStore = createSyncStore();
