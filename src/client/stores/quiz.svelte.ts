import type {
  CheckpointBatch,
  CheckpointFilter,
  DisplayOption,
  QuestionDraft,
  QuizCheckpoint,
  QuizSeeds,
  RecitePosition,
  SetQuestionOutcome,
  ExamBank,
  ExamBlueprint,
  FilterQuestionType,
  FilterConfig,
  MasteryThreshold,
  PracticeOrder,
  Question,
  QuestionStateRecord,
  QuestionType,
  StudyMode,
} from '../../shared/types';
import { questionFilterTags } from '../../shared/types';
import {
  DEFAULT_BATCH_SIZE,
  MAX_BATCH_SIZE,
  makeQuestionStateKey,
  syncStore,
  type QuestionStatePatch,
  type RemoteResumeAnchor,
  type SyncStore,
} from './sync.svelte';
import {
  mockPaperStore,
  type CreatedMockPaper,
  type MockPaperStore,
  type SavedMockPaper,
  type SavedMockPaperDraft,
} from './mock-papers.svelte';
import { fenluAnswersFor, isFenluAnswerCorrect } from '../../shared/fenlu';
import { evaluateMockPool, matchesBlueprintSection } from '../lib/mock-sources';
import {
  FILTER_QUESTION_TYPES,
  getExpectedBlanks,
  isBlankAnswerCorrect,
  isSubjectiveType,
  normalizeBlankText,
  normalizeQuestionType,
  questionFilterType,
  sortQuestionsByType,
} from '../lib/question-types';

import { correctOptionKeys, isCorrectChoice, isJudgeFalseAnswer, normalizeObjectiveQuestions } from '../../shared/judge';
import {
  buildDisplayOptions,
  canShuffleOptions,
  isValidOptionOrder,
  normalizeChoiceList,
  normalizeOptionKey,
} from '../../shared/option-mapping';
import { isStudyLabelId } from '../../shared/study-labels';
import { studyLabelStore } from './study-labels.svelte';
import { isQuizCheckpoint, validCheckpointFilter, validSeeds } from '../../shared/checkpoints';
import { createSeededRng, shuffleItems, shuffleOptionKeys } from '../../shared/shuffle';

// 保留页面已有的 Store 导入路径。书架与导出可以直接使用纯函数，不初始化答题会话。
export { STANDARD_QUESTION_TYPES } from '../../shared/types';
export { FILTER_QUESTION_TYPES, getExpectedBlanks, isSubjectiveType, normalizeQuestionType, questionFilterType };
export type { DisplayOption };

export const AUTO_CLEAR_MISTAKE_NOTICED_KEY = 'exam_hub_v2_auto_clear_mistake_noticed';

/**
 * 背题方式本机偏好：'knowledge' 知识点记忆 / 'classic' 原版背题（回退）。
 * 只存本机 localStorage，不进同步设置。设置页与背题页共用这组读写函数：
 * 设置里改完经 writeReciteViewPreference 广播同页事件，背题页即时生效；
 * 直接写 localStorage 也能在下次进入背题页时生效，但不会即时刷新已挂载页面。
 */
export type ReciteView = 'classic' | 'knowledge';
export const RECITE_VIEW_STORAGE_KEY = 'eh-recite-view';
export const RECITE_VIEW_CHANGE_EVENT = 'eh-recite-view-change';

export function readReciteViewPreference(): ReciteView {
  try {
    return typeof localStorage !== 'undefined' &&
      localStorage.getItem(RECITE_VIEW_STORAGE_KEY) === 'knowledge'
      ? 'knowledge'
      : 'classic';
  } catch {
    return 'classic';
  }
}

export function writeReciteViewPreference(view: ReciteView): void {
  try {
    localStorage.setItem(RECITE_VIEW_STORAGE_KEY, view);
  } catch {
    // 本机偏好存不了不影响本次使用，事件广播仍让已挂载页面即时切换。
  }
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<ReciteView>(RECITE_VIEW_CHANGE_EVENT, { detail: view }));
    }
  } catch {
    // 广播失败时下次进入背题页会重新读偏好。
  }
}

export type TypeFilterState = 'neutral' | 'include' | 'exclude';
export type { QuestionDraft, SetQuestionOutcome } from '../../shared/types';

export interface SetProgressSummary {
  total: number;
  answered: number;
  correct: number;
  other: number;
  unanswered: number;
  completed: boolean;
}

export interface NextSetResult {
  drawn: Question[];
  cycleReset: boolean;
  notice: string | null;
  blockedByLock: boolean;
}

export interface BlankSubmitResult {
  ok: boolean;
  wrongIndices: number[];
  locked: boolean;
  autoMastered?: boolean;
  autoClearedMistake?: boolean;
  notifyAutoClearedMistake?: boolean;
}

export interface ObjectiveSubmitResult {
  ok: boolean;
  autoMastered?: boolean;
  autoClearedMistake?: boolean;
  notifyAutoClearedMistake?: boolean;
}

interface GradedAnswer {
  examId: string;
  qid: string;
  isCorrect: boolean;
  /** 普通练习允许改判，同组始终按首次作答前的连对次数计算。 */
  streakBase?: number;
}

export interface MockPaperItem {
  qid: string;
  sectionId: string;
  sectionTitle: string;
  type: QuestionType;
  examTag: string;
  score: number;
  indexInSection: number;
  sectionCount: number;
  globalIndex: number;
  /** Source bank that owns this question (supports multi-bank custom mock exams). */
  sourceBankId?: string;
}

export interface MockDrawOptions {
  /** Checked source banks to merge (defaults to `[this.bank]`). */
  sourceBanks?: ExamBank[];
  /** Topics excluded from drawing. */
  disabledTopics?: string[];
  /** When true (default), reject drawing if any blueprint section lacks enough eligible questions. */
  strict?: boolean;
}

export interface MockSectionSummary {
  id: string;
  title: string;
  type: QuestionType;
  examTag: string;
  scorePerQuestion: number;
  maxScore: number;
  earnedScore: number;
  questionCount: number;
  answeredCount: number;
  items: MockPaperItem[];
}

export interface MockScoreSummary {
  totalScore: number;
  totalMax: number;
  objectiveScore: number;
  objectiveMax: number;
  subjectiveScore: number;
  subjectiveMax: number;
  answeredCount: number;
  totalQuestions: number;
  objectiveCorrectCount: number;
  objectiveWrongCount: number;
  objectiveTotalCount: number;
  gradedSubjectiveCount: number;
  totalSubjectiveCount: number;
  sections: MockSectionSummary[];
}

export interface MockSubmitResult {
  summary: MockScoreSummary;
  notifyAutoClearedMistake: boolean;
  saveError?: string | null;
}

export interface FilterPreset {
  includeTypes?: FilterQuestionType[];
  excludeTypes?: FilterQuestionType[];
  examTags?: string[];
  topics?: string[];
}

export interface LoadBankOptions {
  studyLabelId?: string | null;
  mode?: StudyMode;
  seeds?: QuizSeeds;
  bookType?: FilterQuestionType | null;
  batchSize?: number;
  startQid?: string | null;
  /** Keep original bank order instead of drawing a randomized set (default true in `recite` mode). */
  ordered?: boolean;
  /** Optional explicit filter preset (e.g. entering a per-type book or full-bank book from Subject Space). */
  filterPreset?: FilterPreset | null;
  /** Optional previously generated mock paper to restore verbatim when entering `mode: 'mock'`. */
  savedMockPaper?: SavedMockPaper | null;
  /** Additional banks merged into a multi-bank mock paper so all cross-bank QIDs resolve cleanly. */
  extraBanks?: ExamBank[];
}

export interface QuizStoreOptions {
  /** SyncStore backing state persistence and cloud sync (defaults to global `syncStore`). */
  sync?: SyncStore;
  /** Optional MockPaperStore for persisting generated mock papers locally in localStorage. */
  mockPapers?: MockPaperStore | null;
  /** Default number of questions drawn per "再来一组" batch (overrides persisted preference when set). */
  defaultBatchSize?: number;
  now?: () => number;
  /** Override random draws directly in tests that need a specific permutation. */
  rng?: () => number;
  /** Custom Storage for `correctStreak` & once-only notice persistence (defaults to `window.localStorage`). */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

function newSeed(): string {
  return Math.random().toString(36).slice(2) || '0';
}

function freshSeeds(): QuizSeeds {
  return { pool: newSeed(), order: newSeed(), options: newSeed() };
}

const STREAK_STORAGE_KEY = 'exam_hub_v2_correct_streaks';
const QUIZ_SESSION_STORAGE_KEY = 'exam_hub_v2_quiz_session';

function restoreSelectedOptions(q: Question, keys: readonly string[]): string[] {
  const valid = new Set(q.options?.map((o) => normalizeOptionKey(o.key)));
  return normalizeChoiceList(keys).filter((key) => valid.has(key));
}

function roundScore(value: number): number {
  return Math.round(value * 10) / 10;
}

function cloneOptionOrders(source: Record<string, string[]>): Record<string, string[]> {
  const copy: Record<string, string[]> = {};
  for (const [qid, keys] of Object.entries(source)) {
    copy[qid] = [...keys];
  }
  return copy;
}

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function buildNormalizedFilter(filter: FilterConfig): FilterConfig {
  const includeTypes = Array.from(new Set(filter.includeTypes));
  const includeSet = new Set(includeTypes);
  // Keep include/exclude mutually exclusive per type so impossible intersections cannot occur.
  const excludeTypes = Array.from(new Set(filter.excludeTypes)).filter((t) => !includeSet.has(t));
  const examTags = Array.from(new Set((filter.examTags ?? []).map((t) => t.trim()).filter(Boolean)));
  const topics = Array.from(new Set(filter.topics.map((t) => t.trim()).filter(Boolean)));
  return {
    ...filter,
    includeTypes,
    excludeTypes,
    examTags,
    topics,
    skipMastered: Boolean(filter.skipMastered),
    judgeFalseOnly: filter.judgeFalseOnly === true,
  };
}

function createEmptyDraft(blankCount = 0): QuestionDraft {
  const blanks = Array.from({ length: blankCount }, () => '');
  return {
    isAnswerVisible: false,
    hasPeeked: false,
    hasAnswered: false,
    lastSubmissionCorrect: null,
    selectedOptions: [],
    blankInputs: blanks,
    wrongBlankIndices: [],
    shortDraft: '',
    isNextLocked: false,
    blankFailedOnce: false,
    markedMasteredOnVisit: false,
    streakBase: null,
    setOutcome: 'unanswered',
  };
}

function cloneDraft(d: QuestionDraft): QuestionDraft {
  return {
    ...d,
    selectedOptions: [...d.selectedOptions],
    blankInputs: [...d.blankInputs],
    wrongBlankIndices: [...d.wrongBlankIndices],
  };
}

function cloneDraftMap(source: Record<string, QuestionDraft>, ids: readonly string[]): Record<string, QuestionDraft> {
  const drafts: Record<string, QuestionDraft> = {};
  for (const id of ids) {
    if (Object.hasOwn(source, id)) drafts[id] = cloneDraft(source[id]);
  }
  return drafts;
}

/** 原题移除时顺延到下一道仍在组内的题，末尾缺失时回退到最后一道。 */
function retainBatch(batch: CheckpointBatch, available: ReadonlySet<string>): CheckpointBatch {
  const currentSetIds = batch.currentSetIds.filter((id) => available.has(id));
  const before = batch.currentSetIds.slice(0, batch.currentIndex).filter((id) => available.has(id)).length;
  return {
    currentSetIds, currentIndex: Math.max(0, Math.min(currentSetIds.length - 1, before)),
    flaggedIds: batch.flaggedIds.filter((id) => available.has(id)),
    seeds: { ...batch.seeds }, ordered: batch.ordered, elapsedMs: batch.elapsedMs, paused: batch.paused,
  };
}

function checkedCheckpoint(snapshot: QuizCheckpoint): QuizCheckpoint {
  // 写入前使用与本机读取、云端 PUT 相同的校验，避免覆盖完好槽位后才发现无法读取。
  if (!isQuizCheckpoint(snapshot)) throw new Error('当前练习数据不完整，无法保存节点。');
  return snapshot;
}

/** 一次作答的游标、当前输入和答题卡。题序与选项洗牌仍由同一组题共享。 */
class QuizAttempt {
  index: number;
  current: QuestionDraft;
  drafts = $state<Record<string, QuestionDraft>>({});
  assisted?: { userId: number; attempt: QuizAttempt };

  constructor(index = 0, blankCount = 0) {
    this.index = $state(index);
    this.current = $state(createEmptyDraft(blankCount));
  }
}

/** 本地持久化的刷题会话（仅 localStorage，不进 D1）：「继续上次」恢复整组题序+已答记录。 */
interface PersistedQuizSession {
  studyLabelId?: string | null;
  v: 1;
  /** 写入时账号（0=游客）；换账号不恢复他人的「继续上次」。旧版无此字段归游客。 */
  ownerId?: number;
  seeds?: QuizSeeds;
  filter?: CheckpointFilter;
  flaggedIds?: string[];
  bookType?: FilterQuestionType | null;
  elapsedMs?: number;
  paused?: boolean;
  ordered?: boolean;
  bankId: string;
  mode: 'practice' | 'wrong';
  currentSetIds: string[];
  currentIndex: number;
  drafts: Record<string, QuestionDraft>;
  optionOrders: Record<string, string[]>;
  seenInCycleIds: string[];
  cycleCount: number;
  updatedAt: number;
}

function sanitizePersistedDraft(raw: unknown): QuestionDraft | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const numArr = (v: unknown): number[] =>
    Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [];
  return {
    isAnswerVisible: d.isAnswerVisible === true,
    hasPeeked: d.hasPeeked === true,
    hasAnswered: d.hasAnswered === true,
    lastSubmissionCorrect: typeof d.lastSubmissionCorrect === 'boolean' ? d.lastSubmissionCorrect : null,
    selectedOptions: strArr(d.selectedOptions),
    blankInputs: strArr(d.blankInputs),
    wrongBlankIndices: numArr(d.wrongBlankIndices),
    shortDraft: typeof d.shortDraft === 'string' ? d.shortDraft : '',
    isNextLocked: d.isNextLocked === true,
    blankFailedOnce: d.blankFailedOnce === true,
    markedMasteredOnVisit: d.markedMasteredOnVisit === true,
    streakBase: typeof d.streakBase === 'number' && Number.isFinite(d.streakBase) ? d.streakBase : null,
    setOutcome: d.setOutcome === 'correct' || d.setOutcome === 'other' ? d.setOutcome : 'unanswered',
  };
}

/**
 * Core quiz, recitation, mistake-book, and blueprint mock-exam engine store (Svelte 5 Runes).
 *
 * Design invariants:
 * - Tier-1 filtering covers the 6 standard question types (`single`/`multi`/`judge`/`blank`/`short`/`application`)
 *   with simultaneous multi-include and one-click exclude support; independent `examTag` filter and collapsible `topic` filter.
 * - Non-repeating "再来一组" pool tracks `seenInCycle` across draws (`batchSize === 0` draws all eligible questions)
 *   and only resets (with notice) after every eligible question in the current cycle has been drawn.
 * - Auto-mastery & auto-mistake-removal share `masteryThreshold` (`0 | 1 | 2 | 3`) using localStorage `correctStreak`:
 *   reaching `masteryThreshold` (>0) marks `isMastered = true` and automatically clears `isMistake = false` (synced to cloud).
 *   Only the very first auto-removal across the site triggers a toast flag (remembered in localStorage); later removals are silent.
 * - Mock Exam mode (`mode === 'mock'`) draws a 100-point paper following `bank.examBlueprint.sections` (respecting `keepOrder: true`),
 *   holds answers without spoilers until `submitMockExam()`, auto-grades objective items, and aggregates subjective self-scores live.
 * - 「继续上次」只写本机。仅显式保存节点时，才将本组答题卡交给独立的三槽存储。
 */
export class QuizStore {
  bank = $state<ExamBank | null>(null);
  mode = $state<StudyMode>('practice');
  isDrillMode = $derived(this.mode === 'practice' || this.mode === 'wrong' || this.mode === 'undone');
  #explicitBatchSize = $state<number | null>(null);

  /** Active drawn set of question IDs (snapshot so marking mastered does not yank the current card mid-view). */
  currentSetIds = $state<string[]>([]);
  #regular = $state(new QuizAttempt());
  /** Non-repeating cycle state for "再来一组". */
  #seenInCycleIds = $state<string[]>([]);
  // 仅用于同轮搜索回看。换组时保留已提交的草稿引用，不把历史答案写进日常会话或同步队列。
  #reviewDrafts = new Map<string, QuestionDraft>();
  cycleCount = $state(1);
  cycleJustReset = $state(false);
  cycleResetNotice = $state<string | null>(null);

  /** In-memory per-set shuffled option orders (`qid -> ordered canonical originKeys`), regenerated per attempt. */
  #optionOrders = $state<Record<string, string[]>>({});
  #seeds = $state<QuizSeeds>(freshSeeds());
  #ordered = false;
  studyLabelId = $state<string | null>(null);
  bookType = $state<FilterQuestionType | null>(null);
  flaggedIds = $state<string[]>([]);
  #now: () => number = Date.now;
  #accumulatedMs = $state(0);
  #runningSince = $state<number | null>(null);
  #visible = true;
  paused = $state(false);
  #restoredStreaks = $state<Record<string, number>>({});

  /** LocalStorage-backed per-question consecutive-correct streak counter (`examId\u001fqid` -> count). */
  #correctStreaks = $state<Record<string, number>>({});

