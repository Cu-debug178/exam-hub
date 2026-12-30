import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

const ROOT = process.cwd();
const APP_CSS = readFileSync(resolve(ROOT, 'src/client/app.css'), 'utf8');
const QUIZ_SVELTE = readFileSync(resolve(ROOT, 'src/client/pages/Quiz.svelte'), 'utf8');
const LOCAL_SHELF_SVELTE = readFileSync(
  resolve(ROOT, 'src/client/components/LocalShelf.svelte'),
  'utf8'
);
const MOCK_REVIEW_SVELTE = readFileSync(
  resolve(ROOT, 'src/client/components/MockReviewView.svelte'),
  'utf8'
);

function extractCssBlock(css, selectorPattern) {
  const match = css.match(selectorPattern);
  return match ? match[0] : '';
}

function makeTestBank() {
  return {
    id: 'opt-color-test-bank',
    title: '选项配色回归测试题库',
    subjectId: 'test',
    subjectName: '测试科目',
    questions: [
      {
        id: 'q-single',
        type: 'single',
        topic: '单选章节',
        examTag: '单选考点',
        stem: '以下哪项是正确答案？',
        options: [
          { key: 'A', text: '干扰项甲' },
          { key: 'B', text: '标准正确项乙' },
          { key: 'C', text: '干扰项丙' },
          { key: 'D', text: '干扰项丁' },
        ],
        correctAnswer: 'B',
        answerFormats: { points: [], brief: '选 B', detail: '乙是唯一正确项。' },
      },
      {
        id: 'q-multi',
        type: 'multi',
        topic: '多选章节',
        examTag: '多选考点',
        stem: '以下哪些选项正确？',
        options: [
          { key: 'A', text: '多选正确甲' },
          { key: 'B', text: '多选正确乙' },
          { key: 'C', text: '多选错误丙' },
          { key: 'D', text: '多选错误丁' },
        ],
        correctAnswer: ['A', 'B'],
        answerFormats: { points: [], brief: '选 AB', detail: '甲和乙正确。' },
      },
      {
        id: 'q-judge',
        type: 'judge',
        topic: '判断章节',
        examTag: '判断考点',
        stem: '这是一道答案为错误的判断题。',
        options: [
          { key: 'T', text: '正确' },
          { key: 'F', text: '错误' },
        ],
        correctAnswer: 'F',
        answerFormats: { points: [], brief: '错误', detail: '该表述有误。' },
      },
    ],
    examBlueprint: {
      title: '测试模拟卷',
      totalScore: 30,
      durationMinutes: 30,
      sections: [
        { id: 'sec-single', title: '一、单选题', type: 'single', examTag: '单选考点', count: 1, scorePerQuestion: 10 },
        { id: 'sec-multi', title: '二、多选题', type: 'multi', examTag: '多选考点', count: 1, scorePerQuestion: 10 },
        { id: 'sec-judge', title: '三、判断题', type: 'judge', examTag: '判断考点', count: 1, scorePerQuestion: 10 },
      ],
    },
  };
}

function parseRenderedOptionButtons(html) {
  const results = [];
  const pattern = /<(button|div)\b([^>]*\bclass="[^"]*\bopt-item\b[^"]*"[^>]*)>([\s\S]*?)<\/\1>/g;
  for (const match of html.matchAll(pattern)) {
    const attrs = match[2];
    const inner = match[3];
    const classMatch = attrs.match(/\bclass="([^"]*)"/);
    const classes = (classMatch?.[1] ?? '').split(/\s+/).filter(Boolean);
    const keyMatch = inner.match(/<span class="opt-key">([\s\S]*?)<\/span>/);
    const textMatch = inner.match(/<span class="opt-text">([\s\S]*?)<\/span>/);
    const statusMatch = inner.match(/<span class="opt-status-mark">([\s\S]*?)<\/span>/);
    const stripTags = (s) => s.replace(/<[^>]+>/g, '').replace(/<!--[\s\S]*?-->/g, '').trim();
    results.push({
      tag: match[1],
      classes,
      key: keyMatch ? stripTags(keyMatch[1]) : '',
      text: textMatch ? stripTags(textMatch[1]) : '',
      status: statusMatch ? stripTags(statusMatch[1]) : null,
    });
  }
  return results;
}

