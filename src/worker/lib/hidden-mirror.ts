import { normalizeHiddenQuestions, normalizePartialKeySubjects } from '../../shared/visibility';
import type { WorkerBindings } from '../types';
import { logWorkerError } from './error-log';

export const HIDDEN_ITEMS_MIRROR_KV_KEY = 'ops:hidden_items_mirror';

export interface HiddenItemsMirror {
  hiddenSubjects: string[];
  hiddenBanks: string[];
  hiddenTopics: Record<string, string[]>;
  hiddenQuestions: Record<string, string[]>;
  partialKeySubjects: string[];
  keyLockedSubjects: string[];
  updatedAt: number;
}

const MIRROR_CACHE_TTL_MS = 60_000;

interface CachedMirrorEntry {
  fetchedAt: number;
  value: HiddenItemsMirror | null;
}

let mirrorCache: CachedMirrorEntry | null = null;
// Local dev fallback when OPS_KV is unbound.
let memoryMirror: HiddenItemsMirror | null = null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean)
    )
  );
}

function normalizeTopicsMap(raw: unknown): Record<string, string[]> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [bankId, topics] of Object.entries(raw)) {
    const cleanBankId = bankId.trim();
    if (!cleanBankId || !Array.isArray(topics)) continue;
    const cleanTopics = normalizeStringArray(topics);
    if (cleanTopics.length > 0) {
      out[cleanBankId] = cleanTopics;
    }
  }
  return out;
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table/i.test(msg);
}

function parseMirror(raw: unknown): HiddenItemsMirror | null {
  if (!isPlainRecord(raw)) return null;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
      ? Math.floor(raw.updatedAt)
      : 0;
  return {
    hiddenSubjects: normalizeStringArray(raw.hiddenSubjects),
    hiddenBanks: normalizeStringArray(raw.hiddenBanks),
    hiddenTopics: normalizeTopicsMap(raw.hiddenTopics),
    hiddenQuestions: normalizeHiddenQuestions(raw.hiddenQuestions),
    partialKeySubjects: normalizePartialKeySubjects(raw.partialKeySubjects),
    keyLockedSubjects: normalizeStringArray(raw.keyLockedSubjects),
    updatedAt,
  };
}

function cloneMirror(mirror: HiddenItemsMirror): HiddenItemsMirror {
  return structuredClone(mirror);
}

/**
 * Mirrors `admin_config` visibility rules (`global`) and `subject_keys` subject IDs
 * into `OPS_KV` (`ops:hidden_items_mirror`) so D1 degraded/outage fallback never
 * leaks hidden subjects, banks, topics, or single questions. Best-effort: never throws.
 */
export async function syncHiddenItemsMirror(env: WorkerBindings): Promise<void> {
  if (!env.DB) return;
  try {
    let rawConfig: Record<string, unknown> = {};
    let configUpdatedAt = 0;
    try {
      const row = await env.DB.prepare(
        "SELECT value_json, updated_at FROM admin_config WHERE key = 'global'"
      ).first<{ value_json: string; updated_at: number }>();
      if (row?.value_json) {
        const parsed: unknown = JSON.parse(row.value_json);
        if (isPlainRecord(parsed)) {
          rawConfig = parsed;
          configUpdatedAt = Number(row.updated_at || 0);
        }
      }
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }

    let keyLockedSubjects: string[] = [];
    try {
      const keyRows = await env.DB.prepare(
        'SELECT subject_id FROM subject_keys ORDER BY subject_id'
      ).all<{ subject_id: string }>();
      keyLockedSubjects = normalizeStringArray((keyRows.results ?? []).map((r) => r.subject_id));
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }

    const mirror: HiddenItemsMirror = {
      hiddenSubjects: normalizeStringArray(rawConfig.hiddenSubjects),
      hiddenBanks: normalizeStringArray(rawConfig.hiddenBanks),
      hiddenTopics: normalizeTopicsMap(rawConfig.hiddenTopics),
      hiddenQuestions: normalizeHiddenQuestions(rawConfig.hiddenQuestions),
      partialKeySubjects: normalizePartialKeySubjects(rawConfig.partialKeySubjects),
      keyLockedSubjects,
      updatedAt: Math.max(Date.now(), configUpdatedAt),
    };

    if (env.OPS_KV) {
      await env.OPS_KV.put(HIDDEN_ITEMS_MIRROR_KV_KEY, JSON.stringify(mirror));
    } else {
      memoryMirror = cloneMirror(mirror);
    }
    mirrorCache = null;
  } catch (err) {
    logWorkerError('admin-config-read', err, 'hidden-mirror-sync');
  }
}

/**
 * Reads the `OPS_KV` hidden-items mirror with a 60s isolate cache.
 * Never throws; returns `null` when unavailable or uninitialized.
 */
export async function readHiddenItemsMirror(
  env: WorkerBindings,
  now = Date.now()
): Promise<HiddenItemsMirror | null> {
  if (!env.OPS_KV) {
    return memoryMirror ? cloneMirror(memoryMirror) : null;
  }

  if (mirrorCache && now >= mirrorCache.fetchedAt && now - mirrorCache.fetchedAt < MIRROR_CACHE_TTL_MS) {
    return mirrorCache.value ? cloneMirror(mirrorCache.value) : null;
  }

  try {
    const raw = await env.OPS_KV.get(HIDDEN_ITEMS_MIRROR_KV_KEY);
    const parsed = raw ? parseMirror(JSON.parse(raw)) : null;
    mirrorCache = { fetchedAt: now, value: parsed };
    return parsed ? cloneMirror(parsed) : null;
  } catch (err) {
    logWorkerError('admin-config-read', err, 'hidden-mirror-read');
    return null;
  }
}