  get #draft() { return this.#attempt.current; }
  get isAnswerVisible() { return this.#draft.isAnswerVisible; }
  get hasPeeked() { return this.#draft.hasPeeked; }
  get hasAnswered() { return this.#draft.hasAnswered; }
  get lastSubmissionCorrect() { return this.#draft.lastSubmissionCorrect; }
  get selectedOptions() { return this.#draft.selectedOptions; }
  get blankInputs() { return this.#draft.blankInputs; }
  get wrongBlankIndices() { return this.#draft.wrongBlankIndices; }
  get shortDraft() { return this.#draft.shortDraft; }
  get isNextLocked() { return this.#draft.isNextLocked; }
  get blankFailedOnce() { return this.#draft.blankFailedOnce; }

  /** Recite mode (背题模式) eye-icon visibility controls: default revealed, with global + per-card overrides. */
  reciteAllRevealed = $state(true);
  reciteRevealOverrides = $state<Record<string, boolean>>({});
  // 新进入背题时的默认索引 0 与明确跳到原题 1 不同。知识点重排只能移动前者。
  reciteHasAnchor = $state(false);

  /** Mock Exam (期末模拟卷) state: drawn blueprint items, submission flag, objective results & subjective self-scores. */
  mockPaper = $state<MockPaperItem[]>([]);
  mockSubmitted = $state(false);
  mockSelfScores = $state<Record<string, number>>({});
  mockObjectiveResults = $state<Record<string, boolean>>({});
  /** Earned fraction (0..1) per multi-blank question; full-correct blanks stay 1. */
  mockObjectiveFractions = $state<Record<string, number>>({});
  #legacyMockFenlu = $state<ReadonlySet<string>>(new Set());
  activeMockPaperId = $state<string | null>(null);
  activeMockPaperTitle = $state<string | null>(null);
  sessionSaveError = $state<string | null>(null);
  /** Extra banks merged into the active mock session (e.g. supplementary chapter banks). */
  #mockExtraBanks = $state<ExamBank[]>([]);

  /** Read-only view of supplementary banks loaded for multi-bank mock papers (used by export IR). */
  get mockExtraBanks(): readonly ExamBank[] {
    return this.#mockExtraBanks;
  }
  #lastMockDisabledTopics: string[] = [];
  #lastMockSourceBanks: ExamBank[] = [];

  #sync: SyncStore = syncStore;
  #mockPapers: MockPaperStore | null = null;
  #rng?: () => number;
  #storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = null;
  #autoClearMistakeNoticedInSession = false;
  #mockPersistTimer: ReturnType<typeof setTimeout> | null = null;
  #mockPersistDirty = false;
  #sessionPersistTimer: ReturnType<typeof setTimeout> | null = null;
  #sessionPersistDirty = false;
  // Snapshot of an interrupted `practice` batch so switching `刷题 -> 背题 -> 刷题`
  // restores the user's active set instead of falsely consuming `#seenInCycleIds`.
  #savedPracticeSession: CheckpointBatch & {
    bankId: string;
    filterKey: string;
    setDrafts: Record<string, QuestionDraft>;
    optionOrders: Record<string, string[]>;
  } | null = null;

  /** Reactive view of the persisted/synced filter configuration. */
  filter = $derived<FilterConfig>(this.#sync.effectiveFilter);

  /** Auto-mastery & auto-mistake-removal threshold (`0 | 1 | 2 | 3`, synced via `user_settings.filter_json`). */
  masteryThreshold = $derived<MasteryThreshold>(this.#sync.masteryThreshold);

  /** Effective batch size (`0` = 全部; positive integer = fixed batch count). */
  batchSize = $derived<number>(this.#explicitBatchSize ?? this.#sync.preferredBatchSize);

  /** Drill ordering (`'by-type'` default, `'by-type-topic'` sequential type+chapter, or `'random'`). */
  practiceOrder = $derived<PracticeOrder>(this.#sync.practiceOrder);

  /** Whether single/multi option contents are automatically shuffled per attempt (default `true`). */
  shuffleOptions = $derived<boolean>(this.#sync.shuffleOptions);

  /** True when the loaded bank defines a multi-section `examBlueprint` for final mock exams. */
  hasExamBlueprint = $derived<boolean>(
    Boolean(!this.studyLabelId && this.bank?.examBlueprint && this.bank.examBlueprint.sections.length > 0)
  );

  examBlueprint = $derived<ExamBlueprint | null>(this.bank?.examBlueprint ?? null);

  // A fixed paper owns its time limit and can be taken without a draw blueprint.
  activeMockExam = $derived(
    (this.activeMockPaperId ? this.#mockPapers?.getById(this.activeMockPaperId) : null) ??
      this.examBlueprint
  );

  /** Count of active filter criteria for the compact topbar Filter button badge. */
  activeFilterCount = $derived<number>(
    this.filter.includeTypes.length +
      this.filter.excludeTypes.length +
      (this.filter.examTags?.length ?? 0) +
      this.filter.topics.length +
      (this.filter.skipMastered ? 1 : 0) +
      (this.filter.judgeFalseOnly ? 1 : 0)
  );

  /** Quick O(1) lookup map for questions in the loaded bank plus any merged mock source banks. */
  #questionMap = $derived.by(() => {
    const map = new Map<string, Question>();
    if (this.bank) {
      for (const q of this.bank.questions) {
        map.set(q.id, q);
      }
    }
    for (const extra of this.#mockExtraBanks) {
      for (const q of extra.questions) {
        if (!map.has(q.id)) {
          map.set(q.id, q);
        }
      }
    }
    return map;
  });

  /** Original 0-based position per QID in `this.bank` (same chapter/question order as recite mode). */
  #bankIndexMap = $derived.by(() => {
    const map = new Map<string, number>();
    if (!this.bank) return map;
    this.bank.questions.forEach((q, idx) => {
      map.set(q.id, idx);
    });
    return map;
  });

  /** Maps each resolved QID back to its owning bank ID so cross-bank mock grades sync cleanly. */
  #questionOwnerBankMap = $derived.by(() => {
    const map = new Map<string, string>();
    if (this.bank) {
      for (const q of this.bank.questions) {
        map.set(q.id, this.bank.id);
      }
    }
    for (const extra of this.#mockExtraBanks) {
      for (const q of extra.questions) {
        if (!map.has(q.id)) {
          map.set(q.id, extra.id);
        }
      }
    }
    return map;
  });

  /** Quick O(1) lookup map for items in the active mock paper. */
  #mockItemMap = $derived.by(() => {
    const map = new Map<string, MockPaperItem>();
    for (const item of this.mockPaper) {
      map.set(item.qid, item);
    }
    return map;
  });

  /** Reactive Set view of QIDs already drawn in the current non-repeating cycle. */
  seenInCycle = $derived<ReadonlySet<string>>(new Set(this.#seenInCycleIds));

  studyLabelName = $derived(this.studyLabelId ? studyLabelStore.byId.get(this.studyLabelId)?.name ?? null : null);
  #labelQuestions = $derived(this.bank && this.studyLabelId ? studyLabelStore.booksFor(this.bank.id).get(this.studyLabelId) : undefined);
  scopedQuestions = $derived.by(() => {
    const questions = this.bank?.questions ?? [];
    return this.studyLabelId ? questions.filter((q) => this.#labelQuestions?.has(q.id)) : questions;
  });
  searchBank = $derived(this.bank && this.studyLabelId
    ? { ...this.bank, title: this.studyLabelName ?? '题库标签', questions: this.scopedQuestions }
    : this.bank);

  // 筛选计数和下次抽题共用实时题池，本组答题卡仍保留刚答过的题供回看。
  modeQuestions = $derived.by(() => {
    const questions = this.scopedQuestions;
    if (this.mode === 'undone') {
      return questions.filter(q => !this.#sync.hasQuestionRecord(this.getOwnerBankId(q.id), q.id));
    }
    if (this.mode === 'wrong') {
      return questions.filter(q => this.#sync.isMistake(this.getOwnerBankId(q.id), q.id));
    }
    return questions;
  });

  /** Ordered unique `examTag` values present in the loaded bank. */
  availableExamTags = $derived.by(() => {
    if (!this.bank) return [] as string[];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const q of this.scopedQuestions) {
      for (const tag of questionFilterTags(q)) {
        if (!seen.has(tag)) { seen.add(tag); out.push(tag); }
      }
    }
    return out;
  });

  /** Per-examTag counts before applying the user's filters. */
  examTagCounts = $derived.by(() => {
    const map = new Map<string, number>();
    for (const q of this.modeQuestions) {
      for (const tag of questionFilterTags(q)) map.set(tag, (map.get(tag) ?? 0) + 1);
    }
    return map;
  });

  /** Ordered unique topics present in the loaded bank (collapsible topic filter options). */
  availableTopics = $derived.by(() => {
    if (!this.bank) return [] as string[];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const q of this.mode === 'undone' ? this.modeQuestions : this.scopedQuestions) {
      const topic = q.topic.trim();
      if (topic && !seen.has(topic)) {
        seen.add(topic);
        out.push(topic);
      }
    }
    return out;
  });

  /** Per-standard-type counts before applying the user's filters. */
  typeCounts = $derived.by(() => {
    const counts: Record<FilterQuestionType, number> = {
      single: 0,
      multi: 0,
      judge: 0,
      blank: 0,
      matching: 0,
      fenlu: 0,
      'ai-supplement': 0,
      short: 0,
      application: 0,
    };
    for (const q of this.modeQuestions) {
      counts[questionFilterType(q, this.bank?.subjectId)] += 1;
    }
    return counts;
  });

  /**
   * 题型筛选栏按当前模式题池实际存在的题型动态生成，
   * 每门学科只显示自己的题型（如计组无多选、JavaEE 含单选/填空/判断/应用分录变体）。
   * 已激活（仅看/排除）的题型即使当前库计数为 0 也保留显示，避免切库后筛选残留却无从取消。
   */
  availableFilterTypes = $derived.by(() =>
    FILTER_QUESTION_TYPES.filter(
      (t) =>
        this.typeCounts[t] > 0 ||
        this.filter.includeTypes.includes(t) ||
        this.filter.excludeTypes.includes(t)
    )
  );

  /** 当前模式题池中答案为「错」的判断题数量（筛选标签计数，筛选前口径）。 */
  judgeFalseCount = $derived.by(
    () => this.modeQuestions.filter((q) => isJudgeFalseAnswer(q)).length
  );

  /** All questions passing current mode + Tier-1 type + examTag + topic + skipMastered filters. */
  eligibleQuestions = $derived.by(() => {
    const { includeTypes, excludeTypes, examTags = [], topics, skipMastered, judgeFalseOnly } =
      this.filter;
    const includeSet = includeTypes.length > 0 ? new Set(includeTypes) : null;
    const excludeSet = excludeTypes.length > 0 ? new Set(excludeTypes) : null;
    const examTagSet = examTags.length > 0 ? new Set(examTags) : null;
    const topicSet = topics.length > 0 ? new Set(topics) : null;

    return this.modeQuestions.filter((q) => {
      const normalizedType = questionFilterType(q, this.bank?.subjectId);
      if (includeSet && !includeSet.has(normalizedType)) {
        return false;
      }
      if (excludeSet && excludeSet.has(normalizedType)) {
        return false;
      }
      if (examTagSet && !questionFilterTags(q).some((t) => examTagSet.has(t))) {
        return false;
      }
      // availableTopics 已 trim，筛选比对也必须 trim，否则 topic 带空格的题选了筛空。
      if (topicSet && !topicSet.has((q.topic ?? '').trim())) {
        return false;
      }
      if (skipMastered && this.#sync.isMastered(this.getOwnerBankId(q.id), q.id)) {
        return false;
      }
      // 「判断·只看答案错」与题型筛选取交集：开启后只留答案为错的判断题。
      if (judgeFalseOnly && !isJudgeFalseAnswer(q)) {
        return false;
      }
      return true;
    });
  });

  /** Number of currently eligible questions not yet drawn in this cycle. */
  remainingInCycleCount = $derived.by(() => {
    let count = 0;
    for (const q of this.eligibleQuestions) {
      if (!this.seenInCycle.has(q.id)) {
        count += 1;
      }
    }
    return count;
  });

  /** Resolved Question objects in the active set. */
  currentSet = $derived.by(() => {
    const list: Question[] = [];
    for (const id of this.currentSetIds) {
      const q = this.#questionMap.get(id);
      if (q) list.push(q);
    }
    return list;
  });

  assistedPractice = $derived(
    this.mode === 'practice' && (this.#sync.adminAutoAnswer || this.#sync.adminHighlight)
  );
  // 临时答题卡的寿命跟随本组题，不能在派生值重新求值时丢失作答或重置游标。
  get #attempt(): QuizAttempt {
    const base = this.#regular;
    if (!this.assistedPractice || !this.#sync.user) {
      base.assisted = undefined;
      return base;
    }
    const userId = this.#sync.user.id;
    if (base.assisted?.userId !== userId) {
      base.assisted = { userId, attempt: new QuizAttempt(base.index, this.#blankCount(this.currentSet[base.index])) };
    }
    return base.assisted.attempt;
  }
  get currentIndex() { return this.#attempt.index; }

  currentQuestion = $derived<Question | null>(this.currentSet[this.currentIndex] ?? null);

  currentMockItem = $derived<MockPaperItem | null>(
    this.mode === 'mock' ? (this.mockPaper[this.currentIndex] ?? null) : null
  );

  currentQuestionState = $derived<QuestionStateRecord | undefined>(
    this.bank && this.currentQuestion
      ? this.#sync.getQuestionState(
          this.getOwnerBankId(this.currentQuestion.id),
          this.currentQuestion.id
        )
      : undefined
  );

  currentIsMistake = $derived(Boolean(this.currentQuestionState?.isMistake));
  currentIsMastered = $derived(Boolean(this.currentQuestionState?.isMastered));

  currentCorrectStreak = $derived(
    this.bank && this.currentQuestion
      ? this.getCorrectStreak(
          this.getOwnerBankId(this.currentQuestion.id),
          this.currentQuestion.id
        )
      : 0
  );

  // 模拟卷可合并多个来源，分录判定必须取题目所属库的科目，不能凭题干猜测。
  getFenluReferenceAnswers(q: Question): string[] | null {
    if (q.type !== 'application' && q.type !== 'fenlu') return null;
    const owner = this.getOwnerBankId(q.id);
    const bank = owner === this.bank?.id ? this.bank : this.#mockExtraBanks.find((b) => b.id === owner);
    return fenluAnswersFor(bank?.subjectId, q);
  }

  getFenluAnswers(q: Question): string[] | null {
    return this.mode === 'mock' && this.#legacyMockFenlu.has(q.id) ? null : this.getFenluReferenceAnswers(q);
  }

  #blankCount(q?: Question | null): number {
    if (!q) return 0;
    return q.type === 'blank' ? getExpectedBlanks(q).length : this.getFenluAnswers(q)?.length ?? 0;
  }

  currentFenluAnswers = $derived(this.currentQuestion ? this.getFenluAnswers(this.currentQuestion) : null);
  expectedBlankCount = $derived(this.#blankCount(this.currentQuestion));

  isMockSubjective(qid: string): boolean {
    const q = this.#questionMap.get(qid);
    return !!q && (this.#legacyMockFenlu.has(qid) ||
      (isSubjectiveType(normalizeQuestionType(q.type)) && !this.getFenluAnswers(q)));
  }

  canGoPrev = $derived(this.currentIndex > 0);
  canGoNext = $derived(!this.isNextLocked && this.currentIndex < this.currentSet.length - 1);

  /** Aggregate progress across the active set for the drill answer sheet & completion bar. */
  setProgressSummary = $derived.by<SetProgressSummary>(() => {
    const total = this.currentSet.length;
    let correct = 0;
    let other = 0;

    for (const q of this.currentSet) {
      const outcome = this.getSetQuestionOutcome(q.id);
      if (outcome === 'correct') correct += 1;
      else if (outcome === 'other') other += 1;
    }

    const answered = correct + other;
    const unanswered = Math.max(0, total - answered);
    return {
      total,
      answered,
      correct,
      other,
      unanswered,
      completed: total > 0 && unanswered === 0 && !this.isNextLocked,
    };
  });

  /** Live 100-point breakdown for the active mock exam paper. */
  mockScoreSummary = $derived.by<MockScoreSummary>(() => {
    const bp = this.examBlueprint;
    let objectiveScore = 0;
    let objectiveMax = 0;
    let subjectiveScore = 0;
    let subjectiveMax = 0;
    let answeredCount = 0;
    let objectiveCorrectCount = 0;
    let objectiveWrongCount = 0;
    let objectiveTotalCount = 0;
    let gradedSubjectiveCount = 0;
    let totalSubjectiveCount = 0;

    const sectionMap = new Map<string, MockSectionSummary>();
    if (bp) {
      for (const sec of bp.sections) {
        sectionMap.set(sec.id, {
          id: sec.id,
          title: sec.title,
          type: sec.type,
          examTag: sec.examTag,
          scorePerQuestion: sec.scorePerQuestion,
          maxScore: 0,
          earnedScore: 0,
          questionCount: 0,
          answeredCount: 0,
          items: [],
        });
      }
    }

    for (const item of this.mockPaper) {
      // Preset papers carry their own section ids (not in the blueprint), so
      // build any missing section summary from the item itself.
      let sec = sectionMap.get(item.sectionId);
      if (!sec) {
        sec = {
          id: item.sectionId,
          title: item.sectionTitle,
          type: item.type,
          examTag: item.examTag,
          scorePerQuestion: item.score,
          maxScore: 0,
          earnedScore: 0,
          questionCount: 0,
          answeredCount: 0,
          items: [],
        };
        sectionMap.set(item.sectionId, sec);
      }
      const subj = this.isMockSubjective(item.qid);
      const answered = this.isMockQuestionAnswered(item.qid);
      if (answered) answeredCount += 1;

      let earned = 0;
      if (subj) {
        subjectiveMax = roundScore(subjectiveMax + item.score);
        totalSubjectiveCount += 1;
        if (item.qid in this.mockSelfScores) {
          gradedSubjectiveCount += 1;
          earned = roundScore(this.mockSelfScores[item.qid]);
          subjectiveScore = roundScore(subjectiveScore + earned);
        }
      } else {
        objectiveMax = roundScore(objectiveMax + item.score);
        objectiveTotalCount += 1;
        if (this.mockSubmitted) {
          // Multi-blank items earn their correct-blank fraction of the score.
          const fraction =
            this.mockObjectiveFractions[item.qid] ??
            (this.mockObjectiveResults[item.qid] ? 1 : 0);
          if (fraction > 0) {
            earned = roundScore(item.score * fraction);
            objectiveScore = roundScore(objectiveScore + earned);
          }
          if (fraction >= 1) {
            objectiveCorrectCount += 1;
          } else {
            objectiveWrongCount += 1;
          }
        }
      }

      if (sec) {
        sec.items.push(item);
        sec.questionCount += 1;
        sec.maxScore = roundScore(sec.maxScore + item.score);
        sec.earnedScore = roundScore(sec.earnedScore + earned);
        if (answered) sec.answeredCount += 1;
      }
    }

    const totalMax = roundScore(objectiveMax + subjectiveMax);
    const totalScore = roundScore(objectiveScore + subjectiveScore);

    return {
      totalScore,
      totalMax,
      objectiveScore,
      objectiveMax,
      subjectiveScore,
      subjectiveMax,
      answeredCount,
      totalQuestions: this.mockPaper.length,
      objectiveCorrectCount,
      objectiveWrongCount,
      objectiveTotalCount,
      gradedSubjectiveCount,
      totalSubjectiveCount,
      sections: Array.from(sectionMap.values()).filter((s) => s.items.length > 0),
    };
  });

  /** True whenever the active set holds any in-memory temporary draft data. */
  hasSetDrafts = $derived(
    Object.keys(this.#attempt.drafts).length > 0 ||
      this.hasAnswered ||
      this.hasPeeked ||
      this.isAnswerVisible ||
      this.selectedOptions.length > 0 ||
      this.shortDraft.length > 0 ||
      this.blankInputs.some((v) => v.length > 0)
  );

  constructor(options: QuizStoreOptions = {}) {
    if (options.sync) {
      this.#sync = options.sync;
    }
    if (options.mockPapers !== undefined) {
      this.#mockPapers = options.mockPapers;
    }
    if (options.defaultBatchSize !== undefined) {
      this.#explicitBatchSize =
        options.defaultBatchSize <= 0
          ? 0
          : Math.min(MAX_BATCH_SIZE, Math.floor(options.defaultBatchSize));
    }
    if (options.now) this.#now = options.now;
    if (options.rng) {
      this.#rng = options.rng;
    }
    this.#storage = options.storage !== undefined ? options.storage : getDefaultStorage();
    this.#hydrateStreaksFromStorage();
  }

  get elapsedMs(): number {
    return this.#accumulatedMs + (this.#runningSince === null ? 0 : Math.max(0, this.#now() - this.#runningSince));
  }

  #startClock(elapsedMs = 0, paused = false): void {
    this.#accumulatedMs = elapsedMs;
    this.paused = paused;
    this.#runningSince = paused || !this.#visible ? null : this.#now();
  }

  setTimerPaused(paused: boolean): void {
    this.#startClock(this.elapsedMs, paused);
    this.#persistQuizSession();
  }

  setTimerVisible(visible: boolean): void {
    if (this.#visible === visible) return;
    this.#visible = visible;
    this.#startClock(this.elapsedMs, this.paused);
    if (!visible) this.#persistQuizSession();
  }

  toggleFlag(qid = this.currentQuestion?.id): void {
    if (!qid || !this.currentSetIds.includes(qid) || this.assistedPractice || this.mode === 'mock') return;
    this.flaggedIds = this.flaggedIds.includes(qid)
      ? this.flaggedIds.filter((id) => id !== qid) : [...this.flaggedIds, qid];
    this.#persistQuizSession();
  }

  #startBatch(ordered: boolean, seeds = freshSeeds()): void {
    this.reciteHasAnchor = false;
    this.#seeds = { ...seeds };
    this.#ordered = ordered;
    this.flaggedIds = [];
    this.#startClock();
  }

  // ---------------------------------------------------------------------------
  // Auto-Mastery & Auto-Mistake-Removal Streak Tracking (localStorage-only)
  // ---------------------------------------------------------------------------

  // 连对按账号隔离（0=游客）：共用浏览器换账号时，上一账号的连对不能
  // 帮下一账号自动清错题/标掌握。节点恢复的 streak 是快照自带，不在此列。
  #streakKey(examId: string, qid: string): string {
    return `${this.#sync.user?.id ?? 0}\u001f${makeQuestionStateKey(examId, qid)}`;
  }

  getCorrectStreak(examId: string, qid: string): number {
    const key = makeQuestionStateKey(examId, qid);
    return this.#restoredStreaks[key] ?? this.#correctStreaks[this.#streakKey(examId, qid)] ?? 0;
  }

  setMasteryThreshold(threshold: MasteryThreshold): void {
    this.#sync.updateFilter({ masteryThreshold: threshold });
  }

  /**
   * Enables or disables automatic option shuffling for single/multi questions.
   * Turning ON generates fresh option permutations for the active practice/wrong/unsubmitted-mock set
   * while keeping canonical `selectedOptions` and grading state 100% consistent.
   */
  setShuffleOptions(enabled: boolean): void {
    const prev = this.shuffleOptions;
    this.#sync.updateFilter({ shuffleOptions: enabled });
    if (enabled === prev) return;
    if (this.mode === 'recite' || (this.mode === 'mock' && this.mockSubmitted) || !this.currentSetIds.length) return;
    this.#seeds.options = newSeed();
    if (enabled) this.#rebuildOptionOrdersForIds(this.currentSetIds);
    else this.#optionOrders = {};
    // 即使用户未再次作答就离开，继续上次和导出也应看到切换后的顺序。
    if (this.mode === 'mock') this.#persistActiveMockPaper();
    else this.#persistQuizSession();
  }

  toggleShuffleOptions(): boolean {
    const next = !this.shuffleOptions;
    this.setShuffleOptions(next);
    return next;
  }

  /**
   * Returns options in display order with sequential visual labels (`A`, `B`, `C`...)
   * paired with canonical `originKey`s for grading, drafts, and answer mapping.
   * Recite mode and `judge` questions always stay in canonical order.
   */
  getDisplayOptions(
    question: Question | null,
    options?: { mode?: StudyMode }
  ): DisplayOption[] {
    if (!question?.options?.length) return [];
    const mode = options?.mode ?? this.mode;
    return buildDisplayOptions(question, this.#optionOrderFor(question, mode));
  }

  #optionOrderFor(q: Question, mode: StudyMode): string[] | undefined {
    if (mode === 'recite' || !canShuffleOptions(q)) return undefined;
    const stored = this.#optionOrders[q.id];
    // 交卷时没有顺序记录即为原序，复盘不随全局开关或远端偏好改变。
    if (mode === 'mock' && this.mockSubmitted) return stored;
    if (!this.shuffleOptions) return undefined;
    if (isValidOptionOrder(q, stored)) return stored;
    // 远端刚开启打乱或搜索命中组外题时，渲染、跳转和落盘共用相同的后备顺序。
    return this.#seededOptions(q);
  }

  #seededOptions(q: Question): string[] {
    // 每题独立，增删前面的题目不消耗其它题的随机数。
    return shuffleOptionKeys(q.options!.map((o) => o.key), createSeededRng(this.#seeds.options + ':' + q.id));
  }

  getCurrentOptionOrders(): Record<string, string[]> {
    const orders: Record<string, string[]> = {};
    for (const qid of this.currentSetIds) {
      const q = this.#questionMap.get(qid);
      const order = q && this.#optionOrderFor(q, this.mode);
      if (order) orders[qid] = [...order];
    }
    return orders;
  }

  #rebuildOptionOrdersForIds(ids: readonly string[], preserveExisting = false): void {
    const next: Record<string, string[]> = {};
    for (const qid of ids) {
      const q = this.#questionMap.get(qid);
      if (!q || !canShuffleOptions(q)) continue;
      const existing = this.#optionOrders[qid];
      if (preserveExisting && isValidOptionOrder(q, existing)) {
        next[qid] = [...existing];
      } else {
        next[qid] = this.#rng ? shuffleOptionKeys(q.options!.map((o) => o.key), this.#rng) : this.#seededOptions(q);
      }
    }
    this.#optionOrders = next;
  }

  // ---------------------------------------------------------------------------
  // Set Draft Inspection & Clearing
  // ---------------------------------------------------------------------------

  getSetQuestionOutcome(qid: string): SetQuestionOutcome {
    if (this.currentQuestion?.id === qid) {
      return this.#draft.setOutcome;
    }
    return this.#attempt.drafts[qid]?.setOutcome ?? 'unanswered';
  }

  getQuestionById(qid: string): Question | undefined {
    return this.#questionMap.get(qid);
  }

  /**
   * Patches a single edited question in place inside the active bank (or merged mock extra banks)
   * without resetting the current drill/recite/mock position, mode, or session drafts.
   * Preserves `fenlu` untouched and reconciles cached option orders & blank input lengths if changed.
   */
  patchQuestionInPlace(bankId: string, updated: Question): boolean {
    if (!bankId || !updated?.id) return false;
    const normalized = normalizeObjectiveQuestions({ questions: [updated] }).questions[0];
    let patched = false;

    const patchBank = (b: ExamBank): ExamBank => {
      if (b.id !== bankId) return b;
      const idx = b.questions.findIndex((q) => q.id === normalized.id);
      if (idx < 0) return b;
      patched = true;
      const nextQuestions = [...b.questions];
      nextQuestions[idx] = normalized;
      return { ...b, questions: nextQuestions };
    };

    if (this.bank && this.bank.id === bankId) {
      const nextBank = patchBank(this.bank);
      if (nextBank !== this.bank) {
        this.bank = nextBank;
      }
    }

    if (this.#mockExtraBanks.length > 0) {
      let extraChanged = false;
      const nextExtras = this.#mockExtraBanks.map((b) => {
        const next = patchBank(b);
        if (next !== b) extraChanged = true;
        return next;
      });
      if (extraChanged) {
        this.#mockExtraBanks = nextExtras;
      }
    }

    if (!patched) return false;

    if (this.#lastMockSourceBanks.length > 0) {
      this.#lastMockSourceBanks = this.#lastMockSourceBanks.map((b) => {
        if (b.id !== bankId) return b;
        const idx = b.questions.findIndex((q) => q.id === normalized.id);
        if (idx < 0) return b;
        const nextQuestions = [...b.questions];
        nextQuestions[idx] = normalized;
        return { ...b, questions: nextQuestions };
      });
    }

    // Reconcile cached option shuffle order if options changed (added/removed/renamed keys).
    const existingOrder = this.#optionOrders[normalized.id];
    if (existingOrder && !isValidOptionOrder(normalized, existingOrder)) {
      const nextOrders = { ...this.#optionOrders };
      if (this.mode !== 'recite' && this.shuffleOptions && canShuffleOptions(normalized)) {
        nextOrders[normalized.id] = this.#rng
          ? shuffleOptionKeys(normalized.options!.map((o) => o.key), this.#rng)
          : this.#seededOptions(normalized);
      } else {
        delete nextOrders[normalized.id];
      }
      this.#optionOrders = nextOrders;
    }

    // Reconcile blank inputs array length & selected option keys if structure changed,
    // preserving existing typed entries and active position.
    const reconcileDraft = (d: QuestionDraft): QuestionDraft => {
      const expectedBlanks = this.#blankCount(normalized);
      const selectedOptions = restoreSelectedOptions(normalized, d.selectedOptions);
      if (expectedBlanks === d.blankInputs.length && selectedOptions.length === d.selectedOptions.length) {
        return d;
      }
      return {
        ...d,
        selectedOptions,
        blankInputs:
          expectedBlanks > 0
            ? Array.from({ length: expectedBlanks }, (_, i) => d.blankInputs[i] ?? '')
            : [],
        wrongBlankIndices:
          expectedBlanks > 0
            ? d.wrongBlankIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < expectedBlanks)
            : [],
        isNextLocked: expectedBlanks > 0 ? d.isNextLocked : false,
        blankFailedOnce: expectedBlanks > 0 ? d.blankFailedOnce : false,
      };
    };

    const attempts = new Set<QuizAttempt>([this.#regular]);
    if (this.#regular.assisted?.attempt) attempts.add(this.#regular.assisted.attempt);
    for (const attempt of attempts) {
      if (attempt.drafts[normalized.id]) {
        attempt.drafts = {
          ...attempt.drafts,
          [normalized.id]: reconcileDraft(attempt.drafts[normalized.id]),
        };
      }
      if (this.currentSet[attempt.index]?.id === normalized.id) {
        attempt.current = reconcileDraft(attempt.current);
      }
    }

    return true;
  }

  getOwnerBankId(qid: string): string {
    const mockItem = this.#mockItemMap.get(qid);
    if (mockItem?.sourceBankId) return mockItem.sourceBankId;
    return this.#questionOwnerBankMap.get(qid) ?? this.bank?.id ?? '';
  }

  /** Resolves the owning bank's root `widgets` dictionary for a question (supports multi-bank mocks). */
  getWidgetsForQuestion(qid: string): Record<string, unknown> | undefined {
    const ownerBankId = this.getOwnerBankId(qid);
    if (this.bank && (!ownerBankId || this.bank.id === ownerBankId)) {
      return this.bank.widgets;
    }
    const extra = this.#mockExtraBanks.find((b) => b.id === ownerBankId);
    return extra?.widgets ?? this.bank?.widgets;
  }

  getMockItemByQid(qid: string): MockPaperItem | null {
    return this.#mockItemMap.get(qid) ?? null;
  }

  getMockDraft(qid: string): QuestionDraft | null {
    if (this.currentQuestion?.id === qid) {
      return cloneDraft(this.#draft);
    }
    return this.#attempt.drafts[qid] ?? null;
  }

  isMockQuestionAnswered(qid: string): boolean {
    const draft = this.getMockDraft(qid);
    if (!draft) return false;
    return (
      draft.selectedOptions.length > 0 ||
      draft.shortDraft.trim().length > 0 ||
      draft.blankInputs.some((v) => v.trim().length > 0)
    );
  }

  getMockSelfScore(qid: string): number | null {
    return qid in this.mockSelfScores ? this.mockSelfScores[qid] : null;
  }

  /**
   * Clears all in-memory temporary drafts for the active set and resets the current card.
   * Cloud-synced question states (`result`, `isMistake`, `isMastered`) are untouched.
   */
  clearSetDrafts(): void {
    this.#attempt.drafts = {};
    this.#attempt.current = createEmptyDraft(this.expectedBlankCount);
    if (this.assistedPractice) return;
    this.#reviewDrafts.clear();
    this.#seeds.options = newSeed();
    if (this.mode !== 'recite' && this.shuffleOptions && this.currentSetIds.length > 0) {
      this.#rebuildOptionOrdersForIds(this.currentSetIds, false);
    } else {
      this.#optionOrders = {};
    }
    if (this.mode === 'mock') {
      this.mockSubmitted = false;
      this.mockSelfScores = {};
      this.mockObjectiveResults = {};
      this.mockObjectiveFractions = {};
      this.#legacyMockFenlu = new Set();
      this.#persistActiveMockPaper();
    }
    this.#persistQuizSession();
  }

  // ---------------------------------------------------------------------------
  // Bank & Mode Lifecycle
  // ---------------------------------------------------------------------------

  #prepareBank(bank: ExamBank, options: LoadBankOptions): void {
    this.flushPendingMockPersist();
    this.flushPendingSessionPersist();
    this.#savedPracticeSession = null;
    this.#reviewDrafts.clear();
    this.#regular = new QuizAttempt();
    this.#optionOrders = {};
    this.#sync.clearCheckpointStates();
    this.#restoredStreaks = {};
    this.bookType = options.bookType ?? null;
    this.studyLabelId = options.studyLabelId ?? null;
    this.mockPaper = [];
    this.mockSubmitted = false;
    this.mockSelfScores = {};
    this.mockObjectiveResults = {};
    this.mockObjectiveFractions = {};
    this.#legacyMockFenlu = new Set();
    this.activeMockPaperId = null;
    this.activeMockPaperTitle = null;
    this.#mockExtraBanks = (options.extraBanks ?? []).filter((b) => b.id !== bank.id).map(normalizeObjectiveQuestions);
    this.#lastMockSourceBanks = options.extraBanks?.length ? [bank, ...this.#mockExtraBanks] : [bank];
    this.#lastMockDisabledTopics = [];

    this.bank = bank;
  }

  loadBank(bank: ExamBank, options: LoadBankOptions = {}): void {
    const switchingBank = this.bank !== null && this.bank.id !== bank.id;
    if (options.mode === 'mock' && options.studyLabelId) options = { ...options, studyLabelId: null };
    const switchingScope = this.studyLabelId !== (options.studyLabelId ?? null);
    bank = normalizeObjectiveQuestions(bank);
    this.#prepareBank(bank, options);
    if (switchingBank || switchingScope) {
      this.#seenInCycleIds = [];
      this.cycleCount = 1;
      this.cycleJustReset = false;
      this.cycleResetNotice = null;
      this.reciteRevealOverrides = {};

      // Topics and examTags are bank-specific; clear stale ones on bank switch while preserving
      // cross-bank type filters, skipMastered, batchSize, masteryThreshold & shortcuts.
      if (this.filter.topics.length > 0 || (this.filter.examTags?.length ?? 0) > 0) {
        this.#sync.updateFilter({ topics: [], examTags: [] });
      }
    }

    if (options.filterPreset) {
      const normalized = buildNormalizedFilter({
        ...this.filter,
        includeTypes: options.filterPreset.includeTypes ?? [],
        excludeTypes: options.filterPreset.excludeTypes ?? [],
        examTags: options.filterPreset.examTags ?? [],
        topics: options.filterPreset.topics ?? [],
      });
      this.#sync.updateSettings({ filter: normalized });
      // Reset cycle pool when opening a fresh book/type scope so the new book starts clean.
      this.#seenInCycleIds = [];
      this.cycleCount = 1;
      this.cycleJustReset = false;
      this.cycleResetNotice = null;
    }

    this.mode = options.mode ?? this.mode;

    if (options.batchSize !== undefined) {
      this.#explicitBatchSize =
        options.batchSize <= 0 ? 0 : Math.min(MAX_BATCH_SIZE, Math.floor(options.batchSize));
    }

    if (this.mode === 'mock') {
      const saved = options.savedMockPaper?.bankId === bank.id
        ? options.savedMockPaper
        : this.#mockPapers?.getLatestUnsubmitted(bank.id);
      if (saved && this.loadSavedMockPaper(saved)) return;
      if (this.hasExamBlueprint) {
        if (this.#mockPapers) this.createSavedMockPaper(bank.subjectId);
        else this.drawMockPaper();
        return;
      }
      this.mode = 'practice';
    }

    // 「继续上次」：本地会话与锚点对得上时整组恢复（题序+已答记录），不再重新抽一组只跳位置。
    // 新书和未做模式都重新抽题。未做模式只保留定位，整组恢复会带回已答题。
    if (
      options.startQid &&
      !options.filterPreset &&
      (this.mode === 'practice' || this.mode === 'wrong') &&
      this.#tryRestorePersistedSession(options.startQid)
    ) {
      this.#recordResume(options.startQid);
      return;
    }

    const useOrdered = options.ordered ?? this.mode === 'recite';
    if (useOrdered) {
      this.#startBatch(true, options.seeds);
      this.currentSetIds = this.eligibleQuestions.map((q) => q.id);
      this.#regular.index = 0;
      if (this.mode !== 'recite' && this.shuffleOptions) {
        this.#rebuildOptionOrdersForIds(this.currentSetIds, false);
      } else {
        this.#optionOrders = {};
      }
      this.#restoreOrInitDraftForCurrent(this.#regular);
      this.#persistQuizSession();
    } else {
      this.nextSet({ force: true, seeds: options.seeds });
    }

    if (options.startQid && this.goToQuestion(options.startQid, { skipFinalize: true })) return;
    if (this.currentQuestion || this.mode === 'undone') {
      this.#recordResume(this.currentQuestion?.id ?? null);
    }
  }

  reconcileStudyLabel(): void {
    if (!this.bank || !this.studyLabelId || this.mode === 'mock') return;
    if (!this.currentSetIds.length) {
      if (this.eligibleQuestions.length) this.setMode(this.mode);
      return;
    }
    const allowed = this.#labelQuestions ?? new Set<string>();
    if (this.currentSetIds.every((id) => allowed.has(id))) return;

    // 手动摘标签与跨设备移除共用同一条路径，保留仍在书中的作答和题序。
    this.#saveCurrentDraftToSet('navigation');
    const current = [...this.currentSetIds];
    const active = this.#attempt;
    const base = this.#regular;
    this.currentSetIds = current.filter((id) => allowed.has(id));
    this.flaggedIds = this.flaggedIds.filter((id) => allowed.has(id));
    for (const attempt of new Set([base, active])) {
      const before = current.slice(0, attempt.index).filter((id) => allowed.has(id)).length;
      attempt.index = Math.max(0, Math.min(this.currentSetIds.length - 1, before));
      attempt.drafts = cloneDraftMap(attempt.drafts, this.currentSetIds);
      this.#restoreOrInitDraftForCurrent(attempt);
    }
    this.#seenInCycleIds = this.#seenInCycleIds.filter((id) => allowed.has(id));
    this.#optionOrders = this.getCurrentOptionOrders();
    // 书里还有符合筛选的题时继续抽题，整本空了则留下标签书空态。
    if (!this.currentSetIds.length && this.eligibleQuestions.length) {
      this.setMode(this.mode);
      return;
    }
    this.#persistQuizSession();
    this.#recordResume(this.currentQuestion?.id ?? null);
  }

  setMode(nextMode: StudyMode, options?: { ordered?: boolean }): void {
    if (nextMode === 'mock' && !this.hasExamBlueprint) return;
    if (this.mode === nextMode && this.currentSetIds.length > 0) return;

    if (this.isNextLocked) {
      // Allow explicit mode switches only by clearing transient lock;
      // the wrong blank has already been recorded as a mistake on submission.
      this.#draft.isNextLocked = false;
    }
    if (this.mode === 'mock') {
      this.flushPendingMockPersist();
    }
    this.flushPendingSessionPersist();
    this.#finalizeCurrentQuestionBeforeLeave();

    // Preserve active practice batch across temporary switches (e.g. `刷题 -> 背题 -> 刷题`)
    // and roll back unanswered IDs from `#seenInCycleIds` so switching modes never falsely completes a round.
    if (
      this.isDrillMode &&
      nextMode !== this.mode &&
      this.bank &&
      this.currentSetIds.length > 0
    ) {
      this.#saveCurrentDraftToSet();
      if (this.mode === 'practice') {
        this.#savedPracticeSession = {
          bankId: this.bank.id,
          filterKey: this.#eligibleFilterSignature(this.filter),
          seeds: { ...this.#seeds }, ordered: this.#ordered,
          flaggedIds: [...this.flaggedIds], elapsedMs: this.elapsedMs, paused: this.paused,
          currentSetIds: [...this.currentSetIds],
          currentIndex: this.#regular.index,
          setDrafts: cloneDraftMap(this.#regular.drafts, this.currentSetIds),
          optionOrders: this.getCurrentOptionOrders(),
        };
      }
      this.#rollbackUnansweredFromCycle();
    }

    this.#regular = new QuizAttempt();
    this.#optionOrders = {};

    this.mode = nextMode;
    if (!this.bank) return;

    if (nextMode === 'mock') {
      if (this.#mockPapers) {
        const latest = this.#mockPapers.getLatestUnsubmitted(this.bank.id);
        if (latest) {
          this.loadSavedMockPaper(latest);
          return;
        }
        this.createSavedMockPaper(this.bank.subjectId);
        return;
      }
      this.drawMockPaper();
      return;
    }

    this.mockPaper = [];
    this.mockSubmitted = false;
    this.mockSelfScores = {};
    this.mockObjectiveResults = {};
    this.mockObjectiveFractions = {};
    this.#legacyMockFenlu = new Set();
    this.activeMockPaperId = null;
    this.activeMockPaperTitle = null;

    if (
      nextMode === 'practice' &&
      options?.ordered === undefined &&
      this.#savedPracticeSession &&
      this.#savedPracticeSession.bankId === this.bank.id &&
      this.#savedPracticeSession.filterKey === this.#eligibleFilterSignature(this.filter)
    ) {
      const saved = this.#savedPracticeSession;
      this.#savedPracticeSession = null;
      const available = new Set(this.scopedQuestions.map((q) => q.id));
      const { currentSetIds: validIds, currentIndex, flaggedIds } = retainBatch(saved, available);
      if (validIds.length > 0) {
        this.#startBatch(saved.ordered, saved.seeds);
        this.#startClock(saved.elapsedMs, saved.paused);
        this.flaggedIds = flaggedIds;
        this.currentSetIds = validIds;
        this.#regular.index = currentIndex;
        this.#regular.drafts = cloneDraftMap(saved.setDrafts, validIds);
        this.#optionOrders = cloneOptionOrders(saved.optionOrders);
        if (this.shuffleOptions) {
          this.#rebuildOptionOrdersForIds(validIds, true);
        }
        const seenSet = new Set(this.#seenInCycleIds);
        for (const id of validIds) seenSet.add(id);
        this.#seenInCycleIds = Array.from(seenSet);
        this.#restoreOrInitDraftForCurrent(this.#regular);
        this.#persistQuizSession();
        this.#recordResume(this.currentQuestion?.id ?? null);
        return;
      }
    }

    const useOrdered = options?.ordered ?? nextMode === 'recite';
    if (useOrdered) {
      this.#startBatch(true);
      this.currentSetIds = this.eligibleQuestions.map((q) => q.id);
      this.#regular.index = 0;
      if (nextMode !== 'recite' && this.shuffleOptions) {
        this.#rebuildOptionOrdersForIds(this.currentSetIds, false);
      } else {
        this.#optionOrders = {};
      }
      this.#restoreOrInitDraftForCurrent(this.#regular);
      this.#persistQuizSession();
      this.#recordResume(this.currentQuestion?.id ?? null);
    } else {
      this.nextSet({ force: true });
    }
  }

  /**
   * Sets preferred batch size (`0` = 全部, positive integer 1..9999 = preset or custom).
   */
  setBatchSize(size: number): void {
    const raw = Math.floor(size);
    const normalized = raw <= 0 ? 0 : Math.min(MAX_BATCH_SIZE, raw);
    const prevBatch = this.batchSize;
    this.#explicitBatchSize = null;
    this.#sync.updateFilter({ batchSize: normalized });
    if (
      prevBatch !== normalized &&
      this.isDrillMode &&
      this.currentSetIds.length > 0
    ) {
      this.#saveCurrentDraftToSet();
      this.#rollbackUnansweredFromCycle();
      this.#savedPracticeSession = null;
    }
  }

  /**
   * Switches drill ordering between:
   * - `'by-type'` (default: random draw sorted by basic question type)
   * - `'by-type-topic'` (sequential draw sorted by question type, then original bank/chapter order like recite mode)
   * - `'random'` (keep shuffled draw order)
   * Mock exam papers keep their own blueprint order.
   */
  setPracticeOrder(order: PracticeOrder): void {
    const prevOrder = this.practiceOrder;
    this.#sync.updateFilter({ practiceOrder: order });
    if (prevOrder === order) return;

    this.#savedPracticeSession = null;
    if (
      !this.bank ||
      !this.isDrillMode ||
      this.currentSetIds.length === 0
    ) {
      return;
    }

    const hadProgress = this.hasSetDrafts || this.currentIndex > 0;
    const touchesSequential = order === 'by-type-topic' || prevOrder === 'by-type-topic';

    // When switching to/from sequential ordering before any progress on the active batch, roll back
    // untouched IDs from the cycle pool and redraw so sequential mode starts at the earliest unseen
    // chapter/question (and switching back draws a fresh randomized batch).
    if (!hadProgress && touchesSequential) {
      this.#saveCurrentDraftToSet();
      this.#rollbackUnansweredFromCycle();
      this.nextSet({ force: true });
      return;
    }

    if (this.currentSetIds.length <= 1) {
      return;
    }

    // Reorder the active set in-place so toggling mid-batch takes effect immediately
    // without discarding in-progress drafts or consuming extra questions from the cycle pool.
    this.#saveCurrentDraftToSet('navigation');
    const prevQid = this.currentQuestion?.id ?? null;

    const currentQuestions = this.currentSet;
    const regularQid = this.currentSetIds[this.#regular.index];
    if (order === 'random') this.#seeds.order = newSeed();
    const reordered =
      order === 'by-type-topic'
        ? sortQuestionsByType(currentQuestions, this.#bankIndexMap)
        : order === 'by-type'
          ? sortQuestionsByType(currentQuestions)
          : shuffleItems(currentQuestions, this.#rng ?? createSeededRng(this.#seeds.order));

    this.currentSetIds = reordered.map((q) => q.id);
    if (this.assistedPractice) this.#regular.index = Math.max(0, this.currentSetIds.indexOf(regularQid));
    if (hadProgress && prevQid) {
      const nextIdx = this.currentSetIds.indexOf(prevQid);
      this.#attempt.index = nextIdx >= 0 ? nextIdx : 0;
    } else {
      this.#regular.index = 0;
    }
    this.#restoreOrInitDraftForCurrent();
    this.#persistQuizSession();
    if (this.currentQuestion) {
      this.#recordResume(this.currentQuestion.id);
    }
  }

  // ---------------------------------------------------------------------------
  // Final Mock Exam Blueprint (100-Point Random Paper + Auto/Self Grading)
  // ---------------------------------------------------------------------------

  /**
   * Draws a fresh mock exam paper strictly following `bank.examBlueprint.sections`.
   * Supports merging multiple checked banks and excluding disabled topics:
   * - Matches BOTH normalized question `type` AND `examTag` per section.
   * - Sections with `keepOrder: true` preserve original bank ordering (e.g. linked basis-path items).
   * - Refuses empty or under-supplied draws when `strict !== false` so missing pools never produce broken papers.
   */
  drawMockPaper(options: MockDrawOptions = {}): MockPaperItem[] {
    this.flushPendingMockPersist();
    this.#regular = new QuizAttempt();
    this.#optionOrders = {};
    this.#seeds.options = newSeed();
    this.mockSubmitted = false;
    this.mockSelfScores = {};
    this.mockObjectiveResults = {};
    this.mockObjectiveFractions = {};
    this.#legacyMockFenlu = new Set();
    this.activeMockPaperId = null;
    this.activeMockPaperTitle = null;

    const bank = this.bank;
    const blueprint = bank?.examBlueprint;
    if (!bank || !blueprint || blueprint.sections.length === 0) {
      this.mockPaper = [];
      this.currentSetIds = [];
      this.#regular.index = 0;
      return [];
    }

    const sourceBanks =
      options.sourceBanks !== undefined
        ? options.sourceBanks
        : this.#lastMockSourceBanks.length > 0
          ? this.#lastMockSourceBanks
          : [bank];
    const disabledTopics =
      options.disabledTopics !== undefined ? options.disabledTopics : this.#lastMockDisabledTopics;
    const strict = options.strict !== false;

    const evaluation = evaluateMockPool(blueprint, sourceBanks, disabledTopics);
    if (strict && !evaluation.canGenerate) {
      this.mockPaper = [];
      this.currentSetIds = [];
      this.#regular.index = 0;
      return [];
    }

    this.#mockExtraBanks = sourceBanks.filter((b) => b.id !== bank.id).map(normalizeObjectiveQuestions);
    this.#lastMockSourceBanks = [...sourceBanks];
    this.#lastMockDisabledTopics = [...disabledTopics];

    const usedIds = new Set<string>();
    const items: MockPaperItem[] = [];

    // Select constrained (tagged) sections before whole-type sections: drawing
    // in blueprint order let an empty-examTag section eat the tagged pool a
    // later section depends on, producing a short section despite a feasible
    // blueprint. Selection order differs; paper order stays blueprint order.
    const chosenBySection = new Map<number, typeof evaluation.mergedEntries>();
    const selectionOrder = blueprint.sections
      .map((sec, index) => ({ sec, index }))
      .sort((a, b) => {
        const aTagged = (a.sec.examTag ?? '').trim() ? 0 : 1;
        const bTagged = (b.sec.examTag ?? '').trim() ? 0 : 1;
        return aTagged - bTagged || a.index - b.index;
      });

    for (const { sec, index } of selectionOrder) {
      let pool = evaluation.mergedEntries.filter(
        (entry) => !usedIds.has(entry.question.id) && matchesBlueprintSection(entry.question, sec)
      );

      // Only fall back to same-type pool when strict mode is explicitly disabled.
      if (!strict && pool.length < sec.count) {
        const matchedIds = new Set(pool.map((e) => e.question.id));
        const fallback = evaluation.mergedEntries.filter(
          (entry) =>
            !usedIds.has(entry.question.id) &&
            !matchedIds.has(entry.question.id) &&
            normalizeQuestionType(entry.question.type) === normalizeQuestionType(sec.type)
        );
        pool = [...pool, ...fallback];
      }

      const chosen = sec.keepOrder
        ? pool.slice(0, sec.count)
        : shuffleItems(pool, this.#rng ?? Math.random).slice(0, sec.count);
      for (const entry of chosen) usedIds.add(entry.question.id);
      chosenBySection.set(index, chosen);
    }

    blueprint.sections.forEach((sec, index) => {
      const chosen = chosenBySection.get(index) ?? [];
      for (let i = 0; i < chosen.length; i++) {
        const entry = chosen[i];
        const q = entry.question;
        items.push({
          qid: q.id,
          sectionId: sec.id,
          sectionTitle: sec.title,
          type: normalizeQuestionType(q.type),
          examTag: (q.examTag ?? sec.examTag).trim(),
          score: sec.scorePerQuestion,
          indexInSection: i + 1,
          sectionCount: chosen.length,
          globalIndex: items.length,
          sourceBankId: entry.bankId,
        });
      }
    });

    if (items.length === 0) {
      this.mockPaper = [];
      this.currentSetIds = [];
      this.#regular.index = 0;
      return [];
    }

    this.mockPaper = items;
    this.currentSetIds = items.map((item) => item.qid);
    this.#regular.index = 0;
    if (this.shuffleOptions) {
      this.#rebuildOptionOrdersForIds(this.currentSetIds, false);
    }
    this.#restoreOrInitDraftForCurrent(this.#regular);

    if (this.currentQuestion) {
      this.#sync.recordResumeAnchor(bank.id, 'mock', this.currentQuestion.id);
    }

    return items;
  }

  /**
   * Draws a fresh mock exam paper from `bank.examBlueprint` (optionally merged across custom
   * source banks & topic exclusions) and saves it locally to Subject Space.
   */
  createSavedMockPaper(subjectId?: string, options: MockDrawOptions = {}): CreatedMockPaper | null {
    const bank = this.bank;
    const bp = bank?.examBlueprint;
    if (!bank || !bp || bp.sections.length === 0) return null;

    const sourceBanks =
      options.sourceBanks !== undefined
        ? options.sourceBanks
        : this.#lastMockSourceBanks.length > 0
          ? this.#lastMockSourceBanks
          : [bank];
    const disabledTopics =
      options.disabledTopics !== undefined ? options.disabledTopics : this.#lastMockDisabledTopics;

    const evaluation = evaluateMockPool(bp, sourceBanks, disabledTopics);
    if (!evaluation.canGenerate) {
      return null;
    }

    this.mode = 'mock';
    const items = this.drawMockPaper({ sourceBanks, disabledTopics, strict: true });
    if (items.length === 0) return null;

    if (!this.#mockPapers) return null;
    const usedBankIds = Array.from(
      new Set([bank.id, ...sourceBanks.map((b) => b.id), ...items.map((it) => it.sourceBankId || bank.id)])
    );
    const saved = this.#mockPapers.createFromDrawn({
      subjectId: subjectId || bank.subjectId,
      bankId: bank.id,
      sourceBankIds: usedBankIds,
      blueprintTitle: bp.title,
      durationMinutes: bp.durationMinutes,
      totalMax: bp.totalScore || this.mockScoreSummary.totalMax,
      items,
      ...(Object.keys(this.#optionOrders).length > 0
        ? { optionOrders: this.getCurrentOptionOrders() }
        : {}),
    });
    this.activeMockPaperId = saved.id;
    this.activeMockPaperTitle = saved.title;
    this.#mockPersistDirty = !saved.persisted;
    return saved;
  }

  /**
   * Starts a fixed preset paper (teacher-issued): exact questions in exact
   * order with the preset's own section scores — no random drawing, so every
   * student answers the same paper and scores stay comparable.
   */
  createPresetMockPaper(presetId: string, subjectId?: string): CreatedMockPaper | null {
    const bank = this.bank;
    if (!bank) return null;
    const preset = (bank.presetPapers ?? []).find((p) => p.id === presetId);
    if (!preset) return null;

    // 固定卷缺题/重题时整套拒绝：静默跳题会少题且满分按原卷算，分数不可比
    // （隐藏章节、题库更新删题、旧缓存都可能造成引用悬空）。
    const presetQids = preset.sections.flatMap((sec) => sec.questionIds);
    if (
      presetQids.length === 0 ||
      new Set(presetQids).size !== presetQids.length ||
      presetQids.some((qid) => !this.#questionMap.has(qid))
    ) {
      return null;
    }

    const items: MockPaperItem[] = [];
    for (const sec of preset.sections) {
      sec.questionIds.forEach((qid, i) => {
        const q = this.#questionMap.get(qid);
        if (!q) return;
        items.push({
          qid,
          sectionId: sec.id,
          sectionTitle: sec.title,
          type: normalizeQuestionType(q.type),
          examTag: (q.examTag ?? '').trim(),
          score: sec.scorePerQuestion,
          indexInSection: i + 1,
          sectionCount: sec.questionIds.length,
          globalIndex: items.length,
          sourceBankId: bank.id,
        });
      });
    }
    if (items.length === 0) return null;

    this.flushPendingMockPersist();
    this.#regular = new QuizAttempt();
    this.#optionOrders = {};
    this.#seeds.options = newSeed();
    this.mode = 'mock';
    this.mockSubmitted = false;
    this.mockSelfScores = {};
    this.mockObjectiveResults = {};
    this.mockObjectiveFractions = {};
    this.#legacyMockFenlu = new Set();
    this.#mockExtraBanks = [];
    this.mockPaper = items;
    this.currentSetIds = items.map((item) => item.qid);
    this.#regular.index = 0;
    if (this.shuffleOptions) {
      this.#rebuildOptionOrdersForIds(this.currentSetIds, false);
    }
    this.#restoreOrInitDraftForCurrent(this.#regular);

    if (!this.#mockPapers) return null;
    const saved = this.#mockPapers.createFromDrawn({
      subjectId: subjectId || bank.subjectId,
      bankId: bank.id,
      sourceBankIds: [bank.id],
      blueprintTitle: preset.title,
      title: preset.title,
      presetId: preset.id,
      durationMinutes: preset.durationMinutes,
      totalMax: preset.totalScore,
      items,
      ...(Object.keys(this.#optionOrders).length > 0
        ? { optionOrders: this.getCurrentOptionOrders() }
        : {}),
    });
    this.activeMockPaperId = saved.id;
    this.activeMockPaperTitle = saved.title;
    this.#mockPersistDirty = !saved.persisted;

    if (this.currentQuestion) {
      this.#sync.recordResumeAnchor(bank.id, 'mock', this.currentQuestion.id);
    }
    return saved;
  }

  /**
   * Restores a previously generated mock exam paper verbatim (drawn items, saved drafts,
   * submission state, objective grading, and subjective self-scores).
   */
  loadSavedMockPaper(paper: SavedMockPaper): boolean {
    const bank = this.bank;
    if (!bank || paper.bankId !== bank.id) return false;

    const validItems = paper.items.filter((item) => this.#questionMap.has(item.qid));
    if (validItems.length === 0) return false;

    this.mode = 'mock';
    this.mockPaper = validItems.map((item, idx) => ({ ...item, globalIndex: idx }));
    this.mockSubmitted = paper.submitted;
    this.mockSelfScores = { ...paper.selfScores };
    this.mockObjectiveResults = { ...paper.objectiveResults };
    this.mockObjectiveFractions = { ...(paper.objectiveFractions ?? {}) };
    // 旧卷的文字作答和自评分仍按主观题保留，未填的旧草稿可直接切换为代码空位。
    this.#legacyMockFenlu = new Set(validItems.flatMap(({ qid }) => {
      const q = this.#questionMap.get(qid);
      if (!q || !this.getFenluReferenceAnswers(q)) return [];
      const draft = paper.drafts[qid];
      const isLegacy = paper.submitted
        ? !Object.hasOwn(paper.objectiveResults, qid)
        : !!draft?.shortDraft.trim() && !draft.blankInputs.some((value) => value.trim());
      return isLegacy ? [qid] : [];
    }));
    this.activeMockPaperId = paper.id;
    this.activeMockPaperTitle = paper.title;

    const restoredDrafts: Record<string, QuestionDraft> = {};
    for (const item of this.mockPaper) {
      const q = this.#questionMap.get(item.qid);
      if (!q) continue;
      const savedDraft = paper.drafts[item.qid];
      const base = createEmptyDraft(this.#blankCount(q));
      const subj = this.isMockSubjective(q.id);
      const isObjOk = !subj && paper.submitted ? Boolean(paper.objectiveResults[item.qid]) : null;
      restoredDrafts[item.qid] = {
        ...base,
        selectedOptions: restoreSelectedOptions(q, savedDraft?.selectedOptions ?? []),
        blankInputs:
          savedDraft && savedDraft.blankInputs.length > 0
            ? [...savedDraft.blankInputs]
            : base.blankInputs,
        shortDraft: savedDraft ? savedDraft.shortDraft : '',
        isAnswerVisible: paper.submitted,
        hasAnswered: paper.submitted && !subj,
        lastSubmissionCorrect: isObjOk,
        setOutcome: paper.submitted && !subj ? (isObjOk ? 'correct' : 'other') : 'unanswered',
      };
    }

    this.#regular.drafts = restoredDrafts;
    this.#optionOrders = paper.optionOrders ? cloneOptionOrders(paper.optionOrders) : {};
    this.currentSetIds = this.mockPaper.map((item) => item.qid);
    if (!paper.submitted && this.shuffleOptions) {
      this.#rebuildOptionOrdersForIds(this.currentSetIds, true);
    }
    this.#regular.index = 0;
    this.#restoreOrInitDraftForCurrent();

    if (this.currentQuestion) {
      this.#sync.recordResumeAnchor(bank.id, 'mock', this.currentQuestion.id);
    }
    return true;
  }

  /**
   * Grades all objective questions automatically, records attempted objective outcomes into
   * SyncStore (wrong answers enter mistake book; consecutive correct answers respect masteryThreshold),
   * and reveals reference answers for subjective/application self-scoring.
   */
  submitMockExam(): MockSubmitResult {
    const bank = this.bank;
    if (!bank || this.mode !== 'mock' || this.mockPaper.length === 0) {
      return { summary: this.mockScoreSummary, notifyAutoClearedMistake: false };
    }

    if (this.mockSubmitted) {
      return { summary: this.mockScoreSummary, notifyAutoClearedMistake: false };
    }

    this.#saveCurrentDraftToSet();

    const nextResults: Record<string, boolean> = {};
    const nextFractions: Record<string, number> = {};
    const nextDrafts: Record<string, QuestionDraft> = { ...this.#attempt.drafts };
    const grades: GradedAnswer[] = [];

    for (const item of this.mockPaper) {
      const q = this.#questionMap.get(item.qid);
      if (!q) continue;
      const existingDraft = nextDrafts[q.id] ?? createEmptyDraft(this.#blankCount(q));

      if (this.isMockSubjective(q.id)) {
        nextDrafts[q.id] = {
          ...existingDraft,
          isAnswerVisible: true,
        };
        continue;
      }

      const evaluation = this.#evaluateObjectiveDraft(q, existingDraft);
      nextResults[q.id] = evaluation.isCorrect;
      // Multi-blank questions (e.g. 连线 matching) earn partial credit per
      // correct blank instead of all-or-nothing; the boolean result above
      // still drives the mistake book (only a clean sweep counts correct).
      const total = this.#blankCount(q);
      if (total > 0) nextFractions[q.id] = (total - evaluation.wrongBlankIndices.length) / total;

      if (evaluation.attempted) {
        const ownerBankId = item.sourceBankId || this.getOwnerBankId(q.id) || bank.id;
        grades.push({ examId: ownerBankId, qid: q.id, isCorrect: evaluation.isCorrect });
      }

      nextDrafts[q.id] = {
        ...existingDraft,
        hasAnswered: true,
        isAnswerVisible: true,
        lastSubmissionCorrect: evaluation.isCorrect,
        wrongBlankIndices: evaluation.wrongBlankIndices,
        setOutcome: evaluation.isCorrect ? 'correct' : 'other',
      };
    }

    const { notifyAutoClearedMistake } = this.#applyGradedOutcomes(grades);
    this.#regular.drafts = nextDrafts;
    this.mockObjectiveResults = nextResults;
    this.mockObjectiveFractions = nextFractions;
    this.#optionOrders = this.getCurrentOptionOrders();
    this.mockSubmitted = true;
    this.#restoreOrInitDraftForCurrent();
    this.#persistActiveMockPaper();

    return {
      summary: this.mockScoreSummary,
      notifyAutoClearedMistake,
      saveError: this.#mockPapers?.lastError,
    };
  }

  /**
   * Sets a subjective/application self-assessment score clamped to `[0, item.score]` in 0.5 steps.
   */
  setMockSelfScore(qid: string, rawScore: number): void {
    const item = this.#mockItemMap.get(qid);
    if (!item || !this.isMockSubjective(qid) || !Number.isFinite(rawScore)) return;
    const clamped = Math.max(0, Math.min(item.score, rawScore));
    const rounded = Math.round(clamped * 2) / 2;
    this.mockSelfScores = {
      ...this.mockSelfScores,
      [qid]: rounded,
    };
    this.#persistActiveMockPaper();
  }

  clearMockSelfScore(qid: string): void {
    if (!(qid in this.mockSelfScores)) return;
    const next = { ...this.mockSelfScores };
    delete next[qid];
    this.mockSelfScores = next;
    this.#persistActiveMockPaper();
  }

  // ---------------------------------------------------------------------------
  // Tier-1 Type Filters (include / exclude) + ExamTag Filter + Topic Filter + Skip Mastered
  // ---------------------------------------------------------------------------

  getTypeFilterState(type: FilterQuestionType): TypeFilterState {
    if (this.filter.includeTypes.includes(type)) return 'include';
    if (this.filter.excludeTypes.includes(type)) return 'exclude';
    return 'neutral';
  }

  toggleIncludeType(type: FilterQuestionType): void {
    const current = this.filter;
    const isIncluded = current.includeTypes.includes(type);
    const includeTypes = isIncluded
      ? current.includeTypes.filter((t) => t !== type)
      : [...current.includeTypes, type];
    const excludeTypes = current.excludeTypes.filter((t) => t !== type);
    this.#applyFilter({ ...current, includeTypes, excludeTypes });
  }

  toggleExcludeType(type: FilterQuestionType): void {
    const current = this.filter;
    const isExcluded = current.excludeTypes.includes(type);
    const excludeTypes = isExcluded
      ? current.excludeTypes.filter((t) => t !== type)
      : [...current.excludeTypes, type];
    const includeTypes = current.includeTypes.filter((t) => t !== type);
    this.#applyFilter({ ...current, includeTypes, excludeTypes });
  }

  /**
   * Cycles a standard question type across `neutral -> include -> exclude -> neutral`.
   */
  cycleTypeFilter(type: FilterQuestionType): TypeFilterState {
    const state = this.getTypeFilterState(type);
    if (state === 'neutral') {
      this.toggleIncludeType(type);
      return 'include';
    }
    if (state === 'include') {
      this.toggleExcludeType(type);
      return 'exclude';
    }
    this.toggleExcludeType(type);
    return 'neutral';
  }

  toggleExamTag(tag: string): void {
    const trimmed = tag.trim();
    if (!trimmed) return;
    const current = this.filter;
    const existing = current.examTags ?? [];
    const examTags = existing.includes(trimmed)
      ? existing.filter((t) => t !== trimmed)
      : [...existing, trimmed];
    this.#applyFilter({ ...current, examTags });
  }

  setExamTags(examTags: string[]): void {
    this.#applyFilter({ ...this.filter, examTags });
  }

  clearExamTags(): void {
    if ((this.filter.examTags?.length ?? 0) === 0) return;
    this.#applyFilter({ ...this.filter, examTags: [] });
  }

  toggleTopic(topic: string): void {
    const trimmed = topic.trim();
    if (!trimmed) return;
    const current = this.filter;
    const exists = current.topics.includes(trimmed);
    const topics = exists
      ? current.topics.filter((t) => t !== trimmed)
      : [...current.topics, trimmed];
    this.#applyFilter({ ...current, topics });
  }

  setTopics(topics: string[]): void {
    this.#applyFilter({ ...this.filter, topics });
  }

  clearTopics(): void {
    if (this.filter.topics.length === 0) return;
    this.#applyFilter({ ...this.filter, topics: [] });
  }

  setSkipMastered(skip: boolean): void {
    if (this.filter.skipMastered === skip) return;
    this.#applyFilter({ ...this.filter, skipMastered: skip });
  }

  toggleSkipMastered(): boolean {
    const next = !this.filter.skipMastered;
    this.setSkipMastered(next);
    return next;
  }

  setJudgeFalseOnly(on: boolean): void {
    if (Boolean(this.filter.judgeFalseOnly) === on) return;
    this.#applyFilter({ ...this.filter, judgeFalseOnly: on });
  }

  setFilter(patch: Partial<FilterConfig>): void {
    const merged: FilterConfig = {
      ...this.filter,
      ...patch,
      includeTypes: patch.includeTypes ?? this.filter.includeTypes,
      excludeTypes: patch.excludeTypes ?? this.filter.excludeTypes,
      examTags: patch.examTags ?? this.filter.examTags ?? [],
      topics: patch.topics ?? this.filter.topics,
      skipMastered: patch.skipMastered ?? this.filter.skipMastered,
      judgeFalseOnly: patch.judgeFalseOnly ?? this.filter.judgeFalseOnly ?? false,
    };
    this.#applyFilter(merged);
  }

  /**
   * Resets only active question-bank filters while preserving user preferences
   * (`masteryThreshold`, `batchSize`, `practiceOrder`, `crossDeviceResume`, `autoNextOnCorrect`, `shuffleOptions`, `cursorGlow`, `shortcuts`).
   */
  resetFilter(): void {
    this.#applyFilter({
      ...this.filter,
      includeTypes: [],
      excludeTypes: [],
      examTags: [],
      topics: [],
      skipMastered: false,
      judgeFalseOnly: false,
    });
  }

  #applyFilter(rawFilter: FilterConfig): void {
    const prevKey = this.#eligibleFilterSignature(this.filter);
    const normalized = buildNormalizedFilter(rawFilter);
    const nextKey = this.#eligibleFilterSignature(normalized);
    this.#sync.updateSettings({ filter: normalized });

    if (prevKey !== nextKey) {
      this.#savedPracticeSession = null;
      // 刷题、错题和未做模式共用 cycle 池：改筛选后未答题同样要回滚，
      // 否则新筛选下 nextSet 会被 seen 挡住、误报本轮刷完。
      if (
        this.bank &&
        this.isDrillMode &&
        this.currentSetIds.length > 0
      ) {
        this.#saveCurrentDraftToSet();
        this.#rollbackUnansweredFromCycle();
      }
    }

    // In recite mode, keep the displayed list immediately synchronized with the updated filter.
    if (this.bank && this.mode === 'recite') {
      const previousQid = this.currentQuestion?.id ?? null;
      this.currentSetIds = this.eligibleQuestions.map((q) => q.id);
      const preservedIdx = previousQid ? this.currentSetIds.indexOf(previousQid) : -1;
      if (preservedIdx < 0) this.reciteHasAnchor = false;
      this.#attempt.index = preservedIdx >= 0 ? preservedIdx : 0;
    }
  }

  #eligibleFilterSignature(f: FilterConfig): string {
    return JSON.stringify({
      studyLabelId: this.studyLabelId,
      includeTypes: [...f.includeTypes].sort(),
      excludeTypes: [...f.excludeTypes].sort(),
      examTags: [...(f.examTags ?? [])].sort(),
      topics: [...f.topics].sort(),
      skipMastered: Boolean(f.skipMastered),
      judgeFalseOnly: f.judgeFalseOnly === true,
    });
  }

  #rollbackUnansweredFromCycle(): void {
    if (this.currentSetIds.length === 0 || this.#seenInCycleIds.length === 0) return;
    const toRemove = new Set<string>();
    for (const qid of this.currentSetIds) {
      const draft = this.#regular.drafts[qid];
      const untouched =
        !draft || (draft.setOutcome === 'unanswered' && !draft.hasAnswered && !draft.hasPeeked);
      if (untouched) {
        toRemove.add(qid);
      }
    }
    if (toRemove.size === 0) return;
    this.#seenInCycleIds = this.#seenInCycleIds.filter((id) => !toRemove.has(id));
  }

  // ---------------------------------------------------------------------------
  // Non-Repeating "再来一组" Cycle Pool
  // ---------------------------------------------------------------------------

  // 算法 v1 分开抽题和排序。章节顺序模式不消耗随机数，按题型模式仅在题型内随机。
  #draw(pool: Question[], size: number): Question[] {
    if (this.practiceOrder === 'by-type-topic') return sortQuestionsByType(pool, this.#bankIndexMap).slice(0, size);
    const selected = shuffleItems(pool, this.#rng ?? createSeededRng(this.#seeds.pool)).slice(0, size);
    const ordered = shuffleItems(selected, this.#rng ?? createSeededRng(this.#seeds.order));
    return this.practiceOrder === 'by-type' ? sortQuestionsByType(ordered) : ordered;
  }

  resetCycle(): void {
    this.#savedPracticeSession = null;
    this.#reviewDrafts.clear();
    this.#seenInCycleIds = [];
    this.cycleCount = 1;
    this.cycleJustReset = false;
    this.cycleResetNotice = null;
  }

  clearCycleNotice(): void {
    this.cycleResetNotice = null;
  }

  /**
   * Draws the next non-repeating batch of questions from `eligibleQuestions - seenInCycle`
   * and clears temporary drafts from the finished set.
   * When `batchSize === 0` ("全部"), draws all unseen (or all eligible on reset) questions.
   */
  nextSet(options: { batchSize?: number; force?: boolean; seeds?: QuizSeeds } = {}): NextSetResult {
    if (this.isNextLocked && !options.force) {
      return {
        drawn: [],
        cycleReset: false,
        notice: null,
        blockedByLock: true,
      };
    }

    this.#savedPracticeSession = null;
    this.#finalizeCurrentQuestionBeforeLeave();
    if (this.mode === 'practice' || this.mode === 'wrong') {
      for (const [qid, draft] of Object.entries(this.#regular.drafts)) {
        if (draft.hasAnswered) this.#reviewDrafts.set(qid, draft);
      }
    }
    this.#regular = new QuizAttempt();
    this.#optionOrders = {};
    this.#startBatch(false, options.seeds);

    const eligible = this.eligibleQuestions;
    if (!this.bank || eligible.length === 0) {
      this.currentSetIds = [];
      this.#regular.index = 0;
      this.cycleJustReset = false;
      this.cycleResetNotice = null;
      if (this.mode === 'undone') this.#recordResume(null);
      return {
        drawn: [],
        cycleReset: false,
        notice: null,
        blockedByLock: false,
      };
    }

    const rawSize = options.batchSize ?? this.batchSize ?? DEFAULT_BATCH_SIZE;
    const size = rawSize <= 0 ? eligible.length : Math.max(1, Math.floor(rawSize));
    const seenSet = new Set(this.#seenInCycleIds);
    const unseen = eligible.filter((q) => !seenSet.has(q.id));

    const cycleReset = unseen.length === 0;
    let notice: string | null = null;
    if (cycleReset) {
      seenSet.clear();
      this.#reviewDrafts.clear();
      this.cycleCount += 1;
      notice = `本轮 ${eligible.length} 题已全部刷完，已开启第 ${this.cycleCount} 轮`;
    }
    const drawn = this.#draw(cycleReset ? eligible : unseen, size);
    for (const q of drawn) seenSet.add(q.id);
    this.#seenInCycleIds = [...seenSet];

    this.cycleJustReset = cycleReset;
    this.cycleResetNotice = notice;
    this.currentSetIds = drawn.map((q) => q.id);
    this.#regular.index = 0;
    if (this.mode !== 'recite' && this.shuffleOptions) {
      this.#rebuildOptionOrdersForIds(this.currentSetIds, false);
    }
    this.#restoreOrInitDraftForCurrent(this.#regular);
    this.#persistQuizSession();

    if (this.currentQuestion) {
      this.#recordResume(this.currentQuestion.id);
    }

    return {
      drawn,
      cycleReset,
      notice,
      blockedByLock: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Answer Peek Toggle, Objective / Blank / Short / Application Submissions & Mastered Actions
  // ---------------------------------------------------------------------------

  showAnswer(): void {
    if (!this.currentQuestion) return;
    if (this.mode === 'mock' && !this.mockSubmitted) return;
    this.#draft.isAnswerVisible = true;
    // Only count as peeking if the user reveals the answer before submitting an answer.
    if (!this.assistedPractice && this.mode !== 'recite' && this.mode !== 'mock' && !this.hasAnswered) {
      this.#draft.hasPeeked = true;
    }
    this.#saveCurrentDraftToSet();
  }

  hideAnswer(): void {
    this.#draft.isAnswerVisible = false;
    this.#saveCurrentDraftToSet();
  }

  toggleAnswerVisibility(): boolean {
    if (this.mode === 'mock' && !this.mockSubmitted) return false;
    if (this.isAnswerVisible) {
      this.hideAnswer();
      return false;
    }
    this.showAnswer();
    return true;
  }

  /**
   * Selects an option for `single`, `judge`, or `multi` questions.
   * - In `mock` mode prior to submission: records choices silently without spoilers or immediate grading.
   * - In drill modes: `single` and `judge` evaluate immediately; `multi` toggles until `submitMultiAnswer()`.
   */
  selectOption(key: string): ObjectiveSubmitResult | null {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question) return null;

    const normalizedKey = normalizeOptionKey(key);
    const qType = normalizeQuestionType(question.type);

    if (this.mode === 'mock') {
      if (this.mockSubmitted) return null;
      if (qType === 'multi') {
        if (this.selectedOptions.includes(normalizedKey)) {
          this.#draft.selectedOptions = this.selectedOptions.filter((k) => k !== normalizedKey);
        } else {
          this.#draft.selectedOptions = [...this.selectedOptions, normalizedKey];
        }
        this.#saveCurrentDraftToSet();
        return null;
      }
      if (qType === 'single' || qType === 'judge') {
        this.#draft.selectedOptions = [normalizedKey];
        this.#saveCurrentDraftToSet();
        return null;
      }
      return null;
    }

    if (this.hasAnswered) return null;

    if (qType === 'multi') {
      if (this.selectedOptions.includes(normalizedKey)) {
        this.#draft.selectedOptions = this.selectedOptions.filter((k) => k !== normalizedKey);
      } else {
        this.#draft.selectedOptions = [...this.selectedOptions, normalizedKey];
      }
      this.#saveCurrentDraftToSet();
      return null;
    }

    if (qType !== 'single' && qType !== 'judge') {
      return null;
    }

    this.#draft.selectedOptions = [normalizedKey];
    const isCorrect = isCorrectChoice(question, this.selectedOptions);

    this.#draft.hasAnswered = true;
    this.#draft.lastSubmissionCorrect = isCorrect;
    this.#draft.isAnswerVisible = true;
    this.#draft.setOutcome = isCorrect ? 'correct' : 'other';

    const outcome = this.#applyGradedOutcome(question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, ...outcome };
  }

  submitMultiAnswer(keys?: string[]): ObjectiveSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || normalizeQuestionType(question.type) !== 'multi') {
      return { ok: false };
    }
    if (this.mode === 'mock') {
      return { ok: Boolean(this.lastSubmissionCorrect) };
    }
    if (this.hasAnswered) {
      return { ok: Boolean(this.lastSubmissionCorrect), autoMastered: false };
    }

    if (keys !== undefined) {
      this.#draft.selectedOptions = normalizeChoiceList(keys);
    }

    const isCorrect = isCorrectChoice(question, this.selectedOptions);

    this.#draft.hasAnswered = true;
    this.#draft.lastSubmissionCorrect = isCorrect;
    this.#draft.isAnswerVisible = true;
    this.#draft.setOutcome = isCorrect ? 'correct' : 'other';

    const outcome = this.#applyGradedOutcome(question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, ...outcome };
  }

  setBlankInput(index: number, value: string): void {
    if (index < 0) return;
    if (this.mode === 'mock' && this.mockSubmitted) return;
    const next = [...this.blankInputs];
    while (next.length <= index) {
      next.push('');
    }
    next[index] = value;
    this.#draft.blankInputs = next;
    this.#saveCurrentDraftToSet('debounced');
  }

  setBlankInputs(values: string[]): void {
    const count = this.expectedBlankCount;
    const next: string[] = [];
    for (let i = 0; i < Math.max(count, values.length); i++) {
      next.push(values[i] ?? '');
    }
    this.#draft.blankInputs = next;
    this.#saveCurrentDraftToSet();
  }

  /**
   * Validates all blank inputs against `question.correctAnswer`.
   * - Any wrong blank immediately persists `{ result: 'other', isMistake: true, isMastered: false }`,
   *   resets `correctStreak` to 0, records `wrongBlankIndices`, and locks forward navigation (`isNextLocked = true`).
   * - Re-submitting with all blanks corrected unlocks forward navigation while preserving
   *   `isMistake = true` (and `setOutcome = 'other'`) when a mistake occurred earlier on this question.
   */
  submitBlankAnswer(inputs?: string[]): BlankSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (
      !bank ||
      !question ||
      !this.expectedBlankCount ||
      this.mode === 'mock' || this.mode === 'recite'
    ) {
      return { ok: false, wrongIndices: [], locked: this.isNextLocked };
    }

    if (inputs !== undefined) {
      this.setBlankInputs(inputs);
    }

    // Already passed cleanly in this set: avoid re-scoring/double-counting streak on Enter re-press.
    if (this.hasAnswered && !this.isNextLocked && this.lastSubmissionCorrect === true) {
      return { ok: true, wrongIndices: [], locked: false, autoMastered: false };
    }

    const { wrongBlankIndices: wrongIndices } = this.#evaluateObjectiveDraft(question, this.#draft);
    if (this.currentFenluAnswers) this.#draft.isAnswerVisible = true;

    this.#draft.wrongBlankIndices = wrongIndices;
    this.#draft.hasAnswered = true;

    if (wrongIndices.length > 0) {
      this.#draft.blankFailedOnce = true;
      this.#draft.isNextLocked = true;
      this.#draft.lastSubmissionCorrect = false;
      this.#draft.setOutcome = 'other';
      this.#applyGradedOutcome(question.id, false);
      this.#saveCurrentDraftToSet();
      return { ok: false, wrongIndices, locked: true, autoMastered: false };
    }

    this.#draft.isNextLocked = false;
    this.#draft.lastSubmissionCorrect = true;

    if (this.blankFailedOnce) {
      // Preserve the mistake-book status and zero streak after forced correction so the
      // question stays tracked for spaced review while unlocking "下一题".
      this.#draft.setOutcome = 'other';
      this.#applyGradedOutcome(question.id, false);
      this.#saveCurrentDraftToSet();
      return { ok: true, wrongIndices: [], locked: false, autoMastered: false };
    }

    this.#draft.setOutcome = 'correct';
    const outcome = this.#applyGradedOutcome(question.id, true);
    this.#saveCurrentDraftToSet();

    return { ok: true, wrongIndices: [], locked: false, ...outcome };
  }

  setShortDraft(text: string): void {
    if (this.mode === 'mock' && this.mockSubmitted) return;
    this.#draft.shortDraft = text;
    this.#saveCurrentDraftToSet('debounced');
  }

  selfGradeShort(isCorrect: boolean): ObjectiveSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    // 与 gradeCurrentResult/submitBlankAnswer 一致：模拟卷交卷前、背题模式不许自评落账，
    // 否则会绕过 mock 的统一判分直接写错题/掌握状态。
    if (!bank || !question || this.currentFenluAnswers || this.mode === 'mock' || this.mode === 'recite') {
      return { ok: false };
    }

    this.#draft.hasAnswered = true;
    this.#draft.lastSubmissionCorrect = isCorrect;
    this.#draft.isAnswerVisible = true;
    this.#draft.setOutcome = isCorrect ? 'correct' : 'other';

    const outcome = this.#applyGradedOutcome(question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, ...outcome };
  }

  /**
   * Grades the current question via keyboard shortcuts while preserving
   * `correctStreak`, auto-mastery/auto-mistake-removal thresholds, and active-set status.
   */
  gradeCurrentResult(isCorrect: boolean): ObjectiveSubmitResult | null {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || this.mode === 'mock') return null;

    const qType = normalizeQuestionType(question.type);
    if (this.currentFenluAnswers) return null;
    if (isSubjectiveType(qType)) {
      return this.selfGradeShort(isCorrect);
    }
    // 客观题未作答、未看答案时不许自评直接判分（E/W 误触污染错题/掌握状态）；
    // 已答或已看答案后允许改判，管理员辅助模式数据隔离、手动判分是既定用法。
    if (!this.hasAnswered && !this.isAnswerVisible && !this.assistedPractice) {
      return null;
    }
    if (isCorrect && this.isNextLocked) {
      return null;
    }

    this.#draft.hasAnswered = true;
    this.#draft.lastSubmissionCorrect = isCorrect;
    this.#draft.isAnswerVisible = true;
    this.#draft.setOutcome = isCorrect ? 'correct' : 'other';

    const outcome = this.#applyGradedOutcome(question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, ...outcome };
  }

  /**
   * Unified submit entrypoint (useful for Enter-key shortcut handling in UI).
   */
  submitAnswer(): BlankSubmitResult | ObjectiveSubmitResult | null {
    const question = this.currentQuestion;
    if (!question || this.mode === 'mock') return null;
    const qType = normalizeQuestionType(question.type);
    if (this.expectedBlankCount) return this.submitBlankAnswer();
    if (qType === 'multi') return this.submitMultiAnswer();
    return null;
  }

  /** 只对当前题操作一次。走原判分流程，选项使用题库原键，不受展示顺序影响。 */
  autoAnswerCurrent(): boolean {
    const q = this.currentQuestion;
    if (!this.assistedPractice || !this.#sync.adminAutoAnswer || !q ||
        (this.hasAnswered && !this.isNextLocked)) return false;

    if (this.currentFenluAnswers) return this.submitBlankAnswer(this.currentFenluAnswers).ok;
    const type = normalizeQuestionType(q.type);
    if (type === 'blank') {
      const inputs = getExpectedBlanks(q);
      return inputs.length > 0 && inputs.every(normalizeBlankText) && this.submitBlankAnswer(inputs).ok;
    }
    if (isSubjectiveType(type)) {
      const text = q.answerFormats.brief?.trim() || q.answerFormats.points?.join('\n') ||
        q.answerFormats.detail?.trim() || getExpectedBlanks(q).join('\n');
      if (!text.trim()) return false;
      this.setShortDraft(text);
      return this.selfGradeShort(true).ok;
    }
    const choices = correctOptionKeys(q);
    if (!choices.length || choices.some((key) => !key || !q.options?.some((o) => normalizeOptionKey(o.key) === key))) {
      return false;
    }
    return type === 'multi' ? this.submitMultiAnswer(choices).ok : this.selectOption(choices[0])?.ok === true;
  }

  /**
   * Toggles `isMastered` for the target question (defaults to current).
   * Always allows manual override on top of automatic mastery:
   * - Marking mastered reveals the answer first without counting as a peek-mistake.
   * - Manually un-mastering resets `correctStreak` to 0 so auto-mastery requires fresh consecutive wins.
   */
  toggleMastered(qid?: string): boolean {
    const bank = this.bank;
    const targetQid = qid ?? this.currentQuestion?.id;
    if (!bank || !targetQid || this.assistedPractice) return false;

    const ownerBankId = this.getOwnerBankId(targetQid) || bank.id;
    const existing = this.#sync.getQuestionState(ownerBankId, targetQid);
    const nextMastered = !Boolean(existing?.isMastered);
    const isCurrent = targetQid === this.currentQuestion?.id;

    if (nextMastered) {
      if (isCurrent && !(this.mode === 'mock' && !this.mockSubmitted)) {
        // Reveal answer BEFORE persisting mastered flag; do not mark `hasPeeked = true`.
        this.#draft.isAnswerVisible = true;
        this.#draft.markedMasteredOnVisit = true;
      }
      if (this.mode === 'recite') {
        this.reciteRevealOverrides[targetQid] = true;
      }

      this.#sync.updateQuestionState(
        ownerBankId,
        targetQid,
        existing
          ? { isMastered: true }
          : { result: 'correct', isMistake: false, isMastered: true }
      );
    } else {
      if (isCurrent) {
        this.#draft.markedMasteredOnVisit = false;
      }
      this.#resetCorrectStreak(ownerBankId, targetQid);
      this.#sync.updateQuestionState(ownerBankId, targetQid, { isMastered: false });
    }

    if (isCurrent) {
      this.#saveCurrentDraftToSet();
    }

    return nextMastered;
  }

  toggleMistake(qid?: string): boolean {
    const bank = this.bank;
    const targetQid = qid ?? this.currentQuestion?.id;
    if (!bank || !targetQid || this.assistedPractice) return false;

    const ownerBankId = this.getOwnerBankId(targetQid) || bank.id;
    const nextMistake = !this.#sync.isMistake(ownerBankId, targetQid);
    if (nextMistake) {
      // Adding to mistakes resets consecutive-correct streak and clears mastered so the learner
      // must earn `masteryThreshold` fresh consecutive correct answers to auto-clear & re-master.
      this.#resetCorrectStreak(ownerBankId, targetQid);
      this.#sync.updateQuestionState(ownerBankId, targetQid, {
        isMistake: true,
        isMastered: false,
      });
    } else {
      this.#sync.updateQuestionState(ownerBankId, targetQid, { isMistake: false });
    }
    return nextMistake;
  }

  // ---------------------------------------------------------------------------
  // Recite Mode Eye-Icon Visibility Controls
  // ---------------------------------------------------------------------------

  isReciteAnswerVisible(qid: string): boolean {
    return this.reciteRevealOverrides[qid] ?? this.reciteAllRevealed;
  }

  toggleReciteAnswerVisible(qid: string): boolean {
    const next = !this.isReciteAnswerVisible(qid);
    this.reciteRevealOverrides[qid] = next;
    return next;
  }

  toggleReciteAllRevealed(force?: boolean): boolean {
    const next = force !== undefined ? force : !this.reciteAllRevealed;
    this.reciteAllRevealed = next;
    this.reciteRevealOverrides = {};
    return next;
  }

  /**
   * 知识点记忆自评落账：只在背题模式可用，走与刷题相同的统一判分守卫
   * （#applyGradedOutcomes：连对阈值自动掌握/移出错题、答错进错题本），
   * 不绕过 mock 统一判分。'fuzzy' 只记录本次复习、不改掌握/错题状态，
   * 卡片会因未掌握排在复习队列前面。
   */
  knowledgeSelfGrade(
    qids: string[],
    level: 'remember' | 'fuzzy' | 'forgot'
  ): { ok: boolean; graded: number; notifyAutoClearedMistake?: boolean } {
    const bank = this.bank;
    if (!bank || this.mode !== 'recite' || qids.length === 0) return { ok: false, graded: 0 };
    // 只落账当前题集内的题并去重：集外 qid 不能借当前 bank 落账，
    // 同一 qid 重复传入也不能在一卡内重复刷连对。
    const inSet = new Set(this.currentSetIds);
    const uniqueQids = [...new Set(qids)].filter((qid) => inSet.has(qid));
    if (uniqueQids.length === 0) return { ok: false, graded: 0 };
    if (level === 'fuzzy') return { ok: true, graded: 0 };
    const { notifyAutoClearedMistake } = this.#applyGradedOutcomes(uniqueQids.map((qid) => ({
      examId: this.getOwnerBankId(qid) || bank.id,
      qid,
      isCorrect: level === 'remember',
    })));
    return { ok: true, graded: uniqueQids.length, notifyAutoClearedMistake };
  }

  // ---------------------------------------------------------------------------
  // Question Navigation & Cross-Device Resume Jump
  // ---------------------------------------------------------------------------

  nextQuestion(): boolean {
    if (this.isNextLocked) {
      return false;
    }
    if (this.currentIndex >= this.currentSetIds.length - 1) {
      return false;
    }
    return this.#moveToIndex(this.currentIndex + 1);
  }

  prevQuestion(): boolean {
    if (this.currentIndex <= 0) {
      return false;
    }
    return this.#moveToIndex(this.currentIndex - 1);
  }

  goToIndex(index: number): boolean {
    if (index < 0 || index >= this.currentSetIds.length) {
      return false;
    }
    if (this.mode === 'recite') this.reciteHasAnchor = true;
    if (index === this.currentIndex) {
      return true;
    }
    if (index > this.currentIndex && this.isNextLocked) {
      return false;
    }
    return this.#moveToIndex(index);
  }

  /**
   * Navigates directly to a specific question ID in the loaded bank (e.g. from search or remote resume).
   * Inserts the question into the active set if it is not currently in `currentSetIds`.
   */
  goToQuestion(qid: string, options: { skipFinalize?: boolean } = {}): boolean {
    if (!this.bank || !this.#questionMap.has(qid)) {
      return false;
    }

    // 允许本组回看，但旧的本机或跨设备锚点不能把已答题插进新组。
    let idx = this.currentSetIds.indexOf(qid);
    if (idx === -1 && this.studyLabelId && !this.#labelQuestions?.has(qid)) return false;
    if (idx === -1 && this.mode === 'undone' && !this.eligibleQuestions.some(q => q.id === qid)) {
      return false;
    }

    if (!options.skipFinalize) {
      this.#finalizeCurrentQuestionBeforeLeave();
      this.#saveCurrentDraftToSet('navigation');
    }

    if (idx === -1) {
      // 只在主动插入组外题时恢复历史作答。正常抽到的新题和清空后的题仍可重新作答。
      if (!options.skipFinalize && !this.assistedPractice && (this.mode === 'practice' || this.mode === 'wrong')) {
        const review = this.#reviewDrafts.get(qid);
        if (review) this.#regular.drafts[qid] = review;
      }
      if (this.assistedPractice && this.currentSetIds.length) this.#regular.index += 1;
      this.currentSetIds = [qid, ...this.currentSetIds];
      idx = 0;
    }

    if (this.mode === 'recite') this.reciteHasAnchor = true;
    this.#attempt.index = idx;
    this.#restoreOrInitDraftForCurrent();
    this.#persistQuizSession();
    this.#recordResume(qid);
    return true;
  }

  /**
   * Accepts `syncStore.pendingRemoteResume` and jumps immediately if the anchor belongs
   * to the currently loaded bank; returns the anchor so callers can load another bank if needed.
   */
  applyRemoteResumeAndJump(): RemoteResumeAnchor | null {
    const anchor = this.#sync.applyRemoteResume();
    if (!anchor) return null;

    if (this.bank && anchor.lastExamId === this.bank.id) {
      if (anchor.lastMode && anchor.lastMode !== this.mode) {
        this.setMode(anchor.lastMode);
      }
      if (anchor.lastQid) {
        this.goToQuestion(anchor.lastQid);
      }
    }
    return anchor;
  }

  // ---------------------------------------------------------------------------
  // Internal Grading, Draft & Streak Helpers
  // ---------------------------------------------------------------------------

  #evaluateObjectiveDraft(
    question: Question,
    draft: QuestionDraft
  ): { attempted: boolean; isCorrect: boolean; wrongBlankIndices: number[] } {
    const qType = normalizeQuestionType(question.type);

    if (qType === 'single' || qType === 'judge' || qType === 'multi') {
      return {
        attempted: draft.selectedOptions.length > 0,
        isCorrect: isCorrectChoice(question, draft.selectedOptions),
        wrongBlankIndices: [],
      };
    }

    const fenlu = this.getFenluAnswers(question);
    if (qType === 'blank' || fenlu) {
      const expected = fenlu ?? getExpectedBlanks(question);
      const check = fenlu ? isFenluAnswerCorrect : isBlankAnswerCorrect;
      const attempted = draft.blankInputs.some((v) => v.trim().length > 0);
      const wrongIndices: number[] = [];
      for (let i = 0; i < expected.length; i++) {
        if (!check(draft.blankInputs[i] ?? '', expected[i] ?? '')) {
          wrongIndices.push(i);
        }
      }
      return {
        attempted,
        isCorrect: attempted && wrongIndices.length === 0,
        wrongBlankIndices: wrongIndices,
      };
    }

    return { attempted: false, isCorrect: false, wrongBlankIndices: [] };
  }

  #applyGradedOutcome(
    qid: string,
    isCorrect: boolean
  ): {
    autoMastered: boolean;
    autoClearedMistake: boolean;
    notifyAutoClearedMistake: boolean;
  } {
    if (this.assistedPractice) {
      return { autoMastered: false, autoClearedMistake: false, notifyAutoClearedMistake: false };
    }
    const bankId = this.getOwnerBankId(qid);
    if (this.#draft.streakBase === null) {
      this.#draft.streakBase = this.getCorrectStreak(bankId, qid);
    }
    return this.#applyGradedOutcomes([{ examId: bankId, qid, isCorrect, streakBase: this.#draft.streakBase }]);
  }

  #applyGradedOutcomes(grades: GradedAnswer[]) {
    const threshold = this.masteryThreshold;
    let autoMastered = false;
    let autoClearedMistake = false;
    let streaksChanged = false;
    const changes = grades.map(({ examId, qid, isCorrect, streakBase }) => {
      const key = makeQuestionStateKey(examId, qid);
      const streakKey = this.#streakKey(examId, qid);
      const current = this.#correctStreaks[streakKey] ?? 0;
      const next = isCorrect ? (streakBase ?? this.#restoredStreaks[key] ?? current) + 1 : 0;
      // 恢复后首次判分接续节点。即使新值碰巧和本机相等，也要解除这道题的覆盖。
      delete this.#restoredStreaks[key];
      // $state 的题级属性可直接更新。整张知识点卡或一次交卷只序列化一次连对表。
      if (next !== current) {
        if (next) this.#correctStreaks[streakKey] = next;
        else delete this.#correctStreaks[streakKey];
        streaksChanged = true;
      }

      const patch: QuestionStatePatch = isCorrect
        ? { result: 'correct' }
        : { result: 'other', isMistake: true, isMastered: false };
      if (threshold > 0 && next >= threshold) {
        const existing = this.#sync.getQuestionState(examId, qid);
        autoMastered ||= !existing?.isMastered;
        autoClearedMistake ||= Boolean(existing?.isMistake);
        patch.isMastered = true;
        patch.isMistake = false;
      }
      return { examId, qid, patch };
    });
    if (streaksChanged) this.#persistStreaksToStorage();
    this.#sync.updateQuestionStates(changes);
    const notifyAutoClearedMistake = autoClearedMistake && this.#consumeFirstAutoClearMistakeNotice();
    return { autoMastered, autoClearedMistake, notifyAutoClearedMistake };
  }

  /**
   * Returns true only on the very first automatic mistake removal across the site, then
   * persists the flag to localStorage so all subsequent auto-removals happen silently.
   */
  #consumeFirstAutoClearMistakeNotice(): boolean {
    if (this.#autoClearMistakeNoticedInSession) return false;
    if (this.#storage) {
      try {
        if (this.#storage.getItem(AUTO_CLEAR_MISTAKE_NOTICED_KEY) === '1') {
          this.#autoClearMistakeNoticedInSession = true;
          return false;
        }
        this.#storage.setItem(AUTO_CLEAR_MISTAKE_NOTICED_KEY, '1');
      } catch {
        // Still guard within this session even when storage is restricted.
      }
    }
    this.#autoClearMistakeNoticedInSession = true;
    return true;
  }

  #resetCorrectStreak(examId: string, qid: string): void {
    const key = makeQuestionStateKey(examId, qid);
    delete this.#restoredStreaks[key];
    const streakKey = this.#streakKey(examId, qid);
    if (!(streakKey in this.#correctStreaks)) { this.#persistStreaksToStorage(); return; }
    delete this.#correctStreaks[streakKey];
    this.#persistStreaksToStorage();
  }


  #hydrateStreaksFromStorage(): void {
    if (!this.#storage) return;
    try {
      const raw = this.#storage.getItem(STREAK_STORAGE_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;

      const cleaned: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 1) {
          // 旧版 key 无账号前缀，归游客（0）；不认领给任一登录账号。
          const parts = k.split('\u001f');
          const key = parts.length >= 3 ? k : `0\u001f${k}`;
          cleaned[key] = Math.max(cleaned[key] ?? 0, Math.floor(v));
        }
      }
      this.#correctStreaks = cleaned;
    } catch {
      // Ignore malformed localStorage streak maps.
    }
  }

  #persistStreaksToStorage(): void {
    if (!this.#storage) return;
    try {
      this.#storage.setItem(STREAK_STORAGE_KEY, JSON.stringify(this.#correctStreaks));
    } catch {
      // Swallow storage quota/private-mode errors cleanly.
    }
  }

  #recordResume(qid: string | null): void {
    if (this.bank && !this.assistedPractice) this.#sync.recordResumeAnchor(this.bank.id, this.mode, qid);
  }

  #moveToIndex(targetIndex: number): boolean {
    this.#finalizeCurrentQuestionBeforeLeave();
    this.#saveCurrentDraftToSet('navigation');

    this.#attempt.index = targetIndex;
    this.#restoreOrInitDraftForCurrent();
    this.#persistQuizSession();

    if (this.bank && this.currentQuestion) {
      this.#recordResume(this.currentQuestion.id);
    }
    return true;
  }

  #finalizeCurrentQuestionBeforeLeave(): void {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || this.assistedPractice || this.mode === 'recite' || this.mode === 'mock') {
      return;
    }

    // If the learner peeked at the answer and skipped without answering (and without explicitly
    // marking Mastered on this visit), auto-record it as a mistake and reset streak.
    if (this.hasPeeked && !this.hasAnswered && !this.#draft.markedMasteredOnVisit && this.#draft.setOutcome === 'unanswered') {
      this.#draft.setOutcome = 'other';
      this.#applyGradedOutcome(question.id, false);
    }
  }

  flushPendingMockPersist(): void {
    if (this.#mockPersistTimer !== null) {
      clearTimeout(this.#mockPersistTimer);
      this.#mockPersistTimer = null;
    }
    if (!this.#mockPersistDirty) return;
    this.#persistActiveMockPaper();
  }

  #saveCurrentDraftToSet(persistMode: 'immediate' | 'debounced' | 'navigation' = 'immediate'): void {
    const question = this.currentQuestion;
    if (!question || this.mode === 'recite') return;

    const hasActivity =
      this.isAnswerVisible ||
      this.hasPeeked ||
      this.hasAnswered ||
      this.selectedOptions.length > 0 ||
      this.shortDraft.length > 0 ||
      this.blankInputs.some((v) => v.length > 0) ||
      this.wrongBlankIndices.length > 0 ||
      this.isNextLocked ||
      this.blankFailedOnce ||
      this.#draft.markedMasteredOnVisit ||
      this.#draft.setOutcome !== 'unanswered';

    if (!hasActivity && !(question.id in this.#attempt.drafts)) {
      return;
    }

    // Mutate only the active question slot instead of shallow-cloning the whole draft map on every keystroke.
    this.#attempt.drafts[question.id] = cloneDraft(this.#draft);

    if (this.mode === 'mock') {
      if (persistMode === 'debounced') {
        this.#scheduleMockPaperPersist();
      } else {
        this.#persistActiveMockPaper();
      }
    } else if (persistMode !== 'navigation') {
      // 切题和重排只更新离题草稿，等目标索引和题序确定后统一保存整组。
      this.#persistQuizSession(persistMode === 'debounced');
    }
  }

  #scheduleMockPaperPersist(): void {
    if (!this.#mockPapers || !this.activeMockPaperId || this.mode !== 'mock') return;
    this.#mockPersistDirty = true;
    if (this.#mockPersistTimer !== null) {
      clearTimeout(this.#mockPersistTimer);
    }
    // Debounce continuous typing in mock textareas/blanks so localStorage is not serialized per keystroke.
    this.#mockPersistTimer = setTimeout(() => {
      this.#mockPersistTimer = null;
      this.flushPendingMockPersist();
    }, 300);
  }

  #persistActiveMockPaper(): void {
    if (this.#mockPersistTimer !== null) {
      clearTimeout(this.#mockPersistTimer);
      this.#mockPersistTimer = null;
    }
    this.#mockPersistDirty = false;
    if (!this.#mockPapers || !this.activeMockPaperId || this.mode !== 'mock') return;
    const compactDrafts: Record<string, SavedMockPaperDraft | null> = {};
    for (const item of this.mockPaper) {
      const d = this.getMockDraft(item.qid);
      compactDrafts[item.qid] = d ? {
        selectedOptions: [...d.selectedOptions],
        blankInputs: [...d.blankInputs],
        shortDraft: d.shortDraft,
      } : null;
    }
    const summary = this.mockScoreSummary;
    this.#mockPersistDirty = !this.#mockPapers.syncProgress(this.activeMockPaperId, {
      drafts: compactDrafts,
      optionOrders: this.getCurrentOptionOrders(),
      submitted: this.mockSubmitted,
      selfScores: this.mockSelfScores,
      objectiveResults: this.mockObjectiveResults,
      objectiveFractions: this.mockObjectiveFractions,
      objectiveScore: summary.objectiveScore,
      subjectiveScore: summary.subjectiveScore,
      totalScore: summary.totalScore,
    });
  }

  #checkpointFilter(): CheckpointFilter {
    const { includeTypes, excludeTypes, topics, examTags = [], skipMastered } = this.filter;
    return {
      includeTypes: [...includeTypes], excludeTypes: [...excludeTypes], topics: [...topics],
      examTags: [...examTags], skipMastered, batchSize: this.batchSize, practiceOrder: this.practiceOrder,
      shuffleOptions: this.shuffleOptions, masteryThreshold: this.masteryThreshold,
      autoNextOnCorrect: this.#sync.autoNextOnCorrect,
    };
  }

  #marks(bankId: string, ids: string[]) {
    const states: QuizCheckpoint['states'] = {};
    const streaks: Record<string, number> = {};
    for (const id of ids) {
      const state = this.#sync.getQuestionState(bankId, id);
      if (state) states[id] = { result: state.result, isMistake: state.isMistake, isMastered: state.isMastered };
      const streak = this.getCorrectStreak(bankId, id);
      if (streak) streaks[id] = streak;
    }
    return { states, streaks };
  }

  captureCheckpoint(name: string, subjectName: string, position?: RecitePosition, visibleQid?: string | null): QuizCheckpoint {
    const bank = this.bank;
    if (!bank || !this.currentQuestion || this.mode === 'mock' || this.mode === 'undone' || this.assistedPractice) {
      throw new Error('当前没有可保存的练习。');
    }
    const ids = [...this.currentSetIds];
    const inSet = new Set(ids);
    // 背题本身没有输入，作答在切换前挂起的刷题组里。搜索插入的组外题不能混入节点。
    const suspended = this.mode === 'recite' ? this.#savedPracticeSession : null;
    const practice = suspended && retainBatch(suspended, inSet);
    const drafts = cloneDraftMap(suspended?.setDrafts ?? this.#regular.drafts, practice?.currentSetIds ?? ids);
    const optionOrders = suspended
      ? cloneOptionOrders(Object.fromEntries(Object.entries(suspended.optionOrders).filter(([id]) => inSet.has(id))))
      : this.getCurrentOptionOrders();
    // 手动节点包含尚未提交的输入，不依赖「继续上次」的防抖或已提交筛选。
    if (this.mode !== 'recite') drafts[this.currentQuestion.id] = cloneDraft(this.#regular.current);
    const visible = this.mode === 'recite' && visibleQid ? ids.indexOf(visibleQid) : -1;
    return checkedCheckpoint({
      v: 2, algorithmVersion: 1, seeds: { ...this.#seeds }, ordered: this.#ordered,
      savedAt: this.#now(), name: name.trim(), subjectName, subjectId: bank.subjectId,
      bankTitle: bank.title, bankId: bank.id, bookType: this.bookType, mode: this.mode,
      ...(this.studyLabelId ? { studyLabelId: this.studyLabelId } : {}),
      currentIndex: visible >= 0 ? visible : this.currentIndex, currentSetIds: ids,
      seenInCycleIds: [...this.#seenInCycleIds], cycleCount: this.cycleCount,
      filter: this.#checkpointFilter(), drafts, optionOrders,
      ...(practice?.currentSetIds.length ? { practice } : {}),
      ...this.#marks(bank.id, ids), flaggedIds: this.flaggedIds.filter((id) => inSet.has(id)),
      elapsedMs: this.elapsedMs, paused: this.paused, reciteAllRevealed: this.reciteAllRevealed,
      reciteRevealOverrides: Object.fromEntries(Object.entries(this.reciteRevealOverrides).filter(([id]) => inSet.has(id))),
      ...(position && this.mode === 'recite' ? { recitePosition: {
        view: position.view, cardOrder: [...position.cardOrder], expanded: { ...position.expanded }, grades: { ...position.grades },
      } } : {}),
    });
  }

  getLastSession() {
    return this.#readPersistedQuizSession();
  }

  getPersistedStudyLabelId(bankId: string, mode: StudyMode, qid: string | null): string | null {
    if (!qid || mode === 'mock') return null;
    const saved = this.#readPersistedQuizSession();
    if (saved?.bankId !== bankId || saved.mode !== mode || saved.currentSetIds[saved.currentIndex] !== qid) return null;
    const labelId = saved.studyLabelId;
    return labelId ?? null;
  }

  /** 导入不加载新题库、不移动当前游标，也不改写原来的「继续上次」。 */
  importLastSession(bank: ExamBank, name: string, subjectName: string, saved = this.getLastSession()): QuizCheckpoint {
    if (!saved || saved.bankId !== bank.id) throw new Error('没有匹配的本机会话。');
    const ids = [...new Set(saved.currentSetIds)];
    const inSet = new Set(ids);
    const marks = this.#marks(bank.id, ids);
    const drafts = cloneDraftMap(saved.drafts, ids);
    for (const [qid, draft] of Object.entries(drafts)) {
      if (draft.streakBase !== null) draft.streakBase = Math.max(0, Math.floor(draft.streakBase));
      // 老会话没有全局标记。优先读本机已同步状态，缺记录时才从已判分草稿推断。
      if (!marks.states[qid] && draft.setOutcome !== 'unanswered') {
        marks.states[qid] = { result: draft.setOutcome, isMistake: draft.setOutcome === 'other', isMastered: draft.markedMasteredOnVisit };
      }
    }
    const filter = saved.filter ?? {
      ...this.#checkpointFilter(), includeTypes: [], excludeTypes: [], topics: [], examTags: [],
      skipMastered: false, shuffleOptions: Object.keys(saved.optionOrders).length > 0,
    };
    return checkedCheckpoint({
      v: 2, algorithmVersion: 1, seeds: saved.seeds ?? freshSeeds(), ordered: saved.ordered ?? true,
      savedAt: this.#now(), name: name.trim(), subjectName, subjectId: bank.subjectId,
      bankTitle: bank.title, bankId: bank.id, bookType: saved.bookType ?? null, mode: saved.mode,
      ...(saved.studyLabelId ? { studyLabelId: saved.studyLabelId } : {}),
      currentIndex: Math.max(0, ids.indexOf(saved.currentSetIds[saved.currentIndex])), currentSetIds: ids,
      seenInCycleIds: [...new Set(saved.seenInCycleIds)], cycleCount: saved.cycleCount, filter, drafts,
      optionOrders: cloneOptionOrders(Object.fromEntries(Object.entries(saved.optionOrders).filter(([id]) => inSet.has(id)))),
      ...marks, flaggedIds: [...new Set(saved.flaggedIds?.filter((id) => inSet.has(id)))],
      elapsedMs: saved.elapsedMs ?? 0, paused: saved.paused ?? false,
      reciteAllRevealed: true, reciteRevealOverrides: {},
    });
  }

  restoreCheckpoint(bank: ExamBank, snapshot: QuizCheckpoint): number {
    if (!isQuizCheckpoint(snapshot) || snapshot.bankId !== bank.id || snapshot.subjectId !== bank.subjectId) {
      throw new Error('节点与当前题库不匹配或版本不受支持。');
    }
    if (snapshot.mode === 'practice' && (this.#sync.adminAutoAnswer || this.#sync.adminHighlight)) {
      throw new Error('请先关闭管理员辅助答题。');
    }
    const label = snapshot.studyLabelId ? studyLabelStore.byId.get(snapshot.studyLabelId) : null;
    if (snapshot.studyLabelId && !label) throw new Error('此节点的题库标签暂不可用，已保留当前进度。');
    const scope = label ? studyLabelStore.booksFor(bank.id).get(label.id) : null;
    const available = new Set(bank.questions.filter((q) => !label || scope?.has(q.id)).map((q) => q.id));
    const { currentSetIds: ids, currentIndex: index } = retainBatch(snapshot, available);
    const missing = snapshot.currentSetIds.length - ids.length;
    if (!ids.length) throw new Error(label ? '节点中的题目已不在此标签下，已保留当前进度。' : '节点中的 ' + missing + ' 题均已移除，已保留当前进度。');
    this.#prepareBank(normalizeObjectiveQuestions(bank), { bookType: snapshot.bookType, studyLabelId: label?.id });
    this.mode = snapshot.mode;
    this.#explicitBatchSize = null;
    this.#sync.showCheckpointStates(snapshot, ids);
    this.#restoredStreaks = Object.fromEntries(ids.map((id) => [makeQuestionStateKey(bank.id, id), snapshot.streaks[id] ?? 0]));
    this.#startBatch(snapshot.ordered, snapshot.seeds);
    this.reciteHasAnchor = snapshot.mode === 'recite';
    this.#startClock(snapshot.elapsedMs, snapshot.paused);
    this.reciteAllRevealed = snapshot.reciteAllRevealed;
    this.reciteRevealOverrides = { ...snapshot.reciteRevealOverrides };
    this.cycleJustReset = false;
    this.cycleResetNotice = null;
    // 用本轮抽题前的已见集合重放。增删题、搜索插题、切换筛选或手动改序均以落盘的 ID 为准。
    const previous = new Set(snapshot.seenInCycleIds);
    for (const id of ids) previous.delete(id);
    const replay = (snapshot.ordered ? this.eligibleQuestions :
      this.#draw(this.eligibleQuestions.filter((q) => !previous.has(q.id)), snapshot.currentSetIds.length)).map((q) => q.id);
    const match = replay.length === ids.length && replay.every((id, i) => id === ids[i]);
    this.#restoreSet(snapshot, match ? replay : ids, index);
    if (snapshot.practice) {
      // 复用 #restoreSet 按题库清洗过的答案，背题页面仍保持无输入。
      const practice = retainBatch(snapshot.practice, available);
      if (practice.currentSetIds.length) {
        this.#savedPracticeSession = {
          ...practice, bankId: bank.id, filterKey: this.#eligibleFilterSignature(this.filter),
          setDrafts: this.#regular.drafts, optionOrders: this.#optionOrders,
        };
      }
      this.#regular.drafts = {};
      this.#optionOrders = {};
    }
    this.#persistQuizSession();
    this.#recordResume(ids[index]);
    return missing;
  }

  /**
   * 把当前一组（题序/位置/选项顺序/已答记录）存 localStorage，供「继续上次」整组恢复。
   * 只存已答/已看答案/已标记的题；未提交的打字草稿不落盘（沿用旧隐私口径）。
   * 纯本地写，零 D1 读写，不影响同步增量与额度。
   */
  #persistQuizSession(debounced = false): void {
    if (!this.bank || this.assistedPractice) return;
    if (this.mode !== 'practice' && this.mode !== 'wrong') return;
    if (debounced) {
      this.#sessionPersistDirty = true;
      if (this.#sessionPersistTimer !== null) clearTimeout(this.#sessionPersistTimer);
      this.#sessionPersistTimer = setTimeout(() => {
        this.#sessionPersistTimer = null;
        this.flushPendingSessionPersist();
      }, 300);
      return;
    }
    const drafts: Record<string, QuestionDraft> = {};
    for (const [qid, d] of Object.entries(this.#regular.drafts)) {
      if (!d.hasAnswered && d.setOutcome === 'unanswered' && !d.hasPeeked && !d.markedMasteredOnVisit) continue;
      drafts[qid] = {
        ...d,
        selectedOptions: [...d.selectedOptions],
        // 未提交的填空/简答打字内容不落盘；已提交的作为答案记录保留。
        blankInputs: d.hasAnswered ? [...d.blankInputs] : d.blankInputs.map(() => ''),
        wrongBlankIndices: [...d.wrongBlankIndices],
        shortDraft: d.hasAnswered ? d.shortDraft : '',
      };
    }
    const session: PersistedQuizSession = {
      v: 1,
      ownerId: this.#sync.user?.id ?? 0,
      studyLabelId: this.studyLabelId,
      seeds: { ...this.#seeds }, filter: this.#checkpointFilter(), bookType: this.bookType,
      ordered: this.#ordered, elapsedMs: this.elapsedMs, paused: this.paused, flaggedIds: [...this.flaggedIds],
      bankId: this.bank.id,
      mode: this.mode,
      currentSetIds: [...this.currentSetIds],
      currentIndex: this.#regular.index,
      drafts,
      optionOrders: this.getCurrentOptionOrders(),
      seenInCycleIds: [...this.#seenInCycleIds],
      cycleCount: this.cycleCount,
      updatedAt: Date.now(),
    };
    try {
      if (!this.#storage) throw new Error('Storage unavailable');
      this.#storage.setItem(`${QUIZ_SESSION_STORAGE_KEY}:${this.#sync.user?.id ?? 0}`, JSON.stringify(session));
      this.#sessionPersistDirty = false;
      this.sessionSaveError = null;
    } catch {
      this.#sessionPersistDirty = true;
      this.sessionSaveError = '本组进度未保存到本机，刷新后可能丢失。';
    }
  }

  flushPendingSessionPersist(): void {
    if (this.#sessionPersistTimer !== null) {
      clearTimeout(this.#sessionPersistTimer);
      this.#sessionPersistTimer = null;
    }
    if (!this.#sessionPersistDirty) return;
    this.#persistQuizSession();
  }

  #readPersistedQuizSession(): PersistedQuizSession | null {
    if (!this.#storage) return null;
    try {
      const owner = this.#sync.user?.id ?? 0;
      const raw = this.#storage.getItem(`${QUIZ_SESSION_STORAGE_KEY}:${owner}`)
        ?? (owner === 0 ? this.#storage.getItem(QUIZ_SESSION_STORAGE_KEY) : null);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      const o = parsed as Record<string, unknown>;
      if (o.v !== 1 || typeof o.bankId !== 'string') return null;
      const ownerId = typeof o.ownerId === 'number' && Number.isSafeInteger(o.ownerId) && o.ownerId > 0
        ? o.ownerId : 0;
      if (ownerId !== (this.#sync.user?.id ?? 0)) return null;
      if (o.mode !== 'practice' && o.mode !== 'wrong') return null;
      const ids = Array.isArray(o.currentSetIds)
        ? o.currentSetIds.filter((x): x is string => typeof x === 'string')
        : [];
      if (ids.length === 0) return null;
      const drafts: Record<string, QuestionDraft> = {};
      if (typeof o.drafts === 'object' && o.drafts !== null && !Array.isArray(o.drafts)) {
        for (const [qid, d] of Object.entries(o.drafts as Record<string, unknown>)) {
          const clean = sanitizePersistedDraft(d);
          if (clean) drafts[qid] = clean;
        }
      }
      const optionOrders: Record<string, string[]> = {};
      if (typeof o.optionOrders === 'object' && o.optionOrders !== null && !Array.isArray(o.optionOrders)) {
        for (const [qid, keys] of Object.entries(o.optionOrders as Record<string, unknown>)) {
          if (Array.isArray(keys)) optionOrders[qid] = keys.filter((x): x is string => typeof x === 'string');
        }
      }
      return {
        v: 1,
        ownerId,
        studyLabelId: isStudyLabelId(o.studyLabelId) ? o.studyLabelId : null,
        seeds: validSeeds(o.seeds) ? o.seeds : undefined,
        filter: validCheckpointFilter(o.filter) ? o.filter : undefined,
        ordered: typeof o.ordered === 'boolean' ? o.ordered : undefined,
        bookType: FILTER_QUESTION_TYPES.find((t) => t === o.bookType) ?? null,
        elapsedMs: typeof o.elapsedMs === 'number' && Number.isSafeInteger(o.elapsedMs) && o.elapsedMs >= 0 ? o.elapsedMs : 0,
        paused: o.paused === true,
        flaggedIds: Array.isArray(o.flaggedIds) ? o.flaggedIds.filter((id): id is string => typeof id === 'string') : [],
        bankId: o.bankId,
        mode: o.mode,
        currentSetIds: ids,
        currentIndex: typeof o.currentIndex === 'number' && Number.isFinite(o.currentIndex) ? Math.floor(o.currentIndex) : 0,
        drafts,
        optionOrders,
        seenInCycleIds: Array.isArray(o.seenInCycleIds)
          ? o.seenInCycleIds.filter((x): x is string => typeof x === 'string')
          : [],
        cycleCount: typeof o.cycleCount === 'number' && o.cycleCount >= 1 ? Math.floor(o.cycleCount) : 1,
        updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  /** 「继续上次」时整组恢复本地会话；题库/模式/锚点题对不上则返回 false 走原抽题路径。 */
  #tryRestorePersistedSession(startQid: string): boolean {
    const saved = this.#readPersistedQuizSession();
    if (!saved || !this.bank) return false;
    if (saved.bankId !== this.bank.id || saved.mode !== this.mode || (saved.studyLabelId ?? null) !== this.studyLabelId) return false;
    // 去重：旧会话/手改 localStorage 里的重复 qid 会让同一题在一组里出现两次、
    // 草稿互相覆盖，恢复时只保留首次出现。
    const validIds = Array.from(
      new Set(saved.currentSetIds.filter((id) => this.#questionMap.has(id) && (!this.studyLabelId || this.#labelQuestions?.has(id))))
    );
    if (validIds.length === 0 || !validIds.includes(startQid)) return false;
    this.#startBatch(saved.ordered ?? true, saved.seeds);
    this.#startClock(saved.elapsedMs, saved.paused);
    this.bookType = saved.bookType ?? null;
    this.#restoreSet(saved, validIds, validIds.indexOf(startQid));
    return true;
  }

  #restoreSet(saved: PersistedQuizSession | QuizCheckpoint, validIds: string[], index: number): void {
    this.currentSetIds = validIds;
    this.#regular.index = index;
    const validSet = new Set(validIds);
    this.flaggedIds = (saved.flaggedIds ?? []).filter((id) => validSet.has(id));
    // 草稿按当前题库的题型清洗：题型/空数在两次访问间被改过时，残留的
    // isNextLocked 会把非填空题的前进永久锁死，blankInputs 长度也会与空数错位。
    this.#regular.drafts = Object.fromEntries(
      Object.entries(saved.drafts)
        .filter(([qid]) => validSet.has(qid))
        .map(([qid, draft]) => {
          const q = this.#questionMap.get(qid);
          const expectedBlanks = this.#blankCount(q);
          const selectedOptions = q ? restoreSelectedOptions(q, draft.selectedOptions) : [];
          return [
            qid,
            {
              ...draft,
              selectedOptions,
              blankInputs:
                expectedBlanks > 0
                  ? Array.from({ length: expectedBlanks }, (_, i) => draft.blankInputs[i] ?? '')
                  : [],
              wrongBlankIndices:
                expectedBlanks > 0
                  ? draft.wrongBlankIndices.filter(
                      (i) => Number.isInteger(i) && i >= 0 && i < expectedBlanks
                    )
                  : [],
              isNextLocked: expectedBlanks > 0 ? draft.isNextLocked : false,
              blankFailedOnce: expectedBlanks > 0 ? draft.blankFailedOnce : false,
              streakBase:
                draft.streakBase !== null ? Math.max(0, Math.floor(draft.streakBase)) : null,
            },
          ];
        })
    );
    this.#optionOrders = cloneOptionOrders(Object.fromEntries(
      Object.entries(saved.optionOrders).filter(([qid]) => validSet.has(qid))
    ));
    if (this.mode !== 'recite' && this.shuffleOptions) this.#rebuildOptionOrdersForIds(validIds, true);
    this.#seenInCycleIds = Array.from(
      new Set(saved.seenInCycleIds.filter((id) => this.#questionMap.has(id)))
    );
    this.cycleCount = saved.cycleCount;
    this.#restoreOrInitDraftForCurrent(this.#regular);
  }

  #restoreOrInitDraftForCurrent(attempt = this.#attempt): void {
    const question = this.currentSet[attempt.index] ?? null;
    const saved = question && this.mode !== 'recite' ? attempt.drafts[question.id] : undefined;
    attempt.current = saved ? cloneDraft(saved) : createEmptyDraft(this.#blankCount(question));
  }
}

export function createQuizStore(options?: QuizStoreOptions): QuizStore {
  return new QuizStore(options);
}

export const quizStore = createQuizStore({ mockPapers: mockPaperStore });
