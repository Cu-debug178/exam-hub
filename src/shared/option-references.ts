import type { AnswerFormats } from './types';
import { normalizeOptionKey, type OptionKeys } from './option-mapping';

// 跳过代码（含 eh-widget）、行内公式和链接。一次只扫原文，避免「选B项」先按前缀、再按后缀映射两次。
const PROTECTED = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|https?:\/\/\S+/;
const LETTERS = /(?<![\wＡ-Ｚａ-ｚ])([A-Za-zＡ-Ｚａ-ｚ](?:(?:[ \t]*[、，,／/和与及或+＋][ \t]*|[ \t]+)[A-Za-zＡ-Ｚａ-ｚ](?![\wＡ-Ｚａ-ｚ]))*|[A-Za-zＡ-Ｚａ-ｚ]+)(?![\wＡ-Ｚａ-ｚ])/;
const REFERENCE = new RegExp(PROTECTED.source + '|' + LETTERS.source, 'g');
const PREFIX = /(?:选(?:择|项|出)?|答案|排除|应为|故为|正确项|错误项|\b(?:options?|choices?|answers?)\b)(?:\s*(?:为|是|有|包括|is|are))?[\s:：=（(【】「“*]*$/i;
const SUFFIX = /^[\s）)】」”*]*(?:(?:选|[两二三四五六])?项|(?:均|都|皆|全|是|为|不)?(?:正确|错误|不对|不符合|符合|[错对](?=[\s，。；、,.；;]|$))|应排除)/;
const LABEL_START = /(?:^|[\n。；;])\s*(?:[-•*]|\d+[.、])?[\s*（(【]*$/;
const LABEL_END = /^[ \t*]*(?:[.．:：。；;）)】、]|\n|$)/;

/** 只重写有选项语境的字母及独立答案行，不全局替换 A/B 等变量名。 */
export function remapOptionRefs(text: string, options: readonly OptionKeys[]): string {
  if (!text || !options.some((o) => o.originKey !== o.displayKey)) return text;
  const labels = new Map(options.map((o) => [normalizeOptionKey(o.originKey), o.displayKey.trim()]));
  return text.replace(REFERENCE, (match, token: string | undefined, offset: number) => {
    if (!token) return match;
    const before = text.slice(Math.max(0, offset - 32), offset);
    const after = text.slice(offset + token.length, offset + token.length + 32);
    if (/^\s*(?:\+\+|语言)/.test(after)) return match;
    const prefix = PREFIX.test(before);
    const standalone = LABEL_START.test(before) && LABEL_END.test(after);
    if (!prefix && !standalone && !SUFFIX.test(after)) return match;
    const exact = labels.get(normalizeOptionKey(token));
    if (exact) return exact;
    // 连写 ABD 只在答案语境中拆。选项 key 本身为 ABD 时已由上面的精确匹配处理。
    const compact = /^[A-Za-zＡ-Ｚａ-ｚ]+$/.test(token);
    if (compact && !prefix && !standalone) return match;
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
