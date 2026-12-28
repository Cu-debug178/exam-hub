// npm run build && EXAM_HUB_OFFLINE=1 node --test scripts/test-dip-private.mjs
// 密钥隐藏题库 dip 不进静态 public：直链/catalog 拿不到，未激活 API 404，
// 激活后经 /api/banks/dip-exam 正常下发；删掉密钥也不自动公开。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { startTestWorker } from './worker-harness.mjs';

const secret = randomUUID();
const { worker, close } = await startTestWorker({ ADMIN_SECRET: secret });
after(close);

let cookie;
function request(path, { method = 'GET', body, token } = {}) {
  return worker.fetch(path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(path.startsWith('/api/admin/') && cookie ? { Cookie: cookie } : {}),
      ...(token ? { 'X-Subject-Activations': 'dip:' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function json(path, options, expected = 200) {
  const res = await request(path, options);
  assert.equal(res.status, expected, path + ' HTTP ' + res.status);
  return res.json();
}
const dipEntry = (catalog) =>
  catalog.subjects.find((s) => s.id === 'dip')?.banks.find((b) => b.id === 'dip-exam');

test('dip 静态直链与静态 catalog 不泄漏，未激活 API 404', async () => {
  const direct = await request('/banks/dip-exam.json');
  assert.equal(direct.status, 404);
  assert.match(direct.headers.get('Cache-Control') || '', /no-store/);
  await direct.body?.cancel();

  const staticCatalog = await json('/banks/catalog.json');
  assert.equal(dipEntry(staticCatalog), undefined);
  assert.ok(!JSON.stringify(staticCatalog).includes('dip-exam'));

  assert.equal(dipEntry(await json('/api/catalog')), undefined);
  const manifest = await json('/api/banks-manifest');
  assert.equal(manifest.banks['dip-exam'], undefined);
  assert.equal((await request('/api/banks/dip-exam')).status, 404);
});

test('dip 设钥激活后经 API 下发，删钥后仍隐藏', async () => {
  const login = await request('/api/admin/login', { method: 'POST', body: { secret } });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];

  // 后台仍能看到 dip 并为其设钥（私有目录合并进 Worker 目录）。
  const adminCatalog = await json('/api/admin/catalog');
  assert.ok(adminCatalog.subjects.some((s) => s.id === 'dip'));

  const key = randomUUID();
  await json('/api/admin/subjects/dip/key', { method: 'PUT', body: { key, keep: true } });
  assert.equal(dipEntry(await json('/api/catalog')), undefined);
  assert.equal((await request('/api/banks/dip-exam')).status, 404);

  const { token } = await json('/api/subjects/activate', { method: 'POST', body: { key } });
  assert.ok(token);
  const entry = dipEntry(await json('/api/catalog', { token }));
  assert.ok(entry, '激活后目录应含 dip');
  assert.equal(entry.loadMode, 'api');
  assert.equal(entry.file, '/api/banks/dip-exam');
  assert.equal(entry.requiresActivation, true);

  const bank = await json('/api/banks/dip-exam', { token });
  assert.equal(bank.id, 'dip-exam');
  assert.equal(bank.questions.length, 230);

  const manifest = await json('/api/banks-manifest', { token });
  assert.equal(manifest.banks['dip-exam']?.questionCount, 230);
  assert.equal(manifest.banks['dip-exam']?.file, '/api/banks/dip-exam');

  // 删钥不自动公开：私有科目恒需激活。
  await json('/api/admin/subjects/dip/key', { method: 'DELETE' });
  assert.equal(dipEntry(await json('/api/catalog')), undefined);
  assert.equal((await request('/api/banks/dip-exam')).status, 404);
  assert.equal((await request('/api/banks/dip-exam', { token })).status, 404);
});
