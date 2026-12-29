import { QUESTION_TYPE_LABELS } from './banks';
import { questionFilterType } from './question-types';
import type { Question } from '../../shared/types';
import { stripLeadingAnswer } from '../../shared/option-references';
import { stripWidgetBlocks } from './widgets';

/**
 * 知识点记忆卡：把当前一组题按知识点归组，核心要点与易错点从已有解析
 * （answerFormats.brief / points / detail）离线规则提炼，不调用运行时 AI。
 * 同一道题只进一张卡，避免一张卡在多处重复自评落账。
 *
 * 归组为什么不能简单用首个 tag：真实题库里首标签绝大多数是来源/题型标签
 * （资料、学习通自测、高-题库、单元测试1、单选……），按首标签归组会出现
 * 一张卡塞 230 题（dip 全库「资料」）、毛概全库只有 2 张卡的情况。
 * 因此先识别并剔除来源/题型标签，优先真知识点标签，无则退回章节 topic。
 */
export interface KnowledgeCard {
  /** 分组稳定键。自评始终按题目 ID 记录，筛选后不把结果套到同名分组上。 */
  id: string;
  title: string;
  /** 章节来源（组内最常见 topic），与标题不同才展示 */
  topic: string;
  /** 提炼出的核心要点（去套话、规范化去重、按题轮转、最多 6 条） */
  points: string[];
  /** 易错点：解析中含易错线索的句子（最多 3 条，没有就不凑） */
  pitfalls: string[];
  questions: Question[];
}

const MAX_POINTS = 6;
const MAX_PITFALLS = 3;
const MAX_POINT_LEN = 120;
/** 单卡超过此题数且组内可再分时拆分（整库/大批量背题时才触发） */
const SPLIT_THRESHOLD = 30;

/** 来源/批次类标签：只说明题目出处，不构成知识点 */
const SOURCE_TAGS = new Set([
  '资料', '学习通', '学习通自测', '学习通题库', '题库', '高-题库', 'pdf课件',
  '章节测试补充', '答案存疑', '识图连线匹配', '客观高频考点', '简答必考范围',
  '自测', '期中测试', '期末测试', '模拟卷', '模拟考试', '线上测试',
]);
/** 题型词：作 topic 时没有知识点区分度（cloud/dip 的 topic 就是题型） */
const TYPE_WORDS = new Set([
  '单选', '多选', '判断', '选择', '填空', '简答', '简答论述', '计算',
  '分录', '分录题', '画图', '应用', '连线', '单选题', '多选题', '判断题', '填空题', '简答题',
]);
const SOURCE_PATTERNS = [
  /^单元测试\d*$/,
  /^第.+次(线上)?测试$/,
  /^(期中|期末)(测试|考试)?$/,
  /^模拟(卷|考试|测试)$/,
  /题库$/,
  /课件$/,
  /自测$/,
];
/** 批次范围标签：topic 是题型词时，它比题型更有区分度（cloud 的单元测试N） */
const BATCH_PATTERN = /^(单元测试\d+|第.+次(线上)?测试|期中测试|期末测试|模拟卷|模拟考试)$/;
/** 标题展示形态：NFKC 统一全半角、折叠空白、修剪首尾标点 */
function normalizeTitle(raw: string): string {
  return (raw ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s·・\-—_/,，、:：;；|]+|[\s·・\-—_/,，、:：;；|]+$/g, '')
    .trim();
}

