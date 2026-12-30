import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

const ROOT = process.cwd();

let server;
let stage;
let SubjectBookArt;
let renderSvelte;

before(async () => {
  server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-book-stage',
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false, watch: null },
    appType: 'custom',
    plugins: [svelte()],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['node', 'module', 'import', 'default'] } },
  });
  stage = await server.ssrLoadModule('/src/client/lib/book-stage.ts');
  SubjectBookArt = (await server.ssrLoadModule('/src/client/components/SubjectBookArt.svelte')).default;
  renderSvelte = (await server.ssrLoadModule('svelte/server')).render;
});

after(async () => {
  if (server) await server.close();
});

describe('isLoopingStage & normalizeStageIndex', () => {
  test('loops only when subject count is at least 5', () => {
    for (const n of [-2, 0, 1, 2, 3, 4, Number.NaN]) {
      assert.equal(stage.isLoopingStage(n), false, `count=${n} should not loop`);
    }
    for (const n of [5, 6, 7, 12]) {
      assert.equal(stage.isLoopingStage(n), true, `count=${n} should loop`);
    }
  });

  test('normalizes empty, bounded, and circular cursors without -0 or NaN', () => {
    assert.equal(stage.normalizeStageIndex(0, 0), 0);
    assert.equal(stage.normalizeStageIndex(-3, 0), 0);
    assert.equal(stage.normalizeStageIndex(Number.NaN, 5), 0);

    // Bounded counts 1..4 clamp inside [0, count - 1]
    assert.equal(stage.normalizeStageIndex(0, 1), 0);
    assert.equal(stage.normalizeStageIndex(5, 1), 0);
    assert.equal(stage.normalizeStageIndex(-1, 3), 0);
    assert.equal(stage.normalizeStageIndex(2, 3), 2);
    assert.equal(stage.normalizeStageIndex(7, 4), 3);

    // Circular counts >= 5 wrap modulo count including negative cursors
    assert.equal(stage.normalizeStageIndex(0, 5), 0);
    assert.equal(stage.normalizeStageIndex(5, 5), 0);
    assert.equal(stage.normalizeStageIndex(-1, 5), 4);
    assert.equal(stage.normalizeStageIndex(-5, 5), 0);
    assert.equal(Object.is(stage.normalizeStageIndex(-5, 5), 0), true);
    assert.equal(stage.normalizeStageIndex(-6, 5), 4);
    assert.equal(stage.normalizeStageIndex(13, 7), 6);
  });
});

