import type { QuestionStateRecord } from '../../shared/types';

/**
 * Compact per-(user, exam) bucket tuple format stored in `user_exam_states.states_json`:
 *   [correct (0|1), isMistake (0|1), isMastered (0|1), updatedAt (ms), version (int)]
 *
 * Why compact arrays:
 * - Cuts JSON size by ~70% compared to repeated object keys (~28 B/question vs ~95 B/question),
 *   so 658 questions fit in ~18 KiB (well below D1's 2 MB max row size).
 * - D1 bills 1 row write whether a row is 1 KB or 100 KB.
 */
export type CompactQuestionTuple = [0 | 1, 0 | 1, 0 | 1, number, number];
export type QuestionBucketMap = Map<string, CompactQuestionTuple>;

export interface BucketAggregates {
  doneCount: number;
  correctCount: number;
  mistakeCount: number;
  masteredCount: number;
  updatedAt: number;
  version: number;
}

export interface BucketMergeResult extends BucketAggregates {
  map: QuestionBucketMap;
  changedCount: number;
  nextVersion: number;
}

export function parseBucketStates(rawJson: string | null | undefined): QuestionBucketMap {
  const map: QuestionBucketMap = new Map();
  if (!rawJson || rawJson === '{}') return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
  for (const [qid, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!qid || !Array.isArray(value) || value.length < 5) continue;
    const r = value[0] ? 1 : 0;
    const m = value[1] ? 1 : 0;
    const d = value[2] ? 1 : 0;
    const updatedAt = typeof value[3] === 'number' && Number.isFinite(value[3]) && value[3] >= 0 ? Math.floor(value[3]) : 0;
    const version = typeof value[4] === 'number' && Number.isFinite(value[4]) && value[4] >= 0 ? Math.floor(value[4]) : 0;
    map.set(qid, [r, m, d, updatedAt, version]);
  }
  return map;
}

export function serializeBucketStates(map: QuestionBucketMap): string {
  if (map.size === 0) return '{}';
  const obj: Record<string, CompactQuestionTuple> = Object.create(null);
  for (const [qid, tuple] of map) {
    obj[qid] = tuple;
  }
  return JSON.stringify(obj);
}

export function computeBucketAggregates(map: QuestionBucketMap): BucketAggregates {
  let doneCount = 0;
  let correctCount = 0;
  let mistakeCount = 0;
  let masteredCount = 0;
  let updatedAt = 0;
  let version = 0;
  for (const tuple of map.values()) {
    doneCount += 1;
    if (tuple[0]) correctCount += 1;
    if (tuple[1]) mistakeCount += 1;
    if (tuple[2]) masteredCount += 1;
    if (tuple[3] > updatedAt) updatedAt = tuple[3];
    if (tuple[4] > version) version = tuple[4];
  }
  return { doneCount, correctCount, mistakeCount, masteredCount, updatedAt, version };
}

/**
 * Merges incoming per-question changes into an existing exam bucket using strict per-question LWW.
 *
 * Conflict rules match legacy `question_states`:
 * - Within the same incoming batch, latest `updatedAt` wins (`>=` so later entry breaks ties).
 * - Against existing stored state:
 *   - `legacy = true` (one-time v1 import): insert only if `qid` does not exist.
 *   - `legacy = false`: update when `updatedAt > existing` OR (`updatedAt === existing` AND any flag differs).
 *   - Identical replays are skipped with 0 version bump and 0 `changedCount`.
 */
export function mergeBucketChanges(
  existing: QuestionBucketMap,
  incoming: readonly QuestionStateRecord[],
  startVersion: number,
  options?: { legacy?: boolean }
): BucketMergeResult {
  const legacy = options?.legacy === true;
  const deduped = new Map<string, QuestionStateRecord>();
  for (const change of incoming) {
    const prev = deduped.get(change.qid);
    if (!prev || change.updatedAt >= prev.updatedAt) {
      deduped.set(change.qid, change);
    }
  }

  let nextVersion = startVersion;
  let changedCount = 0;
  const map: QuestionBucketMap = new Map(existing);

  for (const change of deduped.values()) {
    const r: 0 | 1 = change.result === 'correct' ? 1 : 0;
    const m: 0 | 1 = change.isMistake ? 1 : 0;
    const d: 0 | 1 = change.isMastered ? 1 : 0;
    const updatedAt = Math.floor(change.updatedAt);

    const cur = map.get(change.qid);
    if (legacy && cur) continue;

    const shouldApply =
      !cur ||
      updatedAt > cur[3] ||
      (updatedAt === cur[3] && (r !== cur[0] || m !== cur[1] || d !== cur[2]));

    if (!shouldApply) continue;

    nextVersion += 1;
    map.set(change.qid, [r, m, d, updatedAt, nextVersion]);
    changedCount += 1;
  }

  const aggs = computeBucketAggregates(map);
  return {
    map,
    changedCount,
    nextVersion,
    ...aggs,
  };
}

export function decodeBucketEntry(
  examId: string,
  qid: string,
  tuple: CompactQuestionTuple,
  includeVersion: boolean
): QuestionStateRecord & { version?: number } {
  return {
    examId,
    qid,
    result: tuple[0] === 1 ? 'correct' : 'other',
    isMistake: tuple[1] === 1,
    isMastered: tuple[2] === 1,
    updatedAt: tuple[3],
    ...(includeVersion ? { version: tuple[4] } : {}),
  };
}
