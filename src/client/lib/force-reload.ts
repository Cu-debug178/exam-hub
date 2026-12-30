import type { QuizCheckpoint, StudyMode } from '../../shared/types';

export const FORCE_RELOAD_SEEN_KEY = 'eh_force_reload_seen_v1';
export const FORCE_RELOAD_RESTORE_KEY = 'eh_force_reload_restore_v1';
export const FORCE_RELOAD_CLIENT_ID_KEY = 'eh_force_reload_client_id_v1';

export const FORCE_RELOAD_RESTORE_TTL_MS = 120_000;
export const FORCE_RELOAD_SAVE_TIMEOUT_MS = 8_000;
export const FORCE_RELOAD_REPORT_TIMEOUT_MS = 1_500;
export const FORCE_RELOAD_POLL_INTERVAL_MS = 45_000;

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface PublicForceReloadCommand {
  id: string;
  issuedAt: number;
  reason: string;
}

export interface ForceReloadNodeSnapshot {
  url: string;
  view: string;
  subjectId: string | null;
  examId: string | null;
  mode: StudyMode | string | null;
  qid: string | null;
  paperId?: string | null;
  studyLabelId?: string | null;
  scrollY: number;
  checkpoint?: QuizCheckpoint | null;
}

export interface PendingForceReloadRestore extends ForceReloadNodeSnapshot {
  commandId: string;
  savedOk: boolean;
  errorMessage: string | null;
  capturedAt: number;
}

export interface ForceReloadSaveResult {
  savedOk: boolean;
  errorMessage?: string | null;
}

export interface ForceReloadReportPayload {
  commandId: string;
  savedOk: boolean;
  errorMessage: string | null;
  page: string;
  examId: string | null;
  mode: string | null;
  qid: string | null;
  clientId: string;
}

export type ForceReloadHandleResult =
  | { executed: false; reason: 'already_seen' | 'invalid_command' }
  | { executed: true; commandId: string; savedOk: boolean; errorMessage: string | null };

export interface ForceReloadHandleDeps {
  captureNode: () => ForceReloadNodeSnapshot;
  forceSave: (
    node: ForceReloadNodeSnapshot
  ) => Promise<ForceReloadSaveResult> | ForceReloadSaveResult;
  reload: () => void;
  report?: (payload: ForceReloadReportPayload) => Promise<void> | void;
  updateServiceWorker?: () => Promise<void> | void;
  localStorage?: StorageLike | null;
  sessionStorage?: StorageLike | null;
  now?: () => number;
  saveTimeoutMs?: number;
  reportTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  sendBeacon?: ((url: string, data?: BodyInit | null) => boolean) | null;
  /** Optional in-flight guard shared between caller and tests (defaults to module-level guard). */
  inFlightState?: { activeCommandId: string | null };
}

export interface ForceReloadWatcherDeps extends ForceReloadHandleDeps {
  isAdminPortal: () => boolean;
  pollIntervalMs?: number;
  pollEndpoint?: string;
  documentTarget?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | null;
  windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  onCommandReceived?: (command: PublicForceReloadCommand) => void;
}

// Fallbacks used ONLY when browser storage is unavailable or throws (e.g. strict privacy mode),
// never overriding an explicitly provided working storage instance.
let memorySeenCommandId: string | null = null;
let memoryClientId: string | null = null;
const defaultInFlightState: { activeCommandId: string | null } = { activeCommandId: null };

function defaultLocalStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function defaultSessionStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function getSeenForceReloadCommandId(localStorageRef?: StorageLike | null): string | null {
  const storage = localStorageRef !== undefined ? localStorageRef : defaultLocalStorage();
  if (!storage) return memorySeenCommandId;
  try {
    const val = storage.getItem(FORCE_RELOAD_SEEN_KEY)?.trim() ?? '';
    return val || null;
  } catch {
    return memorySeenCommandId;
  }
}

export function markForceReloadCommandSeen(
  commandId: string,
  localStorageRef?: StorageLike | null
): void {
  const clean = commandId.trim();
  if (!clean) return;
  const storage = localStorageRef !== undefined ? localStorageRef : defaultLocalStorage();
  if (!storage) {
    memorySeenCommandId = clean;
    return;
  }
  try {
    storage.setItem(FORCE_RELOAD_SEEN_KEY, clean);
  } catch {
    memorySeenCommandId = clean;
  }
}

