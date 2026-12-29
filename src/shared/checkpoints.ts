import { isStudyLabelId } from './study-labels';
import { FILTER_QUESTION_TYPES, type CheckpointSlot, type CheckpointSummary, type QuizCheckpoint, type QuizSeeds } from './types';

export const CHECKPOINT_SLOTS = [1, 2, 3] as const;
export const CHECKPOINT_BYTES = 512 * 1024;
export const CHECKPOINT_NAME_LENGTH = 64;

export function checkpointSummary(slot: CheckpointSlot, s: QuizCheckpoint): CheckpointSummary {
  let correct = 0;
  let other = 0;
  for (const id of s.currentSetIds) {
    const outcome = s.mode === 'recite' ? s.states[id]?.result : s.drafts[id]?.setOutcome;
    if (outcome === 'correct') correct++;
    if (outcome === 'other') other++;
  }
  return {
    slot, name: s.name, savedAt: s.savedAt, subjectName: s.subjectName, bankTitle: s.bankTitle,
    bookType: s.bookType, mode: s.mode, currentIndex: s.currentIndex,
    total: s.currentSetIds.length, answered: correct + other, correct, other,
  };
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const uint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const label = (v: unknown, max = 512): v is string => typeof v === 'string' && !!v.trim() && v.length <= max;
const id = (v: unknown): v is string => label(v, 128) && !Object.hasOwn(Object.prototype, v) && !v.includes('\u001f');
const types = new Set<string>(FILTER_QUESTION_TYPES);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every(id) && new Set(v).size === v.length;
const bool = (v: unknown) => typeof v === 'boolean';
const flags = (v: Record<string, unknown>, keys: string[]) => keys.every((k) => bool(v[k]));

export function validSeeds(v: unknown): v is QuizSeeds {
  return object(v) && label(v.pool, 64) && label(v.order, 64) && label(v.options, 64);
}

export function validCheckpointFilter(f: unknown): f is QuizCheckpoint['filter'] {
  return object(f) && [f.includeTypes, f.excludeTypes].every((a) => strings(a) && a.every((t) => types.has(t))) &&
    strings(f.examTags) && strings(f.topics) && f.examTags.length <= 200 && f.topics.length <= 200 &&
    uint(f.batchSize) && f.batchSize <= 9999 && uint(f.masteryThreshold) && f.masteryThreshold <= 3 &&
    (f.practiceOrder === 'by-type' || f.practiceOrder === 'random' || f.practiceOrder === 'by-type-topic') &&
    flags(f, ['skipMastered', 'shuffleOptions', 'autoNextOnCorrect']);
}

function validDraft(d: unknown): boolean {
  return object(d) && flags(d, ['isAnswerVisible', 'hasPeeked', 'hasAnswered', 'isNextLocked', 'blankFailedOnce', 'markedMasteredOnVisit']) &&
    (d.lastSubmissionCorrect === null || bool(d.lastSubmissionCorrect)) &&
    strings(d.selectedOptions) && strings(d.blankInputs) && typeof d.shortDraft === 'string' &&
    Array.isArray(d.wrongBlankIndices) && d.wrongBlankIndices.every(uint) && (d.streakBase === null || uint(d.streakBase)) &&
    (d.setOutcome === 'unanswered' || d.setOutcome === 'correct' || d.setOutcome === 'other');
}

function validBatch(b: Record<string, unknown>): b is Record<string, unknown> & { currentSetIds: string[] } {
  if (!validSeeds(b.seeds) || !ids(b.currentSetIds) || !uint(b.currentIndex) || b.currentIndex >= b.currentSetIds.length ||
      !uint(b.elapsedMs) || !flags(b, ['ordered', 'paused']) || !ids(b.flaggedIds)) return false;
  const set = new Set(b.currentSetIds);
  return b.flaggedIds.every((qid) => set.has(qid));
}

/** 本机存储和 Worker 入口共用校验。校验完才能改动当前答题卡。 */
export function isQuizCheckpoint(s: unknown): s is QuizCheckpoint {
  if (!object(s) || s.v !== 2 || s.algorithmVersion !== 1 || !validBatch(s) ||
      !label(s.name, CHECKPOINT_NAME_LENGTH) || !uint(s.savedAt) || !s.savedAt || s.savedAt > 8.64e15 ||
      !id(s.bankId) || !id(s.subjectId) || !label(s.bankTitle) || !label(s.subjectName) ||
      (s.studyLabelId !== undefined && !isStudyLabelId(s.studyLabelId)) ||
      !(s.bookType === null || (typeof s.bookType === 'string' && types.has(s.bookType))) ||
      !(s.mode === 'practice' || s.mode === 'wrong' || s.mode === 'recite') || !validCheckpointFilter(s.filter) ||
      !ids(s.seenInCycleIds) || !uint(s.cycleCount) || !s.cycleCount || !bool(s.reciteAllRevealed)) return false;
  const set = new Set(s.currentSetIds);
  const practice = s.practice;
  if (practice !== undefined && (s.mode !== 'recite' || !object(practice) || !validBatch(practice) ||
      !practice.currentSetIds.every((qid) => set.has(qid)))) return false;
  const map = (v: unknown, valid: (x: unknown) => boolean) =>
    object(v) && Object.entries(v).every(([key, value]) => set.has(key) && valid(value));
  const pos = s.recitePosition;
  if (pos !== undefined && !(object(pos) && (pos.view === 'classic' || pos.view === 'knowledge') &&
      strings(pos.cardOrder) && new Set(pos.cardOrder).size === pos.cardOrder.length &&
      object(pos.expanded) && Object.values(pos.expanded).every(bool) && object(pos.grades) &&
      Object.values(pos.grades).every((g) => g === 'remember' || g === 'forgot' || g === 'fuzzy'))) return false;
  return map(s.drafts, validDraft) && map(s.optionOrders, strings) && map(s.streaks, uint) &&
    map(s.reciteRevealOverrides, bool) && map(s.states, (st) => object(st) &&
      (st.result === 'correct' || st.result === 'other') && flags(st, ['isMistake', 'isMastered']));
}
