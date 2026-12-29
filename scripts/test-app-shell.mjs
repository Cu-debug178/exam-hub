import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

// 在内存中转译实际源码，避免维护一份会与 TS 实现漂移的 JS 副本。
async function clientModuleUrl(file, env) {
  const { outputText } = ts.transpileModule(await readFile(file, 'utf8'), {
    fileName: file.pathname,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  });
  const setup = env ? `import.meta.env = ${JSON.stringify(env)};\n` : '';
  // 导出提示依赖 modern-ui，再按相同规则解析其相对导入。
  let source = outputText.replace(/from ['"]hono\/client['"]/g, () => 'from ' + JSON.stringify(import.meta.resolve('hono/client')));
  for (const [, specifier] of outputText.matchAll(/from ['"](\.\.?\/[^'"]+)['"]/g)) {
    const url = await clientModuleUrl(new URL(specifier.endsWith('.ts') ? specifier : specifier + '.ts', file));
    source = source.replace(specifier, url);
  }
  return `data:text/javascript;base64,${Buffer.from(setup + source).toString('base64')}`;
}

async function loadClientModule(name, env) {
  const file = new URL(`../src/client/lib/${name}.ts`, import.meta.url);
  return import(await clientModuleUrl(file, env));
}

const {
  detectShell, isAppShell, classifyFormFactor, currentFormFactor, TABLET_USES_DESKTOP_LAYOUT,
  apiFetch, openApiSocket, deviceLabel, detectEinkDevice, isApplePlatform, isWindowsApp, supportsVolumeKeys,
} = await loadClientModule('platform-adapter');
const { planBankUpdates, verifyBankPayload, pickBankSource } = await loadClientModule('app-banks');

test('分型以当前窗口宽度为准，只有中等宽度的主触控窗口是平板', () => {
  assert.equal(TABLET_USES_DESKTOP_LAYOUT, true);
  for (const coarse of [true, false]) {
    assert.equal(classifyFormFactor(767, 1024, coarse), 'phone');
    assert.equal(classifyFormFactor(767.99, 375, coarse), 'phone');
    assert.equal(classifyFormFactor(768, 375, coarse), coarse ? 'tablet' : 'desktop');
    assert.equal(classifyFormFactor(768, 1024, coarse), coarse ? 'tablet' : 'desktop');
    assert.equal(classifyFormFactor(1279, 600, coarse), coarse ? 'tablet' : 'desktop');
    assert.equal(classifyFormFactor(1280, 600, coarse), 'desktop');
  }
});

const path = '/api/pk/lobby/ws?name=A%20B&cap=delta';

function captureTransport(t) {
  t.mock.method(globalThis, 'fetch', async (url, init) => Response.json({ url, mode: init.credentials }));
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor(url) { this.url = url; } };
  t.after(() => { delete globalThis.window; globalThis.WebSocket = original; });
}

test('Node 无 window 时按 Web 桌面处理，API 与 WebSocket 保留相对路径', async t => {
  captureTransport(t);
  assert.equal(detectShell(), 'web');
  assert.equal(isAppShell(), false);
  assert.equal(currentFormFactor(), 'desktop');
  assert.deepEqual(await (await apiFetch('/api/catalog')).json(), { url: '/api/catalog', mode: 'same-origin' });
  assert.equal(openApiSocket(path).url, path);
});

test('浏览器保留同源请求、端口和参数，分屏时重新读取窗口宽度', async t => {
  captureTransport(t);
  globalThis.window = {
    location: { protocol: 'http:', host: 'localhost:5173' },
    Capacitor: { isNativePlatform: () => false },
    innerWidth: 900,
    innerHeight: 600,
    matchMedia: query => ({ matches: query === '(pointer: coarse)' }),
  };
  assert.equal(detectShell(), 'web');
  assert.equal((await (await apiFetch('api/catalog')).json()).url, 'api/catalog');
  assert.equal(openApiSocket(path).url, 'ws://localhost:5173' + path);
  assert.equal(currentFormFactor(), 'tablet');
  assert.equal(deviceLabel(), 'ExamHub App · tablet');
  window.innerWidth = 500;
  window.location.protocol = 'https:';
  assert.equal(currentFormFactor(), 'phone');
  assert.equal(openApiSocket(path).url, 'wss://localhost:5173' + path);
});

test('两种 Tauri 标记和原生 Capacitor 均使用生产地址', async t => {
  captureTransport(t);
  for (const [shell, bridge] of [
    ['tauri', { __TAURI_INTERNALS__: {} }],
    ['tauri', { __TAURI__: {} }],
    ['tauri', { __TAURI__: {}, Capacitor: { isNativePlatform: () => true } }],
    ['capacitor', { Capacitor: { isNativePlatform: () => true } }],
  ]) {
    globalThis.window = { ...bridge, location: { protocol: 'https:', host: 'localhost' } };
    assert.equal(detectShell(), shell);
    assert.equal(isAppShell(), true);
    assert.deepEqual(await (await apiFetch('/api/catalog')).json(), { url: 'https://exam.zhoushoutong.us.ci/api/catalog', mode: 'omit' });
    assert.equal(openApiSocket(path).url, 'wss://exam.zhoushoutong.us.ci' + path);
  }
});

test('Web 和 App 透传带 scheme 或 // 的 URL，只有 App 为相对请求补源', async t => {
  captureTransport(t);
  const absolute = ['https://other.example:8443/api/x', '//other.example/api/x',
    'data:image/png;base64,AA==', 'blob:https://example.test/a', 'tauri://localhost/index.html'];
  for (const app of [false, true]) {
    globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' }, __TAURI__: app && {} };
    for (const url of absolute) assert.equal((await (await apiFetch(url)).json()).url, url);
    for (const relative of ['api/catalog?v=1', '/api/catalog?v=1']) {
      assert.equal((await (await apiFetch(relative)).json()).url, app ? 'https://exam.zhoushoutong.us.ci/api/catalog?v=1' : relative);
    }
  }
});

test('VITE_APP_HOST 同时覆盖 App 的 HTTPS 和 WSS 主机与端口', async t => {
  captureTransport(t);
  globalThis.window = { __TAURI_INTERNALS__: {} };
  const platform = await loadClientModule('platform-adapter', { VITE_APP_HOST: 'dev.example:8443' });
  assert.equal((await (await platform.apiFetch('api/catalog')).json()).url, 'https://dev.example:8443/api/catalog');
  assert.equal(platform.openApiSocket(path).url, 'wss://dev.example:8443' + path);
});

test('启动首个 API 请求遵守退出标记，重登后才使用新设备令牌', async t => {
  let signedOut = true;
  const commands = [];
  const auth = [];
  globalThis.window = {
    localStorage: { getItem: key => signedOut && key === 'exam_hub_v3_signed_out' ? '1' : null },
    __TAURI_INTERNALS__: { invoke: async command => { commands.push(command); return 'stale-test-token'; } },
  };
  t.after(() => { delete globalThis.window; });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    auth.push(init.headers.get('Authorization'));
    return Response.json({});
  });
  const platform = await loadClientModule('platform-adapter', { VITE_APP_HOST: 'session.invalid' });
  await platform.apiFetch('/api/catalog');
  assert.deepEqual(commands, []);
  assert.deepEqual(auth, [null]);
  assert.equal(await platform.deviceToken.get(), null);
  await platform.deviceToken.set('new-test-token');
  signedOut = false;
  await platform.apiFetch('/api/catalog');
  assert.deepEqual(commands, ['secure_token_set']);
  assert.deepEqual(auth, [null, 'Bearer new-test-token']);
});

