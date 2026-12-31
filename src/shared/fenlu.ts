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

// 兼容已下载的旧题库和历史回滚版本。本地/共享题库显式传 allowAnySubject 时放行。
export function fenluAnswersFor(
  subjectId: string | undefined,
  question: FenluCandidate,
  options?: { allowAnySubject?: boolean }
): string[] | null {
  const allowedSubject =
    options?.allowAnySubject === true || ['javaee', 'javaee-ai'].includes(subjectId ?? '');
  if (!allowedSubject || !['application', 'fenlu'].includes(question.type) || typeof question.stem !== 'string') return null;
  const numbers = fenluBlankNumbers(question.stem);
  if (numbers.length < 2 || numbers.some((n, i) => n !== i + 1)) return null;
  const answers = parseFenluAnswers(question.correctAnswer);
  return answers?.length === numbers.length && answers.every(answer => normalizeCode(answer)) ? answers : null;
}

/** 新数据必须把空位放在代码块中，并保存按序排列的单行片段。 */
export function validFenluPayload(
  subjectId: string | undefined,
  question: FenluCandidate,
  options?: { allowAnySubject?: boolean }
): boolean {
  if (question.type !== 'fenlu' || !Array.isArray(question.correctAnswer)) return false;
  if (!question.correctAnswer.every(a => typeof a === 'string' && a.trim() && !/[\r\n]|^\s*[（(]\d+[）)]/.test(a))) return false;
  if (!fenluAnswersFor(subjectId, question, options)) return false;
  const codeFences = /\x60{3}([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n([\s\S]*?)\x60{3}/g;
  const count = [...question.stem.matchAll(codeFences)].reduce((total, m) => total + fenluBlankNumbers(m[2]).length, 0);
  return count === question.correctAnswer.length;
}

export function isFenluQuestion(
  subjectId: string | undefined,
  question: FenluCandidate,
  options?: { allowAnySubject?: boolean }
): boolean {
  return fenluAnswersFor(subjectId, question, options) !== null;
}

function normalizeCode(value: string): string {
  // 允许抄入字符串的引号和语句末尾的分号，保留大小写、下划线和词间空格。
  const text = value.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/;$/, '').trimEnd();
  const quoted = text.match(/^(?:"(.*)"|'(.*)'|“(.*)”|‘(.*)’)$/);
  return quoted ? (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4]).trim().replace(/;$/, '').trimEnd() : text;
}

export function isFenluAnswerCorrect(actual: string, expected: string): boolean {
  const code = normalizeCode(actual);
  if (!code) return false;
  // 官方多答案用分号分隔（如 Data;@Data、JDBC;jdbc;MANAGED），填任一等价答案判对；
  // 照抄整串多答案也算对。分录答案是代码片段，不含作为内容的分号/「或」。
  if (code === normalizeCode(expected)) return true;
  return expected.split(/[;；]|或/).some((alt) => alt.trim() && code === normalizeCode(alt));
}