describe('computeStageSlots', () => {
  test('handles counts 0 and 1 cleanly', () => {
    assert.deepEqual(stage.computeStageSlots(0, 0), []);
    assert.deepEqual(stage.computeStageSlots(0, 1), [{ key: 0, offset: 0, index: 0 }]);
    assert.deepEqual(stage.computeStageSlots(4, 1), [{ key: 0, offset: 0, index: 0 }]);
  });

  test('renders bounded non-duplicating slots for counts 2, 3, and 4', () => {
    // count = 2
    assert.deepEqual(stage.computeStageSlots(0, 2), [
      { key: 0, offset: 0, index: 0 },
      { key: 1, offset: 1, index: 1 },
    ]);
    assert.deepEqual(stage.computeStageSlots(1, 2), [
      { key: 0, offset: -1, index: 0 },
      { key: 1, offset: 0, index: 1 },
    ]);

    // count = 3
    assert.deepEqual(stage.computeStageSlots(0, 3), [
      { key: 0, offset: 0, index: 0 },
      { key: 1, offset: 1, index: 1 },
      { key: 2, offset: 2, index: 2 },
    ]);
    assert.deepEqual(stage.computeStageSlots(1, 3), [
      { key: 0, offset: -1, index: 0 },
      { key: 1, offset: 0, index: 1 },
      { key: 2, offset: 1, index: 2 },
    ]);
    assert.deepEqual(stage.computeStageSlots(2, 3), [
      { key: 0, offset: -2, index: 0 },
      { key: 1, offset: -1, index: 1 },
      { key: 2, offset: 0, index: 2 },
    ]);

    // count = 4
    assert.deepEqual(stage.computeStageSlots(3, 4), [
      { key: 1, offset: -2, index: 1 },
      { key: 2, offset: -1, index: 2 },
      { key: 3, offset: 0, index: 3 },
    ]);

    // Zero duplicate indices across all cursors for bounded counts 2..4
    for (const count of [2, 3, 4]) {
      for (let cursor = -2; cursor <= count + 2; cursor++) {
        const slots = stage.computeStageSlots(cursor, count);
        const indices = slots.map((s) => s.index);
        assert.equal(new Set(indices).size, indices.length, `duplicate index for count=${count}, cursor=${cursor}`);
        for (const idx of indices) {
          assert.ok(idx >= 0 && idx < count);
        }
      }
    }
  });

  test('renders 5 circular slots with continuous keys for counts 5, 6, and 7+', () => {
    const slots5Zero = stage.computeStageSlots(0, 5);
    assert.deepEqual(
      slots5Zero,
      [
        { key: -2, offset: -2, index: 3 },
        { key: -1, offset: -1, index: 4 },
        { key: 0, offset: 0, index: 0 },
        { key: 1, offset: 1, index: 1 },
        { key: 2, offset: 2, index: 2 },
      ]
    );

    const slots5Neg = stage.computeStageSlots(-1, 5);
    assert.deepEqual(
      slots5Neg,
      [
        { key: -3, offset: -2, index: 2 },
        { key: -2, offset: -1, index: 3 },
        { key: -1, offset: 0, index: 4 },
        { key: 0, offset: 1, index: 0 },
        { key: 1, offset: 2, index: 1 },
      ]
    );

    for (const count of [5, 6, 7, 10]) {
      for (const cursor of [-9, -1, 0, 3, 14]) {
        const slots = stage.computeStageSlots(cursor, count);
        assert.equal(slots.length, 5);
        assert.deepEqual(slots.map((s) => s.offset), [-2, -1, 0, 1, 2]);
        assert.deepEqual(slots.map((s) => s.key), [-2, -1, 0, 1, 2].map((o) => cursor + o));
        const indices = slots.map((s) => s.index);
        assert.equal(new Set(indices).size, 5);
      }
    }
  });
});

describe('clampOrStepCursor & computeStepDelta', () => {
  test('clamps bounded counts and steps freely on looping counts', () => {
    assert.equal(stage.clampOrStepCursor(0, 1, 0), 0);
    assert.equal(stage.clampOrStepCursor(0, 1, 1), 0);
    assert.equal(stage.clampOrStepCursor(0, -1, 4), 0);
    assert.equal(stage.clampOrStepCursor(3, 1, 4), 3);
    assert.equal(stage.clampOrStepCursor(1, 2, 4), 3);

    assert.equal(stage.clampOrStepCursor(0, -1, 5), -1);
    assert.equal(stage.clampOrStepCursor(4, 1, 5), 5);
    assert.equal(stage.clampOrStepCursor(-1, 1, 5), 0);
  });

  test('computes linear delta for bounded stages and general shortest path for circular stages', () => {
    assert.equal(stage.computeStepDelta(0, 0, 0), 0);
    assert.equal(stage.computeStepDelta(0, 0, 1), 0);

    // Bounded count = 4
    assert.equal(stage.computeStepDelta(0, 3, 4), 3);
    assert.equal(stage.computeStepDelta(3, 1, 4), -2);
    assert.equal(stage.computeStepDelta(2, 2, 4), 0);

    // Looping count = 5
    assert.equal(stage.computeStepDelta(0, 4, 5), -1);
    assert.equal(stage.computeStepDelta(4, 0, 5), 1);

    // Looping count = 6 (even half-circle)
    assert.equal(stage.computeStepDelta(0, 5, 6), -1);
    const half6 = stage.computeStepDelta(1, 4, 6);
    assert.ok(half6 === 3 || half6 === -3, `expected ±3 for 1->4 in 6, got ${half6}`);

    // Looping count = 7
    assert.equal(stage.computeStepDelta(0, 5, 7), -2);
    assert.equal(stage.computeStepDelta(6, 1, 7), 2);

    // Exhaustive shortest-path invariant for arbitrary looping counts
    for (const count of [5, 6, 7, 8, 11]) {
      const maxSteps = Math.floor(count / 2);
      for (let from = 0; from < count; from++) {
        for (let to = 0; to < count; to++) {
          const delta = stage.computeStepDelta(from, to, count);
          assert.ok(Math.abs(delta) <= maxSteps, `non-shortest delta ${delta} for ${from}->${to} (n=${count})`);
          assert.equal(stage.normalizeStageIndex(from + delta, count), to);
        }
      }
    }
  });
});

