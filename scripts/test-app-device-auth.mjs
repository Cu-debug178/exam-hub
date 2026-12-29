import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { SIGNED_OUT_KEY } from '../src/client/lib/local-study-owner.ts';

// 每个场景单独加载源码，模拟 App 重启后内存缓存丢失。
async function client(t, host) {
  globalThis.window = host;
  t.after(() => { delete globalThis.window; });
  const file = new URL('../src/client/lib/platform-adapter.ts', import.meta.url);
  file.search = randomBytes(8).toString('hex');
  return import(file.href);
}

const fresh = () => randomBytes(32).toString('hex');

async function capturedBearer(t, apiFetch) {
  const mock = t.mock.method(globalThis, 'fetch', async (_url, init) =>
    Response.json({ bearer: new Headers(init.headers).get('Authorization') }));
  try { return (await (await apiFetch('/api/test')).json()).bearer; }
  finally { mock.mock.restore(); }
}


test('Tauri 命令缺失时仅缓存于内存，清除立即停止注入，重新启动不恢复', async t => {
  const access = t.mock.fn();
  const unexpectedAccess = t.mock.fn();
  const host = { __TAURI_INTERNALS__: { async invoke() { throw new Error('命令未注册'); } } };
  Object.defineProperty(host, 'localStorage', { value: { getItem: access, setItem: unexpectedAccess } });
  for (const key of ['sessionStorage', 'indexedDB']) {
    Object.defineProperty(host, key, { get: unexpectedAccess });
  }
  const { deviceToken, apiFetch } = await client(t, host);
  assert.equal(await deviceToken.get(), null);
  const token = fresh();
  await deviceToken.set(token);
  assert.equal(await deviceToken.get(), token);
  assert.equal(await capturedBearer(t, apiFetch), 'Bearer ' + token);
  const restarted = await client(t, host);
  assert.equal(await restarted.deviceToken.get(), null);
  const clearing = deviceToken.clear();
  assert.equal(await capturedBearer(t, apiFetch), null);
  await clearing;
  assert.equal(await deviceToken.get(), null);
  assert.ok(access.mock.callCount() > 0);
  assert.ok(access.mock.calls.every(call => call.arguments.length === 1 && call.arguments[0] === SIGNED_OUT_KEY));
  assert.equal(unexpectedAccess.mock.callCount(), 0);
});

test('冷启动有退出标记时不读取宿主中残留的令牌', async t => {
  const marker = t.mock.fn(key => key === SIGNED_OUT_KEY ? '1' : null);
  const invoke = t.mock.fn(async () => fresh());
  const { deviceToken, apiFetch } = await client(t, {
    localStorage: { getItem: marker }, __TAURI_INTERNALS__: { invoke },
  });
  assert.equal(await capturedBearer(t, apiFetch), null);
  assert.equal(await deviceToken.get(), null);
  assert.deepEqual(marker.mock.calls.map(call => call.arguments), [[SIGNED_OUT_KEY]]);
  assert.equal(invoke.mock.callCount(), 0);
});

test('壳命令可用时读取、写入和删除使用约定的接口', async t => {
  const saved = fresh();
  const invoke = t.mock.fn(async command => command === 'secure_token_get' ? saved : undefined);
  const { deviceToken, apiFetch } = await client(t, { __TAURI_INTERNALS__: { invoke } });
  assert.equal(await deviceToken.get(), saved);
  assert.equal(await capturedBearer(t, apiFetch), 'Bearer ' + saved);
  const token = fresh();
  await deviceToken.set(token);
  assert.equal(await capturedBearer(t, apiFetch), 'Bearer ' + token);
  await deviceToken.clear();
  assert.deepEqual(invoke.mock.calls.map(call => call.arguments[0]), ['secure_token_get', 'secure_token_set', 'secure_token_delete']);
  assert.deepEqual(invoke.mock.calls[1].arguments[1], { token });
  assert.equal(await capturedBearer(t, apiFetch), null);
});

test('账号归属与令牌在安全存储中一并恢复，请求只发送原令牌', async t => {
  let stored;
  const invoke = t.mock.fn(async (command, args) => {
    if (command === 'secure_token_set') stored = args.token;
    if (command === 'secure_token_get') return stored;
    if (command === 'secure_token_delete') stored = undefined;
  });
  const host = { __TAURI_INTERNALS__: { invoke } };
  const token = fresh();
  const first = await client(t, host);
  await first.deviceToken.set(token, 42);
  const restarted = await client(t, host);
  assert.deepEqual(await restarted.deviceToken.restore(), { ownerId: 42, token });
  assert.equal(await capturedBearer(t, restarted.apiFetch), 'Bearer ' + token);
  await restarted.deviceToken.clear();
  assert.equal(await (await client(t, host)).deviceToken.restore(), null);
});

