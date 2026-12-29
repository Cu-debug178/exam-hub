import type {
  AnswerFormat,
  CheckpointFilter,
  DisplayNameStatus,
  FilterConfig,
  FilterQuestionType,
  IncrementalSyncRequest,
  MasteryThreshold,
  PracticeOrder,
  QuestionResult,
  QuestionStateRecord,
  QuizCheckpoint,
  ShortcutAction,
  ShortcutMap,
  StudyMode,
  UserSettingsRecord,
} from '../../shared/types';
import { MODES as VALID_STUDY_MODES, validSyncPage, validateChangeRecord } from '../../shared/sync-validation';
import {
  ACTIVE_USER_KEY, IndexedSyncStorage, InjectedSyncStorage, LEGACY_SYNC_KEY, PREVIEW_PREFIX,
  afterAck, applyPatch, mergePatches, preferencePatch, sameQuestion, type SettingsPatch,
  type LocalMeta, type LocalQuestion, type LocalSnapshot, type LocalWrite, type StorageOperation,
} from '../lib/sync-storage';
import {
  DEFAULT_SHORTCUTS,
  loadLocalShortcuts,
  normalizeShortcutKey,
  resolveShortcutMap,
  sanitizeShortcutOverrides,
  saveLocalShortcuts,
} from '../lib/shortcuts';
import { reportAuthLink } from '../lib/telemetry';
import { createRpcClient, deviceLabel, deviceToken, isAppShell, type RpcOptions } from '../lib/platform-adapter';
import { savePkName } from '../lib/pk';
import { sanitizeShelfIds, sanitizeShelfSortMode } from '../lib/shelf-order';
import { SIGNED_OUT_KEY } from '../lib/local-study-owner';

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

export interface SyncStoreOptions extends RpcOptions {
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

const SAVE_ERROR = '学习记录未保存到本机，未同步的更改在刷新后会丢失。';
// 为降低 D1 行读取而降频至 8s；pagehide/visibilitychange 即时 flush 不受影响。
const DEFAULT_DEBOUNCE_MS = 8000;
// 连续答题时，独立的续做位置变更每分钟最多随自动同步发送一次。本地每次仍立即保存。
const ANCHOR_INTERVAL_MS = 60_000;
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
const VALID_PRACTICE_ORDERS = new Set<PracticeOrder>(['by-type', 'by-type-topic', 'random']);
const VALID_RESULTS = new Set<QuestionResult>(['correct', 'other']);
const VALID_MASTERY_THRESHOLDS = new Set<MasteryThreshold>([0, 1, 2, 3]);
export const DEFAULT_MASTERY_THRESHOLD: MasteryThreshold = 2;
export const DEFAULT_BATCH_SIZE = 10;
export const MAX_BATCH_SIZE = 9999;
export const DEFAULT_PRACTICE_ORDER: PracticeOrder = 'by-type';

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
    instantGrade: true,
    swipeConfirm: true,
    volumeKeys: true,
    volumeKeysReversed: false,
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
    instantGrade: filter.instantGrade !== false,
    swipeConfirm: filter.swipeConfirm !== false,
    volumeKeys: filter.volumeKeys !== false,
    volumeKeysReversed: filter.volumeKeysReversed === true,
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

function changedFilter(before: FilterConfig, after: FilterConfig): Partial<FilterConfig> {
  const previous = cloneFilter(before);
  const values = cloneFilter(after);
  const patch: Partial<FilterConfig> = Object.fromEntries(Object.entries(values).filter(([key, value]) =>
    key !== 'shortcuts' && JSON.stringify(previous[key as keyof FilterConfig]) !== JSON.stringify(value)));
  for (const action of Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]) {
    if (previous.shortcuts?.[action] !== values.shortcuts?.[action]) {
      (patch.shortcuts ??= {})[action] = values.shortcuts?.[action] ?? '';
    }
  }
  return patch;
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
    instantGrade: raw.instantGrade !== false,
    swipeConfirm: raw.swipeConfirm !== false,
    volumeKeys: raw.volumeKeys !== false,
    volumeKeysReversed: raw.volumeKeysReversed === true,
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
 * - Edits update memory immediately. IndexedDB stores only the affected question rows.
 * - Cloud writes batch into an 8s debounced `POST /api/sync` via Hono RPC (`hc<AppType>`)
 *   (throttled to reduce D1 row reads; immediate `pagehide`/`visibilitychange` flush is unaffected);
 *   when unauthenticated, the store stays 100% local without errors or network chatter.
 * - Local timestamps are strictly monotonic (`max(now, prev + 1)`) because the worker's
 *   LWW upsert uses strict `excluded.updated_at > existing.updated_at`.
 * - Page lifecycle uses `visibilitychange`, `pagehide` and `pageshow` (never `unload` /
 *   `beforeunload`) to preserve bfcache eligibility on mobile/Safari.
 */
export class SyncStore {
  user = $state<AuthUser | null>(null);
  authReady = $state(false);
  localOwnerChanging = $state(false);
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
  resetNotice = $state<string | null>(null);