test('Windows 统计胶囊与 Android 音量键仅按原生宿主启用', t => {
  const nav = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
  t.mock.getter(globalThis, 'navigator', () => nav);
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  assert.equal(isWindowsApp(), false);
  globalThis.window.__TAURI_INTERNALS__ = {};
  assert.equal(isWindowsApp(), true);
  assert.equal(supportsVolumeKeys(), false);
  nav.userAgent = 'Android 14';
  assert.equal(isWindowsApp(), false);
  assert.equal(supportsVolumeKeys(), true);
});

test('墨水屏和 Apple 快捷键线索沿用原有平台判断', t => {
  const platform = { userAgentData: { platform: 'iPad' }, platform: 'Windows', userAgent: 'Boox' };
  t.mock.getter(globalThis, 'navigator', () => platform);
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  t.after(() => { delete globalThis.window; });
  assert.equal(detectEinkDevice(), true);
  assert.equal(isApplePlatform(), true);
  platform.userAgent = 'Android';
  platform.userAgentData.platform = '';
  assert.equal(detectEinkDevice(), false);
  assert.equal(isApplePlatform(), false);
});

function entry(id, sha256) {
  return { id, file: `/banks/${id}.json`, sha256, bytes: 100, questionCount: 1, version: sha256.slice(0, 12) };
}