export function getOrCreateForceReloadClientId(localStorageRef?: StorageLike | null): string {
  const storage = localStorageRef !== undefined ? localStorageRef : defaultLocalStorage();
  if (!storage) {
    memoryClientId ??= generateClientId();
    return memoryClientId;
  }
  try {
    const existing = storage.getItem(FORCE_RELOAD_CLIENT_ID_KEY)?.trim() ?? '';
    if (existing) return existing;
    const created = generateClientId();
    storage.setItem(FORCE_RELOAD_CLIENT_ID_KEY, created);
    return created;
  } catch {
    memoryClientId ??= generateClientId();
    return memoryClientId;
  }
}

function writePendingRestore(
  record: PendingForceReloadRestore,
  sessionStorageRef?: StorageLike | null
): void {
  const storage = sessionStorageRef !== undefined ? sessionStorageRef : defaultSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(FORCE_RELOAD_RESTORE_KEY, JSON.stringify(record));
  } catch {
    // If full checkpoint snapshot exceeds sessionStorage quota, retry without checkpoint so
    // exact route / exam / mode / qid / scrollY restoration still succeeds after reload.
    if (record.checkpoint) {
      try {
        storage.setItem(
          FORCE_RELOAD_RESTORE_KEY,
          JSON.stringify({ ...record, checkpoint: null })
        );
      } catch {
        // Ignore storage write failure in restricted contexts.
      }
    }
  }
}

export function clearPendingForceReloadRestore(sessionStorageRef?: StorageLike | null): void {
  const storage = sessionStorageRef !== undefined ? sessionStorageRef : defaultSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(FORCE_RELOAD_RESTORE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

/**
 * Reads and immediately consumes any pending post-reload study node snapshot.
 * Snapshots older than 120s expire automatically and return `null`.
 */
export function readPendingForceReloadRestore(
  nowMs = Date.now(),
  sessionStorageRef?: StorageLike | null
): PendingForceReloadRestore | null {
  const storage = sessionStorageRef !== undefined ? sessionStorageRef : defaultSessionStorage();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(FORCE_RELOAD_RESTORE_KEY);
    if (raw !== null) {
      storage.removeItem(FORCE_RELOAD_RESTORE_KEY);
    }
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const commandId = typeof obj.commandId === 'string' ? obj.commandId.trim() : '';
    const capturedAt =
      typeof obj.capturedAt === 'number' && Number.isFinite(obj.capturedAt) ? obj.capturedAt : 0;
    if (!commandId || !capturedAt) return null;
    const ageMs = nowMs - capturedAt;
    if (ageMs > FORCE_RELOAD_RESTORE_TTL_MS || ageMs < -60_000) {
      return null;
    }

    return {
      commandId,
      url: typeof obj.url === 'string' ? obj.url : '/',
      view: typeof obj.view === 'string' ? obj.view : 'home',
      subjectId: typeof obj.subjectId === 'string' && obj.subjectId ? obj.subjectId : null,
      examId: typeof obj.examId === 'string' && obj.examId ? obj.examId : null,
      mode: typeof obj.mode === 'string' && obj.mode ? obj.mode : null,
      qid: typeof obj.qid === 'string' && obj.qid ? obj.qid : null,
      paperId: typeof obj.paperId === 'string' && obj.paperId ? obj.paperId : null,
      studyLabelId: typeof obj.studyLabelId === 'string' && obj.studyLabelId ? obj.studyLabelId : null,
      scrollY:
        typeof obj.scrollY === 'number' && Number.isFinite(obj.scrollY) && obj.scrollY >= 0
          ? Math.floor(obj.scrollY)
          : 0,
      checkpoint:
        obj.checkpoint && typeof obj.checkpoint === 'object' && !Array.isArray(obj.checkpoint)
          ? (obj.checkpoint as QuizCheckpoint)
          : null,
      savedOk: obj.savedOk !== false,
      errorMessage:
        typeof obj.errorMessage === 'string' && obj.errorMessage.trim()
          ? obj.errorMessage.trim()
          : null,
      capturedAt,
    };
  } catch {
    return null;
  }
}

function normalizeErrorMessage(err: unknown, fallback: string): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : fallback;
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return (clean || fallback).slice(0, 240);
}

