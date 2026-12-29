import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

// Node 24 离线执行真实 Worker、Hono 中间件和 Drizzle SQL。仅替换未使用的 DO 基类、D1 传输层和上游网络。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
    // Match Wrangler's Text module rule instead of appending .ts to migration imports.
    if (specifier.endsWith('.sql') && context.parentURL?.endsWith('.ts')) {
      const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
      return { shortCircuit: true, url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)) };
    }
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !/\.(?:ts|json)$/.test(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const worker = (await import('../src/worker/index.ts')).default;
const sqlite = new DatabaseSync(':memory:');
const db = {
  prepare(sql) {
    // D1 依次执行 batch 内建表、建索引；提前 prepare 索引时 SQLite 还找不到表。
    let args = [];
    return {
      bind(...params) { args = params; return this; },
      async run() { return sqlite.prepare(sql).run(...args); },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async raw() { const stmt = sqlite.prepare(sql); stmt.setReturnArrays(true); return stmt.all(...args); },
    };
  },
  async batch(queries) { for (const query of queries) await query.run(); },
};
const env = { DB: db, WORKBUDDY_KEY: randomUUID(), FEEDBACK_MAIL: { async send() {} } };
const calls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (_url, { body }) => {
  const input = JSON.parse(JSON.parse(body).messages[1].content);
  calls.push(input);
  if (input.title === '网络问题') return new Response(new ReadableStream());
  const content = input.title === '分类'
    ? JSON.stringify({ type: 'feature', missing: ['scenario'] })
    : JSON.stringify({ type: 'bug', missing: ['<b>invalid</b>'] });
  return Response.json({ choices: [{ message: { content } }] });
};
let alice, bob, admin;
const path = '/api/feedback';
const manage = '/api/admin/feedback';
const report = { type: 'bug', title: '按钮异常', content: '有问题', context: { page: 'quiz', questionId: 'q1' } };

async function request(url, cookie, body, method = body === undefined ? 'GET' : 'POST') {
  const pending = [];
  const response = await worker.request(url, {
    method,
    headers: { Cookie: cookie ?? '', 'Content-Type': 'application/json', 'User-Agent': 'Feedback test' },
    body: JSON.stringify(body),
  }, env, { waitUntil(promise) { pending.push(promise); } });
  await Promise.all(pending);
  return response;
}
async function json(url, cookie, body, method) {
  const res = await request(url, cookie, body, method);
  const data = await res.json();
  assert.ok(res.ok, JSON.stringify(data));
  return data;
}
async function register(username) {
  const res = await request('/api/auth/register', '', { username, password: randomUUID() });
  assert.equal(res.status, 201);
  const { user } = await res.json();
  await db.prepare('INSERT INTO ai_quota (user_id, daily_ask, updated_at) VALUES (?, 0, 0)').bind(user.id).run();
  return res.headers.get('Set-Cookie').split(';')[0];
}

before(async () => {
  for (const name of ['0000_legacy_tables', '0005_ai_tables', '0006_ai_quota']) {
    sqlite.exec(readFileSync('drizzle/migrations/' + name + '.sql', 'utf8'));
  }
  alice = await register('Alice');
  bob = await register('Bob');
  admin = await register('Reviewer');
  sqlite.exec("UPDATE users SET username = 'zhoushoutong', role = 'admin' WHERE username = 'Reviewer'");
});
after(() => {
  globalThis.fetch = originalFetch;
  sqlite.close();
});

test('鉴权、运行时建表、长度限制与反馈中引用昵称屏蔽词', async () => {
  assert.equal((await json('/api/features')).flags.feedback_enabled, true);
  assert.equal((await request(path, '', report)).status, 401);
  assert.equal((await request(path + '/mine')).status, 401);
  assert.equal((await request(manage, alice)).status, 401);
  assert.equal((await request(manage + '/1', bob)).status, 401);
  assert.equal((await request(manage + '/1', alice, { status: 'done' }, 'PUT')).status, 401);
  assert.deepEqual((await json(path + '/mine', alice)).items, []);
  sqlite.exec(readFileSync('drizzle/migrations/0010_feedback.sql', 'utf8'));
  for (const invalid of [
    { type: 'toString' }, { title: '' }, { title: 'x'.repeat(81) }, { content: 'x'.repeat(2001) },
    { supplement: 'x'.repeat(1001) }, { context: { page: 'x'.repeat(129) } },
    { content: '   ' }, { supplement: 42 }, { title: '标题\n换行' },
  ]) assert.equal((await request(path, alice, { ...report, ...invalid })).status, 400);

  // 私下举报可以引用昵称中的原文，不能把正文误当作公开昵称。
  const quoted = { title: '请管 理 员核查昵称', content: '看到昵称“傻 逼”', supplement: '另一个昵称为“混-蛋”' };
  const { id } = await json(path, await register('Reporter'), { ...report, ...quoted });
  const { item } = await json(manage + '/' + id, admin);
  assert.equal(item.title, quoted.title);
  assert.equal(item.content, quoted.content);
  assert.equal(item.followUp.supplement, quoted.supplement);
  assert.equal(item.nickname, 'Reporter');
});

test('零额度按类型追问，不写半成品，用户隔离和后台处理', async () => {
  const content = '<img src=x onerror=alert(1)>';
  const draft = { ...report, type: 'question_error', content: '有误', userId: 9, nickname: 'fake', status: 'done' };
  const check = await json(path, alice, draft);
  assert.equal(check.needsFollowUp, true);
  assert.equal(check.questions.length, 1);
  assert.equal((await json(path, alice, { ...draft, context: {} })).questions.length, 2);
  assert.equal((await json(path + '/mine', alice)).items.length, 0);
  const { id } = await json(path, alice, { ...draft, supplement: content });
  assert.equal(calls.length, 0);
  assert.equal((await json(path + '/mine', bob)).items.length, 0);
  await json(path, bob, { ...draft, supplement: '' });
  await json(path, bob, { ...report, content: '点击后白屏' });
  const list = await json(manage + '?type=question_error&status=pending', admin);
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].similarCount, 2);
  const { item } = await json(manage + '/' + id, admin);
  assert.equal(item.nickname, 'Alice');
  assert.equal(item.context.ua, 'Feedback test');
  assert.equal(item.context.questionId, 'q1');
  assert.deepEqual(item.followUp, { questions: check.questions, supplement: content });
  assert.equal((await request(manage + '?type=invalid', admin)).status, 400);
  assert.equal((await request(manage + '/' + id, admin, { status: 'bad' }, 'PUT')).status, 400);
  assert.equal((await request(manage + '/' + id, admin, { reply: 'a'.repeat(2001) }, 'PUT')).status, 400);
  await json(manage + '/' + id, admin, { status: 'done' }, 'PUT');
  await json(manage + '/' + id, admin, { reply: content }, 'PUT');
  const mine = await json(path + '/mine', alice);
  assert.equal(mine.items[0].status, 'done');
  assert.equal(mine.items[0].reply, content);
  assert.equal(mine.items[0].context, undefined);
  assert.equal((await json(path + '/updates', alice)).latest, mine.items[0].updatedAt);
  assert.equal((await json(path + '/updates', bob)).latest, 0);
});

