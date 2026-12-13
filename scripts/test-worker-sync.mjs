import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createTestHarness } from 'wrangler';

// Wrangler gives this harness its own temporary D1 and runs the actual Worker entry point.
const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
const worker = server.getWorker();
let db;

before(async () => {
  await server.listen();
  await worker.applyD1Migrations('DB');
  db = (await worker.getEnv()).DB;
});
after(() => server.close());

function post(path, body, cookie = '') {
  return worker.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
}

async function register(username) {
  const response = await post('/api/auth/register', { username, password: randomUUID() });
  assert.equal(response.status, 201);
  const { user } = await response.json();
  return { userId: user.id, cookie: response.headers.get('Set-Cookie').split(';')[0] };
}

test('a newer partial settings patch preserves an intervening write to another field', async () => {
  const { cookie } = await register('settings-test');
  const initial = await post('/api/sync', { settings: { theme: 'light', lastQid: 'q1', updatedAt: 10 } }, cookie);
  assert.equal(initial.status, 200);

  // Place the other device's write immediately before the upsert, without relying on timing.
  await db.prepare(`CREATE TRIGGER intervening_settings_write BEFORE INSERT ON user_settings
    WHEN NEW.updated_at = 30 BEGIN
      UPDATE user_settings SET theme = 'dark', updated_at = 20 WHERE user_id = NEW.user_id AND updated_at = 10;
    END`).run();

  const patch = await post('/api/sync', { settings: { answerFormat: 'brief', lastQid: null, updatedAt: 30 } }, cookie);
  assert.equal(patch.status, 200);
  const { settings } = await patch.json();
  assert.equal(settings.theme, 'dark');
  assert.equal(settings.answerFormat, 'brief');
  assert.equal(settings.lastQid, null);

  for (const updatedAt of [25, 30]) {
    const replay = await post('/api/sync', { settings: { theme: 'eink', updatedAt } }, cookie);
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).settings, settings);
  }
});

test('a failed legacy import rolls back and retries alongside pending device changes', async () => {
  const { userId, cookie } = await register('legacy-test');
  const mistakes = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`q${i}`, true]));
  await db.prepare('INSERT INTO user_progress (user_id, exam_id, payload, updated_at) VALUES (?, ?, ?, ?)')
    .bind(userId, 'old', JSON.stringify({ mistakes }), 10).run();
  // The last question lies beyond the first normal 500-row sync batch.
  await db.prepare(`CREATE TRIGGER fail_import BEFORE INSERT ON question_states
    WHEN NEW.qid = 'q500' BEGIN SELECT RAISE(ABORT, 'simulated import failure'); END`).run();

  const incoming = { examId: 'new', qid: 'q1', result: 'correct', isMistake: false, isMastered: true, updatedAt: 20 };
  const body = { since: 0, changes: [incoming] };
  const failed = await post('/api/sync', body, cookie);
  assert.equal(failed.status, 500);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM question_states WHERE user_id = ?').bind(userId).first('n'), 0);

  await db.prepare('DROP TRIGGER fail_import').run();
  const retried = await post('/api/sync', body, cookie);
  assert.equal(retried.status, 200);
  const { changes } = await retried.json();
  assert.equal(changes.filter((item) => item.examId === 'old' && item.isMistake).length, 501);
  assert.deepEqual(changes.at(-1), incoming);
});

test('filter.practiceOrder accepts by-type-topic and rejects unknown values', async () => {
  const { cookie } = await register('practice-order-test');
  const validFilter = {
    includeTypes: [],
    excludeTypes: [],
    examTags: [],
    topics: [],
    skipMastered: false,
    practiceOrder: 'by-type-topic',
  };

  const saved = await post('/api/sync', { settings: { filter: validFilter, updatedAt: 100 } }, cookie);
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(savedBody.settings.filter.practiceOrder, 'by-type-topic');

  const invalid = await post(
    '/api/sync',
    { settings: { filter: { ...validFilter, practiceOrder: 'invalid-order' }, updatedAt: 200 } },
    cookie
  );
  assert.equal(invalid.status, 400);
});

test('filter.shuffleOptions defaults to true, accepts booleans, and rejects non-booleans', async () => {
  const { cookie } = await register('shuffle-options-test');
  const baseFilter = {
    includeTypes: [],
    excludeTypes: [],
    examTags: [],
    topics: [],
    skipMastered: false,
  };

  const defaulted = await post('/api/sync', { settings: { filter: baseFilter, updatedAt: 100 } }, cookie);
  assert.equal(defaulted.status, 200);
  assert.equal((await defaulted.json()).settings.filter.shuffleOptions, true);

  const disabled = await post(
    '/api/sync',
    { settings: { filter: { ...baseFilter, shuffleOptions: false }, updatedAt: 200 } },
    cookie
  );
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).settings.filter.shuffleOptions, false);

  const invalid = await post(
    '/api/sync',
    { settings: { filter: { ...baseFilter, shuffleOptions: 'yes' }, updatedAt: 300 } },
    cookie
  );
  assert.equal(invalid.status, 400);
});
