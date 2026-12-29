// 可选本地浏览器回归。PLAYWRIGHT_MODULE 可指向已安装的 playwright-core/index.mjs。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { openFirefox } from './browser-fixture.mjs';
import { localWorker } from './sync-sqlite.mjs';

// 只有未配置的本机缺少可选依赖时才返回 77。加载、启动和断言失败均须报错。
const launch = await openFirefox('test-sync-indexeddb.mjs');
const bundle = await build({
  cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-indexeddb',
  configFile: false, logLevel: 'error', plugins: [svelte()],
  build: { write: false, minify: false, lib: {
    entry: 'src/client/stores/sync.svelte.ts', name: 'Sync', formats: ['iife'],
  } },
});
const script = [bundle].flat()[0].output.find(f => f.type === 'chunk' && f.isEntry).code;
const { db, worker, close } = await localWorker();
const browser = await launch();
try {
  const context = await browser.newContext();
  const origin = 'https://sync.invalid';
  let offline = false;
  let damageAck = false;
  let hold = null;
  const holdNext = () => {
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    hold = { arrived, release };
    return { arrived: arrived.promise, release: release.resolve };
  };
  const requests = [];
  const syncStatuses = [];
  // 同源页面和 API 均本地拦截。真实 Cookie、Hono 路由、SQLite 事务，实验不会命中远端。
  const handleRequest = async route => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>sync</title>' });
    if (!pathname.startsWith('/api/')) return route.abort();
    if (pathname === '/api/sync') {
      requests.push(req.postDataJSON());
      if (offline) return route.fulfill({ status: 503, json: { error: 'offline' } });
    }
    const res = await worker.fetch(pathname, { method: req.method(), headers: await req.allHeaders(), body: req.postData() });
    if (pathname === '/api/sync') syncStatuses.push(res.status);
    if (hold && pathname === '/api/sync') {
      const blocked = hold;
      hold = null;
      blocked.arrived.resolve();
      await blocked.release.promise;
    }
    if (damageAck && pathname === '/api/sync') {
      const json = await res.json();
      delete json.processedChanges;
      return route.fulfill({ status: 200, json });
    }
    return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
  };
  await context.route('**/*', handleRequest);
  const open = async (device = context, beforeStore) => {
    const page = await device.newPage();
    await page.goto(origin);
    if (beforeStore) await page.evaluate(beforeStore);
    await page.addScriptTag({ content: script });
    await page.evaluate(async () => {
      window.store = Sync.syncStore;
      await store.ready;
      store.stopLifecycleListeners();
      window.edit = (qid, patch = { isMistake: true }) => store.updateQuestionState('demo', qid, patch);
    });
    return page;
  };
  const pending = p => p.evaluate(() => store.getPendingChanges().map(row => row.qid).sort());
  const first = await open();
  const password = randomUUID();
  const registered = await first.evaluate(pw => store.register('reader1', pw), password);
  assert.equal(registered.ok, true);
  const owner = registered.user.id;
  const second = await open();
  assert.equal((await second.evaluate(() => store.checkSession()))?.id, owner);
  await second.waitForFunction(() => store.syncStatus === 'synced');
  offline = true;
  await Promise.all([first.evaluate(() => edit('a')), second.evaluate(() => edit('b'))]);
  for (const p of [first, second]) {
    assert.equal(await p.evaluate(() => store.syncNow()), false);
    assert.equal(await p.evaluate(() => store.storageError), null);
    await p.close();
  }
  const third = await open();
  assert.deepEqual(await pending(third), ['a', 'b']);
  await third.evaluate(() => store.checkSession());
  await third.waitForFunction(() => store.syncStatus === 'error');
  await third.evaluate(() => store.logout());
  assert.deepEqual(await pending(third), []);
  const otherPassword = randomUUID();
  const other = await third.evaluate(pw => store.register('reader2', pw), otherPassword);
  assert.equal(other.ok, true);
  assert.deepEqual(await pending(third), []);
  assert.deepEqual(requests.at(-1).changes, []);
  await third.evaluate(() => edit('other'));
  await third.evaluate(() => store.logout());
  await third.close();
  const fourth = await open();
  offline = false;
  const res = await fourth.evaluate(pw => store.login('reader1', pw), password);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.user.id, owner);
  assert.deepEqual(requests.at(-1).changes.map(q => q.qid).sort(), ['a', 'b']);
  assert.deepEqual(await pending(fourth), []);
  assert.equal(await db.prepare('SELECT count(*) n FROM question_states WHERE user_id=?').bind(owner).first('n'), 2);
  assert.equal(await fourth.evaluate(() => store.lastSyncSince), 2);
  const last = await open();
  assert.deepEqual(await last.evaluate(() => Object.values(store.questionStates).map(q => q.qid).sort()), ['a', 'b']);
  assert.equal(await last.evaluate(() => store.lastSyncSince), 2);
  console.log('✓ Firefox IndexedDB 双标签离线编辑、重开、503、退出换号、回切补传、游标持久化');

  await last.evaluate(() => store.checkSession());
  await last.waitForFunction(() => store.syncStatus === 'synced');
  const ack = holdNext();
  const flight = fourth.evaluate(() => { edit('same'); return store.syncNow(); });
  await ack.arrived;
  await last.evaluate(() => { edit('same', { isMastered: true }); store.updateSettings({ theme: 'dark' }); });
  offline = true;
  assert.equal(await last.evaluate(() => store.syncNow()), false);
  assert.equal(await last.evaluate(() => store.storageError), null);
  ack.release();
  await flight;
  const check = await open();
  assert.deepEqual(await pending(check), ['same']);
  assert.equal(await check.evaluate(() => store.isMastered('demo', 'same')), true);
  assert.equal(await check.evaluate(() => store.settings.theme), 'dark');
  offline = false;
  assert.equal(await last.evaluate(() => store.syncNow()), true);
  assert.equal(await db.prepare("SELECT is_mastered FROM question_states WHERE user_id=? AND qid='same'").bind(owner).first('is_mastered'), 1);
  console.log('✓ 旧确认晚到时同题新编辑和主题仍在，重开后可补传');

  const beforeReset = holdNext();
  const stale = fourth.evaluate(() => { edit('pre-reset'); return store.syncNow(); });
  await beforeReset.arrived;
  const register = await worker.fetch('/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'reviewer', password: randomUUID() }),
  });
  const admin = (await register.json()).user;
  await db.prepare("UPDATE users SET username='zhoushoutong', role='admin' WHERE id=?").bind(admin.id).run();
  const reset = await worker.fetch('/api/admin/users/' + owner + '/reset', {
    method: 'POST', headers: { Cookie: register.headers.get('set-cookie').split(';')[0] },
  });
  assert.equal(reset.status, 200);
  // 清空的回复尚未到达时，另一页修改了偏好和进度。只有偏好可以进入新代次。
  const duringReset = holdNext();
  const rebase = last.evaluate(() => { edit('stale'); return store.syncNow(); });
  await duringReset.arrived;
  await check.evaluate(() => {
    store.updateSettings({ answerFormat: 'brief' });
    store.recordResumeAnchor('demo', 'practice', 'pre-reset');
    edit('another-stale');
  });
  offline = true;
  await check.evaluate(() => store.checkSession());
  await check.waitForFunction(() => store.syncStatus === 'error');
  offline = false;
  duringReset.release();
  assert.equal(await rebase, true);
  assert.equal(await last.evaluate(() => Object.keys(store.questionStates).length), 0);
  assert.equal(await last.evaluate(() => store.settings.theme), 'dark');
  assert.match(await last.evaluate(() => store.resetNotice), /清空/);
  assert.deepEqual(await last.evaluate(() => [store.answerFormat, store.settings.lastQid, store.hasPendingSync]), ['brief', null, false]);
  assert.equal(await last.evaluate(() => { edit('fresh'); return store.syncNow(); }), true);
  beforeReset.release();
  await stale;
  const reopened = await open();
  assert.deepEqual(await reopened.evaluate(() => Object.values(store.questionStates).map(q => q.qid)), ['fresh']);
  assert.equal(await db.prepare('SELECT count(*) n FROM question_states WHERE user_id=?').bind(owner).first('n'), 1);
  console.log('✓ 清空重连后旧回包不会污染新代次，偏好保留');

  // 事务失败（含配额错误）不能被云端成功掩盖。恢复写入后重试同一批。
  await last.evaluate(() => {
    window.originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'questions') throw new DOMException('full', 'QuotaExceededError');
      return originalPut.apply(this, args);
    };
    edit('quota');
  });
  await last.waitForFunction(() => store.storageError);
  assert.match(await last.evaluate(() => store.lastError), /未保存/);
  assert.deepEqual(await pending(last), ['quota']);
  offline = true;
  await last.evaluate(() => { IDBObjectStore.prototype.put = originalPut; return store.syncNow(); });
  assert.equal(await last.evaluate(() => store.storageError), null);
  const restored = await open();
  assert.deepEqual(await pending(restored), ['quota']);
  console.log('✓ IndexedDB 写失败可见，空间恢复后重试保留队列');

  offline = false;
  assert.equal(await last.evaluate(() => store.syncNow()), true);
  // 第二台设备有独立的 IndexedDB，只共享这次测试创建的账号。
  const device = await browser.newContext();
  await device.route('**/*', handleRequest);
  const mobile = await open(device);
  assert.equal((await mobile.evaluate(pw => store.login('reader1', pw), password)).ok, true);
  await mobile.evaluate(() => {
    store.updateFilter({ batchSize: 30 });
    store.recordResumeAnchor('demo', 'practice', 'fresh');
  });
  assert.equal(await last.evaluate(() => {
    store.setShortcut('search', 'u');
    store.updateSettings({ theme: 'eink' });
    return store.syncNow();
  }), true);
  const start = requests.length;
  assert.equal(await mobile.evaluate(() => store.syncNow()), true);
  assert.equal(requests.length, start + 2);
  assert.ok(requests.at(-1).settingsBase > requests[start].settingsBase);
  assert.equal(requests.at(-1).settings.theme, undefined);
  assert.equal(requests.at(-1).settings.filter.shortcuts.search, 'u');
  assert.equal(await last.evaluate(() => store.syncNow()), true);
  for (const p of [last, mobile]) {
    assert.deepEqual(await p.evaluate(() => [store.theme, store.preferredBatchSize, store.shortcuts.search, store.hasPendingSync]),
      ['eink', 30, 'u', false]);
  }
  assert.equal(await last.evaluate(() => store.pendingRemoteResume?.lastQid), 'fresh');
  await mobile.evaluate(() => store.setShortcut('help', 'i'));
  assert.equal(await last.evaluate(() => { store.setShortcut('search', 'o'); return store.syncNow(); }), true);
  assert.equal(await mobile.evaluate(() => store.syncNow()), true);
  assert.equal(await last.evaluate(() => store.syncNow()), true);
  for (const p of [last, mobile]) {
    assert.deepEqual(await p.evaluate(() => [store.shortcuts.search, store.shortcuts.help]), ['o', 'i']);
  }
  await mobile.evaluate(() => store.setShortcut('help', '?'));
  assert.equal(await last.evaluate(() => { store.setShortcut('search', 'p'); return store.syncNow(); }), true);
  assert.equal(await mobile.evaluate(() => store.syncNow()), true);
  assert.deepEqual(await mobile.evaluate(() => [store.shortcuts.search, store.shortcuts.help]), ['p', '?']);
  assert.equal(await mobile.evaluate(() => { store.resetShortcuts(); return store.syncNow(); }), true);
  assert.equal(await last.evaluate(() => store.syncNow()), true);
  assert.equal(await last.evaluate(() => store.shortcuts.search), '/');
  await device.close();
  console.log('✓ 两台设备并发修改设置，冲突后重放筛选和续做，保留主题与快捷键并可重置');

  await last.evaluate(() => store.logout());
  await last.evaluate(() => { edit('guest'); store.updateFilter({ batchSize: 20 }); });
  const loggedIn = await last.evaluate(pw => store.login('reader1', pw), password);
  assert.equal(loggedIn.ok, true);
  assert.equal(requests.at(-1).resetGeneration, 1);
  assert.deepEqual(requests.at(-1).changes.map(q => q.qid), ['guest']);
  assert.deepEqual(await last.evaluate(() => [store.theme, store.preferredBatchSize, store.hasPendingSync]), ['eink', 20, false]);
  assert.deepEqual((await db.prepare('SELECT qid FROM question_states WHERE user_id=? ORDER BY qid').bind(owner).all())
    .results.map(q => q.qid), ['fresh', 'guest', 'quota']);
  console.log('✓ 清空后再次登录可认领新匿名答题，旧账号题态和锚点不会复活');

  // 仅令回包的落盘失败。其他页面必须仍能从未确认的旧游标和待发题重新同步。
  const oldVersion = await last.evaluate(() => store.lastSyncSince);
  const blocked = holdNext();
  const submitted = last.evaluate(() => { edit('durability'); return store.syncNow(); });
  await blocked.arrived;
  await last.evaluate(() => {
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'accounts') throw new DOMException('full', 'QuotaExceededError');
      return originalPut.apply(this, args);
    };
  });
  blocked.release();
  assert.equal(await submitted, false);
  assert.match(await last.evaluate(() => store.storageError), /未保存/);
  await last.close();
  const recovered = await open();
  assert.equal(await recovered.evaluate(() => store.lastSyncSince), oldVersion);
  assert.deepEqual(await pending(recovered), ['durability']);
  await recovered.evaluate(() => store.checkSession());
  await recovered.waitForFunction(() => store.syncStatus === 'synced');
  assert.deepEqual(await pending(recovered), []);
  assert.ok(await recovered.evaluate(() => store.lastSyncSince) > oldVersion);
  console.log('✓ 确认页事务失败时题态和游标一同回滚，重开后可重放');

  const beforeDamage = await recovered.evaluate(() => store.lastSyncSince);
  damageAck = true;
  assert.equal(await recovered.evaluate(() => {
    edit('bad-ack');
    store.updateSettings({ theme: 'dark' });
    return store.syncNow();
  }), false);
  assert.match(await recovered.evaluate(() => store.lastError), /格式异常/);
  await recovered.close();
  const replay = await open();
  assert.deepEqual(await pending(replay), ['bad-ack']);
  assert.equal(await replay.evaluate(() => store.lastSyncSince), beforeDamage);
  damageAck = false;
  await replay.evaluate(() => store.checkSession());
  await replay.waitForFunction(() => store.syncStatus === 'synced');
  assert.deepEqual(await replay.evaluate(() => [store.theme, store.hasPendingSync]), ['dark', false]);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM question_states WHERE user_id=? AND qid='bad-ack'").bind(owner).first('n'), 1);
  console.log('✓ 服务端已提交但 200 回执损坏，题、设置和游标重开后可安全重试');

  const observer = await open();
  const staleTab = await open();
  await observer.evaluate(async () => { await store.checkSession(); store.startLifecycleListeners(); });
  await observer.waitForFunction(() => store.syncStatus === 'synced');
  await staleTab.evaluate(() => store.checkSession());
  await staleTab.waitForFunction(() => store.syncStatus === 'synced');
  await staleTab.evaluate(() => { edit('owner-only'); store.recordResumeAnchor('demo', 'practice', 'owner-only'); });
  offline = true;
  await replay.evaluate(() => store.logout());
  await observer.waitForFunction(() => store.localOwnerId === 0 && !store.localOwnerChanging);
  assert.deepEqual(await observer.evaluate(() => [store.user, Object.keys(store.questionStates), store.settings.lastQid]), [null, [], null]);
  const otherTabLogin = await replay.evaluate(pw => store.login('reader2', pw), otherPassword);
  assert.equal(otherTabLogin.user.id, other.user.id);
  await observer.waitForFunction(id => store.localOwnerId === id && store.user?.id === id, other.user.id);
  assert.deepEqual(await observer.evaluate(() => [store.getQuestionState('demo', 'owner-only'), store.settings.lastQid]), [undefined, null]);
  await observer.close();
  offline = false;
  const previousStatuses = syncStatuses.length;
  assert.equal(await staleTab.evaluate(() => store.syncNow()), false);
  assert.equal(syncStatuses[previousStatuses], 409, 'Worker 拒绝把旧标签的队列写给新 Cookie 账号');
  assert.equal(await staleTab.evaluate(() => store.localOwnerId), other.user.id);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM question_states WHERE user_id=? AND qid='owner-only'").bind(other.user.id).first('n'), 0);
  const original = await replay.evaluate(pw => store.login('reader1', pw), password);
  assert.equal(original.ok, true);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM question_states WHERE user_id=? AND qid='owner-only'").bind(owner).first('n'), 1);
  assert.equal(await replay.evaluate(() => store.settings.lastQid), 'owner-only');
  await staleTab.close();
  console.log('✓ Firefox 跨标签退出和换号，旧 Cookie 账号队列被 409 拒绝，回切原账号后补传');

  const imported = await browser.newContext();
  await imported.route('**/*', handleRequest);
  const setup = await imported.newPage();
  await setup.goto(origin);
  await setup.evaluate(() => {
    const row = { examId: 'demo', qid: 'v2', updatedAt: 5, result: 'correct', isMistake: false, isMastered: true };
    localStorage.setItem('exam_hub_v2_sync_store', JSON.stringify({ version: 2, syncedUserId: null, lastSyncSince: 500,
      questionStates: { v2: row }, pendingChanges: { v2: row }, settingsDirty: false, settings: { theme: 'dark' } }));
  });
  const blockedImport = await open(imported, () => {
    window.originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
  });
  assert.match(await blockedImport.evaluate(() => store.storageError), /未保存/);
  assert.ok(await blockedImport.evaluate(() => localStorage.getItem('exam_hub_v2_sync_store')));
  assert.deepEqual(await pending(blockedImport), ['v2']);
  assert.equal(await blockedImport.evaluate(() => store.lastSyncSince), 0);
  offline = true;
  const retry = await blockedImport.evaluate(pw => {
    IDBObjectStore.prototype.put = originalPut;
    return store.register('reader3', pw);
  }, randomUUID());
  assert.equal(retry.ok, true);
  assert.equal(await blockedImport.evaluate(() => localStorage.getItem('exam_hub_v2_sync_store')), null);
  assert.deepEqual(requests.at(-1).changes.map(row => row.qid), ['v2']);
  const migrated = await open(imported);
  assert.deepEqual(await pending(migrated), ['v2']);
  console.log('✓ v2 迁移首写失败保留原始快照，恢复后先核验退役再认领匿名题');
  await setup.evaluate(() => localStorage.setItem('exam_hub_v2_sync_store', '{'));
  const malformed = await open(imported);
  assert.deepEqual(await pending(malformed), ['v2']);
  assert.equal(await malformed.evaluate(() => localStorage.getItem('exam_hub_v2_sync_store')), '{');
  assert.match(await malformed.evaluate(() => store.storageError), /无法导入/);
  await imported.close();
  console.log('✓ v2 迁移回读核验，损坏快照保留原文且不遮蔽已迁入的离线队列');
} finally {
  await browser.close();
  close();
}
