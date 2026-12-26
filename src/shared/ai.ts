import type { Question } from './types';

/** 调整讲解系统提示词或题面格式时同步升级，让页面会话和 D1 同时失效。 */
export const AI_EXPLAIN_PROMPT_VERSION = 'v2';

/** 页面可以直接命中会话缓存，不经过 Worker，故同一题号的纠错也必须换键。 */
export function aiQuestionSessionKey(bankId: string, q: Question, optionOrder?: readonly string[]): string {
  return JSON.stringify([
    AI_EXPLAIN_PROMPT_VERSION, bankId, q.id, q.type, q.stem, optionOrder,
    q.options?.map(({ key, text }) => [key, text]), q.correctAnswer,
    q.answerFormats?.points, q.answerFormats?.detail, q.answerFormats?.brief,
  ]);
}
