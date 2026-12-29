// 进程内限流单元测试：窗口、Retry-After、多维与键上限。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientIp, rateLimit, rateLimitAll } from '../src/worker/lib/rate-limit.ts';

test('固定窗口超限返回 Retry-After，窗口滚动后放行', () => {
  const t0 = 60_000 * 100;
  assert.equal(rateLimit('k1', 2, 60_000, t0), 0);
  assert.equal(rateLimit('k1', 2, 60_000, t0 + 1000), 0);
  assert.equal(rateLimit('k1', 2, 60_000, t0 + 2000), 58);
  assert.equal(rateLimit('k1', 2, 60_000, t0 + 60_000), 0);
  assert.equal(rateLimit('k2', 2, 60_000, t0), 0, '不同键互不影响');
});

test('多维限流任一超限即拒绝，clientIp 取 cf-connecting-ip', () => {
  assert.equal(rateLimitAll([['dim-a', 100, 60_000], ['dim-b', 100, 60_000]]), 0);
  assert.ok(rateLimitAll([['dim-a', 100, 60_000], ['dim-zero', 0, 60_000]]) > 0);
  const req = new Request('http://x/', { headers: { 'cf-connecting-ip': '::ffff:1.2.3.4' } });
  assert.equal(clientIp(req), '1.2.3.4');
  assert.equal(clientIp(new Request('http://x/')), 'unknown');
});
