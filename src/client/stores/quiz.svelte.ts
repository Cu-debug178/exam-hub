import type {
  ExamBank,
  FilterConfig,
  MasteryThreshold,
  Question,
  QuestionStateRecord,
  QuestionType,
  StudyMode,
} from '../../shared/types';
import {
  DEFAULT_BATCH_SIZE,
  makeQuestionStateKey,
  syncStore,
  type RemoteResumeAnchor,
  type SyncStore,
} from './sync.svelte';

export const STANDARD_QUESTION_TYPES = [
  'single',
  'multi',
  'judge',
  'blank',
  'short',
] as const satisfies readonly QuestionType[];

export type TypeFilterState = 'neutral' | 'include' | 'exclude';
export type SetQuestionOutcome = 'unanswered' | 'correct' | 'other';

export interface QuestionDraft {
  isAnswerVisible: boolean;
  hasPeeked: boolean;
  hasAnswered: boolean;
  lastSubmissionCorrect: boolean | null;
  selectedOptions: string[];
  blankInputs: string[];
  wrongBlankIndices: number[];
  shortDraft: string;
  isNextLocked: boolean;
  blankFailedOnce: boolean;
  markedMasteredOnVisit: boolean;
  /** Streak captured before the first graded submission in this set to prevent double-counting. */
  streakBase: number | null;
  setOutcome: SetQuestionOutcome;
}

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
}

export interface ObjectiveSubmitResult {
  ok: boolean;
  autoMastered?: boolean;
}

export interface LoadBankOptions {
  mode?: StudyMode;
  batchSize?: number;
  startQid?: string | null;
  /** Keep original bank order instead of drawing a randomized set (default true in `recite` mode). */
  ordered?: boolean;
}

export interface QuizStoreOptions {
  /** SyncStore backing state persistence and cloud sync (defaults to global `syncStore`). */
  sync?: SyncStore;
  /** Default number of questions drawn per "再来一组" batch (overrides persisted preference when set). */
  defaultBatchSize?: number;
  /** Injectable PRNG for deterministic unit testing (defaults to `Math.random`). */
  rng?: () => number;
  /** Custom Storage for `correctStreak` persistence (defaults to `window.localStorage` when available). */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

const STREAK_STORAGE_KEY = 'exam_hub_v2_correct_streaks';
const VALID_TYPE_SET = new Set<string>(STANDARD_QUESTION_TYPES);

/**
 * Normalizes any legacy/task-scoped short-answer subtype into `'short'` so Tier-1
 * filtering stays strictly pinned to the 5 standard question types.
 */
export function normalizeQuestionType(rawType: string): QuestionType {
  return VALID_TYPE_SET.has(rawType) ? (rawType as QuestionType) : 'short';
}

export function getExpectedBlanks(question: Question): string[] {
  if (Array.isArray(question.correctAnswer)) {
    return question.correctAnswer.map((item) => String(item));
  }
  return [String(question.correctAnswer ?? '')];
}

function normalizeBlankText(value: string): string {
  return value.replace(/\u3000/g, ' ').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeOptionKey(key: string): string {
  return key.trim().toUpperCase();
}

function shuffleItems<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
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
  const topics = Array.from(new Set(filter.topics.map((t) => t.trim()).filter(Boolean)));
  return {
    ...filter,
    includeTypes,
    excludeTypes,
    topics,
    skipMastered: Boolean(filter.skipMastered),
  };
}

/**
 * Core quiz & recitation engine store (Svelte 5 Runes).
 *
 * Design invariants:
 * - Tier-1 filtering is fixed to the 5 standard question types (`single`/`multi`/`judge`/`blank`/`short`)
 *   with simultaneous multi-include and one-click exclude support; Tier-2 filters by `topic`.
 * - Non-repeating "再来一组" pool tracks `seenInCycle` across draws and only resets (with notice)
 *   after every eligible question in the current cycle has been drawn.
 * - Auto-mastery tracks per-question `correctStreak` in localStorage only (no D1 schema change):
 *   answering correctly increments streak and auto-marks `isMastered = true` once reaching
 *   `masteryThreshold` (>0); any wrong answer resets streak to 0 and clears `isMastered = false`.
 * - Peeking at an answer (`hasPeeked = true`) without answering auto-marks `isMistake = true, result = 'other'`
 *   upon leaving the question; clicking "掌握" auto-reveals the answer for verification without counting as a peek.
 * - Failing any blank immediately marks `isMistake = true, result = 'other'`, clears `isMastered`,
 *   records `wrongBlankIndices`, and locks forward navigation until every blank is corrected — while preserving `isMistake = true`.
 * - Per-question drafts are preserved in memory across navigation within the active set so learners can
 *   jump back and review via the answer sheet, and cleared on `nextSet()`, mode/bank switch, or `clearSetDrafts()`.
 *   Drafts never leave memory: only `{ examId, qid, result, isMistake, isMastered, updatedAt }` reaches `SyncStore`.
 */
export class QuizStore {
  bank = $state<ExamBank | null>(null);
  mode = $state<StudyMode>('practice');
  #explicitBatchSize = $state<number | null>(null);

