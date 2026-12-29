// Node 24 · node --test scripts/test-ai-provider.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { db, migrate, sqlite } from './worker-sqlite.mjs';

const { AiUnavailableError, aiChat, aiChatStream, hasAiProvider } = await import('../src/worker/lib/ai-provider.ts');

const env = {
  XINGCHI_API_KEY: randomUUID(),
  WORKBUDDY_KEY: randomUUID(),
  AI_PROXY_KEY: randomUUID(),
  DEEPSEEK_API_KEY: randomUUID(),
};
const xingchiUrl = 'https://api.xingchiapi.com/v1/responses';
const workbuddyUrl = 'https://ai.zhoushoutong.us.ci/wb/v1/chat/completions';
const doubaoUrl = 'https://ai.zhoushoutong.us.ci/v1/chat/completions';
const deepseekUrl = 'https://api.deepseek.com/chat/completions';
const messages = [
  { role: 'system', content: '简短回答' },
  { role: 'user', content: '什么是事务？' },
  { role: 'assistant', content: '事务是一组操作。' },
  { role: 'user', content: '有什么特征？' },
];
const encode = (text) => new TextEncoder().encode(text);
const sse = (content) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n';
const responsesDelta = (delta) => 'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta }) + '\n\n';
const done = 'data: [DONE]\n\n';

function mockFetch(t, ...replies) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { method, headers, body, signal } = init;
    const reply = replies[calls.length];
    calls.push({ url, method, headers, body: JSON.parse(body) });
    if (!reply) throw new Error('Unexpected fetch');
    return reply(signal);
  });
  return calls;
}

function streamOf(...chunks) {
  return new Response(new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
  }));
}

function readFailure(signal, first) {
  return new Response(new ReadableStream({
    start(controller) {
      if (first) controller.enqueue(first);
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }));
}

test('星驰优先使用 Responses 请求并读取顶层 output_text', async (t) => {
  const calls = mockFetch(t, () => Response.json({ output_text: '  原子性  ' }));
  assert.ok(hasAiProvider({ XINGCHI_API_KEY: env.XINGCHI_API_KEY }));
  assert.deepEqual(await aiChat(env, messages, { maxTokens: 64 }), { text: '原子性', provider: 'xingchi' });
  assert.deepEqual(calls, [{
    url: xingchiUrl,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.XINGCHI_API_KEY },
    body: { model: 'gpt-6.1-sol', input: messages, stream: false, max_output_tokens: 64 },
  }]);
});

test('星驰支持 URL 和模型绑定覆盖，按顺序拼接嵌套 output_text', async (t) => {
  const calls = mockFetch(t, () => Response.json({ output_text: '', output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', content: [
      { type: 'output_text', text: '原子性' }, { type: 'refusal', text: '忽略' },
      { type: 'output_text', text: '、一致性' },
    ] },
    { type: 'message', content: [{ type: 'output_text', text: '、隔离性' }] },
  ] }));
  const bindings = { ...env, XINGCHI_BASE_URL: 'https://example.test/v1//', XINGCHI_MODEL: 'configured-model' };
  assert.deepEqual(await aiChat(bindings, messages), { text: '原子性、一致性、隔离性', provider: 'xingchi' });
  assert.equal(calls[0].url, 'https://example.test/v1/responses');
  assert.deepEqual(calls[0].body, { model: 'configured-model', input: messages, stream: false });
});

test('非流式空响应保留 WorkBuddy、豆包、DeepSeek 的兜底顺序与 Chat 请求', async (t) => {
  const calls = mockFetch(t, () => Response.json({ output: [] }),
    () => new Response(null, { status: 503 }),
    () => { throw new TypeError('mock connection failure'); },
    () => Response.json({ choices: [{ message: { content: '兜底回答' } }] }));
  assert.deepEqual(await aiChat(env, messages, { maxTokens: 64 }), { text: '兜底回答', provider: 'deepseek' });
  assert.deepEqual(calls.map(({ url }) => url), [xingchiUrl, workbuddyUrl, doubaoUrl, deepseekUrl]);
  assert.deepEqual(calls[1].body, {
    model: 'cn:deepseek-v4.1-flash', messages, stream: false, temperature: 0.3, max_tokens: 64,
  });
});

test('流式转换跨行、跨 CRLF 和 UTF-8 字节边界的增量，只发送一次 DONE', async (t) => {
  const frames = ': heartbeat\r\n\r\n' +
    'event: response.created\r\ndata: {"type":"response.created"}\r\n\r\n' +
    'event: response.output_text.delta\r\ndata: {\r\ndata: "delta":"原子性"}\r\n\r\n' +
    'data: {"type":"response.output_text.delta","delta":"。"}\n\n' +
    'data: {"type":"response.completed"}\n\n' + done;
  // 单字节分块覆盖半行、半个 CRLF 和多字节汉字的边界。
  const slices = Array.from(encode(frames), (byte) => Uint8Array.of(byte));
  const calls = mockFetch(t, () => streamOf(...slices));
  const result = await aiChatStream(env, messages, { maxTokens: 64 });
  assert.equal(result.provider, 'xingchi');
  assert.equal(await new Response(result.body).text(), sse('原子性') + sse('。') + done);
  assert.deepEqual(calls.map(({ url, body }) => [url, body]), [[xingchiUrl,
    { model: 'gpt-6.1-sol', input: messages, stream: true, max_output_tokens: 64 },
  ]]);
});

test('星驰流关闭时处理末尾没有换行的增量并补 DONE', async (t) => {
  mockFetch(t, () => streamOf(encode('data: {"type":"response.output_text.delta","delta":"尾字"}')));
  const { body } = await aiChatStream(env, messages);
  assert.equal(await new Response(body).text(), sse('尾字') + done);
});

