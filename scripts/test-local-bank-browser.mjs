// npm run build 后运行。可用 PLAYWRIGHT_CORE 指向本机安装的 playwright-core/index.mjs。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root = resolve('dist/client');
const sample = JSON.parse(readFileSync(root + '/local-bank-example.json', 'utf8'));

async function setup(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 375, height: 740 } });
  context.setDefaultTimeout(6000);
  const page = await context.newPage();
  const errors = [], sent = [];
  page.on('pageerror', e => errors.push(e.message));
  await context.addInitScript(() => localStorage.setItem('exam_hub_v2_guide_dismissed', '1'));
  // 只提供本地静态构建，所有网络请求均拦截，不需要账号或生产 API。
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    sent.push(decodeURIComponent(req.url()) + (req.postData() || ''));
    if (url.pathname === '/api/catalog') return route.fulfill({ json: { version: 1, subjects: [] } });
    const file = resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (url.hostname === 'local.test' && file.startsWith(root + sep) && !url.pathname.startsWith('/api/')) {
      try { return route.fulfill({ body: readFileSync(file), contentType: file.endsWith('.js') ? 'text/javascript' :
        file.endsWith('.css') ? 'text/css' : file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/json' }); }
      catch { /* 不在静态目录 */ }
    }
    return route.fulfill({status: 404, json: {}});
  });
  await page.goto('https://local.test/');
  const shelf = page.getByRole('region', {name:'本地题库'});
  const modal = page.getByRole('dialog', {name: /.+/});
  const upload = async data => {
    const pending = page.waitForEvent('filechooser');
    await shelf.getByText('导入 JSON').click();
    await (await pending).setFiles({name:'bank.json', mimeType:'application/json',
      buffer: Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data))});
  };
  const click = name => modal.getByRole('button',{name, exact:true}).click();
  const open = () => shelf.locator('.book-cover').first().click();
  const remove = async () => {
    page.once('dialog', d => d.accept());
    await shelf.getByText('移除',{exact:true}).click();
    await shelf.locator('.book-cover').waitFor({state:'detached'});
  };
  t.after(() => assert.deepEqual(errors, []));
  return {context, page, shelf, modal, upload, click, open, remove, sent};
}

test('蓝 · 真实文件、浏览器重载、六题型、恢复、统计、重做、删除', async t => {
  const {page, shelf, modal, upload, click, open, remove} = await setup(t);
  await upload(sample);
  await shelf.getByText(/已导入/).waitFor();
  await page.reload();
  await open();
  await modal.getByText('里昂').click();
  await click('提交答案');
  await modal.getByText('回答错误').waitFor();
  await click('返回书架');
  await shelf.getByText(/已做 1/).waitFor();
  await page.reload();
  await open();
  await modal.getByText('北京',{exact:true}).click();
  await modal.getByText('东京',{exact:true}).click();
  for (let i = 1; i < 6; i++) {
    if (i === 2) await modal.getByText('正确',{exact:true}).click();
    if (i === 3) await modal.getByRole('textbox').fill('珠穆朗玛峰');
    if (i >= 4) {
      await click('查看参考答案');
      await modal.getByText(/参考答案：/).waitFor();
      await click('答对了');
    } else await click('提交答案');
    await modal.getByText('回答正确').waitFor();
    await click(i === 5 ? '查看结果' : '下一题');
  }
  await modal.getByText(/答对 5 \/ 6/).waitFor();
  await click('重新练习');
  await modal.getByText('巴黎').waitFor();
  await click('返回书架');
  await remove();
  await page.reload();
  await shelf.locator('button:enabled').first().waitFor();
  assert.equal(await shelf.locator('.book-cover').count(), 0);
});

test('红 · 整库拒绝、超限、重复回滚与旧数据保留', async t => {
  const {page, shelf, upload, open, modal} = await setup(t);
  await upload({...sample, id:'local-1'});
  await shelf.getByText(/已导入/).waitFor();
  const before = await page.evaluate(() => Object.getOwnPropertyNames(Object.prototype));
  for (const [file, reason] of [
    [Buffer.from('{'), /无法解析/], [Buffer.alloc(5 * 1024 * 1024 + 1), /5 MiB/],
    [{...sample, questions:[sample.questions[0], {}]}, /第 2 题/],
    [{...sample, questions:Array(3001).fill(sample.questions[0])}, /3000 道题/],
    [{...sample, ['__proto__']: {}}, /包含保留字段/],
    [{...sample, questions:[{...sample.questions[0], answerFormats:{prototype:{}}}]}, /包含保留字段/],
    [{...sample, title:'同内容'}, /重复/],
    [{...sample, title:'另一个', id:'local-1', questions:sample.questions.slice(1)}, /重复/],
    [{...sample, questions:sample.questions.slice(1)}, /重复/],
  ]) {
    await upload(file);
    await shelf.getByRole('alert').filter({hasText:reason}).waitFor();
    assert.equal(await shelf.locator('.book-cover').count(), 1);
  }
  assert.deepEqual(await page.evaluate(() => Object.getOwnPropertyNames(Object.prototype)), before);
  await page.reload();
  await open();
  await modal.getByText('巴黎').waitFor();
  assert.equal(await shelf.locator('.book-cover').count(), 1);
});

