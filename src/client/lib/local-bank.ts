import { STANDARD_QUESTION_TYPES, type FilterQuestionType, type Question, type QuestionType } from '../../shared/types';
import { validFenluPayload } from '../../shared/fenlu';
import { normalizeOptionKey } from '../../shared/option-mapping';
import { correctOptionKeys, isCorrectChoice, normalizeJudgeQuestion } from '../../shared/judge';
import { getExpectedBlanks, isBlankAnswerCorrect, isSubjectiveType, normalizeBlankText } from './question-types';

export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_QUESTIONS = 3000;
export const SHARED_MAX_BYTES = 800 * 1024;
export const SHARED_MAX_QUESTIONS = 1000;

export const LOCAL_BANK_PROMPT_TEMPLATE = `请把下面提供的原始题目资料，严格转换为 Exam Hub 规范 JSON。
只输出纯 JSON 对象（不要加解释文字）：
{
  "title": "题库标题（建议 4-24 字）",
  "questions": [
    {
      "id": "q-1",
      "type": "single | multi | judge | blank | fenlu | short | application",
      "topic": "章节/专题（可选）",
      "examTag": "考点标签（可选）",
      "tags": ["知识点1"],
      "stem": "题干（代码用 \`\`\`lang ... \`\`\` 包裹）",
      "options": [{"key": "A", "text": "选项A"}, {"key": "B", "text": "选项B"}],
      "correctAnswer": "单选填A；多选填[\\"A\\",\\"B\\"]；判断填T或F；填空填字符串或数组；分录填与空位等长的单行代码字符串数组",
      "answerFormats": {
        "points": ["分点要点1", "分点要点2"],
        "brief": "一句话速记",
        "detail": "完整解析"
      }
    }
  ]
}
规范要求：
1. 客观题（single/multi/judge）的 options 不可重复且答案 key 必须存在；judge 也可省略 options。
2. 填空题（blank）多空用数组按空号顺序排列；连线题用 blank + 题干含【连线匹配】。
3. 分录代码挖空题（fenlu）：空位放在代码块内，标记为 ______1______、______2______（连续编号），correctAnswer 必须是同长单行字符串数组。
4. 不要输出任何外部 http(s) 图片链接或脚本。

以下是我的原始题目资料：
（在此粘贴你的题目）`;

function stripRemoteImages(input: string): string {
  if (!input || (!input.includes('![') && !/javascript:/i.test(input))) return input;
  return input
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, _alt, src: string) => {
      const trimmed = src.trim();
      if (/^(?:https?:)?\/\//i.test(trimmed) || trimmed.includes('\\') || /^javascript:/i.test(trimmed)) {
        return '';
      }
      return match;
    })
    .replace(/javascript\s*:/gi, '');
}

export function buildLocalBankTypeCounts(questions: readonly Question[]): Partial<Record<FilterQuestionType, number>> {
  const counts: Partial<Record<FilterQuestionType, number>> = {};
  for (const q of questions) {
    const key: FilterQuestionType =
      q.type === 'blank' && q.stem.includes('【连线匹配】') ? 'matching' : q.type;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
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
  check(STANDARD_QUESTION_TYPES.includes(type), '不支持的题型');
  const formats = raw.answerFormats === undefined ? {} : record(raw.answerFormats);
  const points = formats.points === undefined ? [] : formats.points;
  check(Array.isArray(points) && points.length <= 100, '分点答案应为数组，最多 100 项');
  const answerFormats = {
    points: points.map(p => stripRemoteImages(text(p, '分点答案', 8000))),
    brief: stripRemoteImages(text(formats.brief, '简答', 8000, true)),
    detail: stripRemoteImages(text(formats.detail, '解析', 32000, true)),
  };
  const answer = raw.correctAnswer;
  const subjective = isSubjectiveType(type);
  if (Array.isArray(answer)) check(answer.length > 0 && answer.length <= 64, '答案数量应为 1 至 64');
  const correctAnswer = Array.isArray(answer)
    ? answer.map(a => stripRemoteImages(text(a, '答案', 8000)))
    : stripRemoteImages(text(answer, '答案', 32000, subjective));
  const examTag = raw.examTag === undefined ? undefined : stripRemoteImages(text(raw.examTag, '考点标签', 64, true)) || undefined;
  const source = raw.source === undefined ? undefined : stripRemoteImages(text(raw.source, '来源', 128, true)) || undefined;
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.filter((t): t is string => typeof t === 'string').map(t => stripRemoteImages(t.trim()).slice(0, 40)).filter(Boolean))].slice(0, 12)
    : undefined;
  // 只取练习需要的字段，忽略远端资源、组件模板和组卷配置。
  const question: Question = {
    id: raw.id === undefined ? String(index + 1) : text(raw.id, '题号', 128),
    type,
    topic: stripRemoteImages(text(raw.topic, '章节', 256, true)),
    ...(examTag ? { examTag } : {}),
    ...(source ? { source } : {}),
    ...(tags?.length ? { tags } : {}),
    stem: stripRemoteImages(text(raw.stem, '题干', 100000)),
    correctAnswer,
    answerFormats,
  };
  if (type === 'fenlu') {
    check(validFenluPayload('local', question, { allowAnySubject: true }), '分录题格式无效（需代码块内 ______1______ 连续编号及同长单行答案数组）');
    return question;
  }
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