describe('reconcileActiveSubjectCursor', () => {
  test('handles empty list and null activeSubjectId', () => {
    assert.deepEqual(stage.reconcileActiveSubjectCursor([], 'sqt', 2), { cursor: 0, activeId: null });
    assert.deepEqual(stage.reconcileActiveSubjectCursor(['a', 'b', 'c'], null, 2), { cursor: 0, activeId: 'a' });
  });

  test('keeps active subject pinned via shortest step across reorders', () => {
    const res = stage.reconcileActiveSubjectCursor(['c', 'a', 'b', 'd', 'e'], 'b', 1);
    assert.deepEqual(res, { cursor: 2, activeId: 'b' });

    // Wrap across seam via shortest path (-1 instead of +4)
    const seamRes = stage.reconcileActiveSubjectCursor(['a', 'b', 'c', 'd', 'e'], 'e', 0);
    assert.deepEqual(seamRes, { cursor: -1, activeId: 'e' });
    assert.equal(stage.normalizeStageIndex(seamRes.cursor, 5), 4);
  });

  test('falls back to index 0 when active subject is removed or hidden', () => {
    const removed = stage.reconcileActiveSubjectCursor(['a', 'b', 'c', 'd', 'e'], 'deleted', 3);
    assert.deepEqual(removed, { cursor: 0, activeId: 'a' });
  });

  test('re-anchors cursor cleanly when shrinking from looping to bounded', () => {
    const shrunk = stage.reconcileActiveSubjectCursor(['a', 'b', 'c'], 'c', 7);
    assert.deepEqual(shrunk, { cursor: 2, activeId: 'c' });
  });
});

describe('interpolateSlotTransform', () => {
  test('produces exact anchor transforms at dragProgress = 0', () => {
    const center = stage.interpolateSlotTransform(0, 0);
    assert.equal(center.xPct, 0);
    assert.equal(center.yPct, 0);
    assert.equal(center.scale, 1);
    assert.equal(center.yawDeg, -5);
    assert.equal(center.opacity, 1);
    assert.equal(center.zIndex, 5);

    const left1 = stage.interpolateSlotTransform(-1, 0);
    const right1 = stage.interpolateSlotTransform(1, 0);
    assert.equal(left1.xPct, -right1.xPct);
    assert.ok(right1.xPct > 0);
    assert.ok(right1.scale < 1 && left1.scale === right1.scale);
    assert.ok(right1.opacity < 1 && left1.opacity === right1.opacity);
    assert.ok(right1.zIndex < 5 && left1.zIndex === right1.zIndex);

    const left2 = stage.interpolateSlotTransform(-2, 0);
    const right2 = stage.interpolateSlotTransform(2, 0);
    assert.equal(left2.xPct, -right2.xPct);
    assert.ok(right2.xPct > right1.xPct);
    assert.ok(right2.scale < right1.scale);
    assert.ok(right2.opacity < right1.opacity);
    assert.ok(right2.zIndex < right1.zIndex);
  });

  test('interpolates continuously across dragProgress ±0.5 and ±1', () => {
    const promotedFromRight = stage.interpolateSlotTransform(1, -1);
    assert.equal(promotedFromRight.xPct, 0);
    assert.equal(promotedFromRight.yPct, 0);
    assert.equal(promotedFromRight.scale, 1);
    assert.equal(promotedFromRight.yawDeg, -5);
    assert.equal(promotedFromRight.opacity, 1);
    assert.equal(promotedFromRight.zIndex, 5);

    const promotedFromLeft = stage.interpolateSlotTransform(-1, 1);
    assert.equal(promotedFromLeft.xPct, 0);
    assert.equal(promotedFromLeft.scale, 1);
    assert.equal(promotedFromLeft.yawDeg, -5);

    const halfRight = stage.interpolateSlotTransform(0, 0.5);
    assert.ok(halfRight.xPct > 0);
    assert.ok(halfRight.scale > 0.84 && halfRight.scale < 1, `expected scale in (0.84, 1), got ${halfRight.scale}`);

    const halfLeft = stage.interpolateSlotTransform(0, -0.5);
    assert.ok(halfLeft.xPct < 0);
    assert.ok(halfLeft.scale > 0.84 && halfLeft.scale < 1);
  });
});

