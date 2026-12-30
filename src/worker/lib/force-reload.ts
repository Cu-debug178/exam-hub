import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { adminConfig } from '../db/schema';
import type { WorkerBindings } from '../types';
import { randomHex } from './crypto';
import { getD1BudgetState, isD1BudgetExhausted } from './d1-budget';
import { logWorkerError } from './error-log';

export interface ForceReloadCommand {
  id: string;
  issuedAt: number;
  reason: string;
  issuedBy: string;
}

export interface ForceReloadReport {
  commandId: string;
  savedOk: boolean;
  errorMessage: string | null;
  page: string;
  examId: string | null;
  mode: string | null;
  qid: string | null;
  userId: number | null;
  username: string | null;
  clientId: string;
  reportedAt: number;
}

export interface ForceReloadSummary {
  totalReported: number;
  savedOkCount: number;
  savedFailedCount: number;
}

export interface ForceReloadAdminView {
  command: ForceReloadCommand | null;
  summary: ForceReloadSummary;
  reports: ForceReloadReport[];
}

export interface PublicForceReloadCommand {
  id: string;
  issuedAt: number;
  reason: string;
}

interface StoredForceReloadState {
  command: ForceReloadCommand | null;
  recentCommandIds: string[];
  summary: ForceReloadSummary;
  reports: ForceReloadReport[];
  /** Deduplication map of clientId -> savedOk for the active command so retries never inflate counts. */
  reportedClients: Record<string, boolean>;
}

export interface ForceReloadReportInput {
  commandId: string;
  savedOk: boolean;
  errorMessage: string | null;
  page: string;
  examId: string | null;
  mode: string | null;
  qid: string | null;
  userId: number | null;
  username: string | null;
  clientId: string;
  reportedAt?: number;
}

export const FORCE_RELOAD_KV_KEY = 'force_reload_state_v1';
export const FORCE_RELOAD_D1_KEY = 'force_reload';
export const MAX_FORCE_RELOAD_REPORTS = 100;
const MAX_RECENT_COMMAND_IDS = 5;
const MAX_REPORTED_CLIENTS = 5000;
const CACHE_TTL_MS = 10_000;

interface CacheEntry {
  source: unknown;
  fetchedAt: number;
  state: StoredForceReloadState;
}

let isolateCache: CacheEntry | null = null;
let memoryFallbackState: StoredForceReloadState = emptyState();

function emptySummary(): ForceReloadSummary {
  return { totalReported: 0, savedOkCount: 0, savedFailedCount: 0 };
}

function emptyState(): StoredForceReloadState {
  return {
    command: null,
    recentCommandIds: [],
    summary: emptySummary(),
    reports: [],
    reportedClients: {},
  };
}

