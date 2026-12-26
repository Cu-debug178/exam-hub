import type { DisplayOption, Question } from './types';

type OptionQuestion = Pick<Question, 'type' | 'options'>;
export type OptionKeys = Pick<DisplayOption, 'originKey' | 'displayKey'>;

export function normalizeOptionKey(key: string): string {
  return key.normalize('NFKC').trim().toUpperCase();
}

/** 用户选择是独立的键。只对题库标准答案做连写拆分，不能猜测用户提交的未知键。 */
export function normalizeChoiceList(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : [raw];
  return [...new Set(items.filter((k): k is string => typeof k === 'string').map(normalizeOptionKey).filter(Boolean))];
}

// 「以上都对」「A 和 B」等选项依赖原题位置，移动内容会改变题意。
const POSITION_DEPENDENT = /以上|上述|前述|前面|前[两二三四]项|(?:均|都|全部)(?:正确|错误|不正确|对|不对)|(?:all|none) of the above|^(?:选项\s*)?[A-Z]\s*(?:选?项)?\s*[和与及、或]\s*[A-Z](?![A-Z])/i;

export function canShuffleOptions(q: OptionQuestion): boolean {
  if ((q.type !== 'single' && q.type !== 'multi') || !q.options || q.options.length < 2) return false;
  const keys = new Set(q.options.map((o) => normalizeOptionKey(o.key)));
  return keys.size === q.options.length && !keys.has('') &&
    !q.options.some((o) => POSITION_DEPENDENT.test(o.text.trim()));
}

/** 顺序数组下标是展示位置，值是原始键。旧存档和 AI 请求必须是完整的一一置换。 */
export function isValidOptionOrder(q: OptionQuestion, order: unknown): order is string[] {
  if (!q.options || !Array.isArray(order) || order.length !== q.options.length) return false;
  const remaining = new Set(q.options.map((o) => normalizeOptionKey(o.key)));
  return remaining.size === order.length && !remaining.has('') &&
    order.every((k) => typeof k === 'string' && remaining.delete(normalizeOptionKey(k)));
}

/** 保留各槽位原有的标签。只有 PK 进行中会指定统一的 A/B/C… 标签。 */
export function buildDisplayOptions(
  q: OptionQuestion,
  order?: readonly string[],
  labels?: string
): DisplayOption[] {
  const options = q.options ?? [];
  if (!order || !canShuffleOptions(q) || !isValidOptionOrder(q, order)) {
    return options.map(({ key, text }) => ({ displayKey: key, originKey: key, text }));
  }
  const byKey = new Map(options.map((opt) => [normalizeOptionKey(opt.key), opt]));
  return order.map((key, index) => {
    const orig = byKey.get(normalizeOptionKey(key))!;
    return { displayKey: labels?.[index] ?? options[index].key, originKey: orig.key, text: orig.text };
  });
}

/** 原始键 → 展示键。多选按题面顺序展示，未知标准答案保留以便发现数据错误。 */
export function toDisplayKeys(options: readonly OptionKeys[], keys: readonly string[]): string[] {
  const pending = new Set(normalizeChoiceList(keys));
  const result: string[] = [];
  for (const { originKey, displayKey } of options) {
    if (pending.delete(normalizeOptionKey(originKey))) result.push(displayKey.trim());
  }
  return [...result, ...pending];
}

/** 服务端接收展示键 → 原始键。含未知键的提交整笔拒收。 */
export function toOriginKeys(options: readonly OptionKeys[], keys: readonly string[]): string[] | null {
  const origins = new Map(options.map((o) => [normalizeOptionKey(o.displayKey), normalizeOptionKey(o.originKey)]));
  const result: string[] = [];
  for (const key of keys) {
    const origin = origins.get(normalizeOptionKey(key));
    if (!origin) return null;
    result.push(origin);
  }
  return result;
}
