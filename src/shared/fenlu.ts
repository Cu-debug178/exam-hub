import type { Question } from './types';

// 题干识别和原位渲染共用标记，避免把 Java 标识符中的下划线当成空位。
export const FENLU_BLANK = /______(\d+)______/g;

export function fenluBlankNumbers(stem: string): number[] {
  return Array.from(stem.matchAll(FENLU_BLANK), (match) => Number(match[1]));
}

export function parseFenluAnswers(correctAnswer: Question['correctAnswer']): string[] | null {
  const array = Array.isArray(correctAnswer);
  const rows = array ? correctAnswer : [correctAnswer];
  if (!rows.length || rows.some((row) => typeof row !== 'string' || !row.trim())) return null;
  const lines = rows.flatMap((row) => row.trim().split(/\r?\n/));
  // 普通填空式数组以位置编号。只要显式写了编号，整组就必须逐行连续，不能混用。
  if (array && lines.length === rows.length && !lines.some((line) => /^[（(]\d+[）)]/.test(line))) {
    return lines;
  }
  const answers: string[] = [];
  for (const line of lines) {
    const match = line.trim().match(/^(?:（(\d+)）|\((\d+)\))\s*(.+)$/);
    if (!match || (match[1] ?? match[2]) !== String(answers.length + 1)) return null;
    answers.push(match[3].trim());
  }
  return answers;
}

type FenluCandidate = Pick<Question, 'type' | 'stem' | 'correctAnswer'> & { tags?: string[] };

// 构建脚本 verify-and-hash-banks.mjs 直接复用此判定。缺答案时保留应用题，避免锁死订正。
export function fenluAnswersFor(subjectId: string | undefined, question: FenluCandidate): string[] | null {
  if (subjectId !== 'javaee' || question.type !== 'application' || question.tags?.includes('AI补充') || typeof question.stem !== 'string') return null;
  const numbers = fenluBlankNumbers(question.stem);
  if (numbers.length < 2 || numbers.some((n, i) => n !== i + 1)) return null;
  const answers = parseFenluAnswers(question.correctAnswer);
  return answers?.length === numbers.length ? answers : null;
}

export function isFenluQuestion(subjectId: string | undefined, question: FenluCandidate): boolean {
  return fenluAnswersFor(subjectId, question) !== null;
}

function normalizeCode(value: string): string {
  // 允许抄入字符串的引号和语句末尾的分号，保留大小写、下划线和词间空格。
  const text = value.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/;$/, '').trimEnd();
  const quoted = text.match(/^(?:"(.*)"|'(.*)'|“(.*)”|‘(.*)’)$/);
  return quoted ? (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4]).trim().replace(/;$/, '').trimEnd() : text;
}

export function isFenluAnswerCorrect(actual: string, expected: string): boolean {
  const code = normalizeCode(actual);
  return code.length > 0 && code === normalizeCode(expected);
}
