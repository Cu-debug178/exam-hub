import type { ShelfSortMode, ShelfViewMode } from '../../shared/types';

/**
 * 首页科目书架动态排序（纯函数，可单测）。
 *
 * 规则：
 * - recent（默认）：双权重动态排序（0.65 用户最新访问 + 0.35 题库科目加入时间）；
 *   用户访问取刷题时间与进入访问时间的最大值（7 天半衰期），加入时间优先取显式 addedAt
 *   （14 天半衰期），无显式时间戳时按目录位置推导新鲜度（越靠后越新）。
 * - custom：完全按用户手动排的顺序；新科目（不在自定义列表里）按目录顺序补后面，
 *   已删除/隐藏的科目 id 直接忽略，不会让书架出现空位。
 * - default：目录原始顺序。
 * 置顶（pinned）在 recent/custom 下都排最前（按置顶先后），default 下不生效，
 * 保证「默认」真的是原始样子。科目内部结构（全量/题型书/模拟卷/低权重）不受影响。
 */

const DAY_MS = 86_400_000;
const ACCESS_DECAY_TAU = (7 * DAY_MS) / Math.LN2;
const ADDED_DECAY_TAU = (14 * DAY_MS) / Math.LN2;
const ACCESS_WEIGHT = 0.65;
const ADDED_WEIGHT = 0.35;
const SCORE_EPSILON = 1e-9;

export type ShelfVisitStorage = Pick<Storage, 'getItem' | 'setItem'>;
export const SUBJECT_VISITS_STORAGE_KEY = 'eh_subject_visits_v1';
const MAX_SUBJECT_VISITS = 64;
const MAX_SUBJECT_ID_LENGTH = 128;
const FORBIDDEN_VISIT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ShelfSortInput {
  mode: ShelfSortMode;
  /** 自定义顺序的科目 id 列表 */
  customOrder: readonly string[];
  /** 置顶科目 id 列表（先后即顺序） */
  pinned: readonly string[];
  /** 科目 id → 最近刷题时间戳（ms）；缺失/0 表示从未刷过 */
  lastActivityAt: ReadonlyMap<string, number>;
  /** 科目 id → 最近访问/进入时间戳（ms）；缺失/0 表示从未访问过 */
  lastVisitedAt?: ReadonlyMap<string, number>;
  /** 参考当前时间戳（ms），默认 Date.now() */
  nowMs?: number;
}