test('星驰只有元数据时结束流并报错', async (t) => {
  const calls = mockFetch(t, () => streamOf(encode('data: {"type":"response.completed"}\n\n')));
  const { body, provider } = await aiChatStream(env, messages);
  assert.equal(provider, 'xingchi');
  await assert.rejects(new Response(body).text(), AiUnavailableError);
  assert.deepEqual(calls.map(({ url }) => url), [xingchiUrl]);
});

for (const [label, reply] of [
  ['HTTP 错误', () => new Response(null, { status: 502 })],
  ['空响应体', () => streamOf(new Uint8Array())],
  ['读流错误', () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('mock reset')); },
  }))],
]) {
  test('流式首字节前' + label + '时切换到 WorkBuddy，保留 Chat SSE', async (t) => {
    const chat = sse('兜底') + done;
    const calls = mockFetch(t, reply, () => streamOf(encode(sse('兜底')), new Uint8Array(), encode(done)));
    const result = await aiChatStream(env, messages);
    assert.equal(result.provider, 'workbuddy');
    assert.equal(await new Response(result.body).text(), chat);
    assert.deepEqual(calls.map(({ url }) => url), [xingchiUrl, workbuddyUrl]);
    assert.deepEqual(calls[1].body, { model: 'cn:deepseek-v4.1-flash', messages, stream: true, temperature: 0.3 });
  });
}

test('流式首字节超时后切换到 WorkBuddy', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = mockFetch(t, (signal) => readFailure(signal), () => streamOf(encode(sse('兜底') + done)));
  const result = aiChatStream(env, messages);
  t.mock.timers.tick(30_000);
  const { body, provider } = await result;
  assert.equal(provider, 'workbuddy');
  assert.equal(await new Response(body).text(), sse('兜底') + done);
  assert.equal(calls.length, 2);
});

test('发送首个上游字节后保持原供应商，解析错误和空闲超时都终止当前流', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = mockFetch(t,
    () => streamOf(encode('data: {"type":"response.failed"}\n\n')),
    (signal) => readFailure(signal, encode('data: {"type":"response.output_text.delta","delta":"开头"}\n\n')));
  const failed = await aiChatStream(env, messages);
  assert.equal(failed.provider, 'xingchi');
  await assert.rejects(new Response(failed.body).text(), AiUnavailableError);
  assert.equal(calls.length, 1);

  const stalled = await aiChatStream(env, messages);
  const reader = stalled.body.getReader();
  assert.deepEqual(await reader.read(), { value: encode(sse('开头')), done: false });
  t.mock.timers.tick(29_999);
  const remainder = reader.read();
  t.mock.timers.tick(1);
  await assert.rejects(remainder, AiUnavailableError);
  assert.deepEqual(calls.map(({ url }) => url), [xingchiUrl, xingchiUrl]);
});

test('未配置星驰时直接使用原通道，外部取消时停止兜底', async (t) => {
  const calls = mockFetch(t, () => Response.json({ choices: [{ message: { content: '旧通道' } }] }),
    (signal) => readFailure(signal));
  assert.deepEqual(await aiChat({ WORKBUDDY_KEY: env.WORKBUDDY_KEY }, messages), { text: '旧通道', provider: 'workbuddy' });
  const controller = new AbortController();
  const cancelled = aiChatStream(env, messages, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, AiUnavailableError);
  assert.deepEqual(calls.map(({ url }) => url), [workbuddyUrl, xingchiUrl]);
});

test('终止事件和客户端取消都会停止读取星驰上游', async (t) => {
  let canceled = 0;
  const open = (frame) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(encode(frame)); },
    cancel() { canceled++; },
  }));
  const calls = mockFetch(t, () => open(responsesDelta('已完成') + done), () => open(responsesDelta('进行中')));
  const finished = await aiChatStream(env, messages);
  assert.equal(await new Response(finished.body).text(), sse('已完成') + done);
  await new Promise(setImmediate);
  assert.equal(canceled, 1);

  const reader = (await aiChatStream(env, messages)).body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(canceled, 2);
  assert.equal(calls.length, 2);
});

after(() => sqlite.close());

test('普通登录用户可用，未登录、每日配额和用户限流继续生效', async (t) => {
  const { default: worker } = await import('../src/worker/index.ts');
  const { setAiDefaults } = await import('../src/worker/lib/ai-quota.ts');
  migrate();
  const bindings = { DB: db, XINGCHI_API_KEY: env.XINGCHI_API_KEY };
  await setAiDefaults(bindings, { ask: 1, grade: 1, explain: 1 });
  const request = (path, body, cookie) => worker.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  }, bindings);
  const input = { messages: messages.slice(-1) };
  const calls = mockFetch(t, () => streamOf(encode(responsesDelta('给出提示') + done)));
  assert.equal((await request('/api/ai/ask', input)).status, 401);
  const registered = await request('/api/auth/register', { username: 'XingchiStudent', password: randomUUID() });
  assert.equal(registered.status, 201);
  assert.equal((await registered.json()).user.role, 'user');
  const cookie = registered.headers.get('set-cookie').split(';')[0];

  const accepted = await request('/api/ai/ask', input, cookie);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('X-Ai-Provider'), 'xingchi');
  assert.equal(await accepted.text(), sse('给出提示') + done);
  const quota = await request('/api/ai/ask', input, cookie);
  assert.equal(quota.status, 429);
  assert.match((await quota.json()).error, /今日 AI 提问次数已用完/);
  for (let i = 0; i < 58; i++) assert.equal((await request('/api/ai/ask', {}, cookie)).status, 400);
  const limited = await request('/api/ai/ask', input, cookie);
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.has('Retry-After'));
  assert.equal(calls.length, 1);
});