test('App 请求保留 JSON 和激活头，省略 cookie，外部地址不带设备令牌', async t => {
  const { deviceToken, requestJson } = await client(t, { __TAURI__: {} });
  const token = fresh();
  await deviceToken.set(token);
  t.mock.method(globalThis, 'fetch', async (url, init) => Response.json({
    url, credentials: init.credentials, headers: Object.fromEntries(new Headers(init.headers)),
  }));
  const request = await requestJson('/api/feedback', {
    method: 'POST', body: '{}', credentials: 'include', subjectActivations: { demo: 'test' },
  });
  assert.equal(request.url, 'https://exam.zhoushoutong.us.ci/api/feedback');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.headers.authorization, 'Bearer ' + token);
  assert.equal(request.headers['x-subject-activations'], 'demo:test');
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal((await requestJson('https://other.example/api')).headers.authorization, undefined);
  assert.equal((await requestJson('//other.example/api')).headers.authorization, undefined);
  await deviceToken.clear();
  assert.equal((await requestJson('/api/feedback')).headers.authorization, undefined);
});

test('Web 不启用设备令牌，仍用原路径和同源 cookie', async t => {
  const { deviceToken, apiFetch, requestJson } = await client(t, {});
  await deviceToken.set(fresh());
  assert.equal(await deviceToken.get(), null);
  assert.equal(await capturedBearer(t, apiFetch), null);
  t.mock.method(globalThis, 'fetch', async (url, init) => Response.json({ url, credentials: init.credentials }));
  assert.deepEqual(await requestJson('/api/feedback'), { url: '/api/feedback', credentials: 'same-origin' });
});

test('AI 四个请求和节点读写共用凭证，保留激活头、取消信号和 SSE 分片', async t => {
  // 节点列表经真实 Hono 路由，避免只验证请求头却漏掉尾斜杠导致的 404。
  const { createWorkerFixture } = await import('./offline-worker.mjs');
  const { request, sqlite, migrate } = createWorkerFixture();
  migrate();
  const ai = await import('../src/client/lib/ai-client.ts');
  const slots = await import('../src/client/lib/checkpoints-client.ts');
  const { deviceToken } = await import('../src/client/lib/platform-adapter.ts');
  const token = fresh();
  const activation = fresh();
  globalThis.localStorage = { getItem: () => JSON.stringify({ demo: activation }) };
  t.after(() => { sqlite.close(); delete globalThis.window; delete globalThis.localStorage; });
  const { signal } = new AbortController();
  const calls = [];
  let cookie;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init.headers);
    const path = new URL(url, 'https://example.test').pathname;
    calls.push({ url, init, headers });
    if (path === '/api/ai/ask') {
      const stream = new ReadableStream({ start(controller) {
        const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"甲"}}]}\n\ndata: {"choices":[{"delta":{"content":"乙"}}]}\n\ndata: [DONE]\n\n');
        const split = bytes.indexOf(0xe7) + 1;
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      } });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (path === '/api/ai/grade') return Response.json({ grade: { score: 1 } });
    if (path === '/api/ai/explain') return Response.json({ text: '解释' });
    if (path.startsWith('/api/checkpoints/')) return Response.json({ summary: {}, ok: true });
    if (init.credentials === 'same-origin') headers.set('Cookie', cookie);
    return request(url, { ...init, headers });
  });
  const credentials = { username: 'app-student', password: token };
  const post = (path, data) => request('/api/auth/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const registration = await post('register', credentials);
  cookie = registration.headers.get('Set-Cookie').split(';')[0];
  const login = await (await post('device-login', credentials)).json();
  for (const app of [false, true]) {
    globalThis.window = app ? { __TAURI__: {} } : {};
    if (app) await deviceToken.set(login.token);
    await ai.fetchAiQuota({ signal, force: true });
    await ai.explainQuestion('demo', 'q', signal);
    await ai.gradeAnswer({ bankId: 'demo', questionId: 'q', answer: '答', maxScore: 1, signal });
    const deltas = [];
    assert.equal(await ai.askAiStream({ messages: [], signal }, d => deltas.push(d)), '甲乙');
    assert.deepEqual(deltas, ['甲', '乙']);
    assert.deepEqual(await slots.fetchRemoteSummaries(login.user.id), []);
    await slots.putRemoteSlot(login.user.id, 1, 0, {});
    await slots.deleteRemoteSlot(login.user.id, 1, 10);
    assert.equal(calls.length, 7);
    for (const [index, { url, init, headers }] of calls.entries()) {
      assert.ok(url.startsWith(app ? 'https://exam.zhoushoutong.us.ci/api/' : '/api/'));
      assert.equal(init.credentials, app ? 'omit' : 'same-origin');
      assert.equal(headers.get('Authorization'), app ? 'Bearer ' + login.token : null);
      if (index < 4) {
        assert.equal(init.signal, signal);
        if (index) assert.equal(headers.get('X-Subject-Activations'), 'demo:' + activation);
      } else assert.equal(headers.get('X-Checkpoint-User'), String(login.user.id));
    }
    assert.equal(calls[3].headers.get('Accept'), 'text/event-stream');
    assert.deepEqual(calls.slice(-2).map(c => c.init.method), ['PUT', 'DELETE']);
    calls.length = 0;
  }
  await deviceToken.clear();
});

