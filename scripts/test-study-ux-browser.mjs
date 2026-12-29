import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { startTestWorker } from './worker-harness.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root = resolve('dist/client');
const base = 'https://study.test';
const subject = '/?subject=javaee';
const bank = subject + '&exam=javaee-exam';
const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.webp': 'image/webp', '.woff2': 'font/woff2' };

async function setup(t) {
  const { worker, close } = await startTestWorker();
  t.after(close);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  async function register(username) {
    const res = await worker.fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: randomUUID() }) });
    assert.equal(res.status, 201);
    return { cookie: res.headers.get('Set-Cookie').split(';')[0], id: (await res.json()).user.id };
  }
  async function open(width, account) {
    const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width, height: 780 } });
    context.setDefaultTimeout(8000);
    await context.addInitScript(() => localStorage.setItem('exam_hub_v2_guide_dismissed', '1'));
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== base) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        const headers = await req.allHeaders();
        if (account) headers.cookie = account.cookie;
        const body = req.postDataBuffer();
        const res = await worker.fetch(req.url(), { method: req.method(), headers, ...(body ? { body } : {}) });
        return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
      }
      const file = resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (file.startsWith(root + sep)) {
        try { return route.fulfill({ body: readFileSync(file), contentType: type[extname(file)] }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return route.fulfill({ status: 404 });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    t.after(() => assert.deepEqual(errors, []));
    return page;
  }
  return { register, open, worker };
}

test('JavaWeb 手机分录题在代码内填写、逐空判分、保留正确空并可订正', async t => {
  const { open } = await setup(t);
  const page = await open(375);
  await page.goto(base + bank + '&mode=practice&type=fenlu');
  const inputs = page.locator('.drill-stem input.fenlu-blank');
  try { await inputs.first().waitFor(); }
  catch (error) { throw new Error((await page.locator('body').innerText()).slice(-2000), { cause: error }); }
  const files = JSON.parse(readFileSync(resolve(root, 'banks/javaee-exam.json'), 'utf8'));
  const marker = await page.locator('.drill-stem').evaluate(el => el.closest('[data-ai-qid]')?.getAttribute('data-ai-qid') || el.querySelector('[data-ai-qid]')?.getAttribute('data-ai-qid'));
  const question = files.questions.find(q => q.id === marker);
  assert.ok(question, '应能识别当前分录题');
  assert.equal(await inputs.count(), question.correctAnswer.length);
  assert.ok(await page.locator('.drill-stem pre').count());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await inputs.first().fill(question.correctAnswer[0]);
  await inputs.first().press('Enter');
  assert.ok(await inputs.nth(1).evaluate(el => el === document.activeElement));
  for (const [index, answer] of question.correctAnswer.entries()) {
    if (index) await inputs.nth(index).fill(index === 1 ? '__invalid__' : answer);
  }
  await page.getByRole('button', { name: '核对分录' }).click();
  await page.locator('.drill-stem .fenlu-blank.is-wrong').waitFor();
  assert.equal(await page.locator('.drill-stem input.fenlu-blank[readonly]').count(), question.correctAnswer.length - 1);
  await inputs.nth(1).fill(question.correctAnswer[1]);
  await page.getByRole('button', { name: '核对分录', exact: true }).click();
  await page.getByText('订正通过，已解锁下一题').first().waitFor();
});

test('知识卡手机堆叠、桌面铺开、卡面切换和键盘切题', async t => {
  const { open } = await setup(t);
  for (const width of [375, 1440]) {
    const page = await open(width);
    await page.goto(base + bank + '&mode=recite&type=judge');
    await page.getByRole('button', { name: '知识卡', exact: true }).click();
    const grid = page.locator('.recall-grid');
    const face = grid.locator('.recall-face').first();
    await face.waitFor();
    assert.equal(await page.locator('.recall-deck.is-stacked').count(), Number(width === 375));
    const columns = await grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.trim().split(' ').length);
    assert.ok(width === 375 ? columns === 1 : columns > 1);
    const front = await face.innerText();
    await face.click();
    await grid.getByRole('group', { name: '答案', exact: true }).first().waitFor();
    assert.notEqual(await face.innerText(), front);
    await grid.getByRole('button', { name: '翻面', exact: true }).first().click();
    assert.equal(await face.innerText(), front);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('.recite-counter b')?.textContent === '2');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('.recite-counter b')?.textContent === '1');
    await grid.getByRole('button', { name: '记住了', exact: true }).first().click();
    if (width === 375) {
      await page.waitForFunction(() => document.querySelector('.recite-counter b')?.textContent === '2');
      await page.keyboard.press('ArrowLeft');
    }
    await grid.locator('.is-remember[aria-pressed=true]').first().waitFor();
  }
});

test('标签键盘创建、触屏复用、跨设备看到同一本书、移除末题后保留标签名', async t => {
  const { open, register, worker } = await setup(t);
  const account = await register('study-browser');
  const desktop = await open(1440, account);
  const url = base + bank + '&mode=practice&type=fenlu';
  const tag = '进考场前';
  const dialog = page => page.getByRole('dialog', { name: '题库标签' });
  const trigger = page => page.getByRole('button', { name: /^题库标签/ }).first();
  const save = page => page.waitForResponse(res => res.url().endsWith('/api/study-labels') && res.request().method() === 'POST' && res.ok());
  await desktop.goto(url);
  await trigger(desktop).waitFor();
  await desktop.keyboard.press('l');
  const search = dialog(desktop).getByRole('textbox');
  await search.waitFor();
  assert.ok(await search.evaluate(el => el === document.activeElement));
  await search.fill(tag);
  const created = save(desktop);
  await search.press('Enter');
  await created;
  const snapshot = await (await worker.fetch(base + '/api/study-labels', {
    headers: { Cookie: account.cookie, 'X-Study-Label-User': String(account.id) },
  })).json();
  assert.equal(snapshot.labels[0].name, tag);
  assert.equal(snapshot.links.length, 1);

  const phone = await open(375, account);
  await phone.goto(base + subject);
  const book = phone.locator('.book-cover').filter({ hasText: tag });
  await book.waitFor();
  await book.click();
  await phone.waitForURL(/tag=/);
  const deepLink = phone.url();
  assert.equal(new URL(deepLink).searchParams.get('tag'), snapshot.labels[0].id);
  await phone.reload();
  await trigger(phone).click();
  const row = dialog(phone).getByRole('button', { name: tag });
  assert.equal(await row.getAttribute('aria-pressed'), 'true');
  const removed = save(phone);
  await row.click();
  await removed;
  await dialog(phone).getByRole('button', { name: '关闭', exact: true }).click();
  await phone.getByText('标签下暂无题目').waitFor();
  await phone.goto(base + subject);
  await phone.locator('.book-cover').first().waitFor();
  assert.equal(await book.count(), 0);

  await phone.goto(url);
  await trigger(phone).click();
  assert.equal(await row.getAttribute('aria-pressed'), 'false');
  assert.equal(await dialog(phone).getByRole('textbox').inputValue(), '');
  const reused = save(phone);
  await row.click();
  await reused;
  await phone.goto(deepLink);
  await trigger(phone).waitFor();
  const other = await open(375, await register('study-browser-other'));
  await other.goto(deepLink);
  await other.getByText('找不到此标签').waitFor();
  assert.equal(await trigger(other).count(), 0);
});
