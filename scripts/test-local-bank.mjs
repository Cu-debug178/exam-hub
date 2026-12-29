// Node 24 · node --test scripts/test-local-bank.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !specifier.endsWith('.ts')) {
    return next(specifier + '.ts', context);
  }
  return next(specifier, context);
} });
const { parseLocalBank, readLocalFile, gradeLocal, MAX_BYTES, MAX_QUESTIONS, ImportError } =
  await import('../src/client/lib/local-bank.ts');
const sample = readFileSync(new URL('../public/local-bank-example.json', import.meta.url), 'utf8');
const { questions } = JSON.parse(sample);
const [single, multi, judge, blank, short] = questions;
const bank = (...rows) => ({ title: '练习', questions: rows });

test('蓝 · 示例与 BOM、六种题型、重读与判分', async () => {
  const parsed = await readLocalFile(new File(['\ufeff', sample], '示例.JSON'));
  assert.deepEqual(parseLocalBank(parsed), parsed);
  const [one, many, tf, fill, essay, app] = parsed.questions;
  assert.equal(gradeLocal(one, ['A']), true);
  assert.equal(gradeLocal(one, ['B']), false);
  assert.equal(gradeLocal(many, ['B', 'A']), true);
  assert.equal(gradeLocal(many, ['A']), false);
  assert.equal(gradeLocal(tf, ['T']), true);
  assert.equal(gradeLocal(fill, ['珠穆朗玛峰']), true);
  assert.equal(essay.type, 'short');
  assert.match(app.answerFormats.detail, /千米/);
});

test('蓝 · 旧式判断、多选连写、多空顺序、分点自评', () => {
  const { questions: [tf, many, fill, essay] } = parseLocalBank(bank(
    { ...judge, correctAnswer: 'B', options: [{key:'A', text:'正确'}, {key:'B', text:'错误'}] },
    { ...multi, correctAnswer: 'AB' }, { ...blank, correctAnswer: ['TCP', 'IP'] },
    { ...short, correctAnswer: '', answerFormats: { points: ['要点'] } },
  ));
  assert.equal(gradeLocal(tf, ['F']), true);
  assert.equal(gradeLocal(many, ['A','B']), true);
  assert.equal(gradeLocal(fill, ['ｔｃｐ','ip']), true);
  assert.equal(gradeLocal(fill, ['IP','TCP']), false);
  assert.equal(gradeLocal(fill, ['TCP']), false);
  assert.deepEqual(essay.answerFormats.points, ['要点']);
});

test('蓝 · 数量上限可用', () => {
  const rows = Array.from({length: MAX_QUESTIONS}, (_, i) => ({...judge, stem: String(i)}));
  assert.equal(parseLocalBank(bank(...rows)).questions.length, rows.length);
});

test('红 · 文件大小在读取前检查，字节上限精确', async () => {
  const oversized = { name: '大.json', size: MAX_BYTES + 1, arrayBuffer: () => assert.fail('超限文件不应读取') };
  await assert.rejects(readLocalFile(oversized), /5 MiB/);
  const exact = new File([sample, ' '.repeat(MAX_BYTES - Buffer.byteLength(sample))], '边界.json');
  assert.equal((await readLocalFile(exact)).questions.length, 6);
});

for (const [name, file] of [
  ['非 JSON 扩展名', new File([sample], 'bank.txt')], ['空文件', new File([], 'empty.json')],
  ['JSON 截断', new File(['{'], 'broken.json')], ['无效 UTF-8', new File([Uint8Array.of(255)], 'bad.json')],
]) test('红 · ' + name, async () => assert.rejects(readLocalFile(file), ImportError));

for (const [name, data] of [
  ['根节点为空', null], ['空标题', { ...bank(single), title: ' ' }], ['空题库', bank()],
  ['超出题量', bank(...Array(MAX_QUESTIONS + 1).fill(single))], ['超长题干', bank({...judge, stem:'题'.repeat(100001)})],
  ['题型错误', bank({ ...single, type: 'other' })], ['错位题目', bank(single, null)],
  ['题干为空', bank({...single, stem:'  '})], ['题干非文本', bank({...single, stem:[]})],
  ['题号重复', bank({...judge, id:'a'}, {...single, id:' a'})], ['题目重复', bank(single, single)],
  ['选项项数', bank({...single, options: []})], ['空选项', bank({...single, options: [null, null]})],
  ['选项键归一重复', bank({...single, options: [single.options[0], {key:'ａ',text:'乙'}]})],
  ['归一化后过长的选项键', bank({...single, options: [{key:'ß'.repeat(5),text:'甲'}, single.options[1]], correctAnswer:'ß'.repeat(5)})],
  ['单选答案越界', bank({...single, correctAnswer:'Z'})], ['单选多个答案', bank({...single, correctAnswer:['A','B']})],
  ['判断答案无法识别', bank({...judge, correctAnswer:'未知'})], ['多选答案不足', bank({...multi, correctAnswer:['A']})],
  ['多选重复', bank({...multi, correctAnswer:['A','A','B']})], ['空数组答案', bank({...blank, correctAnswer:[]})],
  ['无效多空', bank({...blank, correctAnswer:['内容','___']})], ['主观题无答案', bank({...short, correctAnswer:''})],
  ['错误的解析', bank({...short, answerFormats:{points:[{}]}})], ['保留键', bank({...single, constructor: {}})],
  ['嵌套保留键', bank({...single, answerFormats: JSON.parse('{"__proto__":{}}')})],
]) test('红 · ' + name, () => assert.throws(() => parseLocalBank(data), ImportError));

test('红 · 只保留本地练习字段，标记作为文本', () => {
  const stem = '<b>代码示例</b>';
  const result = parseLocalBank({ ...bank({...blank, stem, resource: 'ignored'}), widgets: {}, loadMode: 'api' });
  assert.equal(result.questions[0].stem, stem);
  assert.ok(!('widgets' in result || 'loadMode' in result || 'resource' in result.questions[0]));
});


test('红 · 原型保留键在每种有效对象上均拒绝且不修改原型', async () => {
  const before = Object.getOwnPropertyDescriptors(Object.prototype);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const reserved = { [key]: {} };
    for (const data of [
      { ...bank(single), ...reserved },
      bank({ ...single, ...reserved }),
      bank({ ...single, options: [{ ...single.options[0], ...reserved }, single.options[1]] }),
      bank({ ...single, answerFormats: reserved }),
    ]) {
      const file = new File([JSON.stringify(data)], 'reserved.json');
      await assert.rejects(readLocalFile(file), /包含保留字段/);
    }
  }
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
});
