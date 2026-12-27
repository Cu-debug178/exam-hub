import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportAuthLink, reportBankLoadMetric, reportVisitHeartbeat } from '../src/client/lib/telemetry.ts';

test('仅题库加载按事件均匀采样，不影响首次访问和账号关联', t => {
  const beacons = [];
  const session = new Map();
  globalThis.window = { sessionStorage: { getItem: k => session.get(k), setItem: (k, v) => session.set(k, v) } };
  t.after(() => { delete globalThis.window; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    beacons.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 200 });
  });
  let draw = 0.99;
  t.mock.method(Math, 'random', () => draw);
  reportVisitHeartbeat();
  reportVisitHeartbeat();
  reportAuthLink();
  assert.deepEqual(beacons.map(b => b.body.type), ['visit', 'auth']);
  for (const loadSource of ['memory', 'idb', 'static', 'api']) {
    for (let i = 0; i < 100; i++) {
      draw = i / 100;
      reportBankLoadMetric({ bankId: 'demo', loadSource, waitMs: 10, preloadHit: false });
    }
    assert.equal(beacons.filter(b => b.body.loadSource === loadSource).length, 20);
  }
  assert.equal(beacons.length, 82);
  assert.ok(beacons.every(b => b.url === '/api/telemetry/beacon' && b.body.clientId === beacons[0].body.clientId));
});