function positiveTimestamp(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function sortShelfSubjects<T extends { id: string; addedAt?: number }>(
  subjects: readonly T[],
  input: ShelfSortInput
): T[] {
  const catalogIndex = new Map(subjects.map((s, i) => [s.id, i]));
  const byCatalog = (a: T, b: T) => (catalogIndex.get(a.id) ?? 0) - (catalogIndex.get(b.id) ?? 0);

  if (input.mode === 'default') return [...subjects];

  const pinnedRank = new Map<string, number>();
  input.pinned.forEach((id, i) => {
    if (catalogIndex.has(id) && !pinnedRank.has(id)) pinnedRank.set(id, i);
  });
  const pinned = subjects.filter((s) => pinnedRank.has(s.id));
  pinned.sort((a, b) => (pinnedRank.get(a.id) ?? 0) - (pinnedRank.get(b.id) ?? 0));
  const rest = subjects.filter((s) => !pinnedRank.has(s.id));

  if (input.mode === 'custom') {
    const customRank = new Map<string, number>();
    input.customOrder.forEach((id, i) => {
      if (catalogIndex.has(id) && !customRank.has(id)) customRank.set(id, i);
    });
    rest.sort((a, b) => {
      const ra = customRank.get(a.id);
      const rb = customRank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return byCatalog(a, b);
    });
  } else {
    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const totalCount = subjects.length;
    const scoreMap = new Map<string, { score: number; lastAccessAt: number; index: number }>();

    for (const subject of rest) {
      const index = catalogIndex.get(subject.id) ?? 0;
      const lastAccessAt = Math.max(
        positiveTimestamp(input.lastActivityAt.get(subject.id)),
        positiveTimestamp(input.lastVisitedAt?.get(subject.id))
      );
      const accessScore =
        lastAccessAt <= 0
          ? 0
          : Math.exp(-Math.max(0, nowMs - lastAccessAt) / ACCESS_DECAY_TAU);

      const addedAt = positiveTimestamp(subject.addedAt);
      const addedScore =
        addedAt > 0
          ? Math.exp(-Math.max(0, nowMs - addedAt) / ADDED_DECAY_TAU)
          : totalCount > 1
            ? index / (totalCount - 1)
            : 1;

      scoreMap.set(subject.id, {
        score: ACCESS_WEIGHT * accessScore + ADDED_WEIGHT * addedScore,
        lastAccessAt,
        index,
      });
    }

    rest.sort((a, b) => {
      const ma = scoreMap.get(a.id)!;
      const mb = scoreMap.get(b.id)!;
      if (Math.abs(ma.score - mb.score) > SCORE_EPSILON) {
        return mb.score - ma.score;
      }
      if (ma.lastAccessAt !== mb.lastAccessAt) {
        return mb.lastAccessAt - ma.lastAccessAt;
      }
      return ma.index - mb.index;
    });
  }
  return [...pinned, ...rest];
}

function resolveVisitStorage(storage?: ShelfVisitStorage | null): ShelfVisitStorage | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function capSubjectVisits(entries: Map<string, number>): Record<string, number> {
  const sorted = [...entries.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_SUBJECT_VISITS);
  return Object.fromEntries(sorted);
}

/** 读取本机科目访问时间记录（仅存本地，用于双权重排序）。存储不可用或损坏时静默回退空对象。 */
export function readSubjectVisits(storage?: ShelfVisitStorage | null): Record<string, number> {
  const target = resolveVisitStorage(storage);
  if (!target) return {};
  let raw: string | null = null;
  try {
    raw = target.getItem(SUBJECT_VISITS_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

  const clean = new Map<string, number>();
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const id = rawKey.trim();
    if (!id || id.length > MAX_SUBJECT_ID_LENGTH || FORBIDDEN_VISIT_KEYS.has(id)) continue;
    const ts = positiveTimestamp(rawVal);
    if (ts <= 0) continue;
    const floored = Math.floor(ts);
    if (floored > 0) {
      clean.set(id, Math.max(clean.get(id) ?? 0, floored));
    }
  }
  return capSubjectVisits(clean);
}

/** 记录一次科目进入/访问并安全持久化到本机存储，最多保留最近访问的 64 条。 */
export function recordSubjectVisit(
  subjectId: string,
  nowMs?: number,
  storage?: ShelfVisitStorage | null
): Record<string, number> {
  const current = readSubjectVisits(storage);
  const id = typeof subjectId === 'string' ? subjectId.trim() : '';
  if (!id || id.length > MAX_SUBJECT_ID_LENGTH || FORBIDDEN_VISIT_KEYS.has(id)) {
    return current;
  }

  const tsRaw = positiveTimestamp(nowMs);
  const ts = Math.floor(tsRaw > 0 ? tsRaw : Date.now());
  if (ts <= 0) return current;

  const entries = new Map<string, number>(Object.entries(current));
  entries.set(id, Math.max(entries.get(id) ?? 0, ts));
  const next = capSubjectVisits(entries);

  const target = resolveVisitStorage(storage);
  if (target) {
    try {
      target.setItem(SUBJECT_VISITS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 隐私模式或配额受限时保持内存返回值，不阻塞导航。
    }
  }
  return next;
}

/** 把科目在当前可见顺序里移动一格，返回新的完整自定义顺序（供持久化）。 */
export function moveShelfSubject(
  visibleOrder: readonly string[],
  subjectId: string,
  delta: -1 | 1
): string[] {
  const next = [...visibleOrder];
  const from = next.indexOf(subjectId);
  if (from < 0) return next;
  const to = from + delta;
  if (to < 0 || to >= next.length) return next;
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

/** 拖拽落点：把 subjectId 移到 targetId 之前/之后，返回新的完整自定义顺序。 */
export function dropShelfSubject(
  visibleOrder: readonly string[],
  subjectId: string,
  targetId: string,
  after: boolean
): string[] {
  if (subjectId === targetId) return [...visibleOrder];
  const next = visibleOrder.filter((id) => id !== subjectId);
  const targetIndex = next.indexOf(targetId);
  if (targetIndex < 0) return [...visibleOrder];
  next.splice(after ? targetIndex + 1 : targetIndex, 0, subjectId);
  return next;
}

export function toggleShelfPinned(pinned: readonly string[], subjectId: string): string[] {
  return pinned.includes(subjectId)
    ? pinned.filter((id) => id !== subjectId)
    : [...pinned, subjectId];
}

/** 清洗持久化的 id 列表：去空白、去重、限长，防旧数据/跨端脏数据撑爆 filter_json。 */
export function sanitizeShelfIds(raw: unknown, max = 64): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && id.length <= 128 && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

export function sanitizeShelfSortMode(raw: unknown): ShelfSortMode {
  return raw === 'custom' || raw === 'default' || raw === 'recent' ? raw : 'recent';
}

export function sanitizeShelfViewMode(raw: unknown): ShelfViewMode | undefined {
  if (raw === 'carousel' || raw === 'spines' || raw === 'stack') return raw;
  // 兼容旧版同步/本地缓存中的平铺网格值，平滑迁移到书脊陈列。
  if (raw === 'grid') return 'spines';
  return undefined;
}

/** 显式选择始终优先生效；未指定时墨水屏回退书脊陈列，其余默认 3D 书架。 */
export function resolveShelfViewMode(
  mode: ShelfViewMode | undefined,
  isEink: boolean
): ShelfViewMode {
  return mode ?? (isEink ? 'spines' : 'carousel');
}
