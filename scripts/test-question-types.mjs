import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// 直接用 Node 运行书架和导出，不装载 Runes 编译器。值导入重新指向 Store 时在此失败。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      assert.doesNotMatch(specifier, /\.svelte(?:\.ts)?$/);
      if (!specifier.endsWith('.ts')) return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const {
  FILTER_QUESTION_TYPES, normalizeQuestionType, questionFilterType, isSubjectiveType,
  getExpectedBlanks, normalizeBlankText, sortQuestionsByType,
} = await import('../src/client/lib/question-types.ts');
const { computeBankTypeStats, QUESTION_TYPE_BOOK_ORDER } = await import('../src/client/lib/banks.ts');
const { evaluateMockPool } = await import('../src/client/lib/mock-sources.ts');
const { buildExportIR, resolveDefaultExportOptions } = await import('../src/client/lib/export/ir-builder.ts');

const blank = { id: 'b', type: 'blank', topic: 'T', stem: '协议名', correctAnswer: 'TCP',
  answerFormats: { points: [], brief: '', detail: '' } };
const matching = { ...blank, id: 'm', stem: '【连线匹配】网络层', correctAnswer: ['B', 'A'] };
const bank = { id: 'test', title: '样例', subjectId: 't', version: 1, questions: [matching, blank] };

test('六种原始题型和旧题型回退，只有简答与应用题自评', () => {
  const types = ['single', 'multi', 'judge', 'blank', 'short', 'application'];
  assert.deepEqual(types.map(normalizeQuestionType), types);
  assert.deepEqual(types.filter(isSubjectiveType), ['short', 'application']);
  assert.equal(normalizeQuestionType('legacy-essay'), 'short');
  assert.equal(questionFilterType({ ...matching, type: 'single' }), 'single');
});

test('连线与普通填空在书架分别计数，模拟卷与导出都按原始 blank 处理', () => {
  assert.deepEqual(FILTER_QUESTION_TYPES, ['single', 'multi', 'judge', 'blank', 'matching', 'short', 'application']);
  assert.deepEqual(QUESTION_TYPE_BOOK_ORDER, FILTER_QUESTION_TYPES);
  const counts = computeBankTypeStats(bank, () => undefined);
  assert.deepEqual([counts.blank.total, counts.matching.total], [1, 1]);
  assert.equal(evaluateMockPool(null, [bank]).typeCounts.blank, 2);
  const options = resolveDefaultExportOptions({ view: 'home', bank });
  const ir = buildExportIR({ bank, options, getQuestionState: () => undefined });
  assert.deepEqual(ir.flatItems.map(q => [q.type, q.expectedBlanks]), [['blank', ['B', 'A']], ['blank', ['TCP']]]);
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
