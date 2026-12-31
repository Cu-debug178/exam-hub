import { STANDARD_QUESTION_TYPES, type FilterQuestionType, type Question, type QuestionType } from '../../shared/types';
import { isFenluQuestion } from '../../shared/fenlu';
export { FILTER_QUESTION_TYPES } from '../../shared/types';

const VALID_TYPE_SET = new Set<string>(STANDARD_QUESTION_TYPES);
const QUESTION_TYPE_RANK: Record<QuestionType, number> = {
  single: 0,
  multi: 1,
  judge: 2,
  blank: 3,
  fenlu: 4,
  short: 5,
  application: 6,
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
 * JavaWeb 分录题独立计数，缺少科目时保留原始 application，避免跨科误判。
 */
export function questionFilterType(question: Question, subjectId?: string): FilterQuestionType {
  if (subjectId === 'javaee' && question.tags?.includes('AI补充')) return 'ai-supplement';
  if (isFenluQuestion(subjectId, question, { allowAnySubject: question.type === 'fenlu' && Boolean(subjectId?.startsWith('local_') || subjectId?.startsWith('sh_')) })) return 'fenlu';
  if (normalizeQuestionType(question.type) === 'blank' && question.stem.includes('【连线匹配】')) {
    return 'matching';
  }
  return question.type === 'fenlu' ? 'application' : normalizeQuestionType(question.type);
}

/** 导出既有连线筛选仍归填空，分录可以独立选题。大题分组另按原始题型。 */
export function exportSelectionType(type: FilterQuestionType): FilterQuestionType {
  return type === 'matching' ? 'blank' : type;
}

export function isSubjectiveType(type: FilterQuestionType): boolean {
  return type === 'short' || type === 'application' || type === 'ai-supplement';
}

export function getExpectedBlanks(question: Question): string[] {
  if (Array.isArray(question.correctAnswer)) {
    return question.correctAnswer.map((item) => String(item));
  }
  return [String(question.correctAnswer ?? '')];
}

/**
 * 填空等价答案判定（与原生 Grader.isBlankAnswerCorrect 同口径）：
 * - 整串归一化精确匹配永远算对（照抄含「或」的原答案、管理员自动答题不受影响）；
 * - 期望答案含「或」且每段归一化后至少 2 字时，填任一段等价答案算对
 *   （javaee-248「转换器(Converter)或格式化(Formatter)」）。全库扫描仅此 1 题含「或」；
 *   「与或门/是或否」等每段 1 字的词、「逻辑或/或非/异或」等复合词不拆，避免误伤
 *   答案本身含「或」字的题；
 * - 段尾括号英文别名可省：中文名、别名、中文名+别名（无括号）任一算对
 *   （「转换器」「Converter」「转换器Converter」）；空括号方法名可省括号
 *   （handleRequest() 填 handleRequest）。拉丁前缀带括号参数（如 f(x)、O(n)）不放宽。
 */
export function isBlankAnswerCorrect(actual: string, expected: string): boolean {
  const actualNorm = normalizeBlankText(actual);
  if (!actualNorm) return false;
  if (actualNorm === normalizeBlankText(expected)) return true;

  const alternatives = splitBlankAlternatives(expected);
  const candidates = alternatives ?? [expected];
  if (candidates.some((alt) => blankAnswerVariants(alt).includes(actualNorm))) return true;
  // 两段中文名连写照抄（「转换器或格式化」，省括号别名）也算对。
  if (alternatives) {
    const joined = alternatives.map((alt) => stripBlankAlias(alt)).join('或');
    if (actualNorm === normalizeBlankText(joined)) return true;
  }
  return false;
}

function splitBlankAlternatives(expected: string): string[] | null {
  // 官方多答案分号分隔（selectList();selectList），填任一判对。
  if (/[;；]/.test(expected)) {
    const parts = expected.split(/[;；]/).map((part) => part.trim()).filter(Boolean);
    return parts.length >= 2 ? parts : null;
  }
  if (!expected.includes('或')) return null;
  if (/与或|或非|异或|逻辑或|或门/.test(expected)) return null;
  const parts = expected.split('或').map((part) => part.trim());
  if (parts.length < 2 || parts.some((part) => normalizeBlankText(part).length < 2)) return null;
  return parts;
}

function stripBlankAlias(alternative: string): string {
  const match = alternative.trim().match(/^(.+?)[(（][^()（）]*[)）]$/);
  return match ? match[1].trim() : alternative.trim();
}

function blankAnswerVariants(alternative: string): string[] {
  const variants = new Set<string>([normalizeBlankText(alternative)]);
  const match = alternative.trim().match(/^(.+?)[(（]([^()（）]*)[)）]$/);
  if (match) {
    const [, prefix, inner] = match;
    if (!inner.trim()) {
      variants.add(normalizeBlankText(prefix));
    } else if (/[\u3400-\u9fff]/.test(prefix)) {
      variants.add(normalizeBlankText(prefix));
      if (normalizeBlankText(inner).length >= 2) variants.add(normalizeBlankText(inner));
      variants.add(normalizeBlankText(prefix + inner));
    }
  }
  variants.delete('');
  return [...variants];
}

export function normalizeBlankText(value: string): string {
  // Grading cleanup: NFKC first so full-width IME input ("ＴＣＰ" / "－－network")
  // matches the stored half-width answer, then drop all whitespace, commas
  // (half/full width) and underscores so grouped input like "1111 1110" or
  // "1,024" matches; case-insensitive for hex/letter answers.
  return value.normalize('NFKC').replace(/[\s,，_]/g, '').toLowerCase();
}