let server;
let renderSvelte;
let QuizComponent;
let LocalShelfComponent;
let MockReviewViewComponent;
let quizMod;
let syncMod;

before(async () => {
  server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-option-colors',
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false, watch: null },
    appType: 'custom',
    plugins: [svelte()],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['node', 'module', 'import', 'default'] } },
  });
  renderSvelte = (await server.ssrLoadModule('svelte/server')).render;
  quizMod = await server.ssrLoadModule('/src/client/stores/quiz.svelte.ts');
  syncMod = await server.ssrLoadModule('/src/client/stores/sync.svelte.ts');
  QuizComponent = (await server.ssrLoadModule('/src/client/pages/Quiz.svelte')).default;
  LocalShelfComponent = (await server.ssrLoadModule('/src/client/components/LocalShelf.svelte')).default;
  MockReviewViewComponent = (await server.ssrLoadModule('/src/client/components/MockReviewView.svelte')).default;
});

after(async () => {
  await server?.close();
});

describe('CSS option feedback rules & hover-override protection', () => {
  test('button.opt-item:hover excludes graded, selected, readonly, and disabled states', () => {
    assert.equal(
      /button\.opt-item:hover:not\(:disabled\)\s*\{/.test(APP_CSS),
      false,
      'bare button.opt-item:hover:not(:disabled) overrides .opt-wrong/.opt-correct/.opt-missed/.selected'
    );

    const hoverMatch = APP_CSS.match(/button\.opt-item:hover:not\(([^)]+)\)\s*\{/);
    assert.ok(hoverMatch, 'expected gated button.opt-item:hover:not(...) rule');
    const excluded = hoverMatch[1];
    for (const token of [':disabled', '.is-readonly', '.opt-correct', '.opt-wrong', '.opt-missed', '.selected']) {
      assert.ok(
        excluded.includes(token),
        `button.opt-item:hover must exclude ${token}, got :not(${excluded})`
      );
    }
  });

  test('button.opt-item:active excludes readonly options and blank-letter-btn hover (if present) excludes graded states', () => {
    const activeMatch = APP_CSS.match(/button\.opt-item:active:not\(([^)]+)\)\s*\{/);
    assert.ok(activeMatch, 'expected gated button.opt-item:active:not(...) rule');
    assert.ok(activeMatch[1].includes(':disabled'));
    assert.ok(activeMatch[1].includes('.is-readonly'));

    const blankHoverMatches = [...APP_CSS.matchAll(/\.blank-letter-btn:hover[^{]*\{/g)];
    for (const m of blankHoverMatches) {
      assert.ok(m[0].includes(':disabled'), 'blank-letter-btn hover must exclude :disabled');
      assert.ok(m[0].includes('.is-correct'), 'blank-letter-btn hover must exclude .is-correct');
      assert.ok(m[0].includes('.is-wrong'), 'blank-letter-btn hover must exclude .is-wrong');
    }
  });

  test('.opt-correct (green), .opt-wrong (red), and .opt-missed (amber dashed) use distinct semantic tokens', () => {
    const correctBlock = extractCssBlock(APP_CSS, /\.opt-item\.opt-correct\s*\{[^}]*\}/);
    const wrongBlock = extractCssBlock(APP_CSS, /\.opt-item\.opt-wrong\s*\{[^}]*\}/);
    const missedBlock = extractCssBlock(APP_CSS, /\.opt-item\.opt-missed\s*\{[^}]*\}/);

    assert.ok(correctBlock.includes('var(--green)') && correctBlock.includes('var(--green-soft)'));
    assert.ok(wrongBlock.includes('var(--red)') && wrongBlock.includes('var(--red-soft)'));
    assert.ok(
      missedBlock.includes('var(--amber)') &&
        missedBlock.includes('var(--amber-soft)') &&
        missedBlock.includes('dashed'),
      `.opt-item.opt-missed must use distinct amber dashed styling, got:\n${missedBlock}`
    );
    assert.equal(
      missedBlock.includes('var(--green)'),
      false,
      '.opt-item.opt-missed must not reuse green tokens'
    );

    const missedKeyBlock = extractCssBlock(APP_CSS, /\.opt-item\.opt-missed\s+\.opt-key\s*\{[^}]*\}/);
    assert.ok(
      missedKeyBlock.includes('var(--amber)'),
      `.opt-item.opt-missed .opt-key must use var(--amber), got:\n${missedKeyBlock}`
    );
  });

  test('.opt-status-mark is styled for correct, wrong, missed, dark theme, e-ink, and forced-colors', () => {
    assert.ok(/\.opt-status-mark\s*\{/.test(APP_CSS), 'missing base .opt-status-mark rule');
    assert.ok(
      /\.opt-item\.opt-correct\s+\.opt-status-mark\s*\{[^}]*var\(--green\)/.test(APP_CSS),
      'missing green .opt-correct .opt-status-mark rule'
    );
    assert.ok(
      /\.opt-item\.opt-wrong\s+\.opt-status-mark\s*\{[^}]*var\(--red\)/.test(APP_CSS),
      'missing red .opt-wrong .opt-status-mark rule'
    );
    assert.ok(
      /\.opt-item\.opt-missed\s+\.opt-status-mark\s*\{[^}]*var\(--amber\)/.test(APP_CSS),
      'missing amber .opt-missed .opt-status-mark rule'
    );
    assert.ok(
      /\[data-theme="dark"\][\s\S]*?\.opt-item\.opt-correct\s+\.opt-key/.test(APP_CSS),
      'missing dark theme .opt-key high-contrast rule'
    );
    assert.ok(
      /html\[data-eink="on"\]\s+\.opt-item\.opt-missed\s*\{[^}]*dashed/.test(APP_CSS),
      'e-ink mode must distinguish .opt-missed with dashed border'
    );
    assert.ok(
      /html\[data-eink="on"\]\s+\.opt-item[^{]*\.opt-status-mark/.test(APP_CSS) ||
        /html\[data-eink="on"\]\s+\.opt-status-mark/.test(APP_CSS),
      'missing e-ink .opt-status-mark rules'
    );
    assert.ok(
      /@media \(forced-colors: active\)\s*\{[\s\S]*?\.opt-item\.opt-correct[\s\S]*?\.opt-status-mark/.test(APP_CSS),
      'missing forced-colors option feedback rules'
    );
  });
});

describe('Source contracts for Quiz.svelte, LocalShelf.svelte, and MockReviewView.svelte', () => {
  test('Quiz.svelte returns opt-dim for unselected incorrect options and renders .opt-status-mark', () => {
    assert.ok(QUIZ_SVELTE.includes('opt-item opt-dim'), 'Quiz.svelte must apply opt-dim to unrelated options');
    assert.ok(QUIZ_SVELTE.includes('opt-status-mark'), 'Quiz.svelte must render .opt-status-mark');
    assert.ok(QUIZ_SVELTE.includes('✓ 正确'));
    assert.ok(QUIZ_SVELTE.includes('× 错选'));
    assert.ok(QUIZ_SVELTE.includes('漏选'));
  });

  test('LocalShelf.svelte applies opt-correct/opt-wrong/opt-missed/opt-dim and status marks when revealed', () => {
    assert.ok(LOCAL_SHELF_SVELTE.includes('correctOptionKeys'), 'LocalShelf must use correctOptionKeys');
    assert.ok(LOCAL_SHELF_SVELTE.includes('opt-correct'), 'LocalShelf must apply opt-correct');
    assert.ok(LOCAL_SHELF_SVELTE.includes('opt-wrong'), 'LocalShelf must apply opt-wrong');
    assert.ok(LOCAL_SHELF_SVELTE.includes('opt-missed'), 'LocalShelf must apply opt-missed');
    assert.ok(LOCAL_SHELF_SVELTE.includes('opt-dim'), 'LocalShelf must apply opt-dim');
    assert.ok(LOCAL_SHELF_SVELTE.includes('opt-status-mark'), 'LocalShelf must render .opt-status-mark');
    assert.ok(LOCAL_SHELF_SVELTE.includes('✓ 正确'));
    assert.ok(LOCAL_SHELF_SVELTE.includes('× 错选'));
    assert.ok(LOCAL_SHELF_SVELTE.includes('漏选'));
    // Guard against breaking LocalShelf XSS test invariant (no <b> or <em> tags inside .local-practice)
    assert.equal(/<(b|em)\b/.test(LOCAL_SHELF_SVELTE), false, 'LocalShelf must not render <b> or <em>');
  });

  test('MockReviewView.svelte renders .opt-status-mark labels on graded options', () => {
    assert.ok(MOCK_REVIEW_SVELTE.includes('opt-status-mark'), 'MockReviewView must render .opt-status-mark');
    assert.ok(MOCK_REVIEW_SVELTE.includes('✓ 正确'));
    assert.ok(MOCK_REVIEW_SVELTE.includes('× 错选'));
    assert.ok(MOCK_REVIEW_SVELTE.includes('漏选'));
  });
});

describe('SSR rendering verification across Quiz, LocalShelf, and MockReviewView', () => {
  const baseQuizProps = {
    loading: false,
    loadError: null,
    onBackHome: () => {},
    onRetryLoad: () => {},
    onOpenSettings: () => {},
  };

  function resetQuizBank(options = {}) {
    const bank = makeTestBank();
    quizMod.quizStore.loadBank(bank, {
      mode: options.mode ?? 'practice',
      ordered: true,
      batchSize: 0,
      startQid: options.startQid ?? 'q-single',
    });
    return bank;
  }

  test('Quiz.svelte single-choice wrong answer marks red wrong, green correct, and dimmed others', () => {
    syncMod.syncStore.updateSettings({
      filter: { ...syncMod.syncStore.settings.filter, shuffleOptions: false },
    });
    resetQuizBank({ mode: 'practice', startQid: 'q-single' });
    quizMod.quizStore.selectOption('A');

    const { body } = renderSvelte(QuizComponent, { props: baseQuizProps });
    const opts = parseRenderedOptionButtons(body);
    assert.equal(opts.length, 4);

    const optA = opts.find((o) => o.text === '干扰项甲');
    const optB = opts.find((o) => o.text === '标准正确项乙');
    const optC = opts.find((o) => o.text === '干扰项丙');
    const optD = opts.find((o) => o.text === '干扰项丁');

    assert.ok(optA?.classes.includes('opt-wrong') && optA.classes.includes('is-readonly'));
    assert.equal(optA?.status, '× 错选');

    assert.ok(optB?.classes.includes('opt-correct') && optB.classes.includes('is-readonly'));
    assert.equal(optB?.status, '✓ 正确');

    assert.ok(optC?.classes.includes('opt-dim'));
    assert.equal(optC?.status, null);

    assert.ok(optD?.classes.includes('opt-dim'));
    assert.equal(optD?.status, null);
  });

  test('Quiz.svelte shuffled single-choice still maps wrong/correct colors accurately by originKey', () => {
    syncMod.syncStore.updateSettings({
      filter: { ...syncMod.syncStore.settings.filter, shuffleOptions: true },
    });
    resetQuizBank({ mode: 'practice', startQid: 'q-single' });
    const displayed = quizMod.quizStore.getDisplayOptions(quizMod.quizStore.currentQuestion);
    const wrongDisp = displayed.find((o) => o.originKey === 'D');
    assert.ok(wrongDisp);
    quizMod.quizStore.selectOption(wrongDisp.originKey);

    const { body } = renderSvelte(QuizComponent, { props: baseQuizProps });
    const opts = parseRenderedOptionButtons(body);
    assert.equal(opts.length, 4);

    const picked = opts.find((o) => o.text === '干扰项丁');
    const answer = opts.find((o) => o.text === '标准正确项乙');
    const others = opts.filter((o) => o.text === '干扰项甲' || o.text === '干扰项丙');

    assert.ok(picked?.classes.includes('opt-wrong'));
    assert.equal(picked?.status, '× 错选');
    assert.ok(answer?.classes.includes('opt-correct'));
    assert.equal(answer?.status, '✓ 正确');
    for (const o of others) {
      assert.ok(o.classes.includes('opt-dim'));
      assert.equal(o.status, null);
    }
  });

  test('Quiz.svelte multi-choice shows green correct, amber missed, red wrong, and dimmed others', () => {
    syncMod.syncStore.updateSettings({
      filter: { ...syncMod.syncStore.settings.filter, shuffleOptions: false },
    });
    resetQuizBank({ mode: 'practice', startQid: 'q-multi' });
    quizMod.quizStore.selectOption('A');
    quizMod.quizStore.selectOption('C');
    quizMod.quizStore.submitMultiAnswer();

    const { body } = renderSvelte(QuizComponent, { props: baseQuizProps });
    const opts = parseRenderedOptionButtons(body);
    assert.equal(opts.length, 4);

    const optA = opts.find((o) => o.text === '多选正确甲');
    const optB = opts.find((o) => o.text === '多选正确乙');
    const optC = opts.find((o) => o.text === '多选错误丙');
    const optD = opts.find((o) => o.text === '多选错误丁');

    assert.ok(optA?.classes.includes('opt-correct'));
    assert.equal(optA?.status, '✓ 正确');

    assert.ok(optB?.classes.includes('opt-missed'));
    assert.equal(optB?.status, '漏选');

    assert.ok(optC?.classes.includes('opt-wrong'));
    assert.equal(optC?.status, '× 错选');

    assert.ok(optD?.classes.includes('opt-dim'));
    assert.equal(optD?.status, null);
  });

  test('Quiz.svelte multi-choice answer peek before selecting marks correct answers green (not missed)', () => {
    syncMod.syncStore.updateSettings({
      filter: { ...syncMod.syncStore.settings.filter, shuffleOptions: false },
    });
    resetQuizBank({ mode: 'practice', startQid: 'q-multi' });
    quizMod.quizStore.showAnswer();

    const { body } = renderSvelte(QuizComponent, { props: baseQuizProps });
    const opts = parseRenderedOptionButtons(body);

    const optA = opts.find((o) => o.text === '多选正确甲');
    const optB = opts.find((o) => o.text === '多选正确乙');
    const optC = opts.find((o) => o.text === '多选错误丙');

    assert.ok(optA?.classes.includes('opt-correct'));
    assert.equal(optA?.status, '✓ 正确');
    assert.ok(optB?.classes.includes('opt-correct'));
    assert.equal(optB?.status, '✓ 正确');
    assert.ok(optC?.classes.includes('opt-dim'));
    assert.equal(optC?.status, null);
  });

  test('Quiz.svelte judge wrong answer marks wrong pick red and right answer green', () => {
    resetQuizBank({ mode: 'practice', startQid: 'q-judge' });
    quizMod.quizStore.selectOption('T');

    const { body } = renderSvelte(QuizComponent, { props: baseQuizProps });
    const opts = parseRenderedOptionButtons(body);
    assert.equal(opts.length, 2);

    const optT = opts.find((o) => o.key === 'T');
    const optF = opts.find((o) => o.key === 'F');

    assert.ok(optT?.classes.includes('opt-wrong'));
    assert.equal(optT?.status, '× 错选');
    assert.ok(optF?.classes.includes('opt-correct'));
    assert.equal(optF?.status, '✓ 正确');
  });

  test('Quiz.svelte mock mode before submit keeps spoiler-free selected state with no feedback colors/marks', () => {
    resetQuizBank({ mode: 'mock' });
    quizMod.quizStore.selectOption('A');

    const { body } = renderSvelte(QuizComponent, { props: baseQuizProps });
    const opts = parseRenderedOptionButtons(body);
    assert.ok(opts.length >= 2);
    assert.equal(opts.some((o) => o.classes.includes('selected')), true);
    assert.equal(
      opts.some((o) =>
        o.classes.some((c) => c === 'opt-correct' || c === 'opt-wrong' || c === 'opt-missed' || c === 'opt-dim')
      ),
      false,
      'mock mode must stay spoiler-free before submit'
    );
    assert.equal(opts.some((o) => o.status !== null), false);
  });

  test('MockReviewView.svelte renders correct/wrong/missed/dim classes and matching status marks', () => {
    syncMod.syncStore.updateSettings({
      filter: { ...syncMod.syncStore.settings.filter, shuffleOptions: false },
    });
    resetQuizBank({ mode: 'mock' });

    // Answer single wrong (A), multi partial+wrong (A, C), judge wrong (T)
    for (let i = 0; i < quizMod.quizStore.mockPaper.length; i++) {
      quizMod.quizStore.goToIndex(i);
      const q = quizMod.quizStore.currentQuestion;
      if (q?.id === 'q-single') {
        quizMod.quizStore.selectOption('A');
      } else if (q?.id === 'q-multi') {
        quizMod.quizStore.selectOption('A');
        quizMod.quizStore.selectOption('C');
      } else if (q?.id === 'q-judge') {
        quizMod.quizStore.selectOption('T');
      }
    }
    quizMod.quizStore.submitMockExam();

    const { body } = renderSvelte(MockReviewViewComponent, {
      props: { onRedraw: () => {} },
    });
    const opts = parseRenderedOptionButtons(body);
    assert.equal(opts.length, 10); // 4 single + 4 multi + 2 judge

    assert.equal(opts.find((o) => o.text === '干扰项甲')?.status, '× 错选');
    assert.ok(opts.find((o) => o.text === '干扰项甲')?.classes.includes('opt-wrong'));
    assert.equal(opts.find((o) => o.text === '标准正确项乙')?.status, '✓ 正确');
    assert.ok(opts.find((o) => o.text === '标准正确项乙')?.classes.includes('opt-correct'));
    assert.ok(opts.find((o) => o.text === '干扰项丙')?.classes.includes('opt-dim'));

    assert.equal(opts.find((o) => o.text === '多选正确甲')?.status, '✓ 正确');
    assert.ok(opts.find((o) => o.text === '多选正确甲')?.classes.includes('opt-correct'));
    assert.equal(opts.find((o) => o.text === '多选正确乙')?.status, '漏选');
    assert.ok(opts.find((o) => o.text === '多选正确乙')?.classes.includes('opt-missed'));
    assert.equal(opts.find((o) => o.text === '多选错误丙')?.status, '× 错选');
    assert.ok(opts.find((o) => o.text === '多选错误丙')?.classes.includes('opt-wrong'));
    assert.ok(opts.find((o) => o.text === '多选错误丁')?.classes.includes('opt-dim'));

    const judgeT = opts.find((o) => o.key === 'T');
    const judgeF = opts.find((o) => o.key === 'F');
    assert.ok(judgeT?.classes.includes('opt-wrong') && judgeT.status === '× 错选');
    assert.ok(judgeF?.classes.includes('opt-correct') && judgeF.status === '✓ 正确');
  });

  test('LocalShelf.svelte compiles and SSR renders cleanly', () => {
    const { body } = renderSvelte(LocalShelfComponent, { props: {} });
    assert.ok(body.includes('本地题库'));
  });
});
