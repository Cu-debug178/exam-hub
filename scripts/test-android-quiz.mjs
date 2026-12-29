// 先 npm run app:build。只读 dist-app，以拦截路由模拟随包协议，无需启动服务器或连接设备。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const bundle = fileURLToPath(new URL('../dist-app/', import.meta.url));
const origin = 'http://tauri.localhost';
const browser = await chromium.launch({
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : !existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
});
const errors = [];
async function createPage(tauri = true) {
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/131.0 Mobile',
    viewport: { width: 393, height: 754 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  });
  page.setDefaultTimeout(6000);
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort('internetdisconnected');
    const path = resolve(bundle, decodeURIComponent(url.pathname.slice(1)) || 'index.html');
    if (!path.startsWith(bundle) || !existsSync(path)) {
      return route.fulfill({ status: 404 });
    }
    return route.fulfill({ path });
  });
  await page.addInitScript(shell => {
    Object.defineProperty(navigator, 'onLine', { value: false });
    localStorage.setItem('exam_hub_v2_guide_dismissed', '1');
    if (shell) {
      window.__TAURI_INTERNALS__ = { invoke: async () => null };
      window.__examhubAndroid = { active: true, ime: false, saver: false };
    }
  }, tauri);
  return page;
}

try {
  const page = await createPage();
  const count = page.locator('.drill-count');
  const qid = () => page.locator('.drill-stage .quiz-question-content').getAttribute('data-ai-qid');
  const volume = dir => page.evaluate(d => window.__examhubVolumeKey(d), dir);
  const host = patch => page.evaluate(p => {
    Object.assign(window.__examhubAndroid, p);
    window.dispatchEvent(new Event('examhub-android'));
  }, patch);
  const open = async search => {
    await page.goto(origin + '/?exam=' + search);
    await count.waitFor();
    await page.locator('html[data-android-quiz]').waitFor();
  };
  const expectIndex = async index => assert.equal(Number((await count.innerText()).split('/')[0]), index);
  async function checkVisible(selector) {
    await page.waitForFunction(s => {
      const rect = document.querySelector(s).getBoundingClientRect();
      const header = document.querySelector('.quiz-topbar');
      const footer = document.querySelector('.drill-bottombar');
      const top = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom : 0;
      const bottom = getComputedStyle(footer).position === 'sticky' ? footer.getBoundingClientRect().top : innerHeight;
      return rect.top >= top && rect.bottom <= bottom && document.documentElement.scrollWidth <= innerWidth + 1;
    }, selector);
  }

  await open('coa-exam&type=short');
  await page.locator('.quiz-search-btn').click();
  await page.locator('dialog[open] input').fill('cpu-datapath.webp');
  await page.locator('.search-hit').first().click();
  const img = page.locator('.drill-stem img').first();
  await img.scrollIntoViewIfNeeded();
  assert.ok(await img.evaluate(async el => {
    await el.decode();
    return el.naturalWidth > 0 && new URL(el.src).origin === location.origin;
  }));
  const original = await qid();
  const essay = page.locator('.essay-input');
  await essay.fill('作答草稿\n寄存器');
  await host({ ime: true });
  for (const [width, height] of [[754,155], [320,360], [600,300], [768,390], [1024,480], [393,754]]) {
    await page.setViewportSize({ width, height });
    await checkVisible('.essay-input');
    assert.equal(await essay.inputValue(), '作答草稿\n寄存器');
    assert.equal(await qid(), original);
  }
  assert.equal(await volume('down'), false);
  await essay.blur();
  assert.equal(await volume('down'), false);
  await host({ ime: false, saver: true });
  assert.equal(await page.locator('html').getAttribute('data-motion'), 'reduce');
  await host({ saver: false, active: false });
  assert.equal(await volume('down'), false);
  assert.equal(await qid(), original);
  await host({ active: true });
  assert.equal(await page.locator('html').getAttribute('data-motion'), null);
  console.log('PASS 离线配图、简答草稿、横竖屏与分屏、输入焦点和省电');

  await open('javaee-exam&type=blank');
  assert.equal(await volume('up'), true);
  await expectIndex(1);
  assert.equal(await volume('down'), true);
  await expectIndex(2);
  const blank = page.locator('.blank-input').first();
  await blank.focus();
  const ime = await page.context().newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
  await ime.send('Input.insertText', { text: '中文' });
  await ime.detach();
  assert.equal(await blank.inputValue(), '中文');
  await expectIndex(2);
  // 补测输入法处于数字候选阶段时丢失 isComposing 标志的 Enter。
  await blank.evaluate(el => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.value = '123456';
    el.dispatchEvent(new InputEvent('input', { isComposing: true, bubbles: true }));
    for (const isComposing of [true, false]) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing, bubbles: true, cancelable: true }));
    }
  });
  assert.equal(await blank.inputValue(), '123456');
  assert.equal(await page.locator('.blank-lock-banner').count(), 0);
  await blank.evaluate(el => {
    el.value = '中文草稿';
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: el.value }));
  });
  await page.setViewportSize({ width: 754, height: 155 });
  await checkVisible('.blank-input');
  assert.equal(await blank.inputValue(), '中文草稿');
  await page.setViewportSize({ width: 393, height: 754 });
  await blank.press('Enter');
  await page.locator('.blank-lock-banner').waitFor();
  await blank.blur();
  for (const key of ['up', 'down']) {
    assert.equal(await volume(key), true);
    await expectIndex(2);
  }
  console.log('PASS 首题、中文组合、回车提交、填空锁定双向保护');

  await open('sqt-401&type=judge');
  // 直接从随包题中匹配本题选项，不假定随机题序、展示键位或题目内容。
  const judge = JSON.parse(readFileSync(resolve(bundle, 'banks/sqt-401.json'), 'utf8'));
  const chosenId = await qid();
  const question = judge.questions.find(q => q.id === chosenId);
  const answer = question.options.find(o => o.key === question.correctAnswer);
  await page.locator('.opt-item').filter({ hasText: answer.text }).click();
  await host({ active: false });
  await page.locator('.opt-correct').waitFor();
  // 跨过默认 400ms 的自动翻题延迟，检验后台取消而非回到前台后再触发。
  await page.waitForTimeout(500);
  await host({ active: true });
  await expectIndex(1);
  assert.equal(await qid(), chosenId);
  console.log('PASS 答对后切后台取消自动翻题');

  await open('sqt-401&type=single');
  const first = await qid();
  await page.locator('.eh-anchor-sheet').click();
  await page.locator('.sheet-num').last().waitFor();
  assert.equal(await volume('down'), true);
  assert.equal(await qid(), first);
  await page.goBack();
  await page.locator('.sheet-num').last().waitFor({ state: 'hidden' });
  await page.locator('.quiz-topbar [aria-label="设置"]').click();
  await page.locator('.settings-nav-item').filter({ hasText: '刷题与掌握' }).click();
  await page.locator('label[for=ehSettingsVolumeKeys]').click();
  await page.goBack();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  assert.equal(await volume('down'), false);
  await expectIndex(1);
  await page.locator('.quiz-topbar [aria-label="设置"]').click();
  await page.locator('.settings-nav-item').filter({ hasText: '刷题与掌握' }).click();
  await page.locator('label[for=ehSettingsVolumeKeys]').click();
  await page.getByRole('button', { name: '上=下一题' }).click();
  await page.goBack();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  await volume('up');
  await expectIndex(2);
  await volume('down');
  await expectIndex(1);
  await page.locator('.eh-anchor-sheet').click();
  await page.locator('.sheet-num').last().click();
  await page.locator('.sheet-num').last().waitFor({ state: 'hidden' });
  const last = await qid();
  assert.notEqual(last, first);
  assert.equal(await volume('up'), true);
  assert.equal(await qid(), last);
  await page.getByRole('tab', { name: '背题' }).click();
  await page.locator('.recite-container').waitFor();
  assert.equal(await volume('down'), false);
  await page.locator('.quiz-back-btn').click();
  await page.locator('html[data-android-quiz]').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => typeof window.__examhubVolumeKey), 'undefined');
  console.log('PASS 答题卡拦截、返回、关闭翻题、设置换向、末题不换组、背题');

  await open('coa-exam&mode=mock');
  await page.locator('.eh-anchor-sheet').click();
  await page.locator('.sheet-num').last().click();
  await page.locator('.sheet-num').last().waitFor({ state: 'hidden' });
  assert.match(await page.locator('.drill-next-btn').innerText(), /交卷/);
  const end = await qid();
  assert.equal(await volume('up'), true);
  assert.equal(await qid(), end);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.locator('.drill-next-btn').click();
  await page.locator('#submit-mock-title').waitFor();
  assert.equal(await volume('down'), true);
  assert.equal(await qid(), end);
  await page.goBack();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  assert.equal(await qid(), end);
  console.log('PASS 模拟卷末题不交卷');

  const web = await createPage(false);
  await web.goto(origin + '/?exam=sqt-401');
  await web.locator('.drill-count').waitFor();
  assert.equal(await web.evaluate(() => !!window.__examhubVolumeKey || document.documentElement.hasAttribute('data-android-quiz')), false);
  assert.deepEqual(errors, []);
  console.log('PASS 同一 Android UA 的普通 Web 不挂载宿主逻辑');
} finally {
  await browser.close();
}