  /** Active drawn set of question IDs (snapshot so marking mastered does not yank the current card mid-view). */
  currentSetIds = $state<string[]>([]);
  currentIndex = $state(0);

  /** Non-repeating cycle state for "再来一组". */
  #seenInCycleIds = $state<string[]>([]);
  cycleCount = $state(1);
  cycleJustReset = $state(false);
  cycleResetNotice = $state<string | null>(null);

  /** In-memory per-set drafts keyed by `qid` — retained while working through the active set, never persisted/synced. */
  #setDrafts = $state<Record<string, QuestionDraft>>({});
  #currentSetOutcome = $state<SetQuestionOutcome>('unanswered');

  /** LocalStorage-backed per-question consecutive-correct streak counter (`examId\u001fqid` -> count). */
  #correctStreaks = $state<Record<string, number>>({});

  /** Active question transient UI/draft state (mirrored to `#setDrafts[qid]` on interaction). */
  isAnswerVisible = $state(false);
  hasPeeked = $state(false);
  hasAnswered = $state(false);
  lastSubmissionCorrect = $state<boolean | null>(null);
  selectedOptions = $state<string[]>([]);
  blankInputs = $state<string[]>([]);
  wrongBlankIndices = $state<number[]>([]);
  shortDraft = $state('');
  isNextLocked = $state(false);
  blankFailedOnce = $state(false);

  /** Recite mode (背题模式) eye-icon visibility controls: default revealed, with global + per-card overrides. */
  reciteAllRevealed = $state(true);
  reciteRevealOverrides = $state<Record<string, boolean>>({});

  #sync: SyncStore = syncStore;
  #rng: () => number = () => Math.random();
  #storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = null;
  #markedMasteredOnCurrent = false;
  #currentStreakBase: number | null = null;

