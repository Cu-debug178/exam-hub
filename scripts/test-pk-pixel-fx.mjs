import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const url = new URL('../src/client/lib/pk-pixel-fx.ts', import.meta.url);
const source = readFileSync(url, 'utf8');
const names = [
  'createPixelFx', 'resetPixelFx', 'setPixelFxReducedMotion',
  'spawnPixelBurst', 'spawnPixelSlash', 'spawnPixelShockwave', 'spawnPixelShatter', 'spawnPixelTrail',
  'triggerPixelFlash', 'triggerPixelShake', 'getPixelShakeOffset', 'stepPixelFx', 'renderPixelFx',
];
const limit = Number(source.match(/const MAX_PARTICLES\s*=\s*(\d+)/)?.[1]);

test('导出完整、零依赖，遵守擂台的 60 粒子预算', () => {
  assert.match(source, /export interface PixelFxState\b/);
  for (const name of names) assert.match(source, new RegExp('export function ' + name + '\\s*\\('));
  assert.ok(limit > 0 && limit <= 60);
  assert.doesNotMatch(source, /\b(?:import|require)\b|\bexport\b[^;]*\bfrom\s*['"]/);
  assert.match(source, /ctx\.fillRect\(/);
  assert.doesNotMatch(source, /ctx\.(?:arc|ellipse|stroke|rotate|drawImage|create\w+Gradient)\(/);
});

// Node 24 可直接加载纯 TS。旧版 Node 保留静态检查，无需临时编译或安装测试工具。
const engine = process.features.typescript ? await import(url.href) : null;
const run = engine ? test : test.skip;

// 只提供允许使用的 Canvas 操作，记录每笔绘制时的状态，防止取整、图层或变换回归。
function draw(fx) {
  const calls = [];
  const stack = [];
  const initial = { globalAlpha: 0.8, fillStyle: '#000', imageSmoothingEnabled: true, transform: [2, 0, 0, 2, 4, -2] };
  const ctx = {
    ...initial,
    canvas: { width: 640, height: 220 },
    save() {
      const { globalAlpha, fillStyle, imageSmoothingEnabled, transform } = this;
      stack.push({ globalAlpha, fillStyle, imageSmoothingEnabled, transform });
    },
    restore() { Object.assign(this, stack.pop()); },
    setTransform(...values) { this.transform = values; },
    fillRect(x, y, w, h) {
      assert.ok([x, y, w, h].every(Number.isInteger) && w > 0 && h > 0);
      assert.equal(this.imageSmoothingEnabled, false);
      assert.ok(this.globalAlpha >= 0 && this.globalAlpha <= 1);
      calls.push({ x, y, w, h, color: this.fillStyle, alpha: this.globalAlpha, transform: this.transform });
    },
  };
  engine.renderPixelFx(ctx, fx);
  assert.equal(stack.length, 0);
  for (const key of Object.keys(initial)) assert.deepEqual(ctx[key], initial[key]);
  return calls;
}

run('连击和 KO 共用固定对象池，过载保留新效果，到期全部回收', () => {
  const fx = engine.createPixelFx();
  const pool = new Set(fx.pool);
  const live = fx.particles;
  assert.equal(pool.size, limit);
  for (let i = 0; i < 10; i++) {
    engine.spawnPixelBurst(fx, 10, 20, { count: 1e6 });
    engine.spawnPixelShatter(fx, 10, 20);
    engine.spawnPixelSlash(fx, 10, 20);
    engine.spawnPixelShockwave(fx, 10, 20);
    engine.spawnPixelTrail(fx, 10, 20, { color: '#abc', size: 6 });
    assert.equal(live.length, limit);
    assert.deepEqual(new Set(live), pool);
    assert.equal(fx.pool.length, 0);
    engine.stepPixelFx(fx, 1 / 60);
  }
  const last = draw(fx).at(-1);
  assert.equal(last.color, '#abc');
  assert.equal(last.w, 6);
  for (let i = 0; i < 60; i++) engine.stepPixelFx(fx, 1 / 60, 90);
  assert.equal(fx.particles, live);
  assert.deepEqual(draw(fx), []);
  assert.equal(new Set(fx.pool).size, limit);
  assert.ok(fx.pool.every(p => pool.has(p)));
});

run('命中参数、时间钳制、落地和寿命', () => {
  const fx = engine.createPixelFx();
  engine.spawnPixelBurst(fx, 8.25, 5.25, { count: 1, colors: ['#f80'], speed: 0, gravity: 1600, size: 4, life: 0.1 });
  const start = draw(fx);
  assert.equal(start.length, 1);
  assert.equal(start[0].color, '#f80');
  assert.equal(start[0].w, 4);
  for (const dt of [-1, 0, NaN, Infinity]) engine.stepPixelFx(fx, dt);
  assert.deepEqual(draw(fx), start);
  engine.stepPixelFx(fx, 10, 8);
  const [hit] = draw(fx);
  // 边长由偶数缩到奇数时，中心对齐整数像素边界会产生半像素误差。
  assert.ok(Math.abs(hit.x + hit.w / 2 - 8.25) <= 0.5);
  assert.ok(hit.y > start[0].y && hit.y + hit.h <= 8);
  assert.equal(hit.alpha, start[0].alpha / 2);
  engine.stepPixelFx(fx, 0.05);
  assert.deepEqual(draw(fx), []);
});

run('相同分镜种子可复现碎裂，重复绘制不推进模拟', () => {
  const fx = engine.createPixelFx();
  function replay(seed) {
    engine.resetPixelFx(fx, seed);
    engine.spawnPixelShatter(fx, 50, 50, { count: 20, colors: ['#fd0'] });
    engine.stepPixelFx(fx, 0.05, 60);
    return draw(fx);
  }
  const frame = replay(42);
  assert.equal(frame.length, 20);
  assert.ok(frame.every(p => p.color === '#fd0' && p.w === p.h && p.y + p.h <= 60));
  assert.deepEqual(draw(fx), frame);
  assert.deepEqual(replay(42), frame);
  assert.notDeepEqual(replay(43), frame);
});

run('斩击沿指定方向，冲击波空心外扩，所有图元均为整数方块', () => {
  const fx = engine.createPixelFx();
  engine.spawnPixelSlash(fx, 50, 50, { color: '#fff', angle: 0, width: 5, length: 60 });
  engine.spawnPixelShockwave(fx, 50, 50, { color: '#fc0', width: 4, maxRadius: 32 });
  const radius = frame => Math.max(...frame.filter(p => p.color === '#fc0').map(p => p.x + p.w / 2 - 50));
  const initial = radius(draw(fx));
  engine.stepPixelFx(fx, 0.05);
  engine.stepPixelFx(fx, 0.05);
  const frame = draw(fx);
  assert.ok(frame.every(p => p.w === p.h));
  const slash = frame.filter(p => p.color === '#fff');
  assert.ok(slash.at(-1).x - slash[0].x >= 55);
  assert.ok(slash.every(p => Math.abs(p.y - 50) < 10));
  const ring = frame.filter(p => p.color === '#fc0');
  assert.ok(ring.length >= 8 && initial < radius(frame) && radius(frame) <= 32);
  assert.ok(ring.every(p => Math.hypot(p.x + 2 - 50, p.y + 2 - 50) > initial));
});

run('震屏偏移同帧稳定，闪白最后覆盖全画布，两者衰减归零', () => {
  const fx = engine.createPixelFx();
  engine.spawnPixelTrail(fx, 8.8, 10.1);
  engine.triggerPixelShake(fx, 6);
  engine.triggerPixelFlash(fx, 0.75, '#ffe');
  const offset = { ...engine.getPixelShakeOffset(fx) };
  assert.deepEqual(offset, { x: 6, y: 0 });
  const [trail, flash] = draw(fx);
  assert.deepEqual(trail.transform, [2, 0, 0, 2, 4, -2]);
  assert.deepEqual(flash, { x: 0, y: 0, w: 640, h: 220, color: '#ffe', alpha: 0.8 * 0.75, transform: [1, 0, 0, 1, 0, 0] });
  assert.deepEqual(engine.getPixelShakeOffset(fx), offset);
  engine.stepPixelFx(fx, 1 / 60);
  assert.ok(draw(fx).at(-1).alpha < flash.alpha);
  assert.notDeepEqual(engine.getPixelShakeOffset(fx), offset);
  for (let i = 0; i < 20; i++) engine.stepPixelFx(fx, 1 / 60);
  assert.deepEqual(engine.getPixelShakeOffset(fx), { x: 0, y: 0 });
  assert.deepEqual(draw(fx), []);
});

run('轻击在 20fps 下仍有闪白，换轮立即清空所有效果', () => {
  const fx = engine.createPixelFx();
  engine.triggerPixelFlash(fx, 0.1);
  engine.stepPixelFx(fx, 1 / 20);
  const [flash] = draw(fx);
  assert.ok(flash.alpha > 0 && flash.alpha < 0.1);
  engine.triggerPixelShake(fx, 4);
  engine.spawnPixelBurst(fx, 12, 20);
  engine.resetPixelFx(fx);
  assert.deepEqual(engine.getPixelShakeOffset(fx), { x: 0, y: 0 });
  assert.equal(fx.pool.length, limit);
  assert.deepEqual(draw(fx), []);
});

run('减弱动态立即关闭闪白和震屏，已有粒子、新爆发及连续残影均减半', () => {
  const fx = engine.createPixelFx();
  engine.spawnPixelBurst(fx, 0, 0, { count: limit });
  engine.triggerPixelShake(fx, 4);
  engine.triggerPixelFlash(fx);
  engine.setPixelFxReducedMotion(fx, true);
  engine.setPixelFxReducedMotion(fx, true);
  assert.equal(draw(fx).length, limit / 2);
  assert.deepEqual(engine.getPixelShakeOffset(fx), { x: 0, y: 0 });
  engine.resetPixelFx(fx);
  engine.triggerPixelShake(fx, 6);
  engine.triggerPixelFlash(fx);
  assert.deepEqual(draw(fx), []);
  assert.deepEqual(engine.getPixelShakeOffset(fx), { x: 0, y: 0 });
  engine.spawnPixelBurst(fx, 0, 0, { count: 10 });
  engine.spawnPixelShatter(fx, 0, 0, { count: 12 });
  for (let i = 0; i < 8; i++) engine.spawnPixelTrail(fx, i, i);
  assert.equal(draw(fx).length, 5 + 6 + 4);
  engine.spawnPixelShatter(fx, 0, 0, { count: 1000 });
  assert.equal(draw(fx).length, limit / 2);
  engine.setPixelFxReducedMotion(fx, false);
  engine.resetPixelFx(fx);
  engine.spawnPixelBurst(fx, 0, 0, { count: 10 });
  assert.equal(draw(fx).length, 10);
});
