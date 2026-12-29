// Node 24 离线运行实际 Hono 路由和 Drizzle 查询。SQLite 保留 D1 batch 的事务边界。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      if (specifier.endsWith('.sql')) {
        const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
        return { shortCircuit: true, url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)) };
      }
      if (specifier.endsWith('.json')) return next(specifier, context);
      if (!specifier.endsWith('.ts')) return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { authRoutes } = await import('../src/worker/routes/auth.ts');
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync('drizzle/migrations/0000_legacy_tables.sql', 'utf8'));
after(() => sqlite.close());
const DB = {
  prepare(sql) {
    const stmt = sqlite.prepare(sql);
    let args = [];
    return {
      bind(...params) { args = params; return this; },
      run() { return stmt.run(...args); },
      all() { return { results: stmt.all(...args) }; },
      raw() { stmt.setReturnArrays(true); return stmt.all(...args); },
    };
  },
  batch(queries) {
    sqlite.exec('BEGIN');
    try {
      const results = queries.map((q) => q.all());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  },
};

function request(path, cookie = '', body) {
  return authRoutes.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, { DB });
}
async function register(username, displayName) {
  const res = await request('/register', '', { username, displayName, password: randomUUID() });
  assert.equal(res.status, 201);
  return { user: (await res.json()).user, cookie: res.headers.get('Set-Cookie').split(';')[0] };
}
const path = '/display-name';

test('需登录，旧账号首次访问自动建表，校验失败和同名不占用次数', async () => {
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, '', { displayName: '小树' })).status, 401);
  const { user, cookie } = await register('reader', '  周·之-父  ');
  assert.equal(user.displayName, '周之子');
  assert.equal((await (await request(path, cookie)).json()).remaining, 1);
  sqlite.exec(readFileSync('drizzle/migrations/0013_user_renames.sql', 'utf8'));
  for (const displayName of [null, 42, '  ', '管 理 员', 'zhOu-ShouTong', '混-蛋', '周之父', ' 周之子 ']) {
    assert.equal((await request(path, cookie, { displayName })).status, 400);
  }
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM user_renames').get().n, 0);
  const res = await request(path, cookie, { displayName: '  周 之 父·读书  ' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).displayName, '周之子·读书');
  assert.deepEqual((await (await request('/me', cookie)).json()).user, { ...user, displayName: '周之子·读书' });
});

test('同一账号并发仅一次成功，跨设备共享额度，上海零点重置，不接受客户端指定的时间或账号', async (t) => {
  const midnight = Date.parse('2027-01-01T00:00:00+08:00');
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 1 });
  const { user, cookie } = await register('alice');
  const bob = await register('bob');
  const otherDevice = randomUUID();
  sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(otherDevice, user.id, midnight + 60_000, '');
  const responses = await Promise.all([cookie, 'exam_sid=' + otherDevice].map((sid, i) =>
    request(path, sid, { displayName: '同学' + i, userId: bob.user.id, changedAt: 0, now: midnight + i })));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 429]);
  const winner = await responses.find((r) => r.ok).json();
  const denied = await responses.find((r) => !r.ok).json();
  assert.equal(winner.userId, user.id);
  assert.equal(winner.remaining, 0);
  assert.equal(winner.resetInMs, 1);
  assert.deepEqual(denied, { ...winner, error: '今天已改过，明天再来' });
  assert.deepEqual(await (await request(path, cookie)).json(), winner);
  assert.equal((await request(path, bob.cookie, { displayName: '另一位' })).status, 200);
  t.mock.timers.tick(1);
  assert.equal((await (await request(path, cookie)).json()).remaining, 1);
  assert.equal((await request(path, cookie, { displayName: '跨年' })).status, 200);
  assert.equal((await request(path, cookie, { displayName: '第三次' })).status, 429);
  assert.equal(sqlite.prepare('SELECT changed_at FROM user_renames WHERE user_id = ?').get(user.id).changed_at, midnight);
});

test('写入昵称失败时回滚额度，可以重新提交', async () => {
  const { cookie } = await register('rollback');
  sqlite.exec("CREATE TRIGGER reject_name BEFORE UPDATE OF display_name ON users WHEN NEW.display_name = '回滚' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
  assert.equal((await request(path, cookie, { displayName: '回滚' })).status, 500);
  assert.equal((await (await request(path, cookie)).json()).remaining, 1);
  assert.equal((await request(path, cookie, { displayName: '重试成功' })).status, 200);
});
