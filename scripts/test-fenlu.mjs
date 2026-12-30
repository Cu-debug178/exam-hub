import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  fenluBlankNumbers, isFenluAnswerCorrect, isFenluQuestion, parseFenluAnswers, validFenluPayload,
} from '../src/shared/fenlu.ts';

const question = {
  type: 'application',
  stem: '______1______ + ______2______',
  correctAnswer: '（1）herb_sheet\n(2) getName()',
};

test('JavaEE 公开475题分录2道 + 私有AI补充5道自测分录真题，均可内联填空', () => {
  const bank = JSON.parse(readFileSync(new URL('../public/banks/javaee-exam.json', import.meta.url), 'utf8'));
  assert.equal(bank.questions.length, 475);
  assert.equal(bank.questions.filter(q => q.tags?.includes('AI补充')).length, 0, '公开库不得含AI补充5题');
  const priv = JSON.parse(readFileSync(new URL('../src/worker/private-banks/javaee-ai-exam.json', import.meta.url), 'utf8'));
  assert.equal(priv.subjectId, 'javaee-ai');
  const fenlu = [
    ...bank.questions.filter(q => isFenluQuestion(bank.subjectId, q)),
    ...priv.questions.filter(q => isFenluQuestion(priv.subjectId, q)),
  ];
  assert.equal(fenlu.length, 7);
  const ai = priv.questions;
  assert.deepEqual(ai.map(q => q.id).sort(), [
    'javaee-selftest-fenlu-addsignon', 'javaee-selftest-fenlu-book-if',
    'javaee-selftest-fenlu-deletebyids', 'javaee-selftest-fenlu-findbyname',
    'javaee-selftest-fenlu-updatebyid',
  ]);
  const book = fenlu.filter(q => !q.tags?.includes('AI补充'));
  assert.deepEqual(book.map(q => q.id).sort(), ['javaee-mock-41', 'javaee-mock-42']);
  for (const q of fenlu) {
    assert.ok(validFenluPayload(q.tags?.includes('AI补充') ? 'javaee-ai' : bank.subjectId, q), q.id);
    const answers = parseFenluAnswers(q.correctAnswer);
    assert.equal(answers.length, 15, q.id);
    assert.ok(answers.every(a => isFenluAnswerCorrect(a, a)), q.id);
  }
});

test('新分录题只接受 JavaWeb 代码块内按序编号的空位和同长的单行答案数组', () => {
  const stem = ['示例', '\x60\x60\x60java', '______1______ + ______2______', '\x60\x60\x60'].join('\n');
  const q = { type: 'fenlu', stem, correctAnswer: ['new Map()', 'getName()'] };
  assert.equal(validFenluPayload('javaee', q), true);
  assert.equal(validFenluPayload('other', q), false);
  assert.equal(validFenluPayload('javaee', { ...q, stem: question.stem }), false);
  assert.equal(validFenluPayload('javaee', { ...q, stem: stem + '\n______3______' }), false);
  for (const correctAnswer of ['(1) a\n(2) b', ['(1) a', '(2) b'], ['a\nb', 'c'], ['a', ''], ['a', '""']]) {
    assert.equal(validFenluPayload('javaee', { ...q, correctAnswer }), false);
  }
});

test('按题干顺序取空号，仅 JavaEE 应用题可识别', () => {
  assert.deepEqual(fenluBlankNumbers('herb_sheet ______2______ ______1______'), [2, 1]);
  assert.ok(isFenluQuestion('javaee', question));
  for (const subject of ['sqt', 'javaweb', undefined]) assert.equal(isFenluQuestion(subject, question), false);
  assert.equal(isFenluQuestion('javaee', { ...question, type: 'blank' }), false);
});

test('漏空、重复、倒序、单空、空数与答案数不符均回退', () => {
  for (const stem of ['______1______ ______3______', '______1______ ______1______', '______2______ ______1______']) {
    assert.equal(isFenluQuestion('javaee', { ...question, stem }), false);
  }
  assert.equal(isFenluQuestion('javaee', { ...question, stem: '______1______', correctAnswer: '(1) a' }), false);
  for (const correctAnswer of ['(1) a;b;c', '(1)a\n(2)b\n(3)c']) {
    assert.equal(isFenluQuestion('javaee', { ...question, correctAnswer }), false);
  }
});