  /** Reactive view of the persisted/synced filter configuration. */
  filter = $derived<FilterConfig>(this.#sync.settings.filter);

  /** Auto-mastery threshold (`0 | 1 | 2 | 3`, synced via `user_settings.filter_json`). */
  masteryThreshold = $derived<MasteryThreshold>(this.#sync.masteryThreshold);

  /** Effective batch size (honors synced preference unless explicitly overridden by test/caller). */
  batchSize = $derived<number>(this.#explicitBatchSize ?? this.#sync.preferredBatchSize);

  /** Quick O(1) lookup map for questions in the currently loaded bank. */
  #questionMap = $derived.by(() => {
    const map = new Map<string, Question>();
    if (!this.bank) return map;
    for (const q of this.bank.questions) {
      map.set(q.id, q);
    }
    return map;
  });

  /** Reactive Set view of QIDs already drawn in the current non-repeating cycle. */
  seenInCycle = $derived<ReadonlySet<string>>(new Set(this.#seenInCycleIds));

  /** Ordered unique topics present in the loaded bank (Tier-2 filter options). */
  availableTopics = $derived.by(() => {
    if (!this.bank) return [] as string[];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const q of this.bank.questions) {
      const topic = q.topic.trim();
      if (topic && !seen.has(topic)) {
        seen.add(topic);
        out.push(topic);
      }
    }
    return out;
  });

  /** Per-standard-type total counts in the current bank (or mistake pool in `wrong` mode). */
  typeCounts = $derived.by(() => {
    const counts: Record<QuestionType, number> = {
      single: 0,
      multi: 0,
      judge: 0,
      blank: 0,
      short: 0,
    };
    if (!this.bank) return counts;
    for (const q of this.bank.questions) {
      if (this.mode === 'wrong' && !this.#sync.isMistake(this.bank.id, q.id)) {
        continue;
      }
      counts[normalizeQuestionType(q.type)] += 1;
    }
    return counts;
  });

  /** All questions passing current mode + Tier-1 type + Tier-2 topic + skipMastered filters. */
  eligibleQuestions = $derived.by(() => {
    if (!this.bank) return [] as Question[];
    const bankId = this.bank.id;
    const { includeTypes, excludeTypes, topics, skipMastered } = this.filter;
    const includeSet = includeTypes.length > 0 ? new Set(includeTypes) : null;
    const excludeSet = excludeTypes.length > 0 ? new Set(excludeTypes) : null;
    const topicSet = topics.length > 0 ? new Set(topics) : null;

    return this.bank.questions.filter((q) => {
      if (this.mode === 'wrong' && !this.#sync.isMistake(bankId, q.id)) {
        return false;
      }

      const normalizedType = normalizeQuestionType(q.type);
      if (includeSet && !includeSet.has(normalizedType)) {
        return false;
      }
      if (excludeSet && excludeSet.has(normalizedType)) {
        return false;
      }
      if (topicSet && !topicSet.has(q.topic)) {
        return false;
      }
      if (skipMastered && this.#sync.isMastered(bankId, q.id)) {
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

  currentQuestion = $derived<Question | null>(this.currentSet[this.currentIndex] ?? null);

  currentQuestionState = $derived<QuestionStateRecord | undefined>(
    this.bank && this.currentQuestion
      ? this.#sync.getQuestionState(this.bank.id, this.currentQuestion.id)
      : undefined
  );

  currentIsMistake = $derived(Boolean(this.currentQuestionState?.isMistake));
  currentIsMastered = $derived(Boolean(this.currentQuestionState?.isMastered));

  currentCorrectStreak = $derived(
    this.bank && this.currentQuestion
      ? this.getCorrectStreak(this.bank.id, this.currentQuestion.id)
      : 0
  );

  expectedBlankCount = $derived(
    this.currentQuestion?.type === 'blank' ? getExpectedBlanks(this.currentQuestion).length : 0
  );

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

  /** True whenever the active set holds any in-memory temporary draft data. */
  hasSetDrafts = $derived(
    Object.keys(this.#setDrafts).length > 0 ||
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
    if (options.defaultBatchSize !== undefined) {
      this.#explicitBatchSize = Math.max(1, Math.floor(options.defaultBatchSize));
    }
    if (options.rng) {
      this.#rng = options.rng;
    }
    this.#storage = options.storage !== undefined ? options.storage : getDefaultStorage();
    this.#hydrateStreaksFromStorage();
  }

  // ---------------------------------------------------------------------------
  // Auto-Mastery Streak Tracking (localStorage-only, no D1 schema changes)
  // ---------------------------------------------------------------------------

  getCorrectStreak(examId: string, qid: string): number {
    return this.#correctStreaks[makeQuestionStateKey(examId, qid)] ?? 0;
  }

  setMasteryThreshold(threshold: MasteryThreshold): void {
    this.#sync.updateFilter({ masteryThreshold: threshold });
  }

  // ---------------------------------------------------------------------------
  // Set Draft Inspection & Clearing
  // ---------------------------------------------------------------------------

  getSetQuestionOutcome(qid: string): SetQuestionOutcome {
    if (this.currentQuestion?.id === qid) {
      return this.#currentSetOutcome;
    }
    return this.#setDrafts[qid]?.setOutcome ?? 'unanswered';
  }

  /**
   * Clears all in-memory temporary drafts for the active set and resets the current card.
   * Cloud-synced question states (`result`, `isMistake`, `isMastered`) are untouched.
   */
  clearSetDrafts(): void {
    this.#setDrafts = {};
    this.#clearDraft();
    this.#initDraftForCurrent();
  }

  // ---------------------------------------------------------------------------
  // Bank & Mode Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Loads a bank and initializes the session set for the selected mode.
   */
  loadBank(bank: ExamBank, options: LoadBankOptions = {}): void {
    const switchingBank = this.bank !== null && this.bank.id !== bank.id;
    this.#setDrafts = {};
    this.#clearDraft();

    if (switchingBank) {
      this.#seenInCycleIds = [];
      this.cycleCount = 1;
      this.cycleJustReset = false;
      this.cycleResetNotice = null;
      this.reciteRevealOverrides = {};

      // Topics are bank-specific; clear stale topics when switching banks while preserving
      // cross-bank type filters, skipMastered, and masteryThreshold preferences.
      if (this.filter.topics.length > 0) {
        this.#sync.updateFilter({ topics: [] });
      }
    }

    this.bank = bank;
    if (options.mode) {
      this.mode = options.mode;
    }
    if (options.batchSize !== undefined) {
      this.#explicitBatchSize = Math.max(1, Math.floor(options.batchSize));
    }

    const useOrdered = options.ordered ?? this.mode === 'recite';
    if (useOrdered) {
      this.currentSetIds = this.eligibleQuestions.map((q) => q.id);
      this.currentIndex = 0;
      this.#initDraftForCurrent();
    } else {
      this.nextSet({ force: true });
    }

    if (options.startQid) {
      this.goToQuestion(options.startQid, { skipFinalize: true });
    } else if (this.currentQuestion) {
      this.#sync.recordResumeAnchor(bank.id, this.mode, this.currentQuestion.id);
    }
  }

  setMode(nextMode: StudyMode, options?: { ordered?: boolean }): void {
    if (this.mode === nextMode && this.currentSetIds.length > 0) return;
    if (this.isNextLocked) {
      // Allow explicit mode switches (e.g. entering recite/wrong) only by clearing transient state;
      // the wrong blank has already been recorded as a mistake on submission.
      this.isNextLocked = false;
    }
    this.#finalizeCurrentQuestionBeforeLeave();
    this.#setDrafts = {};
    this.#clearDraft();

    this.mode = nextMode;
    if (!this.bank) return;

    const useOrdered = options?.ordered ?? nextMode === 'recite';
    if (useOrdered) {
      this.currentSetIds = this.eligibleQuestions.map((q) => q.id);
      this.currentIndex = 0;
      this.#initDraftForCurrent();
      this.#sync.recordResumeAnchor(this.bank.id, this.mode, this.currentQuestion?.id ?? null);
    } else {
      this.nextSet({ force: true });
    }
  }

  setBatchSize(size: number): void {
    const normalized = Math.max(1, Math.min(200, Math.floor(size)));
    this.#explicitBatchSize = null;
    this.#sync.updateFilter({ batchSize: normalized });
  }

  // ---------------------------------------------------------------------------
  // Tier-1 Type Filters (include / exclude) + Tier-2 Topic Filter + Skip Mastered
  // ---------------------------------------------------------------------------

  getTypeFilterState(type: QuestionType): TypeFilterState {
    if (this.filter.includeTypes.includes(type)) return 'include';
    if (this.filter.excludeTypes.includes(type)) return 'exclude';
    return 'neutral';
  }

  toggleIncludeType(type: QuestionType): void {
    const current = this.filter;
    const isIncluded = current.includeTypes.includes(type);
    const includeTypes = isIncluded
      ? current.includeTypes.filter((t) => t !== type)
      : [...current.includeTypes, type];
    const excludeTypes = current.excludeTypes.filter((t) => t !== type);
    this.#applyFilter({ ...current, includeTypes, excludeTypes });
  }

  toggleExcludeType(type: QuestionType): void {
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
  cycleTypeFilter(type: QuestionType): TypeFilterState {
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

  setFilter(patch: Partial<FilterConfig>): void {
    const merged: FilterConfig = {
      ...this.filter,
      ...patch,
      includeTypes: patch.includeTypes ?? this.filter.includeTypes,
      excludeTypes: patch.excludeTypes ?? this.filter.excludeTypes,
      topics: patch.topics ?? this.filter.topics,
      skipMastered: patch.skipMastered ?? this.filter.skipMastered,
    };
    this.#applyFilter(merged);
  }

  /**
   * Resets only active question-bank filters while preserving user preferences
   * (`masteryThreshold`, `batchSize`, `crossDeviceResume`, `cursorGlow`) stored in `filter_json`.
   */
  resetFilter(): void {
    this.#applyFilter({
      ...this.filter,
      includeTypes: [],
      excludeTypes: [],
      topics: [],
      skipMastered: false,
    });
  }

  #applyFilter(rawFilter: FilterConfig): void {
    const normalized = buildNormalizedFilter(rawFilter);
    this.#sync.updateSettings({ filter: normalized });

    // In recite mode, keep the displayed list immediately synchronized with the updated filter.
    if (this.bank && this.mode === 'recite') {
      const previousQid = this.currentQuestion?.id ?? null;
      this.currentSetIds = this.eligibleQuestions.map((q) => q.id);
      const preservedIdx = previousQid ? this.currentSetIds.indexOf(previousQid) : -1;
      this.currentIndex = preservedIdx >= 0 ? preservedIdx : 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Non-Repeating "再来一组" Cycle Pool
  // ---------------------------------------------------------------------------

  resetCycle(): void {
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
   * Only when every eligible question has been drawn (`unseen.length === 0`) does the store
   * reset `seenInCycle`, increment `cycleCount`, and populate `cycleResetNotice`.
   */
  nextSet(options: { batchSize?: number; force?: boolean } = {}): NextSetResult {
    if (this.isNextLocked && !options.force) {
      return {
        drawn: [],
        cycleReset: false,
        notice: null,
        blockedByLock: true,
      };
    }

    this.#finalizeCurrentQuestionBeforeLeave();
    this.#setDrafts = {};
    this.#clearDraft();

    const eligible = this.eligibleQuestions;
    if (!this.bank || eligible.length === 0) {
      this.currentSetIds = [];
      this.currentIndex = 0;
      this.cycleJustReset = false;
      this.cycleResetNotice = null;
      return {
        drawn: [],
        cycleReset: false,
        notice: null,
        blockedByLock: false,
      };
    }

    const size = Math.max(1, Math.floor(options.batchSize ?? this.batchSize ?? DEFAULT_BATCH_SIZE));
    const seenSet = new Set(this.#seenInCycleIds);
    const unseen = eligible.filter((q) => !seenSet.has(q.id));

    let drawn: Question[];
    let cycleReset = false;
    let notice: string | null = null;

    if (unseen.length > 0) {
      const shuffled = shuffleItems(unseen, this.#rng);
      drawn = shuffled.slice(0, Math.min(size, shuffled.length));
      for (const q of drawn) {
        seenSet.add(q.id);
      }
      this.#seenInCycleIds = Array.from(seenSet);
    } else {
      // Every eligible question has been seen in the current round: reset pool and notify user.
      cycleReset = true;
      this.cycleCount += 1;
      notice = `本轮 ${eligible.length} 题已全部刷完，已开启第 ${this.cycleCount} 轮`;

      const shuffled = shuffleItems(eligible, this.#rng);
      drawn = shuffled.slice(0, Math.min(size, shuffled.length));
      this.#seenInCycleIds = drawn.map((q) => q.id);
    }

    this.cycleJustReset = cycleReset;
    this.cycleResetNotice = notice;
    this.currentSetIds = drawn.map((q) => q.id);
    this.currentIndex = 0;
    this.#initDraftForCurrent();

    if (this.currentQuestion) {
      this.#sync.recordResumeAnchor(this.bank.id, this.mode, this.currentQuestion.id);
    }

    return {
      drawn,
      cycleReset,
      notice,
      blockedByLock: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Answer Peek Toggle, Objective / Blank / Short Submissions & Mastered Actions
  // ---------------------------------------------------------------------------

  showAnswer(): void {
    if (!this.currentQuestion) return;
    this.isAnswerVisible = true;
    // Only count as peeking if the user reveals the answer before submitting an answer.
    if (this.mode !== 'recite' && !this.hasAnswered) {
      this.hasPeeked = true;
    }
    this.#saveCurrentDraftToSet();
  }

  hideAnswer(): void {
    this.isAnswerVisible = false;
    this.#saveCurrentDraftToSet();
  }

  toggleAnswerVisibility(): boolean {
    if (this.isAnswerVisible) {
      this.hideAnswer();
      return false;
    }
    this.showAnswer();
    return true;
  }

  /**
   * Selects an option for `single`, `judge`, or `multi` questions.
   * `single` and `judge` evaluate immediately; `multi` toggles selection until `submitMultiAnswer()`.
   * Once answered in the active set, objective selections lock so revisiting via the answer sheet
   * lets the user review what they picked without accidentally mutating the record or double-counting streaks.
   */
  selectOption(key: string): ObjectiveSubmitResult | null {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || this.hasAnswered) return null;

    const normalizedKey = normalizeOptionKey(key);
    const qType = normalizeQuestionType(question.type);

    if (qType === 'multi') {
      if (this.selectedOptions.includes(normalizedKey)) {
        this.selectedOptions = this.selectedOptions.filter((k) => k !== normalizedKey);
      } else {
        this.selectedOptions = [...this.selectedOptions, normalizedKey];
      }
      this.#saveCurrentDraftToSet();
      return null;
    }

    if (qType !== 'single' && qType !== 'judge') {
      return null;
    }

    this.selectedOptions = [normalizedKey];
    const expected = normalizeOptionKey(
      Array.isArray(question.correctAnswer)
        ? (question.correctAnswer[0] ?? '')
        : String(question.correctAnswer ?? '')
    );
    const isCorrect = normalizedKey === expected;

    this.hasAnswered = true;
    this.lastSubmissionCorrect = isCorrect;
    this.isAnswerVisible = true;
    this.#currentSetOutcome = isCorrect ? 'correct' : 'other';

    const { autoMastered } = this.#applyGradedOutcome(bank.id, question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, autoMastered };
  }

  submitMultiAnswer(keys?: string[]): ObjectiveSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || normalizeQuestionType(question.type) !== 'multi') {
      return { ok: false };
    }
    if (this.hasAnswered) {
      return { ok: Boolean(this.lastSubmissionCorrect), autoMastered: false };
    }

    if (keys !== undefined) {
      this.selectedOptions = Array.from(new Set(keys.map(normalizeOptionKey)));
    }

    const expectedList = Array.isArray(question.correctAnswer)
      ? question.correctAnswer.map(normalizeOptionKey)
      : [normalizeOptionKey(String(question.correctAnswer ?? ''))];

    const expectedSet = new Set(expectedList.filter(Boolean));
    const chosenSet = new Set(this.selectedOptions.map(normalizeOptionKey).filter(Boolean));

    const isCorrect =
      expectedSet.size === chosenSet.size &&
      Array.from(expectedSet).every((key) => chosenSet.has(key));

    this.hasAnswered = true;
    this.lastSubmissionCorrect = isCorrect;
    this.isAnswerVisible = true;
    this.#currentSetOutcome = isCorrect ? 'correct' : 'other';

    const { autoMastered } = this.#applyGradedOutcome(bank.id, question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, autoMastered };
  }

  setBlankInput(index: number, value: string): void {
    if (index < 0) return;
    const next = [...this.blankInputs];
    while (next.length <= index) {
      next.push('');
    }
    next[index] = value;
    this.blankInputs = next;
    this.#saveCurrentDraftToSet();
  }

  setBlankInputs(values: string[]): void {
    const count = this.expectedBlankCount;
    const next: string[] = [];
    for (let i = 0; i < Math.max(count, values.length); i++) {
      next.push(values[i] ?? '');
    }
    this.blankInputs = next;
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
    if (!bank || !question || normalizeQuestionType(question.type) !== 'blank') {
      return { ok: false, wrongIndices: [], locked: this.isNextLocked };
    }

    if (inputs !== undefined) {
      this.setBlankInputs(inputs);
    }

    // Already passed cleanly in this set: avoid re-scoring/double-counting streak on Enter re-press.
    if (this.hasAnswered && !this.isNextLocked && this.lastSubmissionCorrect === true) {
      return { ok: true, wrongIndices: [], locked: false, autoMastered: false };
    }

    const expected = getExpectedBlanks(question);
    const wrongIndices: number[] = [];

    for (let i = 0; i < expected.length; i++) {
      const actualNorm = normalizeBlankText(this.blankInputs[i] ?? '');
      const expectedNorm = normalizeBlankText(expected[i] ?? '');
      if (!actualNorm || actualNorm !== expectedNorm) {
        wrongIndices.push(i);
      }
    }

    this.wrongBlankIndices = wrongIndices;
    this.hasAnswered = true;

    if (wrongIndices.length > 0) {
      this.blankFailedOnce = true;
      this.isNextLocked = true;
      this.lastSubmissionCorrect = false;
      this.#currentSetOutcome = 'other';
      this.#applyGradedOutcome(bank.id, question.id, false);
      this.#saveCurrentDraftToSet();
      return { ok: false, wrongIndices, locked: true, autoMastered: false };
    }

    this.isNextLocked = false;
    this.lastSubmissionCorrect = true;

    if (this.blankFailedOnce) {
      // Preserve the mistake-book status and zero streak after forced correction so the
      // question stays tracked for spaced review while unlocking "下一题".
      this.#currentSetOutcome = 'other';
      this.#setCorrectStreak(bank.id, question.id, 0);
      this.#sync.updateQuestionState(bank.id, question.id, {
        result: 'other',
        isMistake: true,
        isMastered: false,
      });
      this.#saveCurrentDraftToSet();
      return { ok: true, wrongIndices: [], locked: false, autoMastered: false };
    }

    this.#currentSetOutcome = 'correct';
    const { autoMastered } = this.#applyGradedOutcome(bank.id, question.id, true);
    this.#saveCurrentDraftToSet();

    return { ok: true, wrongIndices: [], locked: false, autoMastered };
  }

  setShortDraft(text: string): void {
    this.shortDraft = text;
    this.#saveCurrentDraftToSet();
  }

  selfGradeShort(isCorrect: boolean): ObjectiveSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question) return { ok: false };

    this.hasAnswered = true;
    this.lastSubmissionCorrect = isCorrect;
    this.isAnswerVisible = true;
    this.#currentSetOutcome = isCorrect ? 'correct' : 'other';

    const { autoMastered } = this.#applyGradedOutcome(bank.id, question.id, isCorrect);
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, autoMastered };
  }

  /**
   * Grades the current question via keyboard shortcuts (`C` / `X`) while preserving
   * `correctStreak`, auto-mastery thresholds, and active-set answer-sheet status.
   */
  gradeCurrentResult(isCorrect: boolean): ObjectiveSubmitResult | null {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question) return null;

    const qType = normalizeQuestionType(question.type);
    if (qType === 'short') {
      return this.selfGradeShort(isCorrect);
    }
    if (isCorrect && this.isNextLocked) {
      return null;
    }

    this.hasAnswered = true;
    this.lastSubmissionCorrect = isCorrect;
    this.isAnswerVisible = true;
    this.#currentSetOutcome = isCorrect ? 'correct' : 'other';

    const { autoMastered } = this.#applyGradedOutcome(bank.id, question.id, isCorrect, {
      clearMistakeOnCorrect: true,
    });
    this.#saveCurrentDraftToSet();

    return { ok: isCorrect, autoMastered };
  }

  /**
   * Unified submit entrypoint (useful for Enter-key shortcut handling in UI).
   */
  submitAnswer(): BlankSubmitResult | ObjectiveSubmitResult | null {
    const question = this.currentQuestion;
    if (!question) return null;
    const qType = normalizeQuestionType(question.type);
    if (qType === 'blank') return this.submitBlankAnswer();
    if (qType === 'multi') return this.submitMultiAnswer();
    return null;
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
    if (!bank || !targetQid) return false;

    const existing = this.#sync.getQuestionState(bank.id, targetQid);
    const nextMastered = !Boolean(existing?.isMastered);
    const isCurrent = targetQid === this.currentQuestion?.id;

    if (nextMastered) {
      if (isCurrent) {
        // Reveal answer BEFORE persisting mastered flag; do not mark `hasPeeked = true`.
        this.isAnswerVisible = true;
        this.#markedMasteredOnCurrent = true;
      }
      if (this.mode === 'recite') {
        this.reciteRevealOverrides[targetQid] = true;
      }

      this.#sync.updateQuestionState(
        bank.id,
        targetQid,
        existing
          ? { isMastered: true }
          : { result: 'correct', isMistake: false, isMastered: true }
      );
    } else {
      if (isCurrent) {
        this.#markedMasteredOnCurrent = false;
      }
      this.#setCorrectStreak(bank.id, targetQid, 0);
      this.#sync.updateQuestionState(bank.id, targetQid, { isMastered: false });
    }

    if (isCurrent) {
      this.#saveCurrentDraftToSet();
    }

    return nextMastered;
  }

  toggleMistake(qid?: string): boolean {
    const bank = this.bank;
    const targetQid = qid ?? this.currentQuestion?.id;
    if (!bank || !targetQid) return false;

    const nextMistake = !this.#sync.isMistake(bank.id, targetQid);
    this.#sync.updateQuestionState(bank.id, targetQid, { isMistake: nextMistake });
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

    if (!options.skipFinalize) {
      this.#finalizeCurrentQuestionBeforeLeave();
      this.#saveCurrentDraftToSet();
    }

    let idx = this.currentSetIds.indexOf(qid);
    if (idx === -1) {
      this.currentSetIds = [qid, ...this.currentSetIds];
      idx = 0;
    }

    this.currentIndex = idx;
    this.#restoreOrInitDraftForCurrent();
    this.#sync.recordResumeAnchor(this.bank.id, this.mode, qid);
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
  // Internal Draft & Streak Helpers
  // ---------------------------------------------------------------------------

  #applyGradedOutcome(
    bankId: string,
    qid: string,
    isCorrect: boolean,
    opts?: { clearMistakeOnCorrect?: boolean }
  ): { autoMastered: boolean } {
    if (this.#currentStreakBase === null) {
      this.#currentStreakBase = this.getCorrectStreak(bankId, qid);
    }

    if (isCorrect) {
      const nextStreak = this.#currentStreakBase + 1;
      this.#setCorrectStreak(bankId, qid, nextStreak);

      const threshold = this.masteryThreshold;
      const existing = this.#sync.getQuestionState(bankId, qid);
      const meetsThreshold = threshold > 0 && nextStreak >= threshold;
      const autoMastered = meetsThreshold && !Boolean(existing?.isMastered);

      this.#sync.updateQuestionState(bankId, qid, {
        result: 'correct',
        ...(opts?.clearMistakeOnCorrect ? { isMistake: false } : {}),
        ...(meetsThreshold ? { isMastered: true } : {}),
      });
      return { autoMastered };
    }

    this.#setCorrectStreak(bankId, qid, 0);
    this.#sync.updateQuestionState(bankId, qid, {
      result: 'other',
      isMistake: true,
      isMastered: false,
    });
    return { autoMastered: false };
  }

