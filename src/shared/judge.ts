/**
 * 判断题归一化：历史上各题库出现过 A=对/B=错、correctAnswer=对/错/正确/错误
 * 等多种格式，与前端判分（按选项 key 比对）不一致时会选对也判错。
 * 统一成 options=[{T,正确},{F,错误}]、correctAnswer='T'|'F'。
 * 在客户端加载与服务端下发两处都调用，旧缓存/D1 覆盖里的旧格式也能纠正。
 */
import type { Question } from './types';

const TRUE_TOKENS = new Set(['T', 'TRUE', '对', '正确', '√', 'YES', 'Y']);
const FALSE_TOKENS = new Set(['F', 'FALSE', '错', '错误', '×', 'X', 'NO', 'N']);

function tokenTruth(token: string): boolean | null {
  const t = token.trim().toUpperCase();
  if (TRUE_TOKENS.has(t)) return true;
  if (FALSE_TOKENS.has(t)) return false;
  return null;
}

export function normalizeJudgeQuestion(q: Question): Question {
  if (q.type !== 'judge') return q;
  const raw = Array.isArray(q.correctAnswer) ? q.correctAnswer[0] : q.correctAnswer;
  let truth = raw != null ? tokenTruth(String(raw)) : null;
  if (truth === null && raw != null && q.options?.length) {
    // correctAnswer 是选项 key（如 A/B），按该选项文案判断真值
    const opt = q.options.find(
      (o) => o.key.trim().toUpperCase() === String(raw).trim().toUpperCase()
    );
    if (opt) truth = tokenTruth(opt.text);
  }
  if (truth === null) return q;
  const canonical = truth ? 'T' : 'F';
  const already =
    q.correctAnswer === canonical &&
    q.options?.length === 2 &&
    q.options[0].key === 'T' &&
    q.options[0].text === '正确' &&
    q.options[1].key === 'F' &&
    q.options[1].text === '错误';
  if (already) return q;
  return {
    ...q,
    options: [
      { key: 'T', text: '正确' },
      { key: 'F', text: '错误' },
    ],
    correctAnswer: canonical,
  };
}

function normalizeObjectiveQuestion(q: Question): Question {
  if (q.type !== 'multi') return normalizeJudgeQuestion(q);

  // 学习通会把多选答案连写为 "ABD"。仅在每个字母都对应独立选项时拆分，保留自定义多字符键。
  const raw = q.correctAnswer;
  if (typeof raw !== 'string' || !/^[A-Z]{2,}$/.test(raw) || !q.options?.length) return q;
  const keys = new Set(q.options.map((option) => option.key));
  if (keys.has(raw)) return q;
  const choices = raw.split('');
  return choices.every((key) => keys.has(key)) ? { ...q, correctAnswer: choices } : q;
}

export function normalizeObjectiveQuestions<T extends { questions: Question[] }>(bank: T): T {
  if (!bank?.questions?.some((q) => q.type === 'judge' || q.type === 'multi')) return bank;
  return { ...bank, questions: bank.questions.map(normalizeObjectiveQuestion) };
}
