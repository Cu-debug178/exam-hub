import type { ShelfSortMode, ShelfViewMode } from '../../shared/types';

/**
 * 首页科目书架动态排序（纯函数，可单测）。
 *
 * 规则（Cu 2026-12-26）：书架顺序根据最近刷题动态调整，并支持自定义。
 * - recent（默认）：最近刷过的科目排前面；从未刷过的保持目录顺序垫底。
 * - custom：完全按用户手动排的顺序；新科目（不在自定义列表里）按目录顺序补后面，
 *   已删除/隐藏的科目 id 直接忽略，不会让书架出现空位。
 * - default：目录原始顺序。
 * 置顶（pinned）在 recent/custom 下都排最前（按置顶先后），default 下不生效，
 * 保证「默认」真的是原始样子。科目内部结构（全量/题型书/模拟卷/低权重）不受影响。
 */

export interface ShelfSortInput {
  mode: ShelfSortMode;
  /** 自定义顺序的科目 id 列表 */
  customOrder: readonly string[];
  /** 置顶科目 id 列表（先后即顺序） */
  pinned: readonly string[];
  /** 科目 id → 最近刷题时间戳（ms）；缺失/0 表示从未刷过 */
  lastActivityAt: ReadonlyMap<string, number>;
}

export function sortShelfSubjects<T extends { id: string }>(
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
    // recent：有活动记录的按时间倒序在前；同时间/无记录回退目录顺序，避免抖动。
    rest.sort((a, b) => {
      const ta = input.lastActivityAt.get(a.id) ?? 0;
      const tb = input.lastActivityAt.get(b.id) ?? 0;
      if (ta !== tb) return tb - ta;
      return byCatalog(a, b);
    });
  }
  return [...pinned, ...rest];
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
  return raw === 'carousel' || raw === 'grid' ? raw : undefined;
}

/** 显式选择始终优先生效；未指定时墨水屏回退经典网格，其余默认 3D 书架。 */
export function resolveShelfViewMode(
  mode: ShelfViewMode | undefined,
  isEink: boolean
): ShelfViewMode {
  return mode ?? (isEink ? 'grid' : 'carousel');
}