  #setCorrectStreak(examId: string, qid: string, value: number): void {
    const key = makeQuestionStateKey(examId, qid);
    const normalized = Math.max(0, Math.floor(value));
    if (normalized === 0) {
      if (key in this.#correctStreaks) {
        const next = { ...this.#correctStreaks };
        delete next[key];
        this.#correctStreaks = next;
        this.#persistStreaksToStorage();
      }
      return;
    }
    if (this.#correctStreaks[key] === normalized) return;
    this.#correctStreaks = { ...this.#correctStreaks, [key]: normalized };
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
          cleaned[k] = Math.floor(v);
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

  #moveToIndex(targetIndex: number): boolean {
    this.#finalizeCurrentQuestionBeforeLeave();
    this.#saveCurrentDraftToSet();

    this.currentIndex = targetIndex;
    this.#restoreOrInitDraftForCurrent();

    if (this.bank && this.currentQuestion) {
      this.#sync.recordResumeAnchor(this.bank.id, this.mode, this.currentQuestion.id);
    }
    return true;
  }

  #finalizeCurrentQuestionBeforeLeave(): void {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || this.mode === 'recite') {
      return;
    }

    // If the learner peeked at the answer and skipped without answering (and without explicitly
    // marking Mastered on this visit), auto-record it as a mistake and reset streak.
    if (this.hasPeeked && !this.hasAnswered && !this.#markedMasteredOnCurrent) {
      this.#currentSetOutcome = 'other';
      this.#setCorrectStreak(bank.id, question.id, 0);
      this.#sync.updateQuestionState(bank.id, question.id, {
        result: 'other',
        isMistake: true,
        isMastered: false,
      });
    }
  }

  #saveCurrentDraftToSet(): void {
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
      this.#markedMasteredOnCurrent ||
      this.#currentSetOutcome !== 'unanswered';

    if (!hasActivity && !(question.id in this.#setDrafts)) {
      return;
    }

    this.#setDrafts = {
      ...this.#setDrafts,
      [question.id]: {
        isAnswerVisible: this.isAnswerVisible,
        hasPeeked: this.hasPeeked,
        hasAnswered: this.hasAnswered,
        lastSubmissionCorrect: this.lastSubmissionCorrect,
        selectedOptions: [...this.selectedOptions],
        blankInputs: [...this.blankInputs],
        wrongBlankIndices: [...this.wrongBlankIndices],
        shortDraft: this.shortDraft,
        isNextLocked: this.isNextLocked,
        blankFailedOnce: this.blankFailedOnce,
        markedMasteredOnVisit: this.#markedMasteredOnCurrent,
        streakBase: this.#currentStreakBase,
        setOutcome: this.#currentSetOutcome,
      },
    };
  }

  #restoreOrInitDraftForCurrent(): void {
    const question = this.currentQuestion;
    const saved = question && this.mode !== 'recite' ? this.#setDrafts[question.id] : undefined;

    if (saved) {
      this.isAnswerVisible = saved.isAnswerVisible;
      this.hasPeeked = saved.hasPeeked;
      this.hasAnswered = saved.hasAnswered;
      this.lastSubmissionCorrect = saved.lastSubmissionCorrect;
      this.selectedOptions = [...saved.selectedOptions];
      this.blankInputs = [...saved.blankInputs];
      this.wrongBlankIndices = [...saved.wrongBlankIndices];
      this.shortDraft = saved.shortDraft;
      this.isNextLocked = saved.isNextLocked;
      this.blankFailedOnce = saved.blankFailedOnce;
      this.#markedMasteredOnCurrent = saved.markedMasteredOnVisit;
      this.#currentStreakBase = saved.streakBase;
      this.#currentSetOutcome = saved.setOutcome;
      return;
    }

    this.#clearDraft();
    this.#initDraftForCurrent();
  }

  #clearDraft(): void {
    this.isAnswerVisible = false;
    this.hasPeeked = false;
    this.hasAnswered = false;
    this.lastSubmissionCorrect = null;
    this.selectedOptions = [];
    this.blankInputs = [];
    this.wrongBlankIndices = [];
    this.shortDraft = '';
    this.isNextLocked = false;
    this.blankFailedOnce = false;
    this.#markedMasteredOnCurrent = false;
    this.#currentStreakBase = null;
    this.#currentSetOutcome = 'unanswered';
  }

  #initDraftForCurrent(): void {
    const question = this.currentQuestion;
    if (question && normalizeQuestionType(question.type) === 'blank') {
      const count = getExpectedBlanks(question).length;
      this.blankInputs = Array.from({ length: count }, () => '');
    } else {
      this.blankInputs = [];
    }
  }
}

export function createQuizStore(options?: QuizStoreOptions): QuizStore {
  return new QuizStore(options);
}

export const quizStore = createQuizStore();
