/**
 * 判断题归一化：历史上各题库出现过 A=对/B=错、correctAnswer=对/错/正确/错误
 * 等多种格式，与前端判分（按选项 key 比对）不一致时会选对也判错。
 * 统一成 options=[{T,正确},{F,错误}]、correctAnswer='T'|'F'。
 * 在客户端加载与服务端下发两处都调用，旧缓存/D1 覆盖里的旧格式也能纠正。
 */
import type { Question } from './types';
import { normalizeChoiceList, normalizeOptionKey } from './option-mapping';
import { displayAnswerFormats } from './option-references';

const TRUE_TOKENS = new Set(['T', 'TRUE', '对', '正确', '√', 'YES', 'Y', '是']);
const FALSE_TOKENS = new Set(['F', 'FALSE', '错', '错误', '×', 'X', 'NO', 'N', '否']);

function tokenTruth(token: string): boolean | null {
  // 导入来源常带全角字符、尾随标点或括号，如「正确。」「（√）」「Ｔ」，
  // 归一化后再比对，避免明明写了对/错却识别不出真值、整题判分错位。
  const t = token
    .normalize('NFKC')
    .trim()
    .replace(/^[(（[【\s]+/, '')
    .replace(/[)）\]】\s]+$/, '')
    .replace(/[。．.；;：:！!？?，,]+$/, '')
    .trim()
    .toUpperCase();
  if (TRUE_TOKENS.has(t)) return true;
  if (FALSE_TOKENS.has(t)) return false;
  return null;
}

/** 判断题标准答案是否为「错」：兼容 T/F、正确/错误、选项 key 等历史格式，与 normalizeJudgeQuestion 同口径。 */
export function isJudgeFalseAnswer(q: Question): boolean {
  if (q.type !== 'judge') return false;
  const raw = Array.isArray(q.correctAnswer) ? q.correctAnswer[0] : q.correctAnswer;
  if (raw == null) return false;
  let truth = tokenTruth(String(raw));
  if (truth === null && q.options?.length) {
    const opt = q.options.find(
      (o) => normalizeOptionKey(o.key) === normalizeOptionKey(String(raw))
    );
    if (opt) truth = tokenTruth(opt.text);
  }
  return truth === false;
}

export function normalizeJudgeQuestion(q: Question): Question {
  if (q.type !== 'judge') return q;
  const raw = Array.isArray(q.correctAnswer) ? q.correctAnswer[0] : q.correctAnswer;
  let truth = raw != null ? tokenTruth(String(raw)) : null;
  if (truth === null && raw != null && q.options?.length) {
    // correctAnswer 是选项 key（如 A/B），按该选项文案判断真值
    const opt = q.options.find(
      (o) => normalizeOptionKey(o.key) === normalizeOptionKey(String(raw))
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
  // 旧题库可能是 A=错、B=对。丢弃旧键之前按文案同步修正解析中的引用。
  const labels = (q.options ?? []).map(({ key, text }) => {
    const value = tokenTruth(text);
    return { originKey: key, displayKey: value === null ? key : value ? 'T' : 'F' };
  });
  return {
    ...q,
    options: [
      { key: 'T', text: '正确' },
      { key: 'F', text: '错误' },
    ],
    correctAnswer: canonical,
    answerFormats: q.answerFormats && displayAnswerFormats(q.answerFormats, labels),
  };
}

/**
 * 把多选答案的各种连写/分隔写法拆成选项 key 数组：
 * 学习通连写 "ABD"、小写 "abd"、分隔 "A,B,D" / "A、D" / "A B" 都认；
 * 仅当每个片段都对应独立选项时才拆，自定义多字符键（如选项 key 本身是 "ABC"）保留原样。
 * 返回 null 表示无法确信拆分，调用方保持原答案不动。
 */
function splitMultiAnswer(raw: string, keyByUpper: Map<string, string>): string[] | null {
  const text = raw.normalize('NFKC').trim();
  if (!text) return null;
  // 答案本身就是某个选项 key（自定义多字符键）时绝不拆。
  const exact = keyByUpper.get(text.toUpperCase());
  if (exact !== undefined && exact.length === text.length && text.length > 1) return null;

  const parts = text.split(/[,，、;；\s/]+/).filter(Boolean);
  const tokens =
    parts.length > 1 ? parts : /^[A-Za-z]{2,}$/.test(text) ? text.split('') : [text];
  if (tokens.length < 2 && parts.length <= 1 && !/^[A-Za-z]{2,}$/.test(text)) return null;

  const out: string[] = [];
  for (const token of tokens) {
    const key = keyByUpper.get(token.toUpperCase());
    if (key === undefined) return null;
    if (!out.includes(key)) out.push(key);
  }
  return out.length > 0 ? out : null;
}

function normalizeObjectiveQuestion(q: Question): Question {
  if (q.type !== 'multi') return normalizeJudgeQuestion(q);
  if (!q.options?.length) return q;

  const keyByUpper = new Map<string, string>();
  for (const option of q.options) {
    const upper = normalizeOptionKey(option.key);
    // 两个选项 key 仅大小写不同时大小写不敏感拆分会歧义，放弃拆分保原样。
    if (keyByUpper.has(upper) && keyByUpper.get(upper) !== option.key) return q;
    keyByUpper.set(upper, option.key);
  }

  const raw = q.correctAnswer;
  if (typeof raw === 'string') {
    const split = splitMultiAnswer(raw, keyByUpper);
    return split ? { ...q, correctAnswer: split } : q;
  }
  if (Array.isArray(raw)) {
    // 数组元素也可能是连写片段，如 ["AB", "D"]；逐个拆后合并去重。
    let changed = false;
    const out: string[] = [];
    for (const item of raw) {
      const text = String(item);
      const split =
        keyByUpper.has(normalizeOptionKey(text)) && text.trim().length === 1
          ? null
          : splitMultiAnswer(text, keyByUpper);
      if (split) {
        changed = true;
        for (const key of split) if (!out.includes(key)) out.push(key);
      } else {
        const key = keyByUpper.get(normalizeOptionKey(text)) ?? text;
        if (!out.includes(key)) out.push(key);
        if (key !== text) changed = true;
      }
    }
    return changed ? { ...q, correctAnswer: out } : q;
  }
  return q;
}

export function normalizeObjectiveQuestions<T extends { questions: Question[] }>(bank: T): T {
  if (!bank?.questions?.some((q) => q.type === 'judge' || q.type === 'multi')) return bank;
  return { ...bank, questions: bank.questions.map(normalizeObjectiveQuestion) };
}

/** 判分、高亮与展示共用同一份原始键。直接传入的试题和旧 PK 房间也可能保留连写多选。 */
export function correctOptionKeys(q: Question): string[] {
  if (q.type === 'multi') return normalizeChoiceList(normalizeObjectiveQuestion(q).correctAnswer);
  if (q.type !== 'single' && q.type !== 'judge') return [];
  return normalizeChoiceList(Array.isArray(q.correctAnswer) ? q.correctAnswer[0] : q.correctAnswer);
}

export function isCorrectChoice(q: Question, originKeys: readonly string[]): boolean {
  const expected = correctOptionKeys(q);
  const chosen = new Set(normalizeChoiceList(originKeys));
  return expected.length > 0 && expected.length === chosen.size && expected.every((k) => chosen.has(k));
}