test('冷启动的 HTTP 与 RPC 等待同一次宿主读取，保留请求选项和原响应', async t => {
  const saved = Promise.withResolvers();
  const invoke = t.mock.fn(() => saved.promise);
  const { apiFetch, createRpcClient } = await client(t, { __TAURI_INTERNALS__: { invoke } });
  const response = new Response('stream');
  const transport = t.mock.fn(async () => response);
  const browserFetch = t.mock.method(globalThis, 'fetch', transport);
  const { signal } = new AbortController();
  const http = apiFetch('/api/telemetry/beacon', { method: 'POST', keepalive: true, signal, body: '{}' });
  const rpc = createRpcClient({ baseUrl: 'https://other.example/', fetch: transport }).api.auth.me.$get();
  assert.equal(invoke.mock.callCount(), 1);
  assert.equal(transport.mock.callCount(), 0);
  const token = fresh();
  saved.resolve(token);
  assert.deepEqual(await Promise.all([http, rpc]), [response, response]);
  assert.equal(browserFetch.mock.callCount(), 1);
  const [[path, init], [rpcPath, rpcInit]] = transport.mock.calls.map(call => call.arguments);
  assert.equal(path, 'https://exam.zhoushoutong.us.ci/api/telemetry/beacon');
  assert.equal(rpcPath, 'https://exam.zhoushoutong.us.ci/api/auth/me');
  assert.equal(init.keepalive, true);
  assert.equal(init.signal, signal);
  assert.equal(init.body, '{}');
  for (const opts of [init, rpcInit]) {
    assert.equal(opts.credentials, 'omit');
    assert.equal(new Headers(opts.headers).get('Authorization'), 'Bearer ' + token);
  }
});

test('冷启动读取过程中退出，正在等待的请求也不恢复旧令牌', async t => {
  const saved = Promise.withResolvers();
  const invoke = t.mock.fn(command => command === 'secure_token_get' ? saved.promise : Promise.resolve());
  const { apiFetch, deviceToken } = await client(t, { __TAURI_INTERNALS__: { invoke } });
  const waiting = capturedBearer(t, apiFetch);
  await deviceToken.clear();
  saved.resolve(fresh());
  assert.equal(await waiting, null);
  assert.equal(await deviceToken.get(), null);
  assert.equal(invoke.mock.callCount(), 2);
});

test('跨源和非 HTTP 资源清除调用方传入的凭证，公开出口拒绝本站 API', async t => {
  const origin = 'https://exam.zhoushoutong.us.ci';
  const { requestJson, fetchPublicAsset, fetchBundledAsset, openApiSocket } = await client(t, {
    location: { origin: 'http://tauri.localhost' },
    __TAURI_INTERNALS__: { invoke: async () => fresh() },
  });
  globalThis.document = { baseURI: 'http://tauri.localhost/' };
  t.after(() => { delete globalThis.document; });
  const transport = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.deepEqual([...new Headers(init.headers)].filter(([name]) => name !== 'accept'), []);
    return Response.json({});
  });
  const headers = { Authorization: 'Bearer stale', Cookie: 'session=stale', 'X-Subject-Activations': 'demo:stale' };
  for (const target of ['https://other.example/api/x', '//other.example/x', 'blob:' + origin + '/x', 'data:text/plain,hi']) {
    await requestJson(target, { headers, subjectActivations: { demo: 'hidden' } });
    await fetchPublicAsset(target, { headers });
  }
  await fetchBundledAsset('/images/demo.png', { headers });
  for (const target of ['/api/x', '/%61pi/x', origin + '/api/x', 'http://tauri.localhost/api/x']) {
    assert.throws(() => fetchPublicAsset(target), /apiFetch/);
  }
  assert.throws(() => fetchBundledAsset('/api/x'), /apiFetch/);
  assert.throws(() => openApiSocket('wss://other.example/ws', ['ticket']), /站内/);
  assert.equal(transport.mock.callCount(), 9);
});

test('Web RPC 保留调用方注入的基址和传输', async t => {
  const { createRpcClient } = await client(t, { location: { origin: 'https://site.example' } });
  const transport = t.mock.fn(async (_url, init) => {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(new Headers(init.headers).has('Authorization'), false);
    return Response.json({});
  });
  await createRpcClient({ baseUrl: 'https://test.example/prefix/', fetch: transport }).api.auth.me.$get();
  assert.equal(transport.mock.calls[0].arguments[0], 'https://test.example/prefix/api/auth/me');
});