describe('resolveDragStep', () => {
  test('distinguishes jitter, distance drag, quick flick, and sub-minimum flick', () => {
    assert.equal(stage.resolveDragStep(6, 0.05, 220), 0);
    assert.equal(stage.resolveDragStep(-70, -0.1, 220), 1);
    assert.equal(stage.resolveDragStep(70, 0.1, 220), -1);
    assert.equal(stage.resolveDragStep(18, 0.6, 260), -1);
    assert.equal(stage.resolveDragStep(-18, -0.6, 260), 1);
    assert.equal(stage.resolveDragStep(5, 0.8, 260), 0);
    assert.equal(stage.resolveDragStep(-20, 0.6, 220), 0);
  });
});

describe('createWheelStepper', () => {
  test('steps on normal mouse wheel notch and scales deltaMode 1 & 2', () => {
    const stepper = stage.createWheelStepper();
    assert.equal(stepper.feed(0, 100, 0, 0), 1);

    stepper.reset();
    assert.equal(stepper.feed(0, 3, 1, 0), 1);

    stepper.reset();
    assert.equal(stepper.feed(0, -1, 2, 0), -1);
  });

  test('suppresses decaying trackpad inertia tail so one flick advances exactly once', () => {
    const stepper = stage.createWheelStepper();
    const deltas = [50, 40, 30, 22, 15, 10, 8, 4];
    const results = deltas.map((dy, i) => stepper.feed(0, dy, 0, i * 16));
    assert.deepEqual(results, [1, 0, 0, 0, 0, 0, 0, 0]);
  });

  test('absorbs single-flick acceleration crest and still accepts fresh impulse spike after decay', () => {
    const stepper = stage.createWheelStepper();
    // Single flick ramping up then decaying
    const ramp = [20, 45, 70, 55, 35, 20];
    const rampResults = ramp.map((dy, i) => stepper.feed(0, dy, 0, i * 16));
    assert.equal(rampResults.filter((r) => r !== 0).length, 1);

    // Fresh deliberate impulse spike after decay triggers immediately
    assert.equal(stepper.feed(0, 55, 0, 112), 1);
  });

  test('steps immediately on direction reversal and after silence pause', () => {
    const stepper = stage.createWheelStepper();
    assert.equal(stepper.feed(0, 50, 0, 0), 1);
    assert.equal(stepper.feed(0, -55, 0, 200), -1);

    // Immediate mid-gesture opposite swipe (no 200ms wait)
    assert.equal(stepper.feed(0, 55, 0, 232), 1);

    // Same direction after > 160ms silence steps again
    assert.equal(stepper.feed(0, 100, 0, 410), 1);

    // Horizontal swipe dominant axis
    stepper.reset();
    assert.equal(stepper.feed(-55, 4, 0, 0), -1);
  });

  test('steps continuously on rapid constant mouse-wheel notches without locking up', () => {
    // Pixel-mode desktop notched wheel at 100ms intervals
    const pxStepper = stage.createWheelStepper();
    const pxResults = [0, 100, 200, 300].map((t) => pxStepper.feed(0, 100, 0, t));
    assert.deepEqual(pxResults, [1, 1, 1, 1]);

    const revResults = [0, 95, 190, 285].map((t) => pxStepper.feed(0, -100, 0, 500 + t));
    assert.deepEqual(revResults, [-1, -1, -1, -1]);

    // Line-mode mouse wheel (deltaMode = 1, dy = 3 -> 48px) at 100ms intervals
    const lineStepper = stage.createWheelStepper();
    const lineResults = [0, 100, 200, 300].map((t) => lineStepper.feed(0, 3, 1, t));
    assert.deepEqual(lineResults, [1, 1, 1, 1]);

    // Heavy decaying trackpad inertia tail (> threshold after 80ms) must still fire only once
    const heavyInertia = stage.createWheelStepper();
    const heavyDeltas = [120, 90, 70, 55, 48, 36, 24];
    const heavyResults = heavyDeltas.map((dy, i) => heavyInertia.feed(0, dy, 0, i * 16));
    assert.deepEqual(heavyResults, [1, 0, 0, 0, 0, 0, 0]);
  });
});

