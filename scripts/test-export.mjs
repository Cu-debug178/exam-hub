import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import JSZip from 'jszip';

/**
 * 端到端导出核心单元测试：
 * 覆盖 Export IR、上下文默认配置、确定性种子打乱与选项答案重映射、成对导出、
 * 文件名模板、Markdown / 纯文本 / Anki TSV / Word (.docx + OMML + 东亚字体) / Anki (.apkg)。
 */

const FIXTURE_BANK = {
  id: 'exp-demo',
  subjectId: 'subj-demo',
  title: '软件测试与计组综合题库',
  version: 2,
  widgets: {
    'cfg-1': {
      kind: 'cfg',
      title: '示例控制流图',
      metrics: [
        { label: 'N', value: '3' },
        { label: 'E', value: '3' },
        { label: 'V(G)', value: '2', accent: true },
      ],
      nodes: [
        { id: '1', label: '入口', row: 0, col: 0 },
        { id: '2', label: 'a > 0', shape: 'diamond', row: 1, col: 0 },
        { id: '3', label: '结束', row: 2, col: 0 },
      ],
      edges: [
        { from: '1', to: '2' },
        { from: '2', to: '3', label: '真', tone: 'true' },
        { from: '2', to: '3', label: '假', tone: 'false' },
      ],
      paths: [{ id: 'p1', label: '路径 1', nodes: ['1', '2', '3'] }],
    },
  },
  questions: [
    {
      id: 'q-single-1',
      type: 'single',
      topic: '第一章 基础概念',
      examTag: '核心单选',
      source: '2025真题',
      tags: ['复杂度', '公式'],
      stem: '已知环路复杂度公式 $V(G) = E - N + 2$，当 $E=10, N=8$ 时，$V(G)$ 等于多少？',
      options: [
        { key: 'A', text: '2' },
        { key: 'B', text: '4' },
        { key: 'C', text: '6' },
        { key: 'D', text: '8' },
      ],
      correctAnswer: 'B',
      answerFormats: {
        points: ['代入 $V(G) = 10 - 8 + 2 = 4$。'],
        brief: '选 B（值为 4）。',
        detail: 'B。按公式 $V(G)=E-N+2=10-8+2=4$ 计算。',
      },
    },
    {
      id: 'q-multi-1',
      type: 'multi',
      topic: '第一章 基础概念',
      examTag: '核心多选',
      stem: '以下属于白盒测试方法的有（多选）：',
      options: [
        { key: 'A', text: '语句覆盖' },
        { key: 'B', text: '判定覆盖' },
        { key: 'C', text: '等价类划分' },
        { key: 'D', text: '基本路径测试' },
      ],
      correctAnswer: ['A', 'B', 'D'],
      answerFormats: {
        points: ['语句覆盖、判定覆盖、基本路径测试均属于白盒测试。'],
        brief: 'A、B、D',
        detail: '等价类划分为黑盒测试。',
      },
    },
    {
      id: 'q-judge-1',
      type: 'judge',
      topic: '第二章 策略',
      examTag: '判断',
      stem: '测试可以证明软件中不存在任何缺陷。',
      options: [
        { key: 'T', text: '正确' },
        { key: 'F', text: '错误' },
      ],
      correctAnswer: 'F',
      answerFormats: {
        points: ['测试只能证明存在缺陷，不能证明没有缺陷。'],
        brief: '错误',
        detail: 'Dijkstra 经典论断：测试只能证明存在缺陷。',
      },
    },
    {
      id: 'q-blank-1',
      type: 'blank',
      topic: '第二章 策略',
      examTag: '填空',
      stem: '在 C 语言中比较大小常用 ____ 与 ____ 运算符。\n```c\nint a__b = (x < y) && (y > 0);\n```',
      correctAnswer: ['a < b', 'c && d'],
      answerFormats: {
        points: ['注意 HTML 特殊字符 < 和 & 不应被双重转义，且代码块内 __ 不应被误替换为挖空。'],
        brief: 'a < b；c && d',
        detail: '基础关系与逻辑运算符。',
      },
    },
    {
      id: 'q-short-1',
      type: 'short',
      topic: '第三章 设计',
      examTag: '简答',
      stem: '简述边界值分析与等价类划分的区别。',
      correctAnswer: '',
      answerFormats: {
        points: [
          '等价类划分从每个区间任选代表值。',
          '边界值分析重点选取区间边界及邻近点。',
        ],
        brief: '等价类选代表，边界值盯边界。',
        detail: '| 方法 | 关注点 |\n| --- | --- |\n| 等价类 | 区间内部代表 |\n| 边界值 | 边界及左右邻点 |',
      },
    },
    {
      id: 'q-app-1',
      type: 'application',
      topic: '第四章 综合应用',
      examTag: '综合计算',
      stem: '画出下列代码的控制流图并计算环路复杂度：\n```java\nif (a > 0) return 1;\nreturn 0;\n```',
      correctAnswer: '',
      answerFormats: {
        points: ['1. 画控制流图', '2. 计算 $V(G)=2$'],
        brief: 'V(G) = 2，2 条独立路径',
        detail: '控制流图如下：\n```eh-widget\n{"use":"cfg-1"}\n```\n$$V(G) = E - N + 2 = 3 - 3 + 2 = 2$$',
      },
    },
  ],
};

