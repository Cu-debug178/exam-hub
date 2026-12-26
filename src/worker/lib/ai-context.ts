import type { Question } from '../../shared/types';
import { correctOptionKeys } from '../../shared/judge';
import { buildDisplayOptions, canShuffleOptions, isValidOptionOrder, toDisplayKeys } from '../../shared/option-mapping';
import { displayAnswerFormats } from '../../shared/option-references';

export function questionContext(q: Question): string;
export function questionContext(q: Question, order: unknown): string | null;
export function questionContext(q: Question, order?: unknown): string | null {
  // 客户端只提供原始键的置换。选项内容、答案和解析始终来自服务端题库。
  if (order !== undefined && (!canShuffleOptions(q) || !isValidOptionOrder(q, order))) return null;
  const options = buildDisplayOptions(q, order);
  const formats = displayAnswerFormats(q.answerFormats, options);
  const lines = [`题目：${q.stem}`];
  if (options.length) {
    lines.push('选项：' + options.map((o) => `${o.displayKey}. ${o.text}`).join('；'));
  }
  const answer = q.type === 'single' || q.type === 'multi'
    ? toDisplayKeys(options, correctOptionKeys(q)).join('、')
    : Array.isArray(q.correctAnswer) ? q.correctAnswer.join('、') : q.correctAnswer;
  if (answer) lines.push(`标准答案：${answer}`);
  if (formats?.points?.length) {
    lines.push('参考要点：\n' + formats.points.map((p, i) => `${i + 1}. ${p}`).join('\n'));
  }
  if (formats?.detail) lines.push(`参考解析：${formats.detail}`);
  else if (formats?.brief) lines.push('参考速记：' + formats.brief);
  return lines.join('\n');
}
