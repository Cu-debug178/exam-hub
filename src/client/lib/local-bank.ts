import { STANDARD_QUESTION_TYPES, type Question, type QuestionType } from '../../shared/types';
import { normalizeOptionKey } from '../../shared/option-mapping';
import { correctOptionKeys, isCorrectChoice, normalizeJudgeQuestion } from '../../shared/judge';
import { getExpectedBlanks, isBlankAnswerCorrect, isSubjectiveType, normalizeBlankText } from './question-types';

export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_QUESTIONS = 3000;
export interface LocalBank {
  id?: string;
  title: string;
  questions: Question[];
}

export class ImportError extends Error {}

function check(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new ImportError(reason);
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), '需要 JSON 对象');
  check(!['__proto__', 'constructor', 'prototype'].some(k => Object.hasOwn(value, k)), '包含保留字段');
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, max: number, optional = false): string {
  if (optional && value === undefined) return '';
  check(typeof value === 'string' && value.length <= max && (optional || value.trim()),
    name + '应为不超过 ' + max + ' 个字符的文本');
  return value.trim();
}

function parseQuestion(input: unknown, index: number): Question {
  const raw = record(input);
  const type = raw.type as QuestionType;
  check(STANDARD_QUESTION_TYPES.includes(type) && type !== 'fenlu', '不支持的题型');
  const formats = raw.answerFormats === undefined ? {} : record(raw.answerFormats);
  const points = formats.points === undefined ? [] : formats.points;
  check(Array.isArray(points) && points.length <= 100, '分点答案应为数组，最多 100 项');
  const answerFormats = {
    points: points.map(p => text(p, '分点答案', 8000)),
    brief: text(formats.brief, '简答', 8000, true),
    detail: text(formats.detail, '解析', 32000, true),
  };
  const answer = raw.correctAnswer;
  const subjective = isSubjectiveType(type);
  if (Array.isArray(answer)) check(answer.length > 0 && answer.length <= 64, '答案数量应为 1 至 64');
  const correctAnswer = Array.isArray(answer)
    ? answer.map(a => text(a, '答案', 8000))
    : text(answer, '答案', 32000, subjective);
  // 只取练习需要的字段，忽略远端资源、组件模板和组卷配置。
  const question: Question = {
    id: raw.id === undefined ? String(index + 1) : text(raw.id, '题号', 128),
    type, topic: text(raw.topic, '章节', 256, true), stem: text(raw.stem, '题干', 100000),
    correctAnswer, answerFormats,
  };
  const options = raw.options === undefined ? [] : raw.options;
  check(Array.isArray(options) && options.length <= 12, '选项应为数组，最多 12 项');
  if (subjective || type === 'blank') {
    check(!options.length, '此题型无需选项');
    if (subjective) {
      check(correctAnswer || answerFormats.brief || answerFormats.detail || answerFormats.points.length, '缺少参考答案');
    } else {
      check(getExpectedBlanks(question).every(normalizeBlankText), '填空答案无效');
    }
    return question;
  }

  check(type === 'multi' || !Array.isArray(answer) || answer.length === 1, '只允许一个答案');
  check(type === 'judge' ? [0, 2].includes(options.length) : options.length >= 2, '选项数量不正确');
  const keys = new Set<string>();
  question.options = options.map(item => {
    const option = record(item);
    const key = text(normalizeOptionKey(text(option.key, '选项编号', 8)), '选项编号', 8);
    check(!keys.has(key), '选项编号重复');
    keys.add(key);
    return { key, text: text(option.text, '选项内容', 8000) };
  });
  if (type === 'judge') {
    const normalized = normalizeJudgeQuestion(question);
    check(['T', 'F'].includes(String(normalized.correctAnswer)), '无法识别判断答案');
    return normalized;
  }
  const answers = correctOptionKeys(question);
  check((type === 'single' ? answers.length === 1 : answers.length >= 2) && answers.every(k => keys.has(k)),
    '答案数量不正确或找不到对应选项');
  if (Array.isArray(correctAnswer)) {
    check(new Set(correctAnswer.map(normalizeOptionKey)).size === correctAnswer.length, '答案重复');
  }
  question.correctAnswer = type === 'single' ? answers[0] : answers;
  return question;
}

export function parseLocalBank(value: unknown): LocalBank {
  const raw = record(value);
  const title = text(raw.title, '题库名称 title', 80);
  const id = raw.id === undefined ? undefined : text(raw.id, '题库 ID', 128);
  check(Array.isArray(raw.questions) && raw.questions.length && raw.questions.length <= MAX_QUESTIONS,
    'questions 应包含 1 至 ' + MAX_QUESTIONS + ' 道题');
  const ids = new Set<string>();
  const seen = new Set<string>();
  const questions = raw.questions.map((input, index) => {
    try {
      const q = parseQuestion(input, index);
      check(!ids.has(q.id), '题号重复');
      ids.add(q.id);
      const identity = JSON.stringify([q.type, q.stem, q.options]);
      check(!seen.has(identity), '题目重复');
      seen.add(identity);
      return q;
    } catch (err) {
      if (err instanceof ImportError) throw new ImportError('第 ' + (index + 1) + ' 题：' + err.message);
      throw err;
    }
  });
  return { id, title, questions };
}

export async function readLocalFile(file: File): Promise<LocalBank> {
  check(/\.json$/i.test(file.name), '请选择 .json 文件');
  check(file.size > 0 && file.size <= MAX_BYTES, '文件不能为空或超过 5 MiB');
  const bytes = await file.arrayBuffer();
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ImportError('无法解析文件，请检查 UTF-8 编码和 JSON 格式');
  }
  return parseLocalBank(parsed);
}

export function gradeLocal(q: Question, values: string[]): boolean {
  if (q.type !== 'blank') return isCorrectChoice(q, values);
  const expected = getExpectedBlanks(q);
  return expected.length === values.length && expected.every((a, i) => isBlankAnswerCorrect(values[i], a));
}
