#!/usr/bin/env node
/**
 * 把 JavaWeb 精编知识卡（22 卡）与思维导图文本大纲生成前端数据文件。
 *
 * 源文件（人工维护，勿手改生成物）：
 *   src/client/lib/javaweb/cards.json   —— 22 卡（brief/detail/points/pitfalls/hook/代表题）
 *   src/client/lib/javaweb/outline.md   —— 与 mindmap.mmd 同一棵树的文本大纲
 *   src/client/lib/javaweb/mindmap.mmd  —— mermaid 源，仅留档，不进运行时（零重依赖）
 * 生成物：
 *   src/client/lib/javaweb/javaweb-knowledge.json —— 组件直接 import，随 Guide 懒加载分包
 *
 * 为什么不用 mermaid 渲染：导图是背诵材料，可折叠层级大纲在手机/墨水屏上
 * 可读性与无障碍都更好，且不引入数百 KB 依赖拖慢首屏。
 * 为什么数据放 src 不放 public：JavaWeb 是公开库虽无隐藏库风险，但精编卡
 * 只在 Guide 页用，随懒加载 chunk 走即可，不必占 public 静态目录与首屏。
 *
 * 校验：卡数、字段完整性、代表题 id 与 topic 必须能在公开题库
 * public/banks/javaee-exam.json 里找到，任一不符直接失败退出，
 * 防止题库更新后卡片跳题静默失效。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src/client/lib/javaweb');
const cardsDoc = JSON.parse(readFileSync(join(srcDir, 'cards.json'), 'utf8'));
const outlineMd = readFileSync(join(srcDir, 'outline.md'), 'utf8');
const bank = JSON.parse(readFileSync(join(root, 'public/banks/javaee-exam.json'), 'utf8'));

const questions = bank.questions ?? bank;
const qids = new Set(questions.map((q) => q.id));
const topics = new Set(questions.map((q) => q.topic));

const cards = cardsDoc.cards ?? [];
const errors = [];
if (cards.length !== 22) errors.push(`卡数应为 22，实际 ${cards.length}`);
for (const card of cards) {
  // pitfalls 允许空数组：没有易错点就不凑（与自动知识卡同一口径）。
  for (const field of ['id', 'title', 'topic', 'brief', 'detail', 'points', 'hook']) {
    if (card[field] === undefined || card[field] === '' || (Array.isArray(card[field]) && !card[field].length)) {
      errors.push(`${card.id ?? '?'} 缺字段 ${field}`);
    }
  }
  if (!topics.has(card.topic)) errors.push(`${card.id} topic「${card.topic}」不在题库 topic 中`);
  for (const qid of card.representativeQuestionIds ?? []) {
    if (!qids.has(qid)) errors.push(`${card.id} 代表题 ${qid} 不在题库中`);
  }
}

/** outline.md 的缩进列表 → 树。只取 "- " 行，剥 ** 强调标记。 */
function parseOutline(md) {
  const rootNode = { text: '', children: [] };
  const stack = [{ indent: -1, node: rootNode }];
  for (const line of md.split('\n')) {
    const m = line.match(/^(\s*)- (.*\S)\s*$/);
    if (!m) continue;
    const indent = m[1].length;
    const node = { text: m[2].replace(/\*\*/g, ''), children: [] };
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return rootNode.children;
}

const outline = parseOutline(outlineMd);
const countNodes = (nodes) => nodes.reduce((n, node) => n + 1 + countNodes(node.children), 0);
if (!outline.length) errors.push('outline.md 解析为空');

if (errors.length) {
  console.error('JavaWeb 知识卡数据校验失败：\n' + errors.map((e) => ' - ' + e).join('\n'));
  process.exit(1);
}

const out = {
  subject: cardsDoc.subject ?? 'JavaWeb',
  bankId: 'javaee-exam',
  subjectId: 'javaee',
  generatedFrom: 'src/client/lib/javaweb/cards.json + outline.md（scripts/generate-javaweb-knowledge.mjs）',
  cards,
  outline,
};
writeFileSync(join(srcDir, 'javaweb-knowledge.json'), JSON.stringify(out, null, 2) + '\n');
console.log(
  `ok: ${cards.length} 卡（${cards.filter((c) => c.representativeQuestionIds?.length).length} 卡有代表题），` +
    `大纲 ${countNodes(outline)} 节点，题库 ${questions.length} 题校验通过`
);
