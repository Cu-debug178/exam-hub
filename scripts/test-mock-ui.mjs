import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { openFirefox } from './browser-fixture.mjs';

const launch = await openFirefox('test-mock-ui.mjs');
const dist = resolve('dist/client');
assert.ok(statSync(join(dist, 'index.html')).isFile(), '先运行 npm run build');
const origin = 'https://mock.invalid';
const answerMarker = '回归参考答案';
const draft = '自评回归草稿';
const section = (id, title, type, count, score) => ({
  id, title, type, examTag: id, count, scorePerQuestion: score, totalScore: score * count, keepOrder: true,
});
const sections = [section('choices', '单选题', 'single', 2, 20), section('written', '简答题', 'short', 2, 30)];
const bank = {
  id: 'mock-fixture', subjectId: 'mock-fixture', title: '模拟卷验收题库', version: 1,
  examBlueprint: { title: '模拟卷验收蓝图', totalScore: 100, durationMinutes: 20, sections },
  questions: sections.flatMap(sec => [1, 2].map(num => ({
    id: sec.id + num, examTag: sec.id, type: sec.type, topic: '验收', stem: sec.title + '验收 ' + num,
    ...(sec.type === 'single' ? { options: [{ key: 'A', text: '正确选项' }, { key: 'B', text: '其他选项' }] } : {}),
    correctAnswer: sec.type === 'single' ? 'A' : answerMarker,
    answerFormats: { points: [answerMarker], brief: answerMarker, detail: answerMarker },
  }))),
};
const catalog = { version: 2, subjects: [{
  id: bank.subjectId, name: '模拟卷交互验收', shortName: '模考验收', description: '',
  banks: [{
    id: bank.id, title: bank.title, file: '/banks/mock-fixture.json', questionCount: bank.questions.length,
    hasExamBlueprint: true, typeCounts: { single: 2, short: 2 }, loadMode: 'static', contentVersion: 'test-1',
  }],
}] };

const browser = await launch();
try {
  // 用本次生产 Web 构建和自造题库。拦截跨源请求，避免读取生产题库或触碰账号。
  const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce' });
  await context.addInitScript(() => localStorage.setItem('exam_hub_v2_guide_dismissed', '1'));
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/catalog') return route.fulfill({ json: catalog });
    if (url.pathname === '/banks/mock-fixture.json') return route.fulfill({ json: bank });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 401, json: { error: 'fixture guest' } });
    const path = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (path.startsWith(dist + sep) && statSync(path, { throwIfNoEntry: false })?.isFile()) return route.fulfill({ path });
    return route.fulfill({ status: 404 });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const button = (name, within = page) => within.getByRole('button', { name, exact: typeof name === 'string' });
  const visible = locator => locator.waitFor({ state: 'visible' });
  const noAnswers = async () => {
    assert.equal(await page.getByText(answerMarker, { exact: false }).count(), 0);
    assert.equal(await page.locator('.mock-self-grade-bar').count(), 0);
  };
  const question = id => page.locator('[data-ai-qid="' + id + '"]');
  const score = page.locator('.mock-score-total');
  const hasScore = (label, points) => visible(score.getByText(label, { exact: true }))
    .then(() => visible(score.getByText(String(points), { exact: true })));

  await page.goto(origin + '/?subject=' + bank.subjectId);
  await button(/生成模拟卷/).click();
  await button('生成并开始').click();
  await visible(question('choices1'));
  await noAnswers();
  await button(/正确选项/).click();
  await visible(page.getByText(/已答 1\/4/));
  await noAnswers();
  await button('下一题 →').click();
  await visible(question('choices2'));
  await button('下一题 →').click();
  await visible(question('written1'));
  await page.getByRole('textbox', { name: '作答要点草稿' }).fill(draft);
  await visible(page.getByText(/已答 2\/4/));
  const submit = () => page.locator('.mock-header-strip').getByRole('button', { name: '交卷估分' }).click();
  const dialog = page.getByRole('dialog', { name: '还有 2 题未答' });
  await submit();
  await visible(dialog.getByText(/已答 2 \/ 4 题/));
  await button('继续作答', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('textbox', { name: '作答要点草稿' }).inputValue(), draft);
  await submit();
  await button('去第一道未答题', dialog).click();
  await visible(question('choices2'));
  await noAnswers();
  await submit();
  await button('仍然交卷', dialog).click();
  await hasScore('暂计', 20);
  await visible(page.getByText('答对 · 20 分', { exact: true }));
  await visible(page.getByText('未答 · 0 分', { exact: true }));
  const written = page.locator('#mock-q-written1');
  const empty = page.locator('#mock-q-written2');
  await visible(written.getByText('待自评', { exact: true }));
  await visible(empty.getByText('未填写 · 待自评', { exact: true }));
  await visible(written.getByText(draft, { exact: true }));
  await visible(written.getByText(answerMarker, { exact: true }).first());
  await button('一半 (15)', written).click();
  await hasScore('暂计', 35);
  await button('0 分', empty).click();
  await hasScore('总分', 35);
  await button('满分 (30)', written).click();
  await hasScore('总分', 50);
  await visible(score.getByText('/ 100 分', { exact: true }));

  await button(/^返回/).first().click();
  await button(/已交卷 50 分/).click();
  await hasScore('总分', 50);
  await page.reload();
  await hasScore('总分', 50);
  await visible(written.getByText(draft, { exact: true }));
  assert.equal(await button('满分 (30)', written).getAttribute('aria-pressed'), 'true');
  assert.equal(await button('0 分', empty).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(errors, []);
  console.log('✓ Firefox 模拟卷：交卷前隐藏答案、未答跳转、客观判分、主观自评、书架重开及刷新恢复');
} finally {
  await browser.close();
}