function cloneState(state: StoredForceReloadState): StoredForceReloadState {
  return {
    command: state.command ? { ...state.command } : null,
    recentCommandIds: [...state.recentCommandIds],
    summary: { ...state.summary },
    reports: state.reports.map((r) => ({ ...r })),
    reportedClients: { ...state.reportedClients },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeBoundedText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function sanitizeOptionalText(value: unknown, maxLen: number): string | null {
  const clean = sanitizeBoundedText(value, maxLen);
  return clean.length > 0 ? clean : null;
}

function parseCommand(raw: unknown): ForceReloadCommand | null {
  if (!isPlainRecord(raw)) return null;
  const id = sanitizeBoundedText(raw.id, 80);
  const issuedAt =
    typeof raw.issuedAt === 'number' && Number.isFinite(raw.issuedAt) && raw.issuedAt > 0
      ? Math.floor(raw.issuedAt)
      : 0;
  if (!id || !issuedAt) return null;
  return {
    id,
    issuedAt,
    reason: sanitizeBoundedText(raw.reason, 160),
    issuedBy: sanitizeBoundedText(raw.issuedBy, 64) || 'admin',
  };
}

function parseReport(raw: unknown): ForceReloadReport | null {
  if (!isPlainRecord(raw)) return null;
  const commandId = sanitizeBoundedText(raw.commandId, 80);
  const clientId = sanitizeBoundedText(raw.clientId, 80);
  if (!commandId || !clientId || typeof raw.savedOk !== 'boolean') return null;
  const reportedAt =
    typeof raw.reportedAt === 'number' && Number.isFinite(raw.reportedAt) && raw.reportedAt > 0
      ? Math.floor(raw.reportedAt)
      : 0;
  const userId =
    typeof raw.userId === 'number' && Number.isSafeInteger(raw.userId) && raw.userId > 0
      ? raw.userId
      : null;
  return {
    commandId,
    savedOk: raw.savedOk,
    errorMessage: raw.savedOk ? null : sanitizeOptionalText(raw.errorMessage, 240),
    page: sanitizeBoundedText(raw.page, 64) || 'unknown',
    examId: sanitizeOptionalText(raw.examId, 80),
    mode: sanitizeOptionalText(raw.mode, 32),
    qid: sanitizeOptionalText(raw.qid, 128),
    userId,
    username: sanitizeOptionalText(raw.username, 64),
    clientId,
    reportedAt,
  };
}

/**
 * Enforces the 100-entry ring buffer while prioritizing failure reports (`savedOk === false`)
 * so save failure details are never evicted by subsequent success reports.
 */
function compactReports(reports: ForceReloadReport[]): ForceReloadReport[] {
  const failures: ForceReloadReport[] = [];
  const successes: ForceReloadReport[] = [];
  for (const r of reports) {
    if (r.savedOk) successes.push(r);
    else failures.push(r);
  }
  failures.sort((a, b) => b.reportedAt - a.reportedAt);
  successes.sort((a, b) => b.reportedAt - a.reportedAt);

  const keptFailures = failures.slice(0, MAX_FORCE_RELOAD_REPORTS);
  const remainingSlots = Math.max(0, MAX_FORCE_RELOAD_REPORTS - keptFailures.length);
  const keptSuccesses = successes.slice(0, remainingSlots);
  return [...keptFailures, ...keptSuccesses];
}

function parseStoredState(raw: string | null): StoredForceReloadState {
  if (!raw) return emptyState();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return emptyState();

    const command = parseCommand(parsed.command);
    const recentCommandIds: string[] = [];
    if (Array.isArray(parsed.recentCommandIds)) {
      for (const item of parsed.recentCommandIds) {
        const clean = sanitizeBoundedText(item, 80);
        if (clean && !recentCommandIds.includes(clean)) recentCommandIds.push(clean);
      }
    }
    if (command && !recentCommandIds.includes(command.id)) {
      recentCommandIds.unshift(command.id);
    }

    const rawReports = Array.isArray(parsed.reports) ? parsed.reports : [];
    const reports = compactReports(
      rawReports.map(parseReport).filter((r): r is ForceReloadReport => r !== null)
    );

    const rawSummary = isPlainRecord(parsed.summary) ? parsed.summary : {};
    const nonNeg = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
    const summary: ForceReloadSummary = {
      totalReported: nonNeg(rawSummary.totalReported),
      savedOkCount: nonNeg(rawSummary.savedOkCount),
      savedFailedCount: nonNeg(rawSummary.savedFailedCount),
    };

    const reportedClients: Record<string, boolean> = {};
    if (isPlainRecord(parsed.reportedClients)) {
      let count = 0;
      for (const [cid, ok] of Object.entries(parsed.reportedClients)) {
        if (count >= MAX_REPORTED_CLIENTS) break;
        const cleanCid = sanitizeBoundedText(cid, 80);
        if (cleanCid && typeof ok === 'boolean') {
          reportedClients[cleanCid] = ok;
          count += 1;
        }
      }
    }
    for (const r of reports) {
      if (command && r.commandId === command.id && !(r.clientId in reportedClients)) {
        reportedClients[r.clientId] = r.savedOk;
      }
    }

    return {
      command,
      recentCommandIds: recentCommandIds.slice(0, MAX_RECENT_COMMAND_IDS),
      summary,
      reports,
      reportedClients,
    };
  } catch {
    return emptyState();
  }
}

function resolveCacheSource(env: WorkerBindings): unknown {
  return env.OPS_KV ?? env.DB ?? 'memory';
}

async function readStateFromBackingStore(env: WorkerBindings): Promise<StoredForceReloadState> {
  // Primary: OPS_KV (0 D1 reads/writes in production, safe under 90% D1 cutoff)
  if (env.OPS_KV) {
    try {
      const raw = await env.OPS_KV.get(FORCE_RELOAD_KV_KEY);
      return parseStoredState(raw);
    } catch (err) {
      logWorkerError('admin-config-read', err, '/api/force-reload');
      return cloneState(memoryFallbackState);
    }
  }

  // Fallback when OPS_KV is unbound (local dev / SQLite tests): D1 admin_config row
  const budget = await getD1BudgetState(env);
  if (env.DB && !isD1BudgetExhausted(budget)) {
    try {
      const db = drizzle(env.DB);
      const row = await db
        .select({ valueJson: adminConfig.valueJson })
        .from(adminConfig)
        .where(eq(adminConfig.key, FORCE_RELOAD_D1_KEY))
        .get();
      return parseStoredState(row?.valueJson ?? null);
    } catch (err) {
      logWorkerError('admin-config-read', err, '/api/force-reload');
      return cloneState(memoryFallbackState);
    }
  }

  return cloneState(memoryFallbackState);
}

async function writeStateToBackingStore(
  env: WorkerBindings,
  state: StoredForceReloadState
): Promise<void> {
  const serialized = JSON.stringify(state);
  memoryFallbackState = cloneState(state);

  if (env.OPS_KV) {
    try {
      await env.OPS_KV.put(FORCE_RELOAD_KV_KEY, serialized);
    } catch (err) {
      logWorkerError('worker-error', err, '/api/force-reload');
    }
    return;
  }

  const budget = await getD1BudgetState(env);
  if (env.DB && !isD1BudgetExhausted(budget)) {
    try {
      const now = Date.now();
      const db = drizzle(env.DB);
      await db
        .insert(adminConfig)
        .values({
          key: FORCE_RELOAD_D1_KEY,
          valueJson: serialized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: adminConfig.key,
          set: {
            valueJson: serialized,
            updatedAt: now,
          },
        });
    } catch (err) {
      logWorkerError('worker-error', err, '/api/force-reload');
    }
  }
}

async function loadState(
  env: WorkerBindings,
  options?: { fresh?: boolean; nowMs?: number }
): Promise<StoredForceReloadState> {
  const now = options?.nowMs ?? Date.now();
  const source = resolveCacheSource(env);

  if (
    !options?.fresh &&
    isolateCache &&
    isolateCache.source === source &&
    now - isolateCache.fetchedAt < CACHE_TTL_MS
  ) {
    return cloneState(isolateCache.state);
  }

  const state = await readStateFromBackingStore(env);
  isolateCache = { source, fetchedAt: now, state: cloneState(state) };
  return state;
}

function updateIsolateCache(env: WorkerBindings, state: StoredForceReloadState): void {
  isolateCache = {
    source: resolveCacheSource(env),
    fetchedAt: Date.now(),
    state: cloneState(state),
  };
}

/** 仅用于测试：清空本 isolate 缓存与内存回退状态。 */
export function resetForceReloadCacheForTests(): void {
  isolateCache = null;
  memoryFallbackState = emptyState();
}

/** Public poll view (uses 10s isolate read cache; omits `issuedBy`). */
export async function getPublicForceReloadCommand(
  env: WorkerBindings
): Promise<PublicForceReloadCommand | null> {
  const state = await loadState(env);
  if (!state.command) return null;
  return {
    id: state.command.id,
    issuedAt: state.command.issuedAt,
    reason: state.command.reason,
  };
}

/** Admin inspection view (always reads fresh backing store state). */
export async function getAdminForceReloadState(
  env: WorkerBindings
): Promise<ForceReloadAdminView> {
  const state = await loadState(env, { fresh: true });
  return {
    command: state.command ? { ...state.command } : null,
    summary: { ...state.summary },
    reports: state.reports.map((r) => ({ ...r })),
  };
}

/** Issues a new force-reload command, resetting counters & report ring buffer for the new command. */
export async function issueForceReloadCommand(
  env: WorkerBindings,
  params: { reason?: string; issuedBy: string }
): Promise<ForceReloadCommand> {
  const prev = await loadState(env, { fresh: true });
  const now = Date.now();
  const command: ForceReloadCommand = {
    id: `fr-${now}-${randomHex(4)}`,
    issuedAt: now,
    reason: sanitizeBoundedText(params.reason ?? '', 160),
    issuedBy: sanitizeBoundedText(params.issuedBy, 64) || 'admin',
  };

  const recentCommandIds = [
    command.id,
    ...prev.recentCommandIds.filter((id) => id !== command.id),
  ].slice(0, MAX_RECENT_COMMAND_IDS);

  const nextState: StoredForceReloadState = {
    command,
    recentCommandIds,
    summary: emptySummary(),
    reports: [],
    reportedClients: {},
  };

  // Invalidate before write, then populate immediately on completion.
  isolateCache = null;
  await writeStateToBackingStore(env, nextState);
  updateIsolateCache(env, nextState);
  return command;
}

/** Validates and records a client force-reload report with per-(commandId, clientId) deduplication. */
export async function recordForceReloadReport(
  env: WorkerBindings,
  input: ForceReloadReportInput
): Promise<{ ok: true; deduplicated?: boolean; stale?: boolean } | { ok: false; error: string }> {
  const commandId = sanitizeBoundedText(input.commandId, 80);
  if (!commandId) {
    return { ok: false, error: '缺少有效的刷新指令 ID' };
  }

  const state = await loadState(env, { fresh: true });
  const isActive = state.command !== null && state.command.id === commandId;
  const isRecent = state.recentCommandIds.includes(commandId);

  if (!isActive && !isRecent) {
    return { ok: false, error: '无效或已过期的刷新指令 ID' };
  }

  // Late report for a recently superseded command: accept cleanly without polluting new command metrics.
  if (!isActive) {
    return { ok: true, stale: true };
  }

  const clientId = sanitizeBoundedText(input.clientId, 80) || `anon-${randomHex(6)}`;
  if (Object.prototype.hasOwnProperty.call(state.reportedClients, clientId)) {
    return { ok: true, deduplicated: true };
  }

  const report: ForceReloadReport = {
    commandId,
    savedOk: input.savedOk,
    errorMessage: input.savedOk ? null : sanitizeOptionalText(input.errorMessage, 240),
    page: sanitizeBoundedText(input.page, 64) || 'unknown',
    examId: sanitizeOptionalText(input.examId, 80),
    mode: sanitizeOptionalText(input.mode, 32),
    qid: sanitizeOptionalText(input.qid, 128),
    userId: input.userId,
    username: sanitizeOptionalText(input.username, 64),
    clientId,
    reportedAt:
      typeof input.reportedAt === 'number' && Number.isFinite(input.reportedAt) && input.reportedAt > 0
        ? Math.floor(input.reportedAt)
        : Date.now(),
  };

  const nextClients = { ...state.reportedClients };
  if (Object.keys(nextClients).length < MAX_REPORTED_CLIENTS) {
    nextClients[clientId] = report.savedOk;
  }

  const nextSummary: ForceReloadSummary = {
    totalReported: state.summary.totalReported + 1,
    savedOkCount: state.summary.savedOkCount + (report.savedOk ? 1 : 0),
    savedFailedCount: state.summary.savedFailedCount + (report.savedOk ? 0 : 1),
  };

  const nextReports = compactReports([report, ...state.reports]);

  const nextState: StoredForceReloadState = {
    ...state,
    summary: nextSummary,
    reports: nextReports,
    reportedClients: nextClients,
  };

  isolateCache = null;
  await writeStateToBackingStore(env, nextState);
  updateIsolateCache(env, nextState);
  return { ok: true };
}
