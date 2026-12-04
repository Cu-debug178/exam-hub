import type {
  ExamBank,
  FilterConfig,
  Question,
  QuestionStateRecord,
  QuestionType,
  StudyMode,
} from '../../shared/types';
import {
  createDefaultFilter,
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
}

export interface ObjectiveSubmitResult {
  ok: boolean;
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
  /** Default number of questions drawn per "再来一组" batch (default 10). */
  defaultBatchSize?: number;
  /** Injectable PRNG for deterministic unit testing (defaults to `Math.random`). */
  rng?: () => number;
}

const DEFAULT_BATCH_SIZE = 10;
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

function buildNormalizedFilter(filter: FilterConfig): FilterConfig {
  const includeTypes = Array.from(new Set(filter.includeTypes));
  const includeSet = new Set(includeTypes);
  // Keep include/exclude mutually exclusive per type so impossible intersections cannot occur.
  const excludeTypes = Array.from(new Set(filter.excludeTypes)).filter((t) => !includeSet.has(t));
  const topics = Array.from(new Set(filter.topics.map((t) => t.trim()).filter(Boolean)));
  return {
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
 * - Peeking at an answer (`hasPeeked = true`) without answering auto-marks `isMistake = true, result = 'other'`
 *   upon leaving the question; clicking "已掌握" auto-reveals the answer for verification without counting as a peek.
 * - Failing any blank immediately marks `isMistake = true, result = 'other'`, records `wrongBlankIndices`,
 *   and locks forward navigation until every blank is corrected — while preserving `isMistake = true`.
 * - All per-question input drafts live only in transient memory and are wiped on every question switch;
 *   only `{ examId, qid, result, isMistake, isMastered, updatedAt }` ever reaches `SyncStore`.
 */
export class QuizStore {
  bank = $state<ExamBank | null>(null);
  mode = $state<StudyMode>('practice');
  batchSize = $state(DEFAULT_BATCH_SIZE);

  /** Active drawn set of question IDs (snapshot so marking mastered does not yank the current card mid-view). */
  currentSetIds = $state<string[]>([]);
  currentIndex = $state(0);

  /** Non-repeating cycle state for "再来一组". */
  #seenInCycleIds = $state<string[]>([]);
  cycleCount = $state(1);
  cycleJustReset = $state(false);
  cycleResetNotice = $state<string | null>(null);

  /** Transient per-question UI/draft state — wiped on every question transition, never persisted or synced. */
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
  #markedMasteredOnCurrent = false;

  /** Reactive view of the persisted/synced filter configuration. */
  filter = $derived<FilterConfig>(this.#sync.settings.filter);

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

  expectedBlankCount = $derived(
    this.currentQuestion?.type === 'blank' ? getExpectedBlanks(this.currentQuestion).length : 0
  );

  canGoPrev = $derived(this.currentIndex > 0);
  canGoNext = $derived(!this.isNextLocked && this.currentIndex < this.currentSet.length - 1);

  constructor(options: QuizStoreOptions = {}) {
    if (options.sync) {
      this.#sync = options.sync;
    }
    this.batchSize = Math.max(1, Math.floor(options.defaultBatchSize ?? DEFAULT_BATCH_SIZE));
    if (options.rng) {
      this.#rng = options.rng;
    }
  }

  /**
   * Loads a bank and initializes the session set for the selected mode.
   */
  loadBank(bank: ExamBank, options: LoadBankOptions = {}): void {
    const switchingBank = this.bank !== null && this.bank.id !== bank.id;
    this.#clearDraft();

    if (switchingBank) {
      this.#seenInCycleIds = [];
      this.cycleCount = 1;
      this.cycleJustReset = false;
      this.cycleResetNotice = null;
      this.reciteRevealOverrides = {};

      // Topics are bank-specific; clear stale topics when switching banks while preserving
      // cross-bank type filters and skipMastered preference.
      if (this.filter.topics.length > 0) {
        this.#sync.updateSettings({
          filter: {
            ...this.filter,
            topics: [],
          },
        });
      }
    }

    this.bank = bank;
    if (options.mode) {
      this.mode = options.mode;
    }
    if (options.batchSize !== undefined) {
      this.batchSize = Math.max(1, Math.floor(options.batchSize));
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
    this.batchSize = Math.max(1, Math.floor(size));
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
      includeTypes: patch.includeTypes ?? this.filter.includeTypes,
      excludeTypes: patch.excludeTypes ?? this.filter.excludeTypes,
      topics: patch.topics ?? this.filter.topics,
      skipMastered: patch.skipMastered ?? this.filter.skipMastered,
    };
    this.#applyFilter(merged);
  }

  resetFilter(): void {
    this.#applyFilter(createDefaultFilter());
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
   * Draws the next non-repeating batch of questions from `eligibleQuestions - seenInCycle`.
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

    const size = Math.max(1, Math.floor(options.batchSize ?? this.batchSize));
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
      notice = `本轮 ${eligible.length} 道合格题已全部刷完，已重置抽题池并开启第 ${this.cycleCount} 轮`;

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
  }

  hideAnswer(): void {
    this.isAnswerVisible = false;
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
   */
  selectOption(key: string): ObjectiveSubmitResult | null {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question) return null;

    const normalizedKey = normalizeOptionKey(key);
    const qType = normalizeQuestionType(question.type);

    if (qType === 'multi') {
      if (this.selectedOptions.includes(normalizedKey)) {
        this.selectedOptions = this.selectedOptions.filter((k) => k !== normalizedKey);
      } else {
        this.selectedOptions = [...this.selectedOptions, normalizedKey];
      }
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

    this.#sync.updateQuestionState(
      bank.id,
      question.id,
      isCorrect ? { result: 'correct' } : { result: 'other', isMistake: true }
    );

    return { ok: isCorrect };
  }

  submitMultiAnswer(keys?: string[]): ObjectiveSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question || normalizeQuestionType(question.type) !== 'multi') {
      return { ok: false };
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

    this.#sync.updateQuestionState(
      bank.id,
      question.id,
      isCorrect ? { result: 'correct' } : { result: 'other', isMistake: true }
    );

    return { ok: isCorrect };
  }

  setBlankInput(index: number, value: string): void {
    if (index < 0) return;
    const next = [...this.blankInputs];
    while (next.length <= index) {
      next.push('');
    }
    next[index] = value;
    this.blankInputs = next;
  }

  setBlankInputs(values: string[]): void {
    const count = this.expectedBlankCount;
    const next: string[] = [];
    for (let i = 0; i < Math.max(count, values.length); i++) {
      next.push(values[i] ?? '');
    }
    this.blankInputs = next;
  }

  /**
   * Validates all blank inputs against `question.correctAnswer`.
   * - Any wrong blank immediately persists `{ result: 'other', isMistake: true }`, records
   *   `wrongBlankIndices`, and locks forward navigation (`isNextLocked = true`).
   * - Re-submitting with all blanks corrected unlocks forward navigation while preserving
   *   `isMistake = true` when a mistake occurred earlier on this question.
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
      this.#sync.updateQuestionState(bank.id, question.id, {
        result: 'other',
        isMistake: true,
      });
      return { ok: false, wrongIndices, locked: true };
    }

    this.isNextLocked = false;
    this.lastSubmissionCorrect = true;

    if (this.blankFailedOnce) {
      // Preserve the mistake-book status after forced correction so the question stays tracked
      // for spaced review while unlocking "下一题".
      this.#sync.updateQuestionState(bank.id, question.id, {
        result: 'other',
        isMistake: true,
      });
    } else {
      this.#sync.updateQuestionState(bank.id, question.id, {
        result: 'correct',
      });
    }

    return { ok: true, wrongIndices: [], locked: false };
  }

  setShortDraft(text: string): void {
    this.shortDraft = text;
  }

  selfGradeShort(isCorrect: boolean): ObjectiveSubmitResult {
    const bank = this.bank;
    const question = this.currentQuestion;
    if (!bank || !question) return { ok: false };

    this.hasAnswered = true;
    this.lastSubmissionCorrect = isCorrect;
    this.isAnswerVisible = true;

    this.#sync.updateQuestionState(
      bank.id,
      question.id,
      isCorrect ? { result: 'correct' } : { result: 'other', isMistake: true }
    );

    return { ok: isCorrect };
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
   * When marking mastered, automatically reveals the answer area first so the learner
   * can double-check without triggering the peek-without-answer mistake penalty.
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
      this.#sync.updateQuestionState(bank.id, targetQid, { isMastered: false });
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
    }
    this.#clearDraft();

    let idx = this.currentSetIds.indexOf(qid);
    if (idx === -1) {
      this.currentSetIds = [qid, ...this.currentSetIds];
      idx = 0;
    }

    this.currentIndex = idx;
    this.#initDraftForCurrent();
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

  #moveToIndex(targetIndex: number): boolean {
    this.#finalizeCurrentQuestionBeforeLeave();
    this.#clearDraft();

    this.currentIndex = targetIndex;
    this.#initDraftForCurrent();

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
    // marking Mastered on this visit), auto-record it as a mistake to prevent false confidence.
    if (this.hasPeeked && !this.hasAnswered && !this.#markedMasteredOnCurrent) {
      this.#sync.updateQuestionState(bank.id, question.id, {
        result: 'other',
        isMistake: true,
      });
    }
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