async function runWithTimeout<T>(
  task: () => Promise<T> | T,
  timeoutMs: number,
  onTimeout: () => T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      resolve(onTimeout());
    }, Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([Promise.resolve().then(task), timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

async function sendDefaultReport(
  payload: ForceReloadReportPayload,
  deps: Pick<ForceReloadHandleDeps, 'fetch' | 'sendBeacon' | 'reportTimeoutMs'>
): Promise<void> {
  const timeoutMs = deps.reportTimeoutMs ?? FORCE_RELOAD_REPORT_TIMEOUT_MS;
  const body = JSON.stringify(payload);
  const fetchFn =
    deps.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const beaconFn =
    deps.sendBeacon !== undefined
      ? deps.sendBeacon
      : typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
        ? navigator.sendBeacon.bind(navigator)
        : null;

  const tryBeaconFallback = () => {
    if (!beaconFn) return;
    try {
      const data = typeof Blob === 'function' ? new Blob([body], { type: 'application/json' }) : body;
      beaconFn('/api/force-reload/report', data);
    } catch {
      // Best-effort fallback must never block reload.
    }
  };

  if (!fetchFn) {
    tryBeaconFallback();
    return;
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delivered = false;
  try {
    const req = fetchFn('/api/force-reload/report', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body,
      ...(controller ? { signal: controller.signal } : {}),
    }).then((res) => {
      if (res.ok) delivered = true;
    });

    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        controller?.abort();
        resolve();
      }, Math.max(1, timeoutMs));
    });

    await Promise.race([req, timeout]);
  } catch {
    // Fall through to beacon fallback below.
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  if (!delivered) {
    tryBeaconFallback();
  }
}

async function triggerServiceWorkerUpdate(deps: Pick<ForceReloadHandleDeps, 'updateServiceWorker'>): Promise<void> {
  if (deps.updateServiceWorker) {
    try {
      await runWithTimeout(deps.updateServiceWorker, 200, () => undefined);
    } catch {
      // Best-effort SW update.
    }
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistration) {
    try {
      await runWithTimeout(
        () => navigator.serviceWorker.getRegistration().then((reg) => reg?.update()),
        200,
        () => undefined
      );
    } catch {
      // Best-effort SW update must never block reload.
    }
  }
}

/**
 * Executes a single force-reload command deterministically:
 * 1) Idempotent per command ID & in-flight guard (same command never runs twice).
 * 2) Captures current study node and persists it to `sessionStorage` BEFORE saving.
 * 3) Attempts force-save (bounded by 8s timeout), catching all errors cleanly.
 * 4) Marks command ID seen in `localStorage` BEFORE reloading to prevent loops.
 * 5) Reports outcome (always reporting failures with details, plus success totals) capped at 1.5s.
 * 6) Kicks best-effort Service Worker update and ALWAYS calls `deps.reload()`.
 */
export async function handleForceReloadCommand(
  command: PublicForceReloadCommand | null | undefined,
  deps: ForceReloadHandleDeps
): Promise<ForceReloadHandleResult> {
  const commandId = typeof command?.id === 'string' ? command.id.trim() : '';
  if (!commandId) {
    return { executed: false, reason: 'invalid_command' };
  }

  const ls = deps.localStorage !== undefined ? deps.localStorage : defaultLocalStorage();
  const ss = deps.sessionStorage !== undefined ? deps.sessionStorage : defaultSessionStorage();
  const inFlight = deps.inFlightState ?? defaultInFlightState;
  const now = deps.now ?? (() => Date.now());

  if (getSeenForceReloadCommandId(ls) === commandId || inFlight.activeCommandId !== null) {
    return { executed: false, reason: 'already_seen' };
  }

  inFlight.activeCommandId = commandId;
  try {
    // 1. Capture current study node and write to sessionStorage BEFORE saving so local
    // restoration still succeeds even if cloud save fails or throws.
    let node: ForceReloadNodeSnapshot;
    try {
      node = deps.captureNode();
    } catch {
      node = {
        url: typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/',
        view: 'unknown',
        subjectId: null,
        examId: null,
        mode: null,
        qid: null,
        scrollY: 0,
        checkpoint: null,
      };
    }

    const capturedAt = now();
    writePendingRestore(
      {
        ...node,
        commandId,
        savedOk: true,
        errorMessage: null,
        capturedAt,
      },
      ss
    );

    // 2. Force-save current node & progress (8s timeout cap; catches all errors cleanly).
    const saveTimeoutMs = deps.saveTimeoutMs ?? FORCE_RELOAD_SAVE_TIMEOUT_MS;
    let savedOk = false;
    let errorMessage: string | null = null;
    try {
      const saveOutcome = await runWithTimeout<ForceReloadSaveResult>(
        () => deps.forceSave(node),
        saveTimeoutMs,
        () => ({
          savedOk: false,
          errorMessage: `保存超时（超过 ${Math.max(1, Math.round(saveTimeoutMs / 1000))} 秒）`,
        })
      );
      if (saveOutcome && saveOutcome.savedOk === true) {
        savedOk = true;
        errorMessage = null;
      } else {
        savedOk = false;
        errorMessage = normalizeErrorMessage(saveOutcome?.errorMessage, '保存失败');
      }
    } catch (err) {
      savedOk = false;
      errorMessage = normalizeErrorMessage(err, '保存异常');
    }

    // Update restore snapshot with actual save outcome so post-reload toast accurately reflects it.
    if (!savedOk) {
      writePendingRestore(
        {
          ...node,
          commandId,
          savedOk: false,
          errorMessage,
          capturedAt,
        },
        ss
      );
    }

    // 3. Persist seen command ID BEFORE reloading so this command can NEVER loop.
    markForceReloadCommandSeen(commandId, ls);

    // 4. Report outcome to admin (always reports save failures + success totals; capped at 1.5s).
    const reportPayload: ForceReloadReportPayload = {
      commandId,
      savedOk,
      errorMessage: savedOk ? null : errorMessage,
      page: (node.view || 'unknown').slice(0, 64),
      examId: node.examId ? node.examId.slice(0, 80) : null,
      mode: node.mode ? String(node.mode).slice(0, 32) : null,
      qid: node.qid ? node.qid.slice(0, 128) : null,
      clientId: getOrCreateForceReloadClientId(ls),
    };

    const reportTimeoutMs = deps.reportTimeoutMs ?? FORCE_RELOAD_REPORT_TIMEOUT_MS;
    if (deps.report) {
      try {
        await runWithTimeout(() => deps.report!(reportPayload), reportTimeoutMs, () => undefined);
      } catch {
        // Reporting failure must never prevent reload.
      }
    } else {
      await sendDefaultReport(reportPayload, deps);
    }

    // 5. Kick best-effort Service Worker update and ALWAYS reload.
    await triggerServiceWorkerUpdate(deps);
    deps.reload();

    return { executed: true, commandId, savedOk, errorMessage };
  } finally {
    inFlight.activeCommandId = null;
  }
}

