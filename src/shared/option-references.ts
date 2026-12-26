import type { AnswerFormats } from './types';
import { normalizeOptionKey, type OptionKeys } from './option-mapping';

// 跳过代码（含 eh-widget）、行内公式和链接。一次只扫原文，避免「选B项」先按前缀、再按后缀映射两次。
const PROTECTED = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|https?:\/\/\S+/;
const LETTERS = /(?<![\wＡ-Ｚａ-ｚ])([A-Za-zＡ-Ｚａ-ｚ](?:(?:[ \t]*[、，,／/和与及或+＋~～][ \t]*|[ \t]+)[A-Za-zＡ-Ｚａ-ｚ](?![\wＡ-Ｚａ-ｚ]))*|[A-Za-zＡ-Ｚａ-ｚ]+)(?![\wＡ-Ｚａ-ｚ])/;
// 先跳过带名称的符号，避免把「变量 B，C描述正确」里的 B、C 当成同一组选项。
const NAMED_SYMBOL = /(?:变量|寄存器|地址|数值|数组|常量)[ \t]*[A-Za-zＡ-Ｚａ-ｚ](?:[ \t]*[、和与及~～][ \t]*[A-Za-zＡ-Ｚａ-ｚ])*(?![\wＡ-Ｚａ-ｚ])/;
const REFERENCE = new RegExp([PROTECTED, NAMED_SYMBOL, LETTERS].map((re) => re.source).join('|'), 'g');
const PREFIX = /(?:选(?:择|项|出)?|答案|排除|应为|故为|正确项|错误项|\b(?:options?|choices?|answers?)\b)(?:\s*(?:为|是|有|包括|is|are))?[\s:：=（(【】「“*]*$/i;
const SUFFIX = /^(?:(?:选|[两二三四五六])?项|应排除|全选|(?:均|都|皆|全部?|是|为|不|则|分别|的)?(?:正确|错误|不对|不符|符合|不选|不准确|错在|[错对](?=[\s，。；、：）),.:;]|$)))/;
const EXPLANATION = /^(?:均|都|皆|全部|分别|只|仅|则|也|的)?(?:不?是|为|对应|(?:不|多|虽)?属(?!性)于?|非|描述|说明|表述|说法|说反了|顺序颠倒|混淆|违反|违背)\s*/;
const SYMBOL_AFTER = /^(?:的\s*)?(?:(?:一个|一种|\d+\s*位)\s*)?(?:变量|寄存器|(?:指令)?地址|数值|常量|数组|(?:编程)?语言)/;
const COMPACT_SUFFIX = /^(?:均|分别|正确|错误|不选|全选)/;
const LABEL_START = /(?:^|[\n。；;])\s*(?:[-•*]|\d+[.、])?[\s*（(【]*$/;
const LABEL_END = /^[ \t*]*(?:[.．:：。；;）)】、]|\n|$)/;

function hasOptionSuffix(before: string, token: string, suffix: string): boolean {
  if (SUFFIX.test(suffix)) return true;
  // 「A对应」「B是」也可能在定义符号，如「A对应变量 B」「若 a 为 1」。
  const predicate = EXPLANATION.exec(suffix);
  if (!predicate || /(?:若|设|[=＝×÷])\s*$/.test(before) || /[+＋]/.test(token)) return false;
  const object = suffix.slice(predicate[0].length);
  // 区分单独的数值和「A是1949年…」这样的选项说明。
  return !SYMBOL_AFTER.test(object) && !/^(?:[+-]?\d+(?=[\s，。；,;]|$)|[A-Za-z]\s*的)/.test(object);
}

/** 只重写有选项语境的字母及独立答案行，不全局替换 A/B 等变量名。 */
export function remapOptionRefs(text: string, options: readonly OptionKeys[]): string {
  if (!text || !options.some((o) => o.originKey !== o.displayKey)) return text;
  const labels = new Map(options.map((o) => [normalizeOptionKey(o.originKey), o.displayKey.trim()]));
  return text.replace(REFERENCE, (match, token: string | undefined, offset: number) => {
    if (!token) return match;
    const before = text.slice(Math.max(0, offset - 32), offset);
    const after = text.slice(offset + token.length, offset + token.length + 32);
    if (/^\s*(?:\+\+|语言)/.test(after)) return match;
    const explicit = PREFIX.test(before) || (LABEL_START.test(before) && LABEL_END.test(after));
    const suffix = after.replace(/^[\s）)】」”*]*/, '');
    if (!explicit && !hasOptionSuffix(before, token, suffix)) return match;
    const normalized = normalizeOptionKey(token);
    const exact = labels.get(normalized);
    if (exact) return exact;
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
    return token.replace(/[A-Za-zＡ-Ｚａ-ｚ]/g, (k) => labels.get(normalizeOptionKey(k))!);
  });
}

export function displayAnswerFormats(formats: AnswerFormats, options: readonly OptionKeys[]): AnswerFormats {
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