test('仅下载新增和哈希变更项，默认保留本地独有题库，显式允许才列入清理', () => {
  // 即便短版本号相同，也不能漏掉完整摘要不同的题库。
  const prefix = '0123456789ab';
  const local = Object.freeze({ same: 'a', changed: prefix + 'b', hidden: 'c' });
  const banks = {
    same: entry('same', 'A'),
    changed: entry('changed', prefix + 'd'),
    added: entry('added', 'e'),
  };
  const remote = { schema: 1, generatedAt: '2026-01-01T00:00:00.000Z', catalogVersion: 'abcdef123456', banks };
  const expected = { download: [banks.changed, banks.added], unchanged: ['same'], remove: [] };
  assert.deepEqual(planBankUpdates(local, remote), expected);
  assert.deepEqual(planBankUpdates(local, remote, { allowRemove: true }), {
    ...expected, remove: ['hidden'],
  });
});

const sha256Hex = async value => createHash('sha256').update(value).digest('hex');

test('按 UTF-8 字节数排除截断，同长度的内容仍要校验哈希，摘要不区分大小写', async () => {
  const text = '{"title":"题库","questions":[{}]}';
  const bank = { ...entry('demo', await sha256Hex(text)), bytes: Buffer.byteLength(text) };
  assert.equal(await verifyBankPayload(bank, text, sha256Hex), true);
  assert.equal(await verifyBankPayload({ ...bank, sha256: bank.sha256.toUpperCase() }, text, sha256Hex), true);
  assert.equal(await verifyBankPayload(bank, text, async s => (await sha256Hex(s)).toUpperCase()), true);
  assert.equal(await verifyBankPayload(bank, text.replace('题库', '错题'), sha256Hex), false);
  assert.equal(await verifyBankPayload(bank, text.slice(1), () => assert.fail('截断时不应计算哈希')), false);
});

test('字节数和摘要都正确时仍拒绝无效 JSON、非数组及题数不符的题库', async () => {
  for (const text of ['{', 'null', '{}', '{"questions":{"length":1}}', '{"questions":[]}']) {
    const bank = { ...entry('demo', await sha256Hex(text)), bytes: Buffer.byteLength(text) };
    assert.equal(await verifyBankPayload(bank, text, sha256Hex), false, text);
  }
});

test('先选与远端匹配的副本，两份都匹配时优先已下载版', () => {
  const remote = entry('demo', 'v2');
  assert.equal(pickBankSource({ bundled: 'v2', downloaded: 'v2' }, remote), 'downloaded');
  assert.equal(pickBankSource({ bundled: 'v2', downloaded: 'v1' }, remote), 'bundled');
  assert.equal(pickBankSource({ bundled: 'v1', downloaded: 'V2', bundledIsNewerThanDownloaded: true }, remote), 'downloaded');
});

test('离线或均不匹配远端时默认读下载版，随包版确认更新时改读随包版', () => {
  const local = { bundled: 'v1', downloaded: 'v2' };
  for (const remote of [undefined, null, entry('demo', 'v3')]) {
    assert.equal(pickBankSource(local, remote), 'downloaded');
    assert.equal(pickBankSource({ ...local, bundledIsNewerThanDownloaded: true }, remote), 'bundled');
  }
});

test('只有一个本地副本时按实际来源读取，无副本才走远端', () => {
  for (const remote of [undefined, entry('demo', 'v2')]) {
    assert.equal(pickBankSource({ bundled: 'v1' }, remote), 'bundled');
    assert.equal(pickBankSource({ downloaded: 'v2' }, remote), 'downloaded');
    for (const local of [null, undefined, {}]) {
      assert.equal(pickBankSource(local, remote), 'remote');
    }
  }
});

const { createOverlayStack } = await loadClientModule('overlay-stack');
const { networkButton, OFFLINE_HINT } = await loadClientModule('online-status');
const { exportDiscoveryMessage } = await loadClientModule('export/discoverability');
const { aiViewportBounds } = await loadClientModule('ai-viewport');

test('弹层逐层后进先出，乱序卸载和重复注销不误删其他层，空栈放行', () => {
  const stack = createOverlayStack();
  const closed = [];
  assert.equal(stack.handleBack(), false);
  const ai = stack.registerOverlay(() => closed.push('ai'));
  const sheet = stack.registerOverlay(() => closed.push('sheet'));
  const settings = stack.registerOverlay(() => closed.push('settings'));
  sheet();
  sheet();
  assert.equal(stack.onPopState(), false, 'Web 不拦截原路由');
  assert.equal(stack.handleBack(), true);
  assert.deepEqual(closed, ['settings']);
  settings();
  assert.equal(stack.handleBack(), true);
  ai();
  assert.deepEqual(closed, ['settings', 'ai']);
  assert.equal(stack.handleBack(), false);
});

