import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { openFirefox } from './browser-fixture.mjs';

const launch = await openFirefox('test-daily-review-ui.mjs');
const dist = resolve('dist/client');
assert.ok(statSync(join(dist, 'index.html')).isFile(), '先运行 npm run build');
const origin = 'https://review.invalid';
const objective = '错题复习验收单选';
const written = '未答验收简答';
const regionName = '每日复习';
const sectionId = 'quiz-choice';
const bank = {
  id: 'daily-fixture', subjectId: 'daily-fixture', title: '每日复习验收题库', version: 1,
  examBlueprint: { title: '每日复习验收蓝图', totalScore: 100, durationMinutes: 20, sections: [
    { id: sectionId, title: '单选题', type: 'single', examTag: sectionId, count: 1, scorePerQuestion: 100, totalScore: 100, keepOrder: true },
  ] },
  questions: [
    { id: 'daily-1', type: 'single', topic: '回归知识点', tags: ['回归知识点'], examTag: sectionId, stem: objective,
      options: [{ key: 'A', text: '复习正确选项' }, { key: 'B', text: '复习错误选项' }], correctAnswer: 'A',
      answerFormats: { points: ['选 A'], brief: '选 A', detail: '选 A' } },
    { id: 'daily-2', type: 'short', topic: '第二知识点', stem: written, correctAnswer: '简答参考',
      answerFormats: { points: ['简答参考'], brief: '简答参考', detail: '简答参考' } },
  ],
};
const file = '/banks/daily-fixture.json';
const catalog = { version: 2, subjects: [{
  id: bank.subjectId, name: '复习便捷性验收', shortName: '复习验收', description: '',
  banks: [{ id: bank.id, title: bank.title, file, questionCount: 2, hasExamBlueprint: true,
    typeCounts: { single: 1, short: 1 }, loadMode: 'static', contentVersion: 'test-1' }],
}] };

const browser = await launch();
try {
  const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce', timezoneId: 'Asia/Shanghai' });
  await context.addInitScript(() => localStorage.setItem('exam_hub_v2_guide_dismissed', '1'));
  let bankRequests = 0;
  let offline = false;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/catalog') return offline ? route.abort() : route.fulfill({ json: catalog });
    if (url.pathname === file) {
      bankRequests++;
      return offline ? route.abort() : route.fulfill({ json: bank });
    }
    if (url.pathname.startsWith('/api/')) return offline ? route.abort() : route.fulfill({ status: 401, json: { error: 'fixture guest' } });
    const path = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (path.startsWith(dist + sep) && statSync(path, { throwIfNoEntry: false })?.isFile()) return route.fulfill({ path });
    return route.fulfill({ status: 404 });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.clock.install({ time: new Date('2028-02-29T23:59:00+08:00') });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const button = (name, within = page) => within.getByRole('button', { name, exact: typeof name === 'string' });
  const visible = locator => locator.waitFor({ state: 'visible' });
  const hidden = locator => locator.waitFor({ state: 'hidden' });
  const review = page.getByRole('region', { name: regionName, exact: true });
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const toggle = settings.getByRole('switch', { name: regionName, exact: true });
  const back = () => button(/^返回/).first().click();
  const question = id => page.locator('[data-ai-qid="' + id + '"]');
  const wrongChoice = button(/复习错误选项/);
  const rightChoice = button(/复习正确选项/);

  async function setReview(expected, next) {
    if (await page.locator('.nav-account-btn').isVisible()) await page.locator('.nav-account-btn').click();
    else await button('设置').first().click();
    await visible(settings);
    await settings.getByRole('tab', { name: '刷题与掌握', exact: true }).click();
    await visible(toggle);
    assert.equal(await toggle.isChecked(), expected);
    if (expected !== next) {
      await toggle.click();
      assert.equal(await toggle.isChecked(), next);
    }
    await settings.getByRole('button', { name: '关闭设置', exact: true }).filter({ visible: true }).click();
    await hidden(settings);
  }

  async function submit(choice) {
    await choice.click();
    const submitButton = button('提交');
    if (await submitButton.isVisible()) await submitButton.click();
    await visible(question('daily-1').locator('button.is-readonly').first());
  }

  await page.goto(origin + '/?subject=' + bank.subjectId);
  await visible(page.getByRole('heading', { name: catalog.subjects[0].name }));
  assert.equal(await review.count(), 0);
  await setReview(false, true);
  await visible(review.getByText('本机暂无到期复测或未掌握错题。'));
  await button(/单选题.*1 题/).first().click();
  await visible(page.getByText(objective, { exact: true }));
  await submit(wrongChoice);
  const sessionKey = 'exam_hub_v2_quiz_session:owner:0';
  const oldSession = await page.evaluate(key => localStorage.getItem(key), sessionKey);
  assert.ok(oldSession);
  assert.deepEqual(JSON.parse(oldSession).drafts['daily-1'].selectedOptions, ['B']);
  await back();
  await visible(review.getByText(/未掌握错题\s*1\s*题/));
  await review.getByText('错题分布（少量样本）', { exact: true }).click();
  await visible(review.getByText(/回归知识点\s*1\s*题/));
  await review.getByText('模拟卷蓝图参考', { exact: true }).click();
  await visible(review.getByText(/不代表真实考试权重或命中概率/));
  await button('开始复习 1 题', review).click();
  await visible(question('daily-1'));
  await visible(page.getByText(/错题复习 · 本组已复习 0\/1/));
  assert.equal(await page.getByText(written, { exact: true }).count(), 0);
  assert.equal(new URL(page.url()).searchParams.get('daily'), '1');
  await setReview(true, false);
  await submit(rightChoice);
  await visible(page.getByText(/本组已复习 1\/1/));
  await button('返回科目').click();
  await hidden(review);
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).drafts, sessionKey), JSON.parse(oldSession).drafts);
  await page.reload();
  await visible(page.getByRole('heading', { name: catalog.subjects[0].name }));
  assert.equal(await review.count(), 0);
  await setReview(false, true);
  await visible(review.getByText(/今日已复习\s*1\s*题/));
  await button('继续上次 →').click();
  await visible(question('daily-1'));
  await visible(question('daily-1').locator('button.is-readonly').first());
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).drafts['daily-1'].selectedOptions, sessionKey), ['B']);
  await back();
  await visible(review.getByText(/今日已复习\s*1\s*题/));

  const beforeOffline = bankRequests;
  offline = true;
  await context.setOffline(true);
  await page.clock.fastForward(2 * 60_000);
  await visible(review.getByText(/待复测\s*1\s*题/));
  await button('开始复习 1 题（含 1 题复测）', review).click();
  await visible(page.getByText(/隔日复测 · 本组已复习 0\/1/));
  await submit(rightChoice);
  await button('返回科目').click();
  await visible(review.getByText(/待复测\s*0\s*题.*今日已复习\s*1\s*题/));
  assert.equal(bankRequests, beforeOffline);
  assert.deepEqual(errors, []);
  console.log('✓ Firefox 每日复习：默认关闭、设置持久化、真实错题、蓝图区分、继续普通刷题及次日离线复测');
} finally {
  await browser.close();
}
