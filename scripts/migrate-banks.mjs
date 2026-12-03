#!/usr/bin/env node
/**
 * 旧题库转换脚本模板：将 data/*.js (挂载在 window.EXAM_BANKS) 转换为 v2 标准 JSON
 * 核心处理：
 * 1. 第一层级统一归一为标准题型 (single/multi/judge/blank/short)，把分散的任务分类简答题合并为 short
 * 2. 原 section / 任务分类名称保留到 topic 字段作为次级筛选
 * 3. 自动将整段纯文本答案按序号/分号/换行拆分为 answerFormats.points 分点数组
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const INPUT_DIR = process.argv[2] || './old-data';
const OUTPUT_DIR = process.argv[3] || './public/banks';

function inferQuestionType(rawQ, sectionTitle = '') {
  const hint = `${rawQ.type || ''} ${sectionTitle}`.toLowerCase();
  if (/单选|single/.test(hint)) return 'single';
  if (/多选|multi/.test(hint)) return 'multi';
  if (/判断|judge|true|false/.test(hint)) return 'judge';
  if (/填空|blank|fill/.test(hint)) return 'blank';
  // 其余各类任务题/论述题/问答/分析题统一合并为简答题
  return 'short';
}

function splitToPoints(text) {
  if (!text || typeof text !== 'string') return [];
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  // 先按换行或常见编号 (1. / 1、 / ① / (1) / ；) 拆分
  const parts = cleaned
    .split(/\n+|(?=(?:^|[。；;]\s*)(?:\d+[.、）)]|[（(]\d+[）)]|[①②③④⑤⑥⑦⑧⑨⑩]))/)
    .map((s) => s.replace(/^[；;。]\s*/, '').trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [cleaned];
}

function normalizeAnswerFormats(rawQ) {
  const rawAns = Array.isArray(rawQ.answer)
    ? rawQ.answer.join('；')
    : String(rawQ.answer ?? rawQ.referenceAnswer ?? '').trim();
  const rawAnalysis = String(rawQ.analysis ?? rawQ.explanation ?? '').trim();
  const points = splitToPoints(rawAns || rawAnalysis);
  const brief = points[0]?.slice(0, 60) || rawAns.slice(0, 60);
  const detail = rawAnalysis ? `${rawAns}\n\n${rawAnalysis}`.trim() : rawAns;
  return { points, brief, detail };
}

function convertBank(examId, rawBank) {
  const questions = [];
  const sections = Array.isArray(rawBank.sections) ? rawBank.sections : [{ title: '默认', questions: rawBank.questions || [] }];

  for (const sec of sections) {
    const topic = sec.title || sec.name || '未分类';
    const list = sec.questions || sec.items || [];
    for (let i = 0; i < list.length; i++) {
      const q = list[i];
      questions.push({
        id: String(q.id ?? `${examId}-${questions.length + 1}`),
        type: inferQuestionType(q, topic),
        topic,
        stem: String(q.stem ?? q.question ?? q.title ?? '').trim(),
        options: Array.isArray(q.options) ? q.options : undefined,
        correctAnswer: q.answer ?? q.correctAnswer ?? '',
        answerFormats: normalizeAnswerFormats(q),
      });
    }
  }

  return {
    id: examId,
    subjectId: rawBank.subjectId || examId.split('-')[0],
    title: rawBank.title || rawBank.name || examId,
    version: 2,
    questions,
  };
}

function main() {
  if (!fs.existsSync(INPUT_DIR)) {
    console.error(`输入目录不存在: ${INPUT_DIR}`);
    process.exit(1);
  }
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const files = fs.readdirSync(INPUT_DIR).filter((f) => f.endsWith('.js') && f !== 'catalog.js');
  for (const file of files) {
    const code = fs.readFileSync(path.join(INPUT_DIR, file), 'utf8');
    const sandbox = { window: { EXAM_BANKS: {} } };
    vm.runInNewContext(code, sandbox);

    for (const [examId, rawBank] of Object.entries(sandbox.window.EXAM_BANKS)) {
      const normalized = convertBank(examId, rawBank);
      const outPath = path.join(OUTPUT_DIR, `${examId}.json`);
      fs.writeFileSync(outPath, JSON.stringify(normalized, null, 2), 'utf8');
      console.log(`已转换: ${file} -> ${outPath} (${normalized.questions.length} 题)`);
    }
  }
}

main();