const viteServer = await createServer({
  cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-export',
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  logLevel: 'silent',
  plugins: [svelte()],
  ssr: {
    noExternal: ['docx', 'latex-to-docx', 'anki-apkg-export'],
  },
});

try {
  const irMod = await viteServer.ssrLoadModule('/src/client/lib/export/ir-builder.ts');
  const mdMod = await viteServer.ssrLoadModule('/src/client/lib/export/adapters/markdown.ts');
  const txtMod = await viteServer.ssrLoadModule('/src/client/lib/export/adapters/txt.ts');
  const ankiTsvMod = await viteServer.ssrLoadModule('/src/client/lib/export/adapters/anki-tsv.ts');
  const textUtilsMod = await viteServer.ssrLoadModule('/src/client/lib/export/text-utils.ts');
  const docxMod = await viteServer.ssrLoadModule('/src/client/lib/export/adapters/docx.ts');

  const states = new Map([
    [
      'exp-demo:q-single-1',
      { examId: 'exp-demo', qid: 'q-single-1', result: 'other', isMistake: true, isMastered: false, updatedAt: 1 },
    ],
    [
      'exp-demo:q-blank-1',
      { examId: 'exp-demo', qid: 'q-blank-1', result: 'correct', isMistake: false, isMastered: true, updatedAt: 2 },
    ],
  ]);
  const getState = (examId, qid) => states.get(`${examId}:${qid}`);

  const baseOptions = irMod.resolveDefaultExportOptions(
    {
      view: 'quiz',
      catalog: null,
      subject: null,
      bank: FIXTURE_BANK,
      extraBanks: [],
      studyMode: 'practice',
      currentSetIds: ['q-single-1', 'q-blank-1'],
      activeFilterTopics: [],
      activeFilterExamTags: [],
      activeMockPaper: null,
      savedMockPapers: [],
    },
    'points'
  );

  // 1. 确定性打乱 + 答案重映射 + 成对导出一致性验证
  const shuffledOpts = {
    ...baseOptions,
    scope: 'bank',
    shuffleQuestions: true,
    shuffleOptions: true,
    seed: 'EXAM99',
    pairExport: true,
    includeAnalysis: true,
  };
  const { blankIR, answerIR } = irMod.buildPairedExportIRs({
    bank: FIXTURE_BANK,
    subjectName: '软件工程',
    options: shuffledOpts,
    getQuestionState: getState,
    now: new Date('2026-12-13T10:00:00+08:00').getTime(),
  });

  assert.equal(blankIR.flatItems.length, 6);
  assert.equal(answerIR.flatItems.length, 6);
  assert.deepEqual(
    blankIR.flatItems.map((i) => i.id),
    answerIR.flatItems.map((i) => i.id),
    '成对导出空白卷与答案卷题序必须完全一致'
  );

  const singleBlank = blankIR.flatItems.find((i) => i.id === 'q-single-1');
  const singleAns = answerIR.flatItems.find((i) => i.id === 'q-single-1');
  assert.ok(singleBlank && singleAns);
  assert.deepEqual(singleBlank.displayOptions, singleAns.displayOptions, '成对导出选项顺序必须一致');
  const expectedVisualKey = singleAns.displayOptions.find((o) => o.originKey === 'B')?.displayKey;
  assert.equal(singleAns.answerText, expectedVisualKey, '打乱选项后标准答案必须精准重映射');
  assert.equal(singleAns.originalAnswerText, 'B');
  console.log('✓ Test 1 passed: Deterministic seed shuffle, option answer remapping & paired export consistency');

  // 2. 文件名模板 `{题库名}_{范围}_{版本}_{YYYYMMDD}.{ext}`
  const mainIR = irMod.buildExportIR({
    bank: FIXTURE_BANK,
    subjectName: '软件工程',
    options: { ...baseOptions, scope: 'bank', preset: 'answers-end', seed: 'EXAM99' },
    getQuestionState: getState,
    now: new Date('2026-12-13T10:00:00+08:00').getTime(),
  });
  const mdName = textUtilsMod.buildExportFileName(mainIR.meta.fileBaseName, 'md');
  assert.equal(mdName, '软件测试与计组综合题库_整库_答案后置卷_20261213.md');
  const pairBlankName = textUtilsMod.buildExportFileName(mainIR.meta.fileBaseName, 'docx', '空白卷');
  assert.equal(pairBlankName, '软件测试与计组综合题库_整库_答案后置卷-空白卷_20261213.docx');
  console.log('✓ Test 2 passed: File naming template & paired suffix');

  // 3. Markdown & Plain Text 序列化（含公式、表格、eh-widget 降级、答案后置）
  const mdOut = mdMod.serializeMarkdown(mainIR);
  assert.ok(mdOut.includes('# 软件测试与计组综合题库'));
  assert.ok(mdOut.includes('## 参考答案与解析'));
  assert.ok(mdOut.includes('$V(G) = E - N + 2$'));
  assert.ok(mdOut.includes('【控制流图：示例控制流图】'), 'eh-widget 应降级为可读结构文本而非裸 JSON');
  assert.ok(!mdOut.includes('"use":"cfg-1"'));

  const txtOut = txtMod.serializePlainText(mainIR);
  assert.ok(txtOut.includes('参考答案与解析'));
  assert.ok(txtOut.includes('【控制流图：示例控制流图】'));
  console.log('✓ Test 3 passed: Markdown & plain text serialization with math, tables & eh-widget fallback');

  // 4. Anki TSV 5 列规范、MathJax 定界符转换、Cloze 挖空无双重转义且不破坏代码块
  const ankiIR = irMod.buildExportIR({
    bank: FIXTURE_BANK,
    subjectName: '软件工程',
    options: { ...baseOptions, format: 'anki-tsv', scope: 'bank', ankiClozeForBlank: true },
    getQuestionState: getState,
    now: new Date('2026-12-13T10:00:00+08:00').getTime(),
  });
  assert.ok(ankiIR.meta.fileBaseName.includes('_Anki卡片_'), 'Anki 格式文件名版本段应为 Anki卡片');
  const ankiRes = ankiTsvMod.buildAnkiExport(ankiIR);
  assert.equal(ankiRes.rows.length, 6);
  assert.equal(ankiRes.clozeCount, 1);
  assert.equal(ankiRes.basicCount, 5);
  assert.ok(ankiRes.tsv.startsWith('\uFEFF#separator:tab\n#html:true\n#guid column:1\n#notetype column:2\n#tags column:5\n'));

  const singleRow = ankiRes.rows.find((r) => r.guid === 'eh-exp-demo-q-single-1');
  assert.ok(singleRow && singleRow.front.includes('\\(V(G) = E - N + 2\\)'), '行内 LaTeX 必须转为 Anki \\(...\\)');

  const blankRow = ankiRes.rows.find((r) => r.guid === 'eh-exp-demo-q-blank-1');
  assert.ok(blankRow && blankRow.noteType === 'Cloze');
  assert.ok(blankRow.front.includes('{{c1::a &lt; b}}'), 'Cloze 内容应仅单次 HTML 转义，不含 &amp;lt;');
  assert.ok(!blankRow.front.includes('&amp;lt;'), '严禁出现双重 HTML 转义');
  assert.ok(blankRow.front.includes('{{c2::c &amp;&amp; d}}'));
  assert.ok(blankRow.front.includes('int a__b ='), '代码块内的双下划线严禁被误替换为 Cloze');

  const dataLines = ankiRes.tsv.replace(/^\uFEFF/, '').trim().split('\n').slice(5);
  assert.equal(dataLines.length, 6);
  for (const line of dataLines) {
    assert.equal(line.split('\t').length, 5, '每条 Anki TSV 记录必须严格 5 列');
  }
  console.log('✓ Test 4 passed: Anki TSV 5-col format, GUID, MathJax delimiters & safe Cloze conversion');

  // 5. Word (.docx) 导出（验证合法 ZIP + 原生 OMML <m:oMath + eastAsia/ascii/hAnsi 字体声明）
  const docxIR = irMod.buildExportIR({
    bank: FIXTURE_BANK,
    subjectName: '软件工程',
    options: {
      ...baseOptions,
      format: 'docx',
      scope: 'bank',
      preset: 'inline-study',
      answerPlacement: 'inline',
      includeAnalysis: true,
    },
    getQuestionState: getState,
    now: new Date('2026-12-13T10:00:00+08:00').getTime(),
  });
  const docxBlob = await docxMod.buildDocxBlob(docxIR);
  const docxBuf = Buffer.from(await docxBlob.arrayBuffer());
  assert.equal(docxBuf[0], 0x50); // 'P'
  assert.equal(docxBuf[1], 0x4b); // 'K'
  const docxZip = await JSZip.loadAsync(docxBuf);
  const docXml = await docxZip.file('word/document.xml')?.async('string');
  assert.ok(docXml, 'docx 必须包含 word/document.xml');
  assert.ok(docXml.includes('m:oMath'), 'docx 必须包含由 latex-to-docx 生成的原生 OMML 公式');
  assert.ok(docXml.includes('w:eastAsia="宋体"') || docXml.includes('w:eastAsia="黑体"'), '必须显式声明东亚字体');
  assert.ok(docXml.includes('w:ascii="Calibri"'), '必须显式声明 ascii 字体');
  assert.ok(docXml.includes('w:hAnsi="Calibri"'), '必须显式声明 hAnsi 字体');
  console.log(`✓ Test 5 passed: Word (.docx) generated (${docxBuf.byteLength} bytes) with native OMML & CJK fonts`);

  // 6. Anki 原生牌组 (.apkg) 导出（验证与当前 sql.js 版本一致的 WASM 打包 Basic + Cloze + collection.anki2）
  const { default: AnkiExport } = await import('anki-apkg-export');
  const wasmPath = fileURLToPath(import.meta.resolve('sql.js/dist/sql-wasm.wasm'));
  await fs.access(wasmPath);
  const exporter = await AnkiExport.create('软件工程::测试牌组', {
    kind: 'basic',
    locateFile: () => wasmPath,
  });
  try {
    const clozeModelId = exporter.addModel({
      name: '软件工程::测试牌组 — Cloze',
      type: 'cloze',
      fields: ['Text', 'Extra'],
      templates: [
        {
          name: 'Cloze',
          questionFormat: '{{cloze:Text}}',
          answerFormat: '{{cloze:Text}}<hr id="answer">{{Extra}}',
        },
      ],
    });
    for (const row of ankiRes.rows) {
      if (row.noteType === 'Cloze') {
        exporter.addCloze(row.front, row.back, { noteId: row.guid, tags: row.tags.split(/\s+/), modelId: clozeModelId });
      } else {
        exporter.addCard(row.front, row.back, { noteId: row.guid, tags: row.tags.split(/\s+/) });
      }
    }
    const apkgBytes = await exporter.save({ type: 'uint8array' });
    const apkgZip = await JSZip.loadAsync(apkgBytes);
    assert.ok(apkgZip.file('collection.anki2'), '.apkg 必须包含 SQLite collection.anki2');
    assert.ok(apkgZip.file('media'), '.apkg 必须包含 media 清单');
    console.log(`✓ Test 6 passed: Anki (.apkg) generated (${apkgBytes.byteLength} bytes) with Basic + Cloze notes`);
  } finally {
    exporter.close();
  }

  console.log('\nAll 6 export verification suites passed!');
} finally {
  await viteServer.close();
}
