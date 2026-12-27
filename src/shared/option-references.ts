import type { AnswerFormats } from './types';
import { normalizeOptionKey, type OptionKeys } from './option-mapping';

// 旧判断题只有键映射。打乱后的选择题还可以用原选项正文核对无引号的引用。
type ReferenceOption = OptionKeys & { text?: string };

// 跳过代码（含 eh-widget）、行内公式和链接。一次只扫原文，避免「选B项」先按前缀、再按后缀映射两次。
const PROTECTED = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|https?:\/\/\S+/;
const WORD = /[\wＡ-Ｚａ-ｚ０-９₀-₉]/;
const LETTER = /[A-Za-zＡ-Ｚａ-ｚ]/;
const LANGUAGE = /[ \t]*(?:[+＋]{2}|语言|#)/;
const LANGUAGE_SUFFIX = new RegExp('^' + LANGUAGE.source);
const SYMBOL = /(?:的\s*)?(?:(?:一个|一种|\d+\s*位)\s*)?(?:变量|寄存器|(?:指令)?地址|数值|常量|常数|数组|(?:编程)?语言|(?:化学)?元素|原子|化学式)/;
// 区分单独的数值和「A是1949年…」这样的选项说明。
const VALUE = /(?:[+-]?\d+(?=[\s，。；,;]|$)|[A-Za-z]\s*的)/;
const SYMBOL_OR_VALUE = `(?:${SYMBOL.source}|${VALUE.source})`;
const SYMBOL_OBJECT = new RegExp('^' + SYMBOL_OR_VALUE);
// 逗号也能起新分句。「选A，n为…」「选A，C++」不能让右边的符号吞掉左边的选项。
const SEPARATOR = /(?:[ \t]*(?:[、／/和与及或+＋~～]|[，,](?![ \t]*[a-zａ-ｚ][ \t]*(?:为|是|对应|表示|的|[<>≤≥])))[ \t]*|[ \t]+)/;
const DEFINITION = String.raw`[ \t]*(?:[=＝]|(?:是|为|对应)\s*${SYMBOL_OR_VALUE})`;
const NEXT_KEY = `${SEPARATOR.source}${LETTER.source}(?!${WORD.source}|${LANGUAGE.source}|${DEFINITION})`;
const LETTERS = new RegExp(`(?<!${WORD.source})(${LETTER.source}(?:${NEXT_KEY})*|${LETTER.source}+)(?!${WORD.source})`);
// 先跳过带名称的符号，避免把「变量 B，C描述正确」里的 B、C 当成同一组选项。
const NAMED_SYMBOL = /(?:变量|寄存器|地址|数值|数组|常量|常数|元素|原子|化学式|参数|字母|符号)[ \t]*[:：]?[ \t]*[A-Za-zＡ-Ｚａ-ｚ](?:[ \t]*[、和与及~～][ \t]*[A-Za-zＡ-Ｚａ-ｚ])*(?![\wＡ-Ｚａ-ｚ])/;
const REFERENCE = new RegExp([PROTECTED, NAMED_SYMBOL, LETTERS].map((re) => re.source).join('|'), 'g');
const PREFIX = /(?:选(?:择|项|出)?|答案|排除|应为|故为|正确项|错误项|\b(?:options?|choices?|answers?)\b)(?:\s*(?:为|是|有|包括|is|are))?[\s:：=（(【】「“*]*$/i;
const SUFFIX = /^(?:(?:选|[两二三四五六])?项|应排除|全选|(?:均|都|皆|全部?|是|为|不|则|分别|的)?(?:正确|错误|不对|不符|符合|不选|不准确|错在|[错对](?=[\s，。；、：）),.:;]|$)))/;
const EXPLANATION = /^(?:均|都|皆|全部|分别|只|仅|则|也|的)?(?:不?是|为|对应|(?:不|多|虽)?属(?!性)于?|非|描述|说明|表述|说法|说反了|顺序颠倒|混淆|违反|违背)\s*/;
const CLAUSE_START = /(?:^|[\n。；;，,、：:！？]|因此|所以|故|而|但|只有|其中|错项|对于|至于|例如)[ \t*]*$/;
const QUOTED = /^(?:(?:的|中的?)\s*)?[“‘「『《]/;
const STATEMENT = /^(?:的\s*)?(?:表述|说法|描述|做法|叙述|观点|提法|写法|所述)/;
const COMMENT = /^(?:均|都|皆|分别|只|仅|则|也|虽|完全|显然|错误地)?(?:把|将|认为|主张|强调|否认|否定|夸大|混入|颠倒|误解|误把|误认|错将|错认|指出|称|讲|说|写成|缺少|忽略|涉及|侧重|提到|针对|割裂|构成|最符合|过于|有误|不当|不完整|违反)/;
const COMPACT_SUFFIX = /^(?:均|分别|正确|错误|不选|全选)/;
const LABEL_START = /(?:^|[\n。；;])\s*(?:[-•*]|\d+[.、])?[\s*（(【]*$/;
const LABEL_END = /^[ \t*]*(?:[.．:：。；;）)】、]|\n|$)/;

function citesOptionText(before: string, after: string, text: string): boolean {
  const content = text.trim().replace(/[。；;]$/, '');
  if (!content) return false;
  // 既有「D土地革命…」，也有「土地革命（D）」。省略部分原文时只核对紧邻标签的中文短语。
  if (CLAUSE_START.test(before)) {
    const following = after.replace(/^[ \t*]*/, '');
    if (following.startsWith(content)) {
      const rest = following.slice(content.length);
      if (content.length >= 2 || STATEMENT.test(rest) || SUFFIX.test(rest)) return true;
    }
    if (following.startsWith(`（${content}）`) || following.startsWith(`(${content})`)) return true;
    const phrase = /^[（(]?([\u4e00-\u9fff]{2,3})/.exec(following)?.[1];
    if (phrase && (content.startsWith(phrase.slice(0, 2)) || (phrase.length === 3 && content.includes(phrase)))) return true;
  }
  if (content.length < 2 || !/[（(]\s*$/.test(before) || !/^\s*[）)，,]/.test(after)) return false;
  const preceding = before.replace(/[（(]\s*$/, '').trimEnd();
  const phrase = /[\u4e00-\u9fff]{2}$/.exec(preceding)?.[0];
  return preceding.endsWith(content) || (!!phrase && content.includes(phrase));
}

function hasOptionSuffix(before: string, token: string, suffix: string): boolean {
  if (SUFFIX.test(suffix)) return true;
  if (/(?:若|设|[=＝×÷])\s*$/.test(before) || /[+＋]/.test(token)) return false;
  if (STATEMENT.test(suffix)) return true;
  if (/[a-zａ-ｚ]/.test(token)) return false;
  // 中文开引号方向明确，连写「A“甲”和B“乙”」时 B 不在句首。直引号还可能是收尾符。
  if (QUOTED.test(suffix)) return true;
  if (CLAUSE_START.test(before) || LABEL_START.test(before)) {
    if (/^(?:(?:的|中的?)\s*)?["']/.test(suffix) || COMMENT.test(suffix)) return true;
    // 括号也可能是表达式或化学式，不能仅凭「C(OH)是…」推断它是选项。
    const aside = /^[（(][^）)\n]+[）)]\s*/.exec(suffix);
    if (aside) {
      const verdict = suffix.slice(aside[0].length);
      return STATEMENT.test(verdict) || SUFFIX.test(verdict);
    }
  }
  // 「A对应」「B是」也可能在定义符号，如「A对应变量 B」「若 a 为 1」。
  const predicate = EXPLANATION.exec(suffix);
  return !!predicate && !SYMBOL_OBJECT.test(suffix.slice(predicate[0].length));
}

/** 只重写有选项语境的字母及独立答案行，不全局替换 A/B 等变量名。 */
export function remapOptionRefs(text: string, options: readonly ReferenceOption[]): string {
  if (!text || !options.some((o) => o.originKey !== o.displayKey)) return text;
  const labels = new Map(options.map((o) => [normalizeOptionKey(o.originKey), o]));
  return text.replace(REFERENCE, (match, token: string | undefined, offset: number) => {
    if (!token) return match;
    const before = text.slice(Math.max(0, offset - 32), offset);
    const after = text.slice(offset + token.length, offset + token.length + 32);
    if (LANGUAGE_SUFFIX.test(after)) return match;
    const explicit = PREFIX.test(before) || (LABEL_START.test(before) && LABEL_END.test(after));
    const suffix = after.replace(/^[\s）)】」”*]*/, '');
    const normalized = normalizeOptionKey(token);
    const exact = labels.get(normalized);
    if (!explicit && !hasOptionSuffix(before, token, suffix) &&
        !(exact?.text && /^[A-ZＡ-Ｚ]$/.test(token) && citesOptionText(before, after, exact.text))) return match;
    if (exact) return exact.displayKey.trim();
    // 「A~E 均为…」打乱后未必连续。展开后沿用列表的整组校验，缺少中间键时保留原文。
    if (normalized.includes('~')) {
      const range = /^([A-Z])\s*~\s*([A-Z])$/.exec(normalized);
      if (!range || range[1] >= range[2]) return match;
      const start = range[1].charCodeAt(0);
      const length = range[2].charCodeAt(0) - start + 1;
      token = Array.from({ length }, (_, i) => String.fromCharCode(start + i)).join('、');
    }
    // 连写只在明确的答案或列举判断中拆（AB不选、ABCD分别对应），避免拆开「BCD是编码」等缩写。
    const compact = /^[A-Za-zＡ-Ｚａ-ｚ]+$/.test(token);
    if (compact && !explicit && !COMPACT_SUFFIX.test(suffix)) return match;
    const keys = token.match(/[A-Za-zＡ-Ｚａ-ｚ]/g) ?? [];
    if (!keys.every((k) => labels.has(normalizeOptionKey(k)))) return match;
    return token.replace(/[A-Za-zＡ-Ｚａ-ｚ]/g, (k) => labels.get(normalizeOptionKey(k))!.displayKey.trim());
  });
}

export function displayAnswerFormats(formats: AnswerFormats, options: readonly ReferenceOption[]): AnswerFormats {
  if (!formats || !options.some((o) => o.originKey !== o.displayKey)) return formats;
  const remap = (text: string) => remapOptionRefs(text, options);
  return { points: (formats.points ?? []).map(remap), brief: remap(formats.brief ?? ''), detail: remap(formats.detail ?? '') };
}

export function stripLeadingAnswer(detail: string, answerText: string): string {
  const text = detail.trim();
  const key = answerText.trim();
  if (!key || !text.startsWith(key)) return text;
  const rest = text.slice(key.length);
  // 「A项正确」「A 选项」「API」开头的 A 仍属于解析正文。
  if (rest && !/^(?:[ \t]*[:：。；;—–-]|[ \t]*\n)/.test(rest)) return text;
  return rest.replace(/^[\s:：。；;—–-]+/, '');
}

/** 两个参数均已映射到同一份题面，按完整解析、分点、速记逐级回退。 */
export function objectiveAnalysisText(formats: AnswerFormats, answer: string): string {
  return stripLeadingAnswer(formats?.detail ?? '', answer) ||
    stripLeadingAnswer((formats?.points ?? []).map((p) => p.trim()).filter(Boolean).join('\n'), answer) ||
    stripLeadingAnswer(formats?.brief ?? '', answer);
}
