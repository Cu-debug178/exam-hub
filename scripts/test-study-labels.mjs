import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { startTestWorker } from './worker-harness.mjs';
import { backupTables } from '../src/worker/lib/backup-tables.ts';
import { writeImportSql } from './full-backup-to-sql.mjs';

const { worker, db, close } = await startTestWorker();
after(close);

function request(path, { cookie, owner, body } = {}) {
  return worker.fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(cookie && { Cookie: cookie }), ...(owner && { 'X-Study-Label-User': String(owner) }),
      ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
}

async function register(username) {
  const response = await request('/api/auth/register', { body: { username, password: randomUUID() } });
  assert.equal(response.status, 201);
  return { owner: (await response.json()).user.id, cookie: response.headers.get('Set-Cookie').split(';')[0] };
}

const path = '/api/study-labels';
const snapshot = async (account) => {
  const response = await request(path, account);
  assert.equal(response.status, 200);
  return response.json();
};

test('账号隔离，账号变更拒写，重复创建及重复摘标均安全', async () => {
  const alice = await register('label-alice');
  const bob = await register('label-bob');
  const labelId = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('复习'))).toString('hex');
  const link = { labelId, bankId: 'javaee-exam', qid: 'q1' };
  const create = { ...link, kind: 'create', name: '  复习  ' };
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, { ...alice, owner: bob.owner, body: [create] })).status, 403);
  assert.equal((await request(path, { ...alice, body: [create, { ...create, name: '同名测试' }] })).status, 400);
  assert.deepEqual(await snapshot(alice), { labels: [], links: [] });
  for (let n = 0; n < 2; n++) assert.equal((await request(path, { ...alice, body: [create] })).status, 200);
  assert.deepEqual(await snapshot(alice), { labels: [{ id: labelId, name: '复习' }], links: [link] });
  assert.equal((await request(path, { ...bob, body: [{ ...link, kind: 'link', selected: true }] })).status, 200);
  assert.deepEqual(await snapshot(bob), { labels: [], links: [] });
  const bobCreate = { ...create, qid: 'q2' };
  assert.equal((await request(path, { ...bob, body: [bobCreate] })).status, 200);
  for (let n = 0; n < 2; n++) {
    assert.equal((await request(path, { ...alice, body: [{ ...link, kind: 'link', selected: false }] })).status, 200);
  }
  assert.deepEqual(await snapshot(alice), { labels: [{ id: labelId, name: '复习' }], links: [] });
  assert.deepEqual((await snapshot(bob)).links, [{ ...link, qid: 'q2' }]);
  assert.equal((await request(path, { ...alice, body: [{ ...link, qid: 'q3', kind: 'link', selected: true }] })).status, 200);
  assert.deepEqual((await snapshot(alice)).links, [{ ...link, qid: 'q3' }]);
  await db.prepare('DELETE FROM users WHERE id = ?').bind(alice.owner).run();
  assert.equal(await db.prepare('SELECT count(*) AS n FROM study_labels WHERE user_id = ?').bind(alice.owner).first('n'), 0);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM study_label_links WHERE user_id = ?').bind(alice.owner).first('n'), 0);
});

test('全量备份接受完整旧版或新版表清单，拒绝只缺一张标签表的备份', () => {
  const tables = Object.fromEntries(backupTables.map(({ name }) => [name, []]));
  const dump = () => writeImportSql({ kind: 'full', version: 1, tables }, () => {});
  assert.doesNotThrow(dump);
  delete tables.study_label_links;
  assert.throws(dump, /表清单/);
  delete tables.study_labels;
  assert.doesNotThrow(dump);
});
