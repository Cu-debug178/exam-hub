// npm run build 和 npm run app:build 后运行。所有请求都在本机拦截，不访问线上 API。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const out = resolve('src-tauri/target/windows-study-qa');
mkdirSync(out, { recursive: true });
process.env.TEMP = process.env.TMP = out;
const browser = await chromium.launch({
  channel: process.env.STUDY_BROWSER ?? (existsSync(chromium.executablePath()) ? undefined : 'msedge'),
});
const origin = 'https://study.invalid';
const widths = [360, 390, 430, 431, 480, 520, 521, 600, 601, 620, 621, 720, 768, 780, 960, 1280];
const failures = [];
const quiz = '/?exam=sqt-401&type=single';
const play = async (url, { shell = true, overrides = {}, review = false, touch = false } = {}) => {
  const root = resolve(shell ? 'dist-app' : 'dist/client');
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 },
    hasTouch: touch, serviceWorkers: 'block', reducedMotion: 'reduce', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0' });
  context.setDefaultTimeout(6000);
  await context.route('**/*', async route => {
    const dest = new URL(route.request().url());
    if (dest.origin !== origin || dest.pathname.startsWith('/api/')) {
      if (review) failures.push('副窗口存在外部请求或 API 请求 ' + dest.pathname);
      return route.abort();
    }
    const file = join(root, dest.pathname === '/' ? 'index.html' : dest.pathname);
    if (!file.startsWith(root + sep) || !existsSync(file)) return route.abort();
    return route.fulfill({ path: file });
  });
  await context.addInitScript(({ shell, overrides, review }) => {
    window.calls = [];
    if (shell) window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
      window.calls.push([cmd, !!args]);
      return cmd === 'plugin:fs|exists' ? false : null;
    } };
    localStorage.setItem('exam_hub_v2_guide_dismissed', '1');
    localStorage.setItem('exam_hub_v2_shortcuts', JSON.stringify(overrides));
    if (review) localStorage.setItem('exam_hub_v2_quiz_session', 'untouched');
  }, { shell, overrides, review });
  const p = await context.newPage();
  p.on('pageerror', e => failures.push(e.message));
  await p.goto(origin + url);
  return p;
};

async function checkLayout(p, name, groups, sizes = widths) {
  for (const width of sizes) {
    await p.setViewportSize({ width, height: width < 768 ? 560 : 800 });
    await p.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok()))));
    const errors = await p.evaluate(groups => {
      const problems = [];
      if (document.documentElement.scrollWidth > innerWidth) problems.push('页面横溢');
      for (const group of groups) {
        const el = document.querySelector(group);
        if (!el) { problems.push('缺少 ' + group); continue; }
        const boxes = [...el.querySelectorAll('button, summary, select')]
          .filter(e => e.checkVisibility() && e.getBoundingClientRect().width && !e.closest('details:not([open]) div'))
          .map(e => e.getBoundingClientRect()).sort((a, b) => a.left - b.left);
        if (!boxes.length || boxes.some((b, i) => b.left < -1 || b.right > innerWidth + 1 ||
            (i && b.left < boxes[i - 1].right - 1) || Math.abs(b.y + b.height / 2 - boxes[0].y - boxes[0].height / 2) > 6)) {
          problems.push([group, boxes.map(b => [b.x, b.y, b.width].map(Math.round))]);
        }
      }
      return problems;
    }, groups);
    if (errors.length) failures.push([name, width, errors]);
    if (width === 360 || width === 1280) await p.screenshot({ path: join(out, name + '-' + width + '.png') });
  }
}

