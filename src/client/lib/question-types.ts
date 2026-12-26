import { STANDARD_QUESTION_TYPES, type FilterQuestionType, type Question, type QuestionType } from '../../shared/types';

/** 筛选栏题型规范顺序（含填空、连线）；实际显示哪些由 availableFilterTypes 按当前题库动态决定。 */
export const FILTER_QUESTION_TYPES = [
  'single',
  'multi',
  'judge',
  'blank',
  'matching',
  'short',
  'application',
] as const satisfies readonly FilterQuestionType[];

const VALID_TYPE_SET = new Set<string>(STANDARD_QUESTION_TYPES);
const QUESTION_TYPE_RANK: Record<QuestionType, number> = {
  single: 0,
  multi: 1,
  judge: 2,
  blank: 3,
  short: 4,
  application: 5,
};

export function sortQuestionsByType(
  questions: readonly Question[],
  bankIndexMap?: ReadonlyMap<string, number>
): Question[] {
  // Stable-sort in canonical question-type order (`单选 → 多选 → 判断 → 填空 → 简答 → 应用`).
  // When `bankIndexMap` is provided (`by-type-topic`), break ties by original bank/recite index
  // so even an already-shuffled batch restores exact chapter sequence within each type.
  return [...questions].sort((a, b) => {
    const typeDiff =
      QUESTION_TYPE_RANK[normalizeQuestionType(a.type)] -
      QUESTION_TYPE_RANK[normalizeQuestionType(b.type)];
    if (typeDiff !== 0 || !bankIndexMap) return typeDiff;
    return (
      (bankIndexMap.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (bankIndexMap.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    );
  });
}

/**
 * Normalizes any legacy/task-scoped short-answer subtype into `'short'` while preserving
 * all 6 standard question types (`single`/`multi`/`judge`/`blank`/`short`/`application`).
 */
export function normalizeQuestionType(rawType: string): QuestionType {
  return VALID_TYPE_SET.has(rawType) ? (rawType as QuestionType) : 'short';
}

/**
 * 筛选层题型：连线题在题库里存为 blank + 题干【连线匹配】（每空填字母），
 * 筛选/计数时归为 'matching'，普通填空不再包含它，两栏不重复计数。
 * 判题、模拟卷组卷仍按 blank 处理，不受影响。
 */
export function questionFilterType(question: Question): FilterQuestionType {
  if (normalizeQuestionType(question.type) === 'blank' && question.stem.includes('【连线匹配】')) {
    return 'matching';
  }
  return normalizeQuestionType(question.type);
}

export function isSubjectiveType(type: QuestionType): boolean {
  return type === 'short' || type === 'application';
}

export function getExpectedBlanks(question: Question): string[] {
  if (Array.isArray(question.correctAnswer)) {
    return question.correctAnswer.map((item) => String(item));
  }
  return [String(question.correctAnswer ?? '')];
}

export function normalizeBlankText(value: string): string {
  // Grading cleanup: NFKC first so full-width IME input ("ＴＣＰ" / "－－network")
  // matches the stored half-width answer, then drop all whitespace, commas
  // (half/full width) and underscores so grouped input like "1111 1110" or
  // "1,024" matches; case-insensitive for hex/letter answers.
  return value.normalize('NFKC').replace(/[\s,，_]/g, '').toLowerCase();
}