describe('pickSubjectEmblemVariant', () => {
  test('maps known subject IDs directly and unknown IDs deterministically to geometric fallbacks', () => {
    for (const id of ['sqt', 'coa', 'javaee', 'maogai', 'cloud']) {
      assert.equal(stage.pickSubjectEmblemVariant(id), id);
      assert.equal(stage.pickSubjectEmblemVariant(` ${id.toUpperCase()} `), id);
    }

    const fallbacks = new Set(['geo-rings', 'geo-lattice', 'geo-prism']);
    const observed = new Set();
    for (const unknown of ['dip', 'custom-1', 'custom-2', 'os', 'net', 'algo', 'db', 'ml', '']) {
      const v1 = stage.pickSubjectEmblemVariant(unknown);
      const v2 = stage.pickSubjectEmblemVariant(unknown);
      assert.equal(v1, v2, `emblem must be deterministic for "${unknown}"`);
      assert.ok(fallbacks.has(v1), `unexpected fallback "${v1}" for "${unknown}"`);
      observed.add(v1);
    }
    assert.equal(observed.size, 3, 'fallback hash should span all 3 geometric variants');
  });
});

describe('SubjectBookArt.svelte clean-room contract', () => {
  test('implements Svelte 5 Runes clean-room hairline SVG for all 8 variants with zero forbidden strings', () => {
    const artPath = resolve(ROOT, 'src/client/components/SubjectBookArt.svelte');
    const source = readFileSync(artPath, 'utf8');

    // Svelte 5 Runes only
    assert.match(source, /\$props\s*\(/);
    assert.match(source, /\$derived\s*\(/);
    assert.doesNotMatch(source, /\bexport\s+let\b/);
    assert.doesNotMatch(source, /\$:/);
    assert.doesNotMatch(source, /createEventDispatcher/);

    // Required SVG root attributes
    assert.ok(source.includes('viewBox="0 0 180 112"'));
    assert.ok(source.includes('fill="none"'));
    assert.ok(source.includes('stroke="currentColor"'));
    assert.ok(source.includes('aria-hidden="true"'));

    // All 8 variants present
    for (const variant of [
      'sqt',
      'coa',
      'javaee',
      'maogai',
      'cloud',
      'geo-rings',
      'geo-lattice',
      'geo-prism',
    ]) {
      assert.ok(source.includes(`'${variant}'`), `SubjectBookArt.svelte must handle variant '${variant}'`);
    }

    // Zero <text> elements and zero hardcoded external palette colors
    assert.doesNotMatch(source, /<text\b/i);
    assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(source, /\brgba?\s*\(/i);
    assert.doesNotMatch(source, /\bhsla?\s*\(/i);

    // Zero forbidden filler strings
    const forbidden = [
      'EXAM HUB',
      'VOL.',
      '纸上万象',
      'THE COLLECTION',
      '互动展厅',
      '滚轮 / ← →',
      '左右滑动',
      '试读一题',
      '不计入学习进度',
      'Cloud Computing',
      'Computer Architecture',
      'Enterprise Java',
      'Theory & Practice',
      'Software Testing',
      'LaunchArt',
    ];
    for (const word of forbidden) {
      assert.equal(source.includes(word), false, `forbidden string "${word}" found in SubjectBookArt.svelte`);
    }
  });

  test('renders distinct clean-room SVG geometry for all 8 emblem variants', () => {
    const sampleIds = [
      'sqt',
      'coa',
      'javaee',
      'maogai',
      'cloud',
      'dip',
      'custom-1',
      'custom-2',
      'os',
      'net',
      'algo',
      'db',
      'ml',
      '',
    ];
    const renderedByVariant = new Map();

    for (const subjectId of sampleIds) {
      const variant = stage.pickSubjectEmblemVariant(subjectId);
      const { body } = renderSvelte(SubjectBookArt, { props: { subjectId } });
      assert.ok(body.includes('viewBox="0 0 180 112"'));
      assert.ok(body.includes('fill="none"'));
      assert.ok(body.includes('stroke="currentColor"'));
      assert.ok(body.includes('aria-hidden="true"'));
      assert.ok(body.includes(`data-emblem="${variant}"`));
      assert.match(body, /<(?:path|circle|rect|polygon)\b/);
      assert.doesNotMatch(body, /<text\b/i);
      renderedByVariant.set(variant, body);
    }

    assert.equal(renderedByVariant.size, 8, 'all 8 emblem variants must render');
    assert.equal(new Set(renderedByVariant.values()).size, 8, 'each emblem variant must have distinct SVG markup');
  });
});