// 将 History.back() 和异步到达的 popstate 分开，覆盖弹层互换时的竞争。
function mockShell() {
  const stack = createOverlayStack();
  const entries = [{ url: '/' }, { url: '/?exam=q' }];
  let pending = false;
  stack.bindHistory({
    get state() { return entries.at(-1).state; },
    pushState(state, _, url = entries.at(-1).url) { entries.push({ state, url }); },
    replaceState(state, _, url) { entries[entries.length - 1] = { state, url }; },
    back() { assert.equal(pending, false); pending = true; },
  });
  function pop(manual = false) {
    assert.equal(pending, manual);
    pending = false;
    entries.pop();
    return stack.onPopState();
  }
  return { stack, entries, pop };
}

test('壳内后退只关顶层，保留切换后的模式，最后一次交还 URL 路由', () => {
  const { stack, entries, pop } = mockShell();
  const closed = [];
  stack.registerOverlay(() => closed.push('ai'));
  stack.writeRoute('/?exam=q&mode=recite', false);
  stack.registerOverlay(() => closed.push('export'));
  assert.equal(entries.length, 3);
  assert.equal(entries.at(-1).state.ehOverlay, true);
  assert.equal(pop(), true);
  assert.deepEqual(closed, ['export']);
  assert.equal(pop(), true);
  assert.deepEqual(closed, ['export', 'ai']);
  assert.equal(entries.at(-1).url, '/?exam=q&mode=recite');
  assert.equal(pop(), false);
  assert.equal(entries.at(-1).url, '/');
});

test('手动关闭回收标记，不误关随后打开的导出，也不吞下一次退页', async () => {
  const { stack, entries, pop } = mockShell();
  const close = stack.registerOverlay(() => assert.fail('手动关闭不应再回调'));
  close();
  await Promise.resolve();
  let exported = false;
  stack.registerOverlay(() => { exported = true; });
  assert.equal(pop(true), true);
  assert.equal(exported, false);
  assert.equal(pop(), true);
  assert.equal(exported, true);
  assert.equal(entries.length, 2);
  assert.equal(pop(), false);
});

test('手动关闭与主动切页相邻时，回收标记不会退掉新页面或多留一页', async () => {
  for (const delayed of [false, true]) {
    const { stack, entries, pop } = mockShell();
    const close = stack.registerOverlay(() => {});
    close();
    if (delayed) await Promise.resolve();
    stack.writeRoute('/?subject=s', true);
    if (delayed) assert.equal(pop(true), true);
    await Promise.resolve();
    assert.deepEqual(entries.map(e => e.url), ['/', '/?exam=q', '/?subject=s']);
    assert.equal(pop(), false);
  }
});

test('AI 开着时切模式再离页，后退仍回到刚选的模式', async () => {
  const { stack, entries, pop } = mockShell();
  const close = stack.registerOverlay(() => {});
  stack.writeRoute('/?exam=q&mode=wrong', false);
  close();
  stack.writeRoute('/?subject=s', true);
  await Promise.resolve();
  assert.equal(pop(true), true);
  assert.equal(pop(), false);
  assert.equal(entries.at(-1).url, '/?exam=q&mode=wrong');
});

test('PK 进行中优先关闭设置，连续后退不离房，对局结束恢复原路由', async () => {
  const { stack, pop } = mockShell();
  const events = [];
  const finish = stack.protectRoute(() => events.push('stay'));
  stack.registerOverlay(() => events.push('close'));
  assert.equal(pop(), true);
  assert.equal(pop(), true);
  assert.equal(pop(), true);
  assert.deepEqual(events, ['close', 'stay', 'stay']);
  finish();
  await Promise.resolve();
  assert.equal(pop(true), true);
  assert.equal(pop(), false);
});

test('仅明确离线时禁止联网入口，恢复后保留原有按钮标题和业务禁用条件', () => {
  assert.deepEqual(networkButton(false, '反馈'), { disabled: true, 'aria-disabled': true, title: OFFLINE_HINT });
  for (const state of [true, undefined]) {
    assert.deepEqual(networkButton(state, '反馈'), { disabled: false, 'aria-disabled': undefined, title: '反馈' });
    assert.equal(networkButton(state, '未作答', true).disabled, true);
  }
});