/** 归组键：去空白/标点并小写，使「Spring AOP」「SpringAOP」「Ｓｐｒｉｎｇ　ＡＯＰ」同组 */
function titleKey(title: string): string {
  return normalizeTitle(title).replace(/[\s\-_·・/、，,：:（）()【】[\]《》"'“”‘’]+/g, '').toLowerCase();
}

function isSourceTag(title: string): boolean {
  return SOURCE_TAGS.has(title.toLowerCase()) || SOURCE_PATTERNS.some((p) => p.test(title));
}

function isTypeWord(title: string): boolean {
  return TYPE_WORDS.has(title);
}

/** 一题的真知识点标签（规范化、去来源/题型标签、按 key 去重，保持原顺序） */
function knowledgeTags(q: Question): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of q.tags ?? []) {
    let tag = normalizeTitle(raw ?? '');
    // 「第03章 SpringAOP」与「Spring AOP」是同一知识点，剥章节前缀后才能同组；
    // 「第三章」这类剥完为空的纯章节标签保留（与 topic 同义，归组结果一致）
    const stripped = tag.replace(/^第\s*\d+\s*[章节]\s*/, '');
    if (stripped.length >= 2) tag = stripped;
    if (!tag || isSourceTag(tag) || isTypeWord(tag)) continue;
    const key = titleKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

interface GroupSeed {
  key: string;
  title: string;
  questions: Question[];
}

/**
 * 为每题选归组键。freq 为当前批次内各真标签出现次数：
 * - 优先更细的真标签（靠后者通常更细，如 JavaEE 的 tags[1] 动态SQL），
 *   但只选在批次内成组（≥2 题）的，避免满屏单题卡；
 * - 细标签是孤题时并入章节 topic 卡；
 * - topic 是题型词时（cloud/dip）退回批次标签（单元测试N）或 topic 本身。
 */
function pickGroupTitle(q: Question, freq: Map<string, number>): string {
  const tags = knowledgeTags(q);
  const topic = normalizeTitle(q.topic ?? '');
  const topicUsable = topic && !isTypeWord(topic);
  for (let i = tags.length - 1; i >= 0; i--) {
    if ((freq.get(titleKey(tags[i])) ?? 0) >= 2) return tags[i];
  }
  if (topicUsable) return topic;
  if (tags.length > 0) return tags[0];
  const batch = (q.tags ?? []).map(normalizeTitle).find((t) => BATCH_PATTERN.test(t));
  if (batch) return batch;
  return topic || '未分类';
}

/** 过粗拆分的次级键：组内成组的更细真标签，其次与标题不同的章节 topic */
function secondaryTitle(q: Question, parentKey: string, freq: Map<string, number>): string {
  const tags = knowledgeTags(q).filter((t) => titleKey(t) !== parentKey);
  for (let i = tags.length - 1; i >= 0; i--) {
    if ((freq.get(titleKey(tags[i])) ?? 0) >= 2) return tags[i];
  }
  const topic = normalizeTitle(q.topic ?? '');
  if (topic && !isTypeWord(topic) && titleKey(topic) !== parentKey) return topic;
  return '';
}

function partition(seed: GroupSeed, subOf: (q: Question) => string): GroupSeed[] {
  const subs = new Map<string, GroupSeed>();
  for (const q of seed.questions) {
    const sub = subOf(q);
    const key = sub ? `${seed.key}::${titleKey(sub)}` : seed.key;
    let group = subs.get(key);
    if (!group) {
      group = { key, title: sub ? `${seed.title} / ${sub}` : seed.title, questions: [] };
      subs.set(key, group);
    }
    group.questions.push(q);
  }
  return [...subs.values()];
}

/**
 * 递归拆分过粗卡：先按次级知识点/topic 拆；拆不动时（如整章 topic 卡）
 * 按题型分块，标题写明「章节 / 题型」不冒充知识点，只为自评粒度与列表长度。
 * 最大子组仍占 >70% 说明拆分无意义，保留大卡（宁大勿错分）。
 */
function splitCoarse(seed: GroupSeed, depth: number, subjectId?: string): GroupSeed[] {
  if (seed.questions.length <= SPLIT_THRESHOLD || depth >= 2) return [seed];
  const freq = new Map<string, number>();
  for (const q of seed.questions) {
    for (const t of knowledgeTags(q)) freq.set(titleKey(t), (freq.get(titleKey(t)) ?? 0) + 1);
  }
  const meaningful = (groups: GroupSeed[]) =>
    groups.length >= 2 &&
    Math.max(...groups.map((g) => g.questions.length)) <= seed.questions.length * 0.7;
  let groups = partition(seed, (q) => secondaryTitle(q, seed.key, freq));
  if (!meaningful(groups)) {
    groups = partition(seed, (q) => QUESTION_TYPE_LABELS[questionFilterType(q, subjectId)]);
  }
  if (!meaningful(groups)) return [seed];
  return groups.flatMap((g) => splitCoarse(g, depth + 1, subjectId));
}

/** 去套话：只剥前缀/尾缀保留实质内容，整条只剩字母答案时返回空 */
function stripBoilerplate(text: string): string {
  let t = text
    .replace(/\*\*/g, '')
    .replace(/^\s*(?:\d+\s*[.、)]|[-*•·]|[（(]\d+[)）])\s*/, '')
    .replace(/^\s*【(?:参考答案|答案|解析)】\s*/, '')
    .replace(/^\s*(?:参考答案|正确答案|标准答案)\s*(?:是|为)?\s*[:：]?\s*[A-Da-d](?:\s*[、,，]\s*[A-Da-d])*\s*[。．.；;，,：:]?\s*/, '')
    .replace(/^\s*(?:参考答案|正确答案|标准答案|答案|解析)\s*[:：]\s*/, '')
    .replace(/^\s*(?:故选|应选|选)\s*[A-Da-d](?:\s*[、,，]\s*[A-Da-d])*\s*(?:[。．.；;，,：:]\s*)?/, '')
    .replace(/^\s*[A-Da-d]\s*(?:正确|错误)\s*[，,：:；;]\s*/, '')
    .replace(/^\s*(?:正确|错误|对|错)\s*[:：。；;]\s*/, '')
    .replace(/[，,；;]?\s*(?:故|因此|所以)\s*(?:选\s*)?[A-Da-d]\s*(?:正确|错误)?\s*[。．.]?\s*$/, '')
    .replace(/\s*[（(][A-Da-d]\s*(?:正确|对)?[)）]\s*[。．.]?\s*$/, '')
    .replace(/^\s*仅?[IVX]+(?:\s*[、和]\s*[IVX]+)*\s*正确\s*[:：]\s*/, '')
    .trim();
  // 「正确答案：D」剥完可能只剩单个字母，无知识点信息
  if (/^[A-Da-d]$/.test(t)) t = '';
  return t;
}

/** 句界截断：优先在 。；， 处断，避免拦腰截断 */
function truncateAtSentence(text: string): string {
  if (text.length <= MAX_POINT_LEN) return text;
  const head = text.slice(0, MAX_POINT_LEN);
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf('，'));
  return `${cut > MAX_POINT_LEN / 2 ? head.slice(0, cut + 1) : head}…`;
}