test('红 · XSS 防护回归，书名、题干、选项、解析均为文本，无外发', async t => {
  const {page, shelf, modal, upload, open, sent, click} = await setup(t);
  const marker = 'LOCAL_TEXT_912';
  const stem = '<script type="text/plain">' + marker + '</script>';
  const title = '<b>' + marker + '</b>';
  const option = '<img alt="' + marker + '">';
  const detail = '<em>' + marker + '</em>';
  await upload({title, questions:[{ ...sample.questions[0], stem, options:[{key:'A',text:option},{key:'B',text:'乙'}], answerFormats:{detail} }]});
  await shelf.getByText(title,{exact:true}).waitFor();
  await page.reload();
  await open();
  await modal.getByText(stem,{exact:true}).waitFor();
  await modal.getByText(option,{exact:true}).click();
  await click('提交答案');
  await modal.getByText(detail,{exact:true}).waitFor();
  assert.equal(await page.locator('.local-shelf b, .local-practice :is(b, img, script, em)').count(), 0);
  assert.equal(sent.some(r => r.includes(marker)), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('红 · 写事务中止后没有残留书目，可以重新导入', async t => {
  const {page, shelf, upload} = await setup(t);
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      const req = original.apply(this, args);
      if (this.transaction.db.name === 'exam-hub-local-library' && this.name === 'questions') {
        IDBObjectStore.prototype.add = original;
        this.transaction.abort();
      }
      return req;
    };
  });
  await upload(sample);
  await shelf.getByRole('alert').waitFor();
  assert.equal(await shelf.locator('.book-cover').count(), 0);
  await upload(sample);
  await shelf.getByText(/已导入/).waitFor();
  assert.equal(await shelf.locator('.book-cover').count(), 1);
});

test('红 · 已移除的题库不能被旧练习恢复', async t => {
  const {page, shelf, upload, open, modal, click} = await setup(t);
  await upload(sample);
  await open();
  await modal.getByText('巴黎').click();
  await page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('exam-hub-local-library');
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['shelf','questions'], 'readwrite');
      tx.objectStore('shelf').clear();
      tx.objectStore('questions').clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }));
  await click('提交答案');
  await modal.getByRole('alert').filter({hasText:/其他页面/}).waitFor();
  await click('返回书架');
  await shelf.locator('.book-cover').waitFor({state:'detached'});
});

test('红 · 两标签页只保存一次，同一题号的旧轮次不能写入', async t => {
  const {context, page, shelf, upload, open, modal, click} = await setup(t);
  await upload({...sample, questions: sample.questions.slice(0, 1)});
  await shelf.getByText(/已导入/).waitFor();
  const second = await context.newPage();
  await second.goto(page.url());
  const otherShelf = second.getByRole('region', {name:'本地题库'});
  const otherModal = second.getByRole('dialog', {name: /.+/});
  await Promise.all([open(), otherShelf.locator('.book-cover').click()]);
  await modal.getByText('巴黎').click();
  await otherModal.getByText('里昂').click();
  const submitOther = () => otherModal.getByRole('button', {name:'提交答案', exact:true}).click();
  const stale = otherModal.getByRole('alert').filter({hasText:/其他页面/});
  await click('提交答案');
  await modal.getByText('回答正确').waitFor();
  await submitOther();
  await stale.waitFor();
  await click('查看结果');
  await modal.getByText(/答对 1 \/ 1/).waitFor();
  await click('重新练习');
  await modal.getByText('巴黎').waitFor();
  await submitOther();
  await stale.waitFor();
  await otherModal.getByRole('button', {name:'返回书架', exact:true}).click();
  await otherShelf.getByText(/已做 0/).waitFor();
  await otherShelf.locator('.book-cover').click();
  await otherModal.getByText('巴黎').waitFor();
});
