import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// 直接用 Node 运行书架和导出，不装载 Runes 编译器。值导入重新指向 Store 时在此失败。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      assert.doesNotMatch(specifier, /\.svelte(?:\.ts)?$/);
      if (specifier.endsWith('.json')) return next(specifier, context);
      if (!specifier.endsWith('.ts')) return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const {
  FILTER_QUESTION_TYPES, normalizeQuestionType, questionFilterType, isSubjectiveType,
  getExpectedBlanks, isBlankAnswerCorrect, normalizeBlankText, sortQuestionsByType,
} = await import('../src/client/lib/question-types.ts');
const { capCountToBank, computeBankTypeStats, computeSubjectStats, QUESTION_TYPE_BOOK_ORDER } =
  await import('../src/client/lib/banks.ts');
const { evaluateMockPool } = await import('../src/client/lib/mock-sources.ts');
const { buildExportIR, resolveDefaultExportOptions } = await import('../src/client/lib/export/ir-builder.ts');

const blank = { id: 'b', type: 'blank', topic: 'T', stem: '协议名', correctAnswer: 'TCP',
  answerFormats: { points: [], brief: '', detail: '' } };
const matching = { ...blank, id: 'm', stem: '【连线匹配】网络层', correctAnswer: ['B', 'A'] };
const bank = { id: 'test', title: '样例', subjectId: 't', version: 1, questions: [matching, blank] };

test('标准题型和旧题型回退，只有简答与应用题自评', () => {
  const types = ['single', 'multi', 'judge', 'blank', 'fenlu', 'short', 'application'];
  assert.deepEqual(types.map(normalizeQuestionType), types);
  assert.deepEqual(types.filter(isSubjectiveType), ['short', 'application']);
  assert.equal(normalizeQuestionType('legacy-essay'), 'short');
  assert.equal(questionFilterType({ ...matching, type: 'single' }), 'single');
});

test('连线与普通填空在书架分别计数，模拟卷与导出都按原始 blank 处理', () => {
  assert.deepEqual(FILTER_QUESTION_TYPES, ['single', 'multi', 'judge', 'blank', 'matching', 'fenlu', 'ai-supplement', 'short', 'application']);
  assert.deepEqual(QUESTION_TYPE_BOOK_ORDER, FILTER_QUESTION_TYPES);
  const counts = computeBankTypeStats(bank, () => undefined);
  assert.deepEqual([counts.blank.total, counts.matching.total], [1, 1]);
  assert.equal(evaluateMockPool(null, [bank]).typeCounts.blank, 2);
  const options = resolveDefaultExportOptions({ view: 'home', bank });
  const ir = buildExportIR({ bank, options, getQuestionState: () => undefined });
  assert.deepEqual(ir.flatItems.map(q => [q.type, q.expectedBlanks]), [['blank', ['B', 'A']], ['blank', ['TCP']]]);
});

test('JavaEE 分录在书架独立计数与筛选导出，其他科目的应用题保持原分类', () => {
  const fenlu = { ...blank, id: 'f', type: 'application',
    stem: '______1______ + ______2______', correctAnswer: '(1) getName()\n(2) herb_sheet' };
  const ordinary = { ...fenlu, id: 'a', stem: '说明依赖注入的作用。' };
  assert.equal(questionFilterType(fenlu, 'javaee'), 'fenlu');
  assert.equal(questionFilterType(fenlu, 'cloud'), 'application');
  const source = { ...bank, subjectId: 'javaee', questions: [fenlu, ordinary] };
  const counts = computeBankTypeStats(source, () => undefined);
  assert.deepEqual([counts.fenlu.total, counts.application.total, counts.blank.total], [1, 1, 0]);
  const options = { ...resolveDefaultExportOptions({ view: 'home', bank: source }), selectedTypes: ['fenlu'] };
  const ir = buildExportIR({ bank: source, options, getQuestionState: () => undefined });
  assert.deepEqual(ir.flatItems.map(q => [q.id, q.type]), [['f', 'application']]);
});

test('排序保留同类相对顺序，指定题库顺序时恢复章节次序，原数组不变', () => {
  const input = Object.freeze([{ id: 'a', type: 'application' }, matching, blank, { id: 'j', type: 'judge' }]);
  const ids = order => sortQuestionsByType(input, order).map(q => q.id);
  assert.deepEqual(ids(), ['j', 'm', 'b', 'a']);
  assert.deepEqual(ids(new Map([['b', 0]])), ['j', 'b', 'm', 'a']);
});

test('填空保留空位、大小写和全半角兼容，保留有意义的标点', () => {
  assert.deepEqual(getExpectedBlanks(blank), ['TCP']);
  assert.deepEqual(getExpectedBlanks({ correctAnswer: null }), ['']);
  assert.deepEqual(getExpectedBlanks({ correctAnswer: [0, ''] }), ['0', '']);
  assert.equal(normalizeBlankText(' ＴＣＰ，１,0_24-Ａ '), 'tcp1024-a');
});

test('填空「或」等价答案任填一段算对，含「或」字的词不拆', () => {
  const expected = '转换器(Converter)或格式化(Formatter)';
  for (const ok of ['转换器', '格式化', 'Converter', 'formatter', '转换器(Converter)',
    '格式化（Formatter）', '转换器Converter', '转换器或格式化', expected]) {
    assert.equal(isBlankAnswerCorrect(ok, expected), true, ok);
  }
  for (const bad of ['', '转换', '格式', '转换器或', '数据绑定']) {
    assert.equal(isBlankAnswerCorrect(bad, expected), false, bad);
  }
  // 单段括号别名（javaee-209）与空括号方法名可省；拉丁参数括号不放宽。
  assert.equal(isBlankAnswerCorrect('转换器', '转换器(Converter)'), true);
  assert.equal(isBlankAnswerCorrect('handleRequest', 'handleRequest()'), true);
  assert.equal(isBlankAnswerCorrect('f', 'f(x)'), false);
  assert.equal(isBlankAnswerCorrect('O', 'O(n)'), false);
  // 答案本身含「或」字：整串才算对，拆段不算。
  assert.equal(isBlankAnswerCorrect('与或门', '与或门'), true);
  assert.equal(isBlankAnswerCorrect('与', '与或门'), false);
  assert.equal(isBlankAnswerCorrect('逻辑', '逻辑或运算'), false);
  assert.equal(isBlankAnswerCorrect('逻辑或运算', '逻辑或运算'), true);
});

test('孤儿状态计数按现存题数封顶', () => {
  assert.equal(capCountToBank(700, 633), 633);
  assert.equal(capCountToBank(12, 633), 12);
  assert.equal(capCountToBank(-1, 633), 0);
  const subject = { banks: [{ id: 'javaee-exam', questionCount: 633 }] };
  const stats = computeSubjectStats(subject, () => ({
    answered: 700, correct: 650, mistakes: 80, mastered: 640,
  }));
  assert.deepEqual(
    [stats.total, stats.answered, stats.correct, stats.mistakes, stats.mastered],
    [633, 633, 633, 80, 633]
  );
});
