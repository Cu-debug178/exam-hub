// npm run build && node --test scripts/test-subject-keys.mjs
// Only Wrangler's ephemeral local D1; use real API responses, never a production session.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createTestHarness } from 'wrangler';

const secret = randomUUID();
const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc', secrets: { ADMIN_SECRET: secret } }] });
const worker = server.getWorker();
let db, cookie, subject, bank, base;

function request(path, { method = 'GET', body, token } = {}) {
  return worker.fetch(path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(path.startsWith('/api/admin/') && cookie ? { Cookie: cookie } : {}),
      ...(token ? { 'X-Subject-Activations': subject + ':' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function json(path, options, expected = 200) {
  const res = await request(path, options);
  assert.equal(res.status, expected, path + ' HTTP ' + res.status);
  return res.json();
}
const post = (path, body, expected) => json(path, { method: 'POST', body }, expected);
const set = (key, keep = true) => json(base + '/key', { method: 'PUT', body: { key, keep } });
const issue = (maxUses) => post(base + '/limited-keys', { maxUses, expiresInDays: 1, label: '测试' });
const activate = (key, expected) => post('/api/subjects/activate', { key }, expected);
async function overview() {
  const data = await json('/api/admin/subject-keys');
  assert.ok(!/key_hash|key_salt|keyHash|keySalt|token_hash|tokenHash|"token"|plaintext/.test(JSON.stringify(data)));
  return data.subjects.find((s) => s.subjectId === subject);
}
async function visible(token, allowed, locked = true) {
  const catalog = await json('/api/catalog', { token });
  const entry = catalog.subjects.find((s) => s.id === subject)?.banks.find((b) => b.id === bank);
  assert.equal(!!entry, allowed);
  if (allowed && locked) {
    assert.equal(entry.loadMode, 'api');
    assert.equal(entry.requiresActivation, true);
  }
  const res = await request('/api/banks/' + bank, { token });
  assert.equal(res.status, allowed ? 200 : 404);
  if (allowed && locked) assert.match(res.headers.get('Cache-Control'), /no-store/);
  await res.body?.cancel();
}

before(async () => {
  await server.listen();
  await worker.applyD1Migrations('DB');
  db = (await worker.getEnv()).DB;
  const res = await request('/api/admin/login', { method: 'POST', body: { secret } });
  assert.equal(res.status, 200);
  cookie = res.headers.get('Set-Cookie').split(';')[0];
  const first = (await json('/api/catalog')).subjects.find((s) => s.banks.some((b) => b.typeCounts.single >= 5));
  subject = first.id;
  bank = first.banks.find((b) => b.typeCounts.single >= 5).id;
  base = '/api/admin/subjects/' + subject;
});
after(() => server.close());

test('固定密钥、限次兑换、并发一次性兑换、保留及撤销', async () => {
  await visible(undefined, true, false);
  const key = randomUUID();
  await set(key);
  await visible(undefined, false);
  const a = await activate(key);
  const b = await activate(key);
  assert.ok(a.token && b.token && a.token !== b.token);
  await visible(a.token, true);
  const one = await issue(1);
  const attempts = await Promise.all(Array.from({ length: 4 }, () =>
    request('/api/subjects/activate', { method: 'POST', body: { key: one.plaintext } })));
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409, 409, 409]);
  const { token } = await attempts.find((r) => r.status === 200).json();
  const group = await issue(2);
  const first = await activate(group.plaintext);
  const next = randomUUID();
  await set(next, true);
  await visible(a.token, true);
  await visible(token, true);
  await visible(first.token, true);
  await activate(group.plaintext.toLowerCase());
  await activate(group.plaintext, 409);
  const state = await overview();
  assert.equal(state.activationCount, 5);
  assert.equal(state.limitedKeys.find((k) => k.id === one.limitedKey.id).useCount, 1);
  await json(base + '/limited-keys/' + one.limitedKey.id, { method: 'DELETE' });
  await visible(token, false);
  await visible(first.token, true);
  const expiring = await issue(1);
  await db.prepare('UPDATE subject_limited_keys SET expires_at = ? WHERE id = ?')
    .bind(Date.now() - 1000, expiring.limitedKey.id).run();
  assert.equal((await activate(expiring.plaintext, 410)).code, 'key_expired');
  const selected = await issue(3);
  const retained = await activate(selected.plaintext);
  const mine = (await json('/api/catalog', { token: retained.token })).subjects.find((s) => s.id === subject);
  assert.equal(mine.activationId, retained.activationId);
  const previous = await overview();
  assert.equal(previous.activations.find((r) => r.id === retained.activationId).limitedKeyId, selected.limitedKey.id);
  await set(randomUUID(), [a.activationId, retained.activationId]);
  await visible(a.token, true);
  await visible(b.token, false);
  await visible(first.token, false);
  await visible(retained.token, true);
  assert.equal((await overview()).activationCount, 2);
  assert.equal((await activate(selected.plaintext, 410)).code, 'key_expired');
  // 另一端已完成换钥，过期的管理页不应覆盖新状态。
  await json(base + '/key', { method: 'PUT', body: { key: randomUUID(), keep: false,
    expectedUpdatedAt: previous.keyUpdatedAt } }, 400);
  await visible(retained.token, true);
  await json(base + '/limited-keys/' + selected.limitedKey.id, { method: 'DELETE' });
  await visible(retained.token, false);
  await visible(a.token, true);
  const outstanding = await issue(3);
  const { key: generated } = await post(base + '/key/generate', { keep: false });
  await visible(a.token, false);
  await visible(first.token, false);
  assert.equal((await activate(outstanding.plaintext, 410)).code, 'key_revoked');
  assert.equal((await overview()).activationCount, 0);
  const fresh = await activate(generated);
  await visible(fresh.token, true);
  await post(base + '/key/revoke-all');
  await visible(fresh.token, false);
  await visible((await activate(generated)).token, true);
  await json(base + '/key', { method: 'DELETE' });
  await visible(undefined, true, false);
  assert.equal((await overview()).hasKey, false);
});