test('触屏错题提示始终给可见的设置路径，精细指针仍用快捷键', () => {
  const message = exportDiscoveryMessage('mistakes-threshold', true);
  assert.match(message, /设置 → 数据与帮助 → 导出试题/);
  assert.doesNotMatch(message, /更多/);
  assert.match(exportDiscoveryMessage('mistakes-threshold', false), /Shift \+ E/);
  assert.match(exportDiscoveryMessage('mock-submit', true), /设置.*模考卷/);
});

test('AI 右抽屉取可见视口与上下栏的交集，已缩高时不重复扣键盘', () => {
  const bounds = (layout, height, offsetTop = 0) => aiViewportBounds(layout, { height, offsetTop }, 56, 61);
  assert.equal(bounds(390, 220).drawerBottom, 170);
  assert.equal(bounds(220, 220).drawerBottom, 61);
  assert.equal(bounds(390, 210, 72).drawerTop, 72);
  assert.equal(bounds(390, 210, 72).drawerBottom, 108);
  assert.equal(bounds(390, 362).sheetInset, 0);
  assert.equal(bounds(390, 220).sheetInset, 170);
  assert.deepEqual(bounds(160, 160), { drawerTop: 0, drawerBottom: 0, sheetInset: 0, height: 160 });
});

test('壳只对 banks 范围授权文件操作，移除原生 HTTP，KaTeX 可读内联字体', async () => {
  const read = path => readFile(new URL('../src-tauri/' + path, import.meta.url), 'utf8');
  const { permissions } = JSON.parse(await read('capabilities/default.json'));
  const { app } = JSON.parse(await read('tauri.conf.json'));
  assert.equal(app.security.csp['font-src'], "'self' data:");
  assert.doesNotMatch(await read('Cargo.toml'), /tauri-plugin-http/);
  assert.doesNotMatch(await read('src/lib.rs'), /tauri_plugin_http/);
  assert.ok(!permissions.some(p => (p.identifier ?? p).startsWith('http:')));
  const paths = name => permissions.find(p => p.identifier === 'fs:allow-' + name).allow.map(p => p.path);
  for (const op of ['exists', 'read-text-file']) {
    assert.deepEqual(paths(op), ['$APPDATA/banks/*.json', '$APPDATA/banks/*.json.bak']);
  }
  for (const op of ['rename', 'remove']) {
    assert.deepEqual(paths(op), ['$APPDATA/banks/*.json', '$APPDATA/banks/*.json.tmp', '$APPDATA/banks/*.json.bak']);
  }
});

test('导出图片优先随包，文件缺失或返回入口 HTML 时回源，Web、外链和 data URI 保留原地址', async t => {
  const { fetchExportImage } = await loadClientModule('export/fetch-image');
  const { deviceToken } = await loadClientModule('platform-adapter');
  const base = 'http://tauri.localhost/sub/';
  const host = 'https://exam.zhoushoutong.us.ci';
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => null } };
  await deviceToken.set('example-device-token');
  t.after(() => deviceToken.clear());
  globalThis.document = { baseURI: base };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    calls.push(url);
    assert.equal(new Headers(init?.headers).has('Authorization'), false);
    assert.equal(init.credentials, 'omit');
    if (url.startsWith(base)) {
      if (url.endsWith('missing.png')) return new Response(null, { status: 404 });
      if (url.endsWith('html.png')) return new Response('index', { headers: { 'Content-Type': 'text/html' } });
      if (url.endsWith('failed.png')) throw new Error('not found');
      return new Response('offline');
    }
    return new Response('online');
  });
  assert.equal(await (await fetchExportImage('/images/demo/a.png')).text(), 'offline');
  assert.deepEqual(calls.splice(0), [base + 'images/demo/a.png']);
  for (const name of ['missing', 'html', 'failed']) {
    const src = '/images/' + name + '.png';
    assert.equal(await (await fetchExportImage(src)).text(), 'online');
    assert.deepEqual(calls.splice(0), [base + src.slice(1), host + src]);
  }
  for (const src of ['data:image/png;base64,AA==', 'blob:' + host + '/x', 'https://other.example/demo.png', host + '/images/demo.png']) {
    await fetchExportImage(src);
    assert.deepEqual(calls.splice(0), [src]);
  }
  globalThis.window = {};
  await fetchExportImage('/images/web.png');
  assert.deepEqual(calls, ['/images/web.png']);
  assert.match(await readFile(new URL('../public/_headers', import.meta.url), 'utf8'), /^\/images\/\*\s+Access-Control-Allow-Origin: \*$/m);
});