try {
  const home = await play('/');
  await home.locator('.desktop-stats').waitFor();
  await home.locator('.desktop-stats').click();
  assert.equal(await home.locator('#desktop-study-details').isVisible(), true);
  await home.locator('.desktop-stats').click();
  assert.equal(await home.locator('#desktop-study-details').isVisible(), false);
  await checkLayout(home, 'home', ['.topbar-inner']);
  await home.evaluate(() => {
    const account = document.querySelector('.nav-account-btn');
    account.querySelector('.truncate').textContent = '很长的用户显示昵称测试';
    const notice = document.createElement('button');
    notice.textContent = '公告';
    notice.className = 'btn btn-sm eh-ann-bell-btn';
    account.before(notice);
  });
  await checkLayout(home, 'nickname', ['.topbar-inner']);
  await home.setViewportSize({ width: 360, height: 560 });
  await home.locator('.nav-more summary').click();
  await home.locator('.nav-more .review-window').click();
  assert.deepEqual(await home.evaluate(() => window.calls.filter(c => c[0] === 'open_study_window')), [['open_study_window', false]]);
  await home.locator('.page-home .book-cover').first().click();
  await home.locator('.brand-group .btn').waitFor();
  await home.locator('.nav-account-btn .truncate').evaluate(e => e.textContent = '很长的用户显示昵称测试');
  await checkLayout(home, 'subject', ['.topbar-inner']);
  await home.context().close();

  const page = await play(quiz);
  const bar = page.locator('.study-bar');
  const stats = page.locator('#windows-stats');
  const focus = bar.locator('.focus');
  await bar.waitFor();
  await checkLayout(page, 'quiz', ['.quiz-topbar-inner', '.study-bar', '.drill-bottombar']);
  assert.match(await stats.innerText(), /正确\s*0\s*已答\s*0/);
  await page.waitForFunction(() => !document.querySelector('#windows-stats').innerText.includes('00:00'));
  await bar.locator('.pause').click();
  const paused = await stats.innerText();
  await page.waitForTimeout(1150);
  assert.equal(await stats.innerText(), paused);
  await bar.locator('.pause').click();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const blurred = await stats.innerText();
  await page.waitForTimeout(1200);
  assert.equal(await stats.innerText(), blurred);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(old => document.querySelector('#windows-stats').innerText !== old, blurred);
  await bar.locator('.stats').focus();
  await page.keyboard.press('Enter');
  assert.equal(await stats.isVisible(), false);
  await page.keyboard.press('Space');
  assert.equal(await stats.isVisible(), true);
  await focus.focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.quiz-topbar').isVisible(), false);
  assert.equal(await focus.getAttribute('aria-pressed'), 'true');
  await checkLayout(page, 'focus', ['.study-bar', '.drill-bottombar'], [360, 1280]);
  assert.equal(await page.locator('.ai-edge-tab:visible, .ai-explain-trigger:visible').count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.quiz-topbar').isVisible(), true);
  await page.locator('.eh-anchor-filter').click();
  await page.locator('#ehFilterPopover:popover-open').waitFor();
  await page.keyboard.press('F8');
  await page.keyboard.press('Escape');
  await page.locator('#ehFilterPopover:popover-open').waitFor({ state: 'hidden' });
  assert.equal(await focus.getAttribute('aria-pressed'), 'false');
  await page.keyboard.press('F8');
  await page.keyboard.press('/');
  await page.locator('dialog[open]').first().waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog[open]').first().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.activeElement.closest('dialog'));
  assert.equal(await focus.getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => {
    for (const props of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }])
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true, ...props }));
  });
  assert.equal(await focus.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('a');
  await page.waitForFunction(() => /已答\s*1/.test(document.querySelector('#windows-stats').innerText));
  if (!/正确\s*1/.test(await stats.innerText())) await page.keyboard.press('e');
  await page.waitForFunction(() => /正确\s*1/.test(document.querySelector('#windows-stats').innerText));
  await bar.locator('.stats').click();
  await page.reload();
  await bar.waitFor();
  assert.equal(await stats.isVisible(), false);
  await bar.locator('.stats').click();
  await page.getByRole('tab', { name: '背题' }).click();
  assert.doesNotMatch(await stats.innerText(), /正确|已答/);
  await page.keyboard.press('ArrowLeft');
  await page.locator('.drill-count').waitFor();
  assert.match(await page.locator('.drill-count').innerText(), /^1\s*\//);
  await page.context().close();
  console.log('统计、计时、聚焦、弹层、键盘通过');

  const custom = await play(quiz, { overrides: { next: 'F8' } });
  await custom.locator('.study-bar').waitFor();
  assert.equal(await custom.locator('.focus').getAttribute('aria-keyshortcuts'), null);
  const before = await custom.locator('.drill-count').innerText();
  await custom.keyboard.press('F8');
  await custom.waitForFunction(old => document.querySelector('.drill-count').innerText !== old, before);
  assert.equal(await custom.locator('.quiz-topbar').isVisible(), true);
  await custom.context().close();

  const touch = await play(quiz, { touch: true });
  await touch.locator('.study-bar').waitFor();
  await checkLayout(touch, 'touch', ['.quiz-topbar-inner', '.study-bar', '.drill-bottombar'], [360, 430, 601, 768]);
  await touch.locator('.opt-item').first().click();
  await touch.keyboard.press('Enter');
  await touch.waitForFunction(() => /^2\s*\//.test(document.querySelector('.drill-count').innerText));
  await touch.context().close();

  const text = await play('/?exam=sqt-401&type=short');
  const input = text.locator('.essay-input');
  await input.fill('输入中');
  await text.keyboard.press('F8');
  await text.keyboard.press('a');
  assert.equal(await input.inputValue(), '输入中a');
  assert.equal(await text.locator('.focus').getAttribute('aria-pressed'), 'false');
  await text.locator('.focus').click();
  await input.focus();
  await text.keyboard.press('Escape');
  assert.equal(await text.locator('.focus').getAttribute('aria-pressed'), 'true');
  await text.locator('.focus').click();
  await text.context().close();

  const mock = await play('/?exam=sqt-401&mode=mock');
  await mock.locator('.mock-header-strip').waitFor();
  await checkLayout(mock, 'mock', ['.quiz-topbar-inner', '.study-bar', '.drill-bottombar'], [360, 601, 780, 1280]);
  await mock.keyboard.press('a');
  const mockStats = await mock.locator('#windows-stats').innerText();
  assert.match(mockStats, /已答\s*1/);
  assert.doesNotMatch(mockStats, /正确|得分|错误/);
  await mock.context().close();
  console.log('输入框优先、失焦暂停、模式切换、模考防剧透通过');

  const review = await play('/windows-review.html', { review: true });
  await review.locator('.meta').waitFor();
  await checkLayout(review, 'review', ['.topbar-inner', '.drill-bottombar']);
  await review.keyboard.press('r');
  await review.locator('section[aria-label="参考答案"]').waitFor();
  await review.keyboard.press('ArrowRight');
  assert.equal(await review.locator('section').count(), 0);
  assert.match(await review.locator('.meta b').innerText(), /^2 /);
  await review.locator('input').fill('nonexistent-xyz');
  await review.getByText('没有匹配的题目').waitFor();
  await review.locator('select').selectOption({ index: 1 });
  await review.locator('.meta').waitFor();
  const bundled = JSON.parse(readFileSync('dist-app/banks/catalog.json', 'utf8'));
  assert.equal(await review.locator('select option').count(), bundled.subjects.flatMap(s => s.banks).length);
  for (const value of await review.locator('select option').evaluateAll(opts => opts.map(o => o.value))) {
    await review.locator('select').selectOption(value);
    await review.locator('.meta').waitFor();
    await review.getByRole('button', { name: '查看答案' }).click();
    await review.locator('section[aria-label="参考答案"]').waitFor();
  }
  await review.locator('.topbar .btn').click();
  await review.locator('html[data-theme="dark"]').waitFor();
  await review.locator('.topbar .btn').click();
  await review.locator('html[data-eink="on"]').waitFor();
  await checkLayout(review, 'review-eink', ['.topbar-inner', '.drill-bottombar'], [360]);
  await review.emulateMedia({ forcedColors: 'active' });
  await checkLayout(review, 'review-contrast', ['.topbar-inner', '.drill-bottombar'], [360]);
  assert.deepEqual(await review.evaluate(() => window.calls), []);
  assert.equal(await review.evaluate(() => localStorage.getItem('exam_hub_v2_quiz_session')), 'untouched');
  assert.deepEqual(await review.evaluate(() => indexedDB.databases()), []);
  await review.context().close();

  const web = await play(quiz, { shell: false });
  await web.locator('.drill-count').waitFor();
  await web.keyboard.press('F8');
  assert.equal(await web.locator('.study-bar, .review-window, .desktop-stats').count(), 0);
  assert.equal(await web.locator('.quiz-topbar').isVisible(), true);
  await web.context().close();
  console.log('自定义键冲突、只读隔离、普通 Web 通过');
} finally {
  await browser.close();
  if (failures.length) console.error(JSON.stringify(failures));
}
assert.deepEqual(failures, []);
console.log('Windows 宿主布局通过', widths);