test('停收时用户端关闭，管理员仍可查看和处理存量反馈', async () => {
  const { id } = await json(path, alice, { ...report, supplement: '待处理' });
  const flag = '/api/admin/features/feedback_enabled';
  await json(flag, admin, { enabled: false }, 'PUT');
  try {
    assert.equal((await json('/api/features')).flags.feedback_enabled, false);
    assert.equal((await request(path, alice, report)).status, 403);
    assert.equal((await request(path + '/mine', alice)).status, 403);
    assert.equal((await request(manage, alice)).status, 401);
    assert.ok((await json(manage, admin)).items.some(item => item.id === id));
    const { item } = await json(manage + '/' + id, admin, { status: 'done', reply: '已处理' }, 'PUT');
    assert.equal(item.status, 'done');
    assert.equal(item.reply, '已处理');
  } finally {
    await json(flag, admin, { enabled: true }, 'PUT');
  }
});

test('并发写入仍最多 10 条，昨日记录不占今日额度', async () => {
  const user = await register('Daily');
  await json(path, user, { ...report, supplement: '' });
  await db.prepare("UPDATE feedback SET created_at = 1 WHERE nickname = 'Daily'").run();
  const results = await Promise.all(Array.from({ length: 12 }, () => request(path, user, { ...report, supplement: '' })));
  assert.equal(results.filter((r) => r.status === 201).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 2);
  assert.equal((await json(path + '/mine', user)).items.length, 11);
});

test('AI 自动分类和追问只消耗一次 ask，异常输出和响应体超时回退规则', async () => {
  const user = await register('Triage');
  await db.prepare("UPDATE ai_quota SET daily_ask = 3 WHERE user_id = (SELECT id FROM users WHERE username = 'Triage')").run();
  const draft = { ...report, type: 'other', title: '分类' };
  const check = await json(path, user, draft);
  assert.match(check.questions[0], /场景/);
  assert.deepEqual(Object.keys(calls.at(-1)).sort(), ['content', 'hasQuestion', 'title', 'type']);
  const { id } = await json(path, user, { ...draft, supplement: '复习的时候' });
  const { item } = await json(manage + '/' + id, admin);
  assert.equal(item.type, 'feature');
  assert.equal(item.aiType, 'feature');
  assert.deepEqual(item.followUp.questions, check.questions);
  assert.equal((await json('/api/ai/quota', user)).ask.used, 1);
  // 用未给出步骤或现象的反馈测两个回退分支。「按」和「超时」分别会命中已有信息的规则。
  const fallback = await json(path, user, { ...report, title: '页面问题' });
  assert.equal(fallback.questions.length, 2);
  assert.match(fallback.questions[0], /操作/);
  assert.match(fallback.questions[1], /实际发生/);
  const start = Date.now();
  assert.deepEqual((await json(path, user, { ...report, title: '网络问题' })).questions, fallback.questions);
  assert.ok(Date.now() - start < 7000);
  assert.equal(calls.length, 3);
});