/**
 * Starts polling `GET /api/force-reload` every 45s plus on initial boot,
 * `visibilitychange` (visible), and `pageshow`.
 * Skips auto-reload while `deps.isAdminPortal()` returns true.
 */
export function startForceReloadWatcher(deps: ForceReloadWatcherDeps): () => void {
  const ls = deps.localStorage !== undefined ? deps.localStorage : defaultLocalStorage();
  const doc =
    deps.documentTarget !== undefined
      ? deps.documentTarget
      : typeof document !== 'undefined'
        ? document
        : null;
  const win =
    deps.windowTarget !== undefined
      ? deps.windowTarget
      : typeof window !== 'undefined'
        ? window
        : null;
  const fetchFn =
    deps.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const pollIntervalMs = deps.pollIntervalMs ?? FORCE_RELOAD_POLL_INTERVAL_MS;
  const pollEndpoint = deps.pollEndpoint ?? '/api/force-reload';
  const inFlight = deps.inFlightState ?? defaultInFlightState;

  let stopped = false;
  let activeCheck: Promise<void> | null = null;

  const checkNow = (): Promise<void> => {
    if (stopped || !fetchFn || inFlight.activeCommandId !== null) {
      return Promise.resolve();
    }
    if (activeCheck) return activeCheck;

    activeCheck = (async () => {
      try {
        const res = await fetchFn(pollEndpoint, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok || stopped) return;
        const data: unknown = await res.json().catch(() => null);
        if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
        const rawCmd = (data as { command?: unknown }).command;
        if (typeof rawCmd !== 'object' || rawCmd === null || Array.isArray(rawCmd)) return;
        const cmdObj = rawCmd as Record<string, unknown>;
        const id = typeof cmdObj.id === 'string' ? cmdObj.id.trim() : '';
        const issuedAt = typeof cmdObj.issuedAt === 'number' ? cmdObj.issuedAt : 0;
        const reason = typeof cmdObj.reason === 'string' ? cmdObj.reason : '';
        if (!id || stopped) return;

        if (getSeenForceReloadCommandId(ls) === id) return;
        if (deps.isAdminPortal()) return;

        const command: PublicForceReloadCommand = { id, issuedAt, reason };
        deps.onCommandReceived?.(command);
        await handleForceReloadCommand(command, { ...deps, inFlightState: inFlight });
      } catch {
        // Polling errors are silently ignored; next interval/foreground will retry.
      } finally {
        activeCheck = null;
      }
    })();

    return activeCheck;
  };

  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'visible') {
      void checkNow();
    }
  };
  const onPageShow = () => {
    void checkNow();
  };

  doc?.addEventListener('visibilitychange', onVisibilityChange);
  win?.addEventListener('pageshow', onPageShow);

  const timer = setInterval(() => {
    void checkNow();
  }, Math.max(1_000, pollIntervalMs));

  // Initial check immediately on startup
  void checkNow();

  return () => {
    stopped = true;
    clearInterval(timer);
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
    win?.removeEventListener('pageshow', onPageShow);
  };
}