test('兼容中英文编号、换行和按位置或编号排列的答案数组', () => {
  for (const value of [' （1） a \r\n (2)b\n', ['（1）a', '(2) b'], ['a', ' b ']]) {
    assert.deepEqual(parseFenluAnswers(value), ['a', 'b']);
  }
});

test('拒绝空答案、非连续或混合编号', () => {
  for (const value of ['', [], [''], null, 'a\nb', '(2)b', '(1)a\n(1)b', '(1)a\n(3)c', '(1) \n(2)b', ['(1)a', 'b'], ['a', ' ']]) {
    assert.equal(parseFenluAnswers(value), null);
  }
});

test('代码空保留大小写、下划线和词间空格，空输入判错', () => {
  assert.equal(isFenluAnswerCorrect('herbsheet', 'herb_sheet'), false);
  assert.equal(isFenluAnswerCorrect('getname()', 'getName()'), false);
  assert.equal(isFenluAnswerCorrect('newMap', 'new Map'), false);
  for (const value of ['', '  ', ';', '""']) assert.equal(isFenluAnswerCorrect(value, value), false);
});

test('NFKC、引号、末尾分号、连续空白双向容错，仅剥一层引号', () => {
  for (const value of ['  Ｍａｐ　　ｘ；', '"Map x";', "'Map x;'", 'Map\t  x', '“Map x”']) {
    assert.ok(isFenluAnswerCorrect(value, 'Map x'));
    assert.ok(isFenluAnswerCorrect('Map x', value));
  }
  assert.equal(isFenluAnswerCorrect('"\'x\'"', 'x'), false);
});

test('回归防忘：fenlu 不得被 normalize 成简答，内联判定必须认 fenlu', () => {
  const types = readFileSync(new URL('../src/shared/types.ts', import.meta.url), 'utf8');
  assert.match(types, /STANDARD_QUESTION_TYPES = \[[^\]]*'fenlu'/);
  const quiz = readFileSync(new URL('../src/client/stores/quiz.svelte.ts', import.meta.url), 'utf8');
  assert.match(quiz, /q\.type !== 'application' && q\.type !== 'fenlu'/);
  const worker = readFileSync(new URL('../src/worker/lib/bank-store.ts', import.meta.url), 'utf8');
  assert.match(worker, /'fenlu',/);
  const admin = readFileSync(new URL('../src/client/components/admin/admin-utils.ts', import.meta.url), 'utf8');
  assert.match(admin, /raw === 'fenlu'/);
  const agents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  assert.match(agents, /分录题是独立题型，永不降级简答/);
});

test('官方多答案任一判对：模拟卷分录41/42与填空23，无无官方答案标记', () => {
  const bank = JSON.parse(readFileSync(new URL('../public/banks/javaee-exam.json', import.meta.url), 'utf8'));
  const byId = Object.fromEntries(bank.questions.map(q => [q.id, q]));
  for (const id of ['javaee-mock-23', 'javaee-mock-24', 'javaee-mock-25', 'javaee-mock-41', 'javaee-mock-42']) {
    assert.ok(!JSON.stringify(byId[id]).includes('无官方答案'), id);
    assert.ok(!byId[id].tags.includes('答案存疑'), id);
  }
  // 每空每个官方等价答案都判对，错答案判错
  for (const id of ['javaee-mock-41', 'javaee-mock-42']) {
    for (const expected of byId[id].correctAnswer) {
      for (const alt of expected.split(';')) assert.ok(isFenluAnswerCorrect(alt, expected), `${id} ${alt}`);
      assert.equal(isFenluAnswerCorrect('__wrong__', expected), false);
    }
  }
  assert.ok(isFenluAnswerCorrect('@Data', 'Data;@Data'));
  assert.ok(isFenluAnswerCorrect('MANAGED', 'JDBC;jdbc;MANAGED'));
  assert.ok(isFenluAnswerCorrect('com/haust/mapper/UserMapper.xml', byId['javaee-mock-42'].correctAnswer[6]));
});