  isAuthenticated = $derived(this.user !== null);
  isAdmin = $derived(
    !isAppShell() && this.user !== null &&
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
  // 节点筛选只在本机覆盖云端设置，恢复本身不产生同步写入；用户真实改动时才落账。
  #checkpointFilter = $state<CheckpointFilter | null>(null);
  #checkpointAnchor: { lastExamId: string | null; lastMode: StudyMode | null; lastQid: string | null } | null = null;
  effectiveFilter = $derived<FilterConfig>(
    this.#checkpointFilter ? { ...this.settings.filter, ...this.#checkpointFilter } : this.settings.filter
  );
  masteryThreshold = $derived<MasteryThreshold>(
    sanitizeMasteryThreshold(this.effectiveFilter.masteryThreshold)
  );
  preferredBatchSize = $derived<number>(sanitizeBatchSize(this.effectiveFilter.batchSize));
  practiceOrder = $derived<PracticeOrder>(sanitizePracticeOrder(this.effectiveFilter.practiceOrder));
  crossDeviceResumeEnabled = $derived<boolean>(this.settings.filter.crossDeviceResume !== false);
  autoNextOnCorrect = $derived<boolean>(this.effectiveFilter.autoNextOnCorrect !== false);
  instantGrade = $derived<boolean>(this.settings.filter.instantGrade !== false);
  swipeConfirm = $derived<boolean>(this.settings.filter.swipeConfirm !== false);
  volumeKeys = $derived<boolean>(this.settings.filter.volumeKeys !== false);
  volumeKeysReversed = $derived<boolean>(this.settings.filter.volumeKeysReversed === true);
  shuffleOptions = $derived<boolean>(this.effectiveFilter.shuffleOptions !== false);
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

  readonly ready: Promise<void>;
  readonly #repository: IndexedSyncStorage | InjectedSyncStorage | null;
  #owner = $state(0); // 0 仅用于匿名仓，账号 ID 均为正整数。
  #ownerListeners = new Set<(ownerId: number) => void>();
  #authRevision = 0;
  #activation = Promise.resolve();
  #destroyed = false;
  #signedOut = false;
  #epoch = 0;
  #version = 0;
  #generation = 0;
  #resetAt = 0;
  #lastIssuedQuestionUpdatedAt = 0;
  #dismissedResumeUpdatedAt = 0;
  #settingsBase: number | undefined = 0;
  #pendingSettings: SettingsPatch | null = null;
  #editedSettings: SettingsPatch | null = null;
  #pendingChanges = new Map<string, QuestionStateRecord>();
  #unsaved = new Map<number, LocalSnapshot>();
  #writes: StorageOperation[] = [];
  #legacySource: string | null = null;
  #saving: Promise<void> | null = null;
  #dirtyKeys = new Set<string>();
  #dirtySettings = false;
  #editCount = 0;
  #syncTimer: ReturnType<typeof setTimeout> | null = null;
  #inFlightSync: Promise<boolean> | null = null;
  #queuedResync = false;
  #lastForegroundSyncAt = 0;
  #nextAnchorAt = 0;
  // 连续同步失败计数与下次允许自动同步时间，用于 D1 宕机时指数退避，避免重试风暴刷额度。
  #consecutiveSyncFailures = 0;
  #nextAutoSyncAllowedAt = 0;
  #listenersAttached = false;
  #resumeListeners = new Set<(anchor: RemoteResumeAnchor) => void>();

  constructor(options: SyncStoreOptions = {}) {
    this.#api = createRpcClient(options);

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

    this.#repository = options.storage !== undefined
      ? (options.storage ? new InjectedSyncStorage(options.storage) : null)
      : typeof window !== 'undefined' ? new IndexedSyncStorage() : null;
    this.ready = this.#initialize();

    if (options.autoAttachListeners ?? (this.#doc !== null || this.#win !== null)) {
      this.startLifecycleListeners();
    }
  }

  /** 本机学习记录的归属。离线启动时可有本机账号而没有云端会话。 */
  get localOwnerId(): number { return this.#owner; }

  /** 同步通知旧仓保存待落盘草稿。 */
  onLocalOwnerChange(listener: (ownerId: number) => void): () => void {
    this.#ownerListeners.add(listener);
    return () => this.#ownerListeners.delete(listener);
  }

  #setLocalOwner(ownerId: number): void {
    if (this.#owner === ownerId) return;
    for (const listener of this.#ownerListeners) listener(ownerId);
    this.#owner = ownerId;
  }

  #rememberSignedOut(signedOut: boolean): void {
    this.#signedOut = signedOut;
    try {
      if (signedOut) this.#storage?.setItem(SIGNED_OUT_KEY, '1');
      else this.#storage?.removeItem(SIGNED_OUT_KEY);
    } catch { /* 运行中的退出仍生效。 */ }
  }

  get lastSyncSince(): number {
    return this.#version;
  }

  get hasPendingSync(): boolean {
    return this.#pendingChanges.size > 0 || this.#pendingSettings !== null;
  }

  /**
   * Returns a read-only snapshot of queued unsynced question changes (useful for diagnostics/tests).
   */
  getPendingChanges(): QuestionStateRecord[] {
    return Array.from(this.#pendingChanges.values(), (item) => ({ ...item }));
  }

  // 节点只改变正在看的这一组。未作答的题也要能遮住切点之后的记录，不能以
  // result='other' 写回 D1 冒充已答。真正作答或改标记时才沿用该题的节点状态落账。
  #checkpointStates = $state<Record<string, QuestionStateRecord | null>>({});

  showCheckpointStates(snapshot: QuizCheckpoint, ids: string[]): void {
    const { bankId: examId, savedAt: updatedAt, states } = snapshot;
    this.#checkpointFilter = { ...snapshot.filter };
    this.#checkpointStates = Object.fromEntries(ids.map((qid) => [
      makeQuestionStateKey(examId, qid),
      states[qid] ? { ...states[qid], examId, qid, updatedAt } : null,
    ]));
  }

  clearCheckpointStates(): void {
    this.#checkpointStates = {};
    this.#checkpointFilter = null;
    this.#checkpointAnchor = null;
  }

  getQuestionState(examId: string, qid: string): QuestionStateRecord | undefined {
    const key = makeQuestionStateKey(examId, qid);
    const restored = this.#checkpointStates[key];
    return restored === undefined ? this.questionStates[key] : restored ?? undefined;
  }

  isMistake(examId: string, qid: string): boolean {
    return Boolean(this.getQuestionState(examId, qid)?.isMistake);
  }

  isMastered(examId: string, qid: string): boolean {
    return Boolean(this.getQuestionState(examId, qid)?.isMastered);
  }

  hasQuestionRecord(examId: string, qid: string): boolean {
    return Boolean(this.getQuestionState(examId, qid));
  }

  #visibleStates = $derived.by(() => {
    if (Object.keys(this.#checkpointStates).length === 0) return this.questionStates;
    const visible = { ...this.questionStates };
    for (const [key, state] of Object.entries(this.#checkpointStates)) {
      if (state) visible[key] = state;
      else delete visible[key];
    }
    return visible;
  });

  getExamMistakeQids(examId: string): string[] {
    const qids: string[] = [];
    for (const record of Object.values(this.#visibleStates)) {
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

    for (const record of Object.values(this.#visibleStates)) {
      if (record.examId !== examId) continue;
      answered += 1;
      if (record.result === 'correct') correct += 1;
      if (record.isMistake) mistakes += 1;
      if (record.isMastered) mastered += 1;
    }

    return { answered, correct, mistakes, mastered };
  }

  /**
   * Optimistically writes a minimal per-question progress record to memory + local storage
   * and schedules an 8s debounced incremental sync when signed in
   * (throttled to reduce D1 row reads; immediate pagehide/visibilitychange flush is unaffected).
   */
  updateQuestionState(
    examId: string,
    qid: string,
    patch: QuestionStatePatch
  ): QuestionStateRecord {
    return this.updateQuestionStates([{ examId, qid, patch }])[0];
  }

  /** 批量判分仍逐题递增 updatedAt，只在批末持久化并调度云同步。 */
  updateQuestionStates(
    changes: { examId: string; qid: string; patch: QuestionStatePatch }[]
  ): QuestionStateRecord[] {
    if (!changes.length) return [];
    const records = changes.map(({ examId, qid, patch }) => this.#stageQuestionState(examId, qid, patch));
    this.pendingChangeCount = this.#pendingChanges.size;
    this.#persistToStorage(records);
    this.#scheduleSync();
    return records;
  }

  #stageQuestionState(examId: string, qid: string, patch: QuestionStatePatch): QuestionStateRecord {
    const key = makeQuestionStateKey(examId, qid);
    // 只继承节点里可见的字段（包括未答）。写入时间仍须超过真实记录，才能通过 LWW。
    const existing = this.getQuestionState(examId, qid);
    const updatedAt = Math.max(
      Math.floor(this.#now()),
      (this.questionStates[key]?.updatedAt ?? 0) + 1,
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

    delete this.#checkpointStates[key];
    this.questionStates[key] = record;
    this.#pendingChanges.set(key, record);
    return record;
  }

  /**
   * Optimistically updates user preferences / filter / resume anchor in memory + local storage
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

    // 在替换本地设置之前记录筛选差量，兼容直接传入整份 filter 的答题入口。
    const filter = patch.filter && changedFilter(this.settings.filter, next.filter);
    const edited: SettingsPatch = {
      ...(patch.theme !== undefined ? { theme: next.theme } : {}),
      ...(patch.answerFormat !== undefined ? { answerFormat: next.answerFormat } : {}),
      ...(filter && Object.keys(filter).length ? { filter } : {}),
      ...(patch.lastExamId !== undefined || patch.lastMode !== undefined || patch.lastQid !== undefined
        ? { lastExamId: next.lastExamId, lastMode: next.lastMode, lastQid: next.lastQid } : {}),
      updatedAt,
    };
    if (Object.keys(edited).length === 1) return this.settings;
    if (this.#checkpointFilter && edited.filter) {
      // 真实改动覆盖节点值；未改动的节点字段仍只在本机，不借机写回云端。
      const overlay = { ...this.#checkpointFilter };
      for (const key of Object.keys(overlay) as (keyof CheckpointFilter)[]) {
        if (key in edited.filter) Object.assign(overlay, { [key]: edited.filter[key] });
      }
      this.#checkpointFilter = overlay;
    }
    this.settings = next;
    this.#pendingSettings = mergePatches(this.#pendingSettings, edited);
    this.#editedSettings = mergePatches(this.#editedSettings, edited);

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
    this.#scheduleSync(!preferencePatch(edited));
    return next;
  }

  /**
   * Partially merges preference or filter fields inside `user_settings.filter_json`
   * without clobbering sibling fields (e.g. `masteryThreshold`, `batchSize`, `cursorGlow`, `shortcuts`).
   */
  updateFilter(patch: Partial<FilterConfig>): UserSettingsRecord {
    if (this.#checkpointFilter) {
      // 节点值与云端值相同时 updateSettings 会判为无改动，覆盖层仍须跟随用户操作。
      const overlay = { ...this.#checkpointFilter };
      for (const key of Object.keys(overlay) as (keyof CheckpointFilter)[]) {
        if (key in patch) Object.assign(overlay, { [key]: patch[key] });
      }
      this.#checkpointFilter = overlay;
    }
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
    if (this.#checkpointFilter) {
      this.#checkpointAnchor = { lastExamId: examId, lastMode: mode, lastQid: qid };
      this.settings = { ...this.settings, lastExamId: examId, lastMode: mode, lastQid: qid };
      this.#persistToStorage();
      return;
    }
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
    const revision = this.#authRevision;
    await this.ready;
    if (this.#signedOut) {
      this.authReady = true;
      return null;
    }
    const current = () => revision === this.#authRevision && !this.#signedOut;
    if (!current()) return this.user;
    try {
      const token = isAppShell() ? await deviceToken.get() : null;
      if (!current()) return this.user;
      const res = await this.#api.api.auth.me.$get(undefined, { init: { signal: AbortSignal.timeout(5000) } });
      if (!current()) return this.user;
      if (!res.ok) {
        const status = res.status as number;
        // 仅在明确未认证/无权限（401/403）时清除登录态；
        // D1 宕机导致的 503/5xx 或其它临时错误保留现有 user（降级到本地模式继续刷题），避免把已登录用户踢出。
        if (status === 401 || status === 403) {
          const cleared = token ? deviceToken.clear() : undefined;
          await this.#activate(null, current);
          await cleared;
          if (!current()) return this.user;
        }
        this.authReady = true;
        return this.user;
      }
      const data = await res.json();
      if (!current()) return this.user;
      const authUser = data.user ?? null;
      const cleared = !authUser && token ? deviceToken.clear() : undefined;
      await this.#activate(authUser, current);
      await cleared;
      if (current() && authUser) void this.syncNow('init');
      return this.user;
    } catch {
      if (current()) this.authReady = true;
      return this.user;
    }
  }

  async #finishLogin({ user, token }: { user: AuthUser; token?: string }, trigger: 'login' | 'register', revision: number): Promise<AuthActionResult> {
    if (revision !== this.#authRevision) return { ok: false, error: '登录操作已取消' };
    if (isAppShell()) {
      if (!user || !token) return { ok: false, error: '设备登录失败，请重新登录' };
      // 关联访客和首次同步都必须使用本次签发的令牌。
      await deviceToken.set(token, user.id);
    }
    if (revision !== this.#authRevision) return { ok: false, error: '登录操作已取消' };
    this.#rememberSignedOut(false);
    await this.#activate(user, () => revision === this.#authRevision);
    if (revision !== this.#authRevision || this.user?.id !== user.id) return { ok: false, error: '登录操作已取消' };
    reportAuthLink();
    await this.syncNow(trigger);
    return revision === this.#authRevision && this.user?.id === user.id
      ? { ok: true, user } : { ok: false, error: '登录状态已变化，请重试' };
  }

  async login(username: string, password: string): Promise<AuthActionResult> {
    await this.ready;
    const revision = ++this.#authRevision;
    try {
      const res = isAppShell()
        ? await this.#api.api.auth['device-login'].$post({ json: { username, password, label: deviceLabel() } })
        : await this.#api.api.auth.login.$post({ json: { username, password } });
      if (!res.ok) {
        const error = await extractErrorMessage(res, '登录失败，请检查用户名和密码');
        return { ok: false, error };
      }
      return await this.#finishLogin(await res.json(), 'login', revision);
    } catch {
      return { ok: false, error: '网络连接失败，请稍后重试' };
    }
  }

  async register(
    username: string,
    password: string,
    displayName?: string
  ): Promise<AuthActionResult> {
    await this.ready;
    const revision = ++this.#authRevision;
    try {
      const res = await this.#api.api.auth.register.$post({
        json: {
          username,
          password,
          ...(isAppShell() ? { deviceLabel: deviceLabel() } : {}),
          ...(displayName !== undefined ? { displayName } : {}),
        },
      });
      if (!res.ok) {
        const error = await extractErrorMessage(res, '注册失败，请重试');
        return { ok: false, error };
      }
      return await this.#finishLogin(await res.json(), 'register', revision);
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
    await this.ready;
    const revision = ++this.#authRevision;
    try {
      const res = await this.#api.api.auth['reset-password'].$post({
        json: { username, code, newPassword, ...(isAppShell() ? { deviceLabel: deviceLabel() } : {}) },
      });
      if (!res.ok) {
        const error = await extractErrorMessage(res, '重置密码失败，请稍后重试');
        return { ok: false, error };
      }
      return await this.#finishLogin(await res.json(), 'login', revision);
    } catch {
      return { ok: false, error: '网络连接失败，请稍后重试' };
    }
  }

  async logout(): Promise<void> {
    await this.ready;
    const revision = ++this.#authRevision;
    this.#rememberSignedOut(true);
    this.localOwnerChanging = true;
    this.#clearSyncTimer();
    this.#flushPendingPersist();
    if (this.user && this.hasPendingSync) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.syncNow('manual'), new Promise(resolve => { timeout = setTimeout(resolve, 2500); })]);
      } finally { clearTimeout(timeout); }
    }
    if (revision !== this.#authRevision) return;
    const options = { init: { signal: AbortSignal.timeout(5000) } };
    const revoke = isAppShell()
      ? this.#api.api.auth['device-revoke'].$post(undefined, options)
      : this.#api.api.auth.logout.$post(undefined, options);
    const revoked = Promise.allSettled([revoke, isAppShell() ? deviceToken.clear() : undefined]);
    await this.#activate(null, () => revision === this.#authRevision);
    await revoked;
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

    this.#clearSyncTimer();

    if (this.#inFlightSync) {
      // hidden 与 pagehide 常连续触发。复用在途请求，未确认的编辑由完成后的计时器接手。
      if (trigger !== 'pagehide') this.#queuedResync = true;
      return this.#inFlightSync;
    }

    const promise = this.#performSync(trigger);
    this.#inFlightSync = promise;

    try {
      return await promise;
    } finally {
      if (this.#inFlightSync === promise) this.#inFlightSync = null;
      if (!this.#inFlightSync && this.#queuedResync && this.user) {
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
      this.#win?.addEventListener('storage', this.#handleSessionStorageChange);
      this.#listenersAttached = true;
    }
    return () => this.stopLifecycleListeners();
  }

  stopLifecycleListeners(): void {
    if (!this.#listenersAttached) return;
    this.#doc?.removeEventListener('visibilitychange', this.#handleVisibilityChange);
    this.#win?.removeEventListener('pageshow', this.#handlePageShow);
    this.#win?.removeEventListener('pagehide', this.#handlePageHide);
    this.#win?.removeEventListener('storage', this.#handleSessionStorageChange);
    this.#listenersAttached = false;
  }

  destroy(): void {
    // 迟到的失败响应也不能重新挂上重试计时器。
    this.#destroyed = true;
    this.#authRevision++;
    this.#epoch++;
    this.#queuedResync = false;
    this.#clearSyncTimer();
    this.#flushPendingPersist();
    this.stopLifecycleListeners();
    this.#resumeListeners.clear();
    this.#ownerListeners.clear();
  }

  #handleVisibilityChange = (): void => {
    if (!this.#doc) return;
    if (this.#doc.visibilityState === 'visible') {
      this.#triggerForegroundPull('visibility');
    } else if (this.#doc.visibilityState === 'hidden') {
      this.#handlePageHide();
    }
  };

  #handlePageShow = (): void => {
    this.#triggerForegroundPull('pageshow');
  };

  #handleSessionStorageChange = (event: Event): void => {
    const key = (event as StorageEvent).key;
    if (isAppShell() || (key !== SIGNED_OUT_KEY && key !== ACTIVE_USER_KEY)) return;
    void this.ready.then(async () => {
      if (this.#destroyed) return;
      this.#signedOut = this.#storage?.getItem(SIGNED_OUT_KEY) === '1';
      if (this.#signedOut) {
        const revision = ++this.#authRevision;
        await this.#activate(null, () => revision === this.#authRevision && this.#signedOut);
      } else {
        await this.checkSession();
      }
    }).catch(() => { /* 存储不可访问时，仍由请求的鉴权结果校验会话。 */ });
  };

  #handlePageHide = (): void => {
    void this.#flushPendingPersist();
    if (this.user && this.hasPendingSync) void this.syncNow('pagehide');
  };

  #triggerForegroundPull(trigger: 'visibility' | 'pageshow'): void {
    const now = this.#now();
    if (!this.user || now < this.#nextAutoSyncAllowedAt ||
        (!this.hasPendingSync && now - this.#lastForegroundSyncAt < this.#foregroundCoalesceMs)) {
      // 匿名、退避期或网络拉取合并期间也要看到其他标签的本地提交。
      if (!this.#inFlightSync) void this.ready.then(() => this.#refreshLocal());
      return;
    }
    this.#lastForegroundSyncAt = now;
    void this.syncNow(trigger);
  }

  #anchorDelay(): number {
    if (!this.#pendingSettings || preferencePatch(this.#pendingSettings)) return 0;
    return Math.max(0, this.#nextAnchorAt - this.#now());
  }

  #scheduleSync(anchorEdit = false): void {
    if (!this.user || !this.hasPendingSync) return;
    // 共用原来的计时器。切题不能延后已排好的题态、偏好、锚点或故障重试。
    const remaining = this.#nextAutoSyncAllowedAt - this.#now();
    if ((remaining > 0 || anchorEdit) && this.#syncTimer !== null) return;
    const anchorDelay = this.#pendingChanges.size ? 0 : this.#anchorDelay();
    this.#clearSyncTimer();
    this.#syncTimer = setTimeout(() => {
      this.#syncTimer = null;
      if (!this.user || !this.hasPendingSync) return;
      if (this.#now() < this.#nextAutoSyncAllowedAt) this.#scheduleSync();
      else void this.syncNow('debounce');
    }, remaining > 0 ? remaining : anchorDelay || this.#debounceMs);
  }

  #clearSyncTimer(): void {
    if (this.#syncTimer !== null) {
      clearTimeout(this.#syncTimer);
      this.#syncTimer = null;
    }
  }

  #recordSyncFailure(): void {
    this.#consecutiveSyncFailures += 1;
    // 指数退避 30s → 60s → 120s → 240s → 上限 300s，避免 D1 宕机时重试风暴刷额度。
    const backoffMs = Math.min(
      SYNC_BACKOFF_BASE_MS * 2 ** Math.min(this.#consecutiveSyncFailures - 1, 10),
      SYNC_BACKOFF_MAX_MS
    );
    this.#nextAutoSyncAllowedAt = this.#now() + backoffMs;
    this.#clearSyncTimer();
    this.#scheduleSync();
  }

  #resetSyncBackoff(): void {
    this.#clearSyncTimer();
    this.#consecutiveSyncFailures = 0;
    this.#nextAutoSyncAllowedAt = 0;
  }

  #mergeRemoteSettings(rawRemote: UserSettingsRecord, confirmed: boolean): void {
    const remote = sanitizeSettings(rawRemote);
    const local = this.settings;

    const hasRemoteNavTarget = remote.lastExamId !== null || remote.lastQid !== null;
    const anchorChanged =
      remote.lastQid !== local.lastQid || remote.lastExamId !== local.lastExamId || remote.lastMode !== local.lastMode;
    // 重开后云端时间可能等于本机保存的偏好时间，尚未处理的续做提示仍应恢复。
    const needsResume = hasRemoteNavTarget && anchorChanged && !this.pendingRemoteResume &&
      remote.filter.crossDeviceResume !== false && remote.updatedAt > this.#dismissedResumeUpdatedAt;
    if (!confirmed && (remote.updatedAt < local.updatedAt || (remote.updatedAt === local.updatedAt && !needsResume))) return;

    if (hasRemoteNavTarget && anchorChanged && this.#pendingSettings?.lastQid === undefined) {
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
      } else this.pendingRemoteResume = null;
      saveLocalShortcuts(this.settings.filter.shortcuts ?? {}, this.#storage);
      return;
    }

    this.pendingRemoteResume = null;
    this.settings = cloneSettings(remote);
    if (this.#checkpointAnchor) this.settings = { ...this.settings, ...this.#checkpointAnchor };
    saveLocalShortcuts(this.settings.filter.shortcuts ?? {}, this.#storage);
  }

  async #performSync(trigger: SyncTrigger): Promise<boolean> {
    const useKeepalive = trigger === 'pagehide';
    const epoch = this.#epoch;
    const authRevision = this.#authRevision;
    const current = () => this.#epoch === epoch && this.user?.id === this.#owner;
    this.syncStatus = 'syncing';
    this.#syncError = null;
    try {
      // 从同源的事务快照补齐另一标签的写入。后台最后一次 keepalive 不等待磁盘。
      if (!useKeepalive) await this.#refreshLocal();
      if (!current()) return false;
      let more: boolean;
      let conflicts = 0;
      do {
        const capped = this.#pendingChanges.size > MAX_CHANGES_PER_SYNC;
        const sent = this.getPendingChanges().slice(0, MAX_CHANGES_PER_SYNC);
        // 题态继续正常提交。暂缓的锚点不参与本页确认，仍可在回读偏好后叠加到最新基版。
        const deferAnchor = AUTO_SYNC_TRIGGERS.has(trigger) && !this.#consecutiveSyncFailures && this.#anchorDelay() > 0;
        const sentSettings = deferAnchor ? null : this.#pendingSettings;
        const payload: IncrementalSyncRequest = {
          userId: this.#owner,
          since: 0,
          sinceVersion: this.#version,
          resetGeneration: this.#generation,
          changes: sent,
          ...(sentSettings ? {
            settingsBase: this.#settingsBase,
            settings: { ...sentSettings, filter: sentSettings.filter ? cloneFilter(this.settings.filter) : undefined },
          } : {}),
        };
        const init: RequestInit = {};
        if (useKeepalive && new TextEncoder().encode(JSON.stringify(payload)).byteLength <= KEEPALIVE_MAX_BYTES) {
          init.keepalive = true;
        }
        const res = await this.#api.api.sync.$post({ json: payload }, { init });
        if (!current()) return false;
        if ((res.status as number) === 401) {
          if (authRevision !== this.#authRevision) return false;
          const cleared = isAppShell() ? deviceToken.clear() : undefined;
          await this.#activate(null, () => current() && authRevision === this.#authRevision);
          if (authRevision === this.#authRevision && !this.user) this.#syncError = '登录已过期';
          await cleared;
          return false;
        }
        if ((res.status as number) === 409 && !isAppShell() && !this.#signedOut) {
          // Cookie 可能已被另一标签换号。服务端拒绝了旧队列，重新确认后切仓。
          await this.checkSession();
          if (current()) this.#failSync('同步账号未确认，请重试');
          return false;
        }
        if (!res.ok) {
          const message = await extractErrorMessage(res, '同步失败');
          if (current()) this.#failSync(message);
          return false;
        }
        const data: unknown = await res.json().catch(() => null);
        if (!current()) return false;
        if (!validSyncPage(data, payload) ||
            (data.resetGeneration === this.#generation && data.resetAt !== this.#resetAt)) {
          this.#failSync('同步响应格式异常，已保留待传记录');
          return false;
        }

        // 确认之前先完整校验，再合并到当前内存。代次变化的响应已从 0 开始返回新页。
        this.#flushPendingPersist();
        const reset = data.resetGeneration !== this.#generation;
        const conflict = !reset && sentSettings !== null && data.settingsApplied === false;
        const confirmed = !reset && !conflict && sentSettings ? sentSettings : undefined;
        if (confirmed?.lastQid !== undefined) this.#nextAnchorAt = this.#now() + ANCHOR_INTERVAL_MS;
        const touched = new Set<string>();
        if (reset) {
          // 清空进度作废题态和续做位置。偏好不属于学习记录，仍可套用到新代次。
          const prefs = preferencePatch(this.#pendingSettings);
          this.#clearProgress(data.resetGeneration, data.resetAt, true);
          this.#pendingSettings = prefs;
        } else {
          for (const record of sent) {
            const key = makeQuestionStateKey(record.examId, record.qid);
            const pending = this.#pendingChanges.get(key);
            if (pending && sameQuestion(pending, record)) {
              this.#pendingChanges.delete(key);
              touched.add(key);
            }
          }
          this.#pendingSettings = afterAck(this.#pendingSettings, confirmed);
        }
        for (const row of data.changes) {
          const remote = sanitizeQuestionState(row)!;
          const key = makeQuestionStateKey(remote.examId, remote.qid);
          const local = this.questionStates[key];
          if (!local || remote.updatedAt >= local.updatedAt) {
            this.questionStates[key] = remote;
            this.#pendingChanges.delete(key);
            touched.add(key);
          }
          this.#lastIssuedQuestionUpdatedAt = Math.max(this.#lastIssuedQuestionUpdatedAt, remote.updatedAt);
        }
        this.pendingChangeCount = this.#pendingChanges.size;
        if (data.settings) {
          this.#settingsBase = data.settings.updatedAt;
          this.#mergeRemoteSettings(data.settings, reset || !!sentSettings || !!this.#pendingSettings);
        }
        if (this.#pendingSettings) {
          this.settings = applyPatch(this.settings, this.#pendingSettings, this.#settingsBase);
          this.#pendingSettings = { ...this.#pendingSettings, updatedAt: this.settings.updatedAt };
          if (this.settings.filter.crossDeviceResume === false) this.pendingRemoteResume = null;
        }
        this.#version = data.version;
        this.#resetSyncBackoff();
        this.#save(touched, { page: true, settingsChanged: reset || !!data.settings, sentSettings: confirmed });
        await this.#flushPendingPersist();
        if (!current()) return false;
        // 已创建的本地事务失败时停在该页。显式纯内存模式仍可完成分片上传。
        if (this.#writes.length && this.storageError) {
          this.syncStatus = 'error';
          return false;
        }
        // 若本页写入期间另一标签已提交，下一轮重放设置必须从事务合并后的版本出发。
        if (this.#repository instanceof IndexedSyncStorage ? this.#repository.needsRefresh(this.#owner) : reset || conflict) {
          await this.#refreshLocal();
          if (!current()) return false;
        }
        this.lastSyncedAt = data.serverTime;
        if (conflict && ++conflicts > 2) {
          this.#failSync('其他设备正在更改设置，已保留本机修改');
          return false;
        }
        more = data.hasMore || (capped && this.#pendingChanges.size > 0) || conflict || (reset && !!this.#pendingSettings);
      } while (more);
      if (this.hasPendingSync) this.#scheduleSync();
      this.syncStatus = this.storageError ? 'error' : 'synced';
      return !this.storageError;
    } catch {
      if (current()) this.#failSync('网络异常，稍后重试');
      return false;
    }
  }

  #failSync(message: string): void {
    this.#recordSyncFailure();
    this.syncStatus = 'error';
    this.#syncError = message;
  }

  #clearProgress(generation: number, resetAt: number, notify = false): void {
    if (notify && (this.#version || this.#pendingChanges.size || this.settings.lastExamId || this.pendingRemoteResume)) {
      this.resetNotice = '管理员已清空云端进度。本机重置前的答题记录和续做位置已移除，偏好设置已保留。';
    }
    this.#generation = generation;
    this.#resetAt = resetAt;
    this.#version = 0;
    this.#lastIssuedQuestionUpdatedAt = 0;
    this.#pendingChanges.clear();
    this.pendingChangeCount = 0;
    this.questionStates = {};
    this.#settingsBase = 0;
    this.#nextAnchorAt = 0;
    this.#pendingSettings = null;
    this.pendingRemoteResume = null;
    this.#dismissedResumeUpdatedAt = 0;
    this.settings = { ...this.settings, lastExamId: null, lastMode: null, lastQid: null, updatedAt: 0 };
  }

  #meta(): LocalMeta {
    return {
      generation: this.#generation, resetAt: this.#resetAt, version: this.#version,
      settings: cloneSettings(this.settings), settingsBase: this.#settingsBase, pendingSettings: this.#pendingSettings,
      dismissedResumeUpdatedAt: this.#dismissedResumeUpdatedAt,
    };
  }

  #snapshot(keys: Iterable<string>): LocalSnapshot {
    const rows: LocalQuestion[] = [];
    for (const key of keys) {
      const record = this.questionStates[key];
      if (record) rows.push({ record: { ...record }, pending: this.#pendingChanges.has(key) });
    }
    return { rows, meta: this.#meta() };
  }

  #restore({ meta, rows }: LocalSnapshot, notify = false): void {
    if (meta.generation !== this.#generation) this.#clearProgress(meta.generation, meta.resetAt, notify);
    this.#version = meta.version;
    this.#dismissedResumeUpdatedAt = meta.dismissedResumeUpdatedAt;
    this.settings = cloneSettings(meta.settings);
    this.#settingsBase = meta.settingsBase;
    this.#pendingSettings = meta.pendingSettings;
    this.#pendingChanges.clear();
    const states: Record<string, QuestionStateRecord> = {};
    for (const { record, pending } of rows) {
      const key = makeQuestionStateKey(record.examId, record.qid);
      states[key] = record;
      if (pending) this.#pendingChanges.set(key, record);
      this.#lastIssuedQuestionUpdatedAt = Math.max(this.#lastIssuedQuestionUpdatedAt, record.updatedAt);
    }
    this.questionStates = states;
    this.pendingChangeCount = this.#pendingChanges.size;
  }

  #activate(user: AuthUser | null, allowed: () => boolean): Promise<void> {
    // 切仓一个接一个完成。晚到的会话检查只能排队重新验证，不能中途覆盖目标仓。
    const change = this.#activation.then(async () => {
      await this.ready;
      if (!this.#destroyed && allowed()) await this.#switchOwner(user);
    });
    this.#activation = change.catch(() => {});
    return change;
  }

  async #switchOwner(user: AuthUser | null): Promise<void> {
    const owner = user?.id ?? 0;
    if (owner !== this.#owner) {
      const epoch = ++this.#epoch;
      this.localOwnerChanging = true;
      this.#clearSyncTimer();
      this.#queuedResync = false;
      this.#inFlightSync = null;
      this.user = null;
      this.resetNotice = null;
      this.#syncError = null;
      this.syncStatus = 'idle';
      this.lastSyncedAt = null;
      this.#lastForegroundSyncAt = 0;
      this.#resetSyncBackoff();
      const guest = this.#owner === 0;
      // 认领也按顺序重试，避免失败的匿名写在下次登录别人账号时才补入匿名仓。
      if (guest && this.#repository) {
        void this.#flushPendingPersist();
        this.#writes.push({ claimGuest: owner });
      }
      await this.#flushPendingPersist();
      if (this.#epoch !== epoch) return;
      if (this.storageError || !this.#repository) {
        this.#unsaved.set(this.#owner, this.#snapshot(Object.keys(this.questionStates)));
      }
      let saved: LocalSnapshot | null = null;
      try {
        saved = await this.#repository?.read(owner) ?? null;
      } catch { this.storageError = SAVE_ERROR; }
      if (this.#epoch !== epoch) return;
      this.#setLocalOwner(owner);
      this.clearCheckpointStates();
      this.#clearProgress(0, 0);
      this.settings = createDefaultSettings();
      const memory = this.#unsaved.get(owner);
      if (saved && (!memory || saved.meta.generation > memory.meta.generation || !this.#writes.length)) {
        this.#restore(saved);
      } else if (memory) this.#restore(memory);
      this.#unsaved.delete(owner);
      const localGuest = guest && this.#unsaved.get(0);
      if (localGuest) {
        this.#unsaved.delete(0);
        if (!saved && !memory) this.#restore(localGuest);
        else this.#mergeGuest(localGuest);
        if (!this.#repository) this.storageError = SAVE_ERROR;
      }
      this.#preview(true);
    }
    this.user = user;
    this.localOwnerChanging = false;
    this.authReady = true;
  }

  #mergeGuest(guest: LocalSnapshot) {
    for (const { record } of guest.rows) {
      const key = makeQuestionStateKey(record.examId, record.qid);
      if ((this.questionStates[key]?.updatedAt ?? -1) < record.updatedAt) {
        this.questionStates[key] = record;
        this.#pendingChanges.set(key, record);
        this.#lastIssuedQuestionUpdatedAt = Math.max(this.#lastIssuedQuestionUpdatedAt, record.updatedAt);
      }
    }
    this.pendingChangeCount = this.#pendingChanges.size;
    if (guest.meta.pendingSettings) {
      this.settings = applyPatch(this.settings, guest.meta.pendingSettings, this.#settingsBase);
      this.#pendingSettings = mergePatches(this.#pendingSettings, {
        ...guest.meta.pendingSettings, updatedAt: this.settings.updatedAt,
      });
    }
  }

  // v2 的 lastSyncSince 是编辑时间。只导入题和设置，版本 0 会在首次联网时完整对账。
  #legacy(raw: string): LocalWrite {
    const old: unknown = JSON.parse(raw);
    if (!isPlainObject(old) || old.version !== 2 || !isPlainObject(old.questionStates) ||
        !isPlainObject(old.pendingChanges) || (old.syncedUserId != null &&
          (typeof old.syncedUserId !== 'number' || !Number.isSafeInteger(old.syncedUserId) || old.syncedUserId <= 0))) {
      throw new Error('Invalid legacy snapshot');
    }
    const rows = new Map<string, LocalQuestion>();
    for (const [source, pending] of [[old.questionStates, false], [old.pendingChanges, true]] as const) {
      for (const value of Object.values(source)) {
        const checked = validateChangeRecord(value, rows.size);
        if (!checked.ok) throw new Error('Invalid legacy question');
        const record = checked.value;
        const key = makeQuestionStateKey(record.examId, record.qid);
        const current = rows.get(key);
        rows.set(key, { record: current && current.record.updatedAt > record.updatedAt ? current.record : record, pending });
      }
    }
    const settings = sanitizeSettings(old.settings);
    if (!settings.filter.shortcuts) settings.filter.shortcuts = loadLocalShortcuts(this.#storage);
    return {
      owner: old.syncedUserId ?? 0, rows: [...rows.values()], settingsChanged: true, importing: true,
      meta: {
        generation: 0, resetAt: 0, version: 0,
        settings, settingsBase: old.settingsDirty ? undefined : settings.updatedAt,
        pendingSettings: old.settingsDirty ? settings : null,
        dismissedResumeUpdatedAt: typeof old.dismissedResumeUpdatedAt === 'number' ? old.dismissedResumeUpdatedAt : 0,
      },
    };
  }

  // 必须在匿名认领前完成回读和旧键退役，包括首次写入因配额失败、后来重试的情况。
  #verifyImport(legacy: LocalWrite, verified: LocalSnapshot | null): void {
    if (!verified) throw new Error('Missing imported snapshot');
    if (!verified.meta.generation) {
      const byKey = new Map(verified.rows.map(row => [makeQuestionStateKey(row.record.examId, row.record.qid), row]));
      for (const { record, pending } of legacy.rows) {
        const item = byKey.get(makeQuestionStateKey(record.examId, record.qid));
        if (!item || item.record.updatedAt < record.updatedAt ||
            (pending && !item.pending && item.record.updatedAt === record.updatedAt && !verified.meta.version)) {
          throw new Error('Incomplete import');
        }
      }
    }
    if (this.#storage && this.#legacySource && this.#storage.getItem(LEGACY_SYNC_KEY) === this.#legacySource) {
      if (this.#storage.getItem(ACTIVE_USER_KEY) === null) this.#storage.setItem(ACTIVE_USER_KEY, String(this.#owner));
      this.#storage.removeItem(LEGACY_SYNC_KEY);
    }
    this.#legacySource = null;
  }

  async #initialize(): Promise<void> {
    if (!this.#repository) return;
    try {
      const raw = this.#storage?.getItem(LEGACY_SYNC_KEY);
      let legacy: LocalWrite | null = null;
      if (raw) {
        try { legacy = this.#legacy(raw); }
        catch { this.storageError = '旧版学习记录无法导入，已保留原始数据。'; }
      }
      const activeId = this.#storage?.getItem(ACTIVE_USER_KEY);
      const active = Number(activeId ?? legacy?.owner ?? 0);
      this.#signedOut = this.#storage?.getItem(SIGNED_OUT_KEY) === '1';
      let owner = Number.isSafeInteger(active) && active > 0 ? active : 0;
      if (this.#signedOut) owner = 0;
      else if (isAppShell()) {
        const credential = await deviceToken.restore();
        // 已绑定的凭据优先，避免快速退出或进程终止后恢复旧账号的本地指针。
        owner = credential ? credential.ownerId ?? owner : 0;
      }
      this.#setLocalOwner(owner);
      if (this.#signedOut || owner !== active) this.#preview(true);
      if (legacy && raw) {
        this.#legacySource = raw;
        if (legacy.owner === this.#owner) this.#restore(legacy);
        this.#writes.push(legacy);
        await this.#flushPendingPersist();
        if (this.#writes.length) return;
      }
      const saved = this.#repository.read(this.#owner);
      const snapshot = saved instanceof Promise ? await saved : saved;
      if (snapshot) {
        this.#restore(snapshot);
        this.#preview();
      } else if (!this.#owner && !activeId) {
        const shortcuts = loadLocalShortcuts(this.#storage);
        if (Object.keys(shortcuts).length) this.settings.filter.shortcuts = shortcuts;
      }
    } catch {
      this.storageError = SAVE_ERROR;
    }
  }

  #preview(activate = false) {
    if (!this.#storage) return;
    try {
      if (activate) this.#storage.setItem(ACTIVE_USER_KEY, String(this.#owner));
      const { theme, updatedAt, lastExamId, filter } = this.settings;
      this.#storage.setItem(PREVIEW_PREFIX + this.#owner, JSON.stringify({
        settings: { theme, updatedAt, lastExamId, filter: { cursorGlow: filter.cursorGlow } },
      }));
    } catch { /* 预绘缓存不参与数据恢复。 */ }
  }

  async #refreshLocal(): Promise<void> {
    await this.#flushPendingPersist();
    if (!this.#repository || this.#writes.length) return;
    const epoch = this.#epoch;
    const edits = this.#editCount;
    try {
      const owner = this.#owner;
      const saved = await this.#repository.read(owner, true);
      if (saved && epoch === this.#epoch && owner === this.#owner && edits === this.#editCount &&
          (saved.meta.generation > this.#generation ||
          (saved.meta.generation === this.#generation && saved.meta.version >= this.#version))) {
        this.#restore(saved, true);
      } else if (saved && this.#repository instanceof IndexedSyncStorage) {
        this.#repository.invalidate(owner);
      }
    } catch { this.storageError = SAVE_ERROR; }
  }

  #persistToStorage(records?: readonly QuestionStateRecord[]): void {
    this.#editCount++;
    const queued = this.#dirtyKeys.size || this.#dirtySettings;
    if (records) {
      for (const { examId, qid } of records) this.#dirtyKeys.add(makeQuestionStateKey(examId, qid));
    } else {
      this.#dirtySettings = true;
    }
    if (!(this.#repository instanceof IndexedSyncStorage)) {
      void this.#flushPendingPersist();
    } else if (!queued) {
      // 同一输入任务的批量评分只开一次事务，不等防抖计时器或下一个渲染帧。
      queueMicrotask(() => { void this.#flushPendingPersist(); });
    }
  }

  #save(keys: Iterable<string>, flags: Pick<LocalWrite, 'page' | 'settingsChanged' | 'sentSettings' | 'editedSettings'>) {
    if (flags.settingsChanged) this.#preview();
    if (!this.#repository) {
      this.storageError = SAVE_ERROR;
      return;
    }
    this.#writes.push({ ...this.#snapshot(keys), owner: this.#owner, ...flags });
  }

  #flushPendingPersist(): Promise<void> {
    if (this.#dirtySettings || this.#dirtyKeys.size) {
      this.#save(this.#dirtyKeys, { settingsChanged: this.#dirtySettings, editedSettings: this.#editedSettings ?? undefined });
      this.#editedSettings = null;
      this.#dirtyKeys.clear();
      this.#dirtySettings = false;
    }
    if (!this.#repository || !this.#writes.length) return Promise.resolve();
    if (this.#saving) return this.#saving;
    if (this.#repository instanceof InjectedSyncStorage) {
      try {
        while (this.#writes.length) {
          const op = this.#writes[0];
          this.#repository.write(op);
          if ('importing' in op && op.importing) this.#verifyImport(op, this.#repository.read(op.owner));
          this.#writes.shift();
        }
        this.storageError = null;
      } catch { this.storageError = SAVE_ERROR; }
      return Promise.resolve();
    }
    this.#saving = this.#drain(this.#repository);
    return this.#saving;
  }

  async #drain(storage: IndexedSyncStorage) {
    try {
      while (this.#writes.length) {
        const op = this.#writes[0];
        await storage.write(op);
        if ('importing' in op && op.importing) this.#verifyImport(op, await storage.read(op.owner));
        this.#writes.shift();
      }
      this.storageError = null;
    } catch {
      // 保留整个失败批次，下一次编辑、手动同步或隐藏页面时按原账号原代次重试。
      this.storageError = SAVE_ERROR;
    } finally {
      this.#saving = null;
    }
  }
}

export function createSyncStore(options?: SyncStoreOptions): SyncStore {
  return new SyncStore(options);
}

export const syncStore = createSyncStore();