/** 规范化判重键：只留字母/数字（\W 会误删汉字），忽略空白/标点/全半角差异 */
function dedupeKey(text: string): string {
  return text.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
}

function cleanPoint(raw: string, stemKey: string): string {
  const text = truncateAtSentence(
    stripBoilerplate((raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()),
  );
  if (!text) return '';
  // 过短且无公式/数字信息的多半是残片；「2^10=1024」这类短公式保留
  if (text.length < 6 && !/[0-9=<>]/.test(text)) return '';
  // 与题干重复：要点被题干完整包含说明只是复述问题（阈值保守防误杀术语）
  const key = dedupeKey(text);
  if (key.length >= 12 && stemKey.includes(key)) return '';
  return text;
}

/**
 * 每题的候选要点：brief 优先，其次 points，最后 detail 前两句。
 * detail 兜底主要救 points 覆盖低的科目（毛概 5%、dip 0%）的小卡要点不足；
 * 轮转取点保证大卡仍以各题 brief 为主，detail 只在名额有余时补入。
 */
function pointCandidates(q: Question): string[] {
  const stemKey = dedupeKey(q.stem ?? '');
  // 先去除完整交互图，再分句，避免把图解的 JSON 片段当作知识点。
  const detailSentences = stripWidgetBlocks(q.answerFormats?.detail ?? '').split(/[。；;\n]/).slice(0, 2);
  const out: string[] = [];
  const seen = new Set<string>();
  const raws = [q.answerFormats?.brief ?? '', ...(q.answerFormats?.points ?? []), ...detailSentences];
  for (const raw of raws) {
    const point = cleanPoint(stripWidgetBlocks(raw ?? ''), stemKey);
    if (!point) continue;
    const key = dedupeKey(point);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(point);
  }
  return out;
}

/**
 * 易错线索：克制取词——「不能」在解析里高频泛用不收；
 * 「不要/区别/而非」实测命中多为真提醒或真对比，保留。
 */
const PITFALL_CUE = /注意|易错|误区|陷阱|切勿|不要|区别|区分|并非|而非|混淆|避免|谨记/;

function pitfallCandidates(q: Question): string[] {
  const sources = [
    q.answerFormats?.brief ?? '',
    ...(q.answerFormats?.points ?? []),
    q.answerFormats?.detail ?? '',
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of sources) {
    for (const sentence of stripWidgetBlocks(raw ?? '').split(/[。；;\n]/)) {
      if (!PITFALL_CUE.test(sentence)) continue;
      // 「不要与第6题混淆」脱离原题无意义，不收
      if (/第\s*\d+\s*题/.test(sentence)) continue;
      const text = truncateAtSentence(
        stripBoilerplate(sentence.normalize('NFKC').replace(/\s+/g, ' ').trim()),
      );
      if (text.length < 8) continue;
      const key = dedupeKey(text);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}

/** 按题轮转取条目：先每题一条再补第二轮，避免前两题占满名额；与已取内容规范化去重 */
function roundRobin(perQuestion: string[][], max: number, exclude: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set(exclude);
  for (let round = 0; out.length < max; round++) {
    let progressed = false;
    for (const candidates of perQuestion) {
      if (out.length >= max) break;
      const item = candidates[round];
      if (!item) continue;
      progressed = true;
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    if (!progressed) break;
  }
  return out;
}

/** 组内最常见 topic（规范化后），并列取首次出现 */
function dominantTopic(questions: Question[]): string {
  const counts = new Map<string, number>();
  for (const q of questions) {
    const topic = normalizeTitle(q.topic ?? '');
    if (topic) counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [topic, count] of counts) {
    if (count > bestCount) {
      best = topic;
      bestCount = count;
    }
  }
  return best;
}

export function buildKnowledgeCards(questions: Question[], subjectId?: string): KnowledgeCard[] {
  const freq = new Map<string, number>();
  for (const q of questions) {
    for (const t of knowledgeTags(q)) freq.set(titleKey(t), (freq.get(titleKey(t)) ?? 0) + 1);
  }
  const seeds = new Map<string, GroupSeed>();
  for (const q of questions) {
    const title = pickGroupTitle(q, freq);
    const key = titleKey(title) || '未分类';
    let seed = seeds.get(key);
    if (!seed) {
      seed = { key, title, questions: [] };
      seeds.set(key, seed);
    }
    seed.questions.push(q);
  }
  return [...seeds.values()].flatMap((seed) => splitCoarse(seed, 0, subjectId)).map((seed) => {
    const points = roundRobin(seed.questions.map(pointCandidates), MAX_POINTS, new Set());
    const pitfalls = roundRobin(
      seed.questions.map(pitfallCandidates),
      MAX_PITFALLS,
      new Set(points.map(dedupeKey)),
    );
    return {
      id: seed.key,
      title: seed.title,
      topic: dominantTopic(seed.questions),
      points,
      pitfalls,
      questions: seed.questions,
    };
  });
}

export type KnowledgeSelfGrade = 'remember' | 'fuzzy' | 'forgot';

export interface RecallCard {
  question: Question;
  group: KnowledgeCard;
  /** 卡片与原题共用题目 ID，答题卡跳转须从卡序号映射到题集原序。 */
  sourceIndex: number;
}

/** 在进入题集时排一次序。卡片按知识点相邻排列，单次自评只影响一道题。 */
export function buildRecallDeck(
  questions: Question[],
  isMastered: (qid: string) => boolean,
  savedOrder: readonly string[] = [],
  subjectId?: string,
) {
  const indices = new Map(questions.map((q, i) => [q.id, i]));
  const rank = new Map(savedOrder.map((id, i) => [id, i]));
  const groups = buildKnowledgeCards(questions, subjectId)
    .map((group) => ({
      group,
      rank: rank.get(group.id) ?? Infinity,
      remaining: group.questions.filter((q) => !isMastered(q.id)).length,
    }))
    .sort((a, b) => a.rank - b.rank ||
      b.remaining / b.group.questions.length - a.remaining / a.group.questions.length ||
      b.remaining - a.remaining)
    .map(({ group }) => group);
  const cards: RecallCard[] = groups.flatMap((group) => group.questions.map((question) => ({
    question, group, sourceIndex: indices.get(question.id)!,
  })));
  return { groups, cards, indexById: new Map(cards.map((c, i) => [c.question.id, i])) };
}

/** 单卡优先读作者写的速记。只去掉与标准答案重复的前缀，保留代码、公式与否定词。 */
export function recallNote(q: Question, answer: string): string {
  const formats = q.answerFormats;
  const candidates = [formats?.brief, formats?.points?.join('\n'), formats?.detail];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const text = stripWidgetBlocks(candidate).trim().replace(/^(?:【(?:正确答案|参考答案|答案)】|(?:正确答案|参考答案|答案)\s*[:：])\s*/, '');
    const note = stripLeadingAnswer(text, answer);
    if (!note || note.replace(/[。；;]$/, '') === answer) continue;
    return note;
  }
  return '';
}
