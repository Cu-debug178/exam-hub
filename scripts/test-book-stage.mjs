import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

const ROOT = process.cwd();

const FORBIDDEN_FILLER_STRINGS = [
  'EXAM HUB',
  'VOL.',
  'Vol.',
  '纸上万象',
  'THE COLLECTION',
  '互动展厅',
  '个人学习图书馆',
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

const SAMPLE_SUBJECTS = [
  {
    id: 'sqt',
    name: '软件质量测试',
    shortName: '软测',
    description: '主库 489 题，支持期末真题配比随机组卷',
    banks: [
      {
        id: 'sqt-401',
        title: '软件质量测试 · 全题型精选题库',
        file: '/banks/sqt-401.json',
        questionCount: 489,
        hasExamBlueprint: true,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: 150, multi: 74, judge: 110, short: 150, application: 5 },
      },
    ],
  },
  {
    id: 'coa',
    name: '计算机组成原理',
    shortName: '计组',
    description: '主库 656 题（含连线题）',
    banks: [
      {
        id: 'coa-exam',
        title: '计算机组成原理 · 期末考纲题库',
        file: '/banks/coa-exam.json',
        questionCount: 656,
        hasExamBlueprint: true,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: 339, judge: 132, blank: 4, matching: 24, short: 70, application: 87 },
      },
    ],
  },
  {
    id: 'javaee',
    name: 'JavaEE',
    shortName: 'JavaEE',
    description: '主库 482 题，含分录题与固定模拟卷',
    banks: [
      {
        id: 'javaee-exam',
        title: 'JavaWeb 主库',
        file: '/banks/javaee-exam.json',
        questionCount: 482,
        hasExamBlueprint: false,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: 138, judge: 241, blank: 94, fenlu: 3, 'ai-supplement': 6 },
      },
    ],
  },
  {
    id: 'maogai',
    name: '毛泽东思想和中国特色社会主义理论体系概论',
    shortName: '毛概',
    description: '主库 486 题',
    banks: [
      {
        id: 'maogai-exam',
        title: '毛概主库',
        file: '/banks/maogai-exam.json',
        questionCount: 486,
        hasExamBlueprint: false,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: 274, multi: 187, short: 25 },
      },
    ],
  },
  {
    id: 'cloud',
    name: '云计算技术',
    shortName: '云计算',
    description: '单元测试 1～4',
    banks: [
      {
        id: 'cloud-exam',
        title: '云计算技术主库',
        file: '/banks/cloud-exam.json',
        questionCount: 206,
        hasExamBlueprint: false,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: 90, judge: 27, blank: 29, short: 35, application: 25 },
      },
    ],
  },
  {
    id: 'dip',
    name: '数字图像处理',
    shortName: '数图',
    description: '密钥激活科目',
    banks: [
      {
        id: 'dip-exam',
        title: '数字图像处理主库',
        file: '/banks/dip-exam.json',
        questionCount: 180,
        hasExamBlueprint: false,
        loadMode: 'api',
        contentVersion: 'v1',
        typeCounts: { single: 100, judge: 40, short: 40 },
      },
    ],
  },
  {
    id: 'custom-os',
    name: '操作系统原理',
    shortName: '操作系统',
    description: '新增扩展科目',
    banks: [
      {
        id: 'os-exam',
        title: '操作系统主库',
        file: '/banks/os-exam.json',
        questionCount: 310,
        hasExamBlueprint: false,
        loadMode: 'static',
        contentVersion: 'v1',
        typeCounts: { single: 160, multi: 50, short: 100 },
      },
    ],
  },
];

function makeStats(subject) {
  const total = subject.banks.reduce((sum, b) => sum + b.questionCount, 0);
  const answered = Math.min(total, Math.round(total * 0.42));
  const correct = Math.round(answered * 0.85);
  const mistakes = Math.max(0, answered - correct);
  const mastered = Math.round(correct * 0.6);
  const pct = total > 0 ? Math.round((answered / total) * 100) : 0;
  return { total, answered, correct, mistakes, mastered, pct };
}

function assertSvelte5RunesOnly(source, label) {
  assert.match(source, /\$props\s*\(/, `${label} must use $props()`);
  assert.doesNotMatch(source, /\bexport\s+let\b/, `${label} must not use Svelte 4 export let`);
  assert.doesNotMatch(source, /\$:/, `${label} must not use Svelte 4 $:`);
  assert.doesNotMatch(source, /createEventDispatcher/, `${label} must not use createEventDispatcher`);
}

function assertNoForbiddenCopy(text, label) {
  for (const word of FORBIDDEN_FILLER_STRINGS) {
    assert.equal(text.includes(word), false, `forbidden string "${word}" found in ${label}`);
  }
}

let server;
let stage;
let editions;
let SubjectBookArt;
let BookPlate;
let BookCover;
let BookSpread;
let HomeBookshelf;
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
  editions = await server.ssrLoadModule('/src/client/lib/book-editions.ts');
  SubjectBookArt = (await server.ssrLoadModule('/src/client/components/SubjectBookArt.svelte')).default;
  BookPlate = (await server.ssrLoadModule('/src/client/components/BookPlate.svelte')).default;
  BookCover = (await server.ssrLoadModule('/src/client/components/BookCover.svelte')).default;
  BookSpread = (await server.ssrLoadModule('/src/client/components/BookSpread.svelte')).default;
  HomeBookshelf = (await server.ssrLoadModule('/src/client/components/HomeBookshelf.svelte')).default;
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
    assert.deepEqual(stage.computeStageSlots(0, 2), [
      { key: 0, offset: 0, index: 0 },
      { key: 1, offset: 1, index: 1 },
    ]);
    assert.deepEqual(stage.computeStageSlots(1, 2), [
      { key: 0, offset: -1, index: 0 },
      { key: 1, offset: 0, index: 1 },
    ]);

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

    assert.deepEqual(stage.computeStageSlots(3, 4), [
      { key: 1, offset: -2, index: 1 },
      { key: 2, offset: -1, index: 2 },
      { key: 3, offset: 0, index: 3 },
    ]);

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
    assert.deepEqual(slots5Zero, [
      { key: -2, offset: -2, index: 3 },
      { key: -1, offset: -1, index: 4 },
      { key: 0, offset: 0, index: 0 },
      { key: 1, offset: 1, index: 1 },
      { key: 2, offset: 2, index: 2 },
    ]);

    const slots5Neg = stage.computeStageSlots(-1, 5);
    assert.deepEqual(slots5Neg, [
      { key: -3, offset: -2, index: 2 },
      { key: -2, offset: -1, index: 3 },
      { key: -1, offset: 0, index: 4 },
      { key: 0, offset: 1, index: 0 },
      { key: 1, offset: 2, index: 1 },
    ]);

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

    assert.equal(stage.computeStepDelta(0, 3, 4), 3);
    assert.equal(stage.computeStepDelta(3, 1, 4), -2);
    assert.equal(stage.computeStepDelta(2, 2, 4), 0);

    assert.equal(stage.computeStepDelta(0, 4, 5), -1);
    assert.equal(stage.computeStepDelta(4, 0, 5), 1);

    assert.equal(stage.computeStepDelta(0, 5, 6), -1);
    const half6 = stage.computeStepDelta(1, 4, 6);
    assert.ok(half6 === 3 || half6 === -3, `expected ±3 for 1->4 in 6, got ${half6}`);

    assert.equal(stage.computeStepDelta(0, 5, 7), -2);
    assert.equal(stage.computeStepDelta(6, 1, 7), 2);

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

describe('createWheelStepper (crisp 28px threshold)', () => {
  test('steps crisply at codex 28px threshold and scales deltaMode 1 & 2', () => {
    const stepper = stage.createWheelStepper();
    assert.equal(stepper.feed(0, 14, 0, 0), 0);
    assert.equal(stepper.feed(0, 14, 0, 16), 1);

    stepper.reset();
    assert.equal(stepper.feed(0, 100, 0, 0), 1);

    stepper.reset();
    assert.equal(stepper.feed(0, 2, 1, 0), 1);

    stepper.reset();
    assert.equal(stepper.feed(0, -1, 2, 0), -1);
  });

  test('suppresses decaying trackpad inertia tail so one flick advances exactly once', () => {
    const stepper = stage.createWheelStepper();
    const deltas = [50, 40, 30, 22, 15, 10, 8, 4];
    const results = deltas.map((dy, i) => stepper.feed(0, dy, 0, i * 16));
    assert.deepEqual(results, [1, 0, 0, 0, 0, 0, 0, 0]);

    const softStepper = stage.createWheelStepper();
    const softDeltas = [32, 24, 18, 12, 6];
    const softResults = softDeltas.map((dy, i) => softStepper.feed(0, dy, 0, i * 16));
    assert.deepEqual(softResults, [1, 0, 0, 0, 0]);
  });

  test('absorbs single-flick acceleration crest and still accepts fresh impulse spike after decay', () => {
    const stepper = stage.createWheelStepper();
    const ramp = [20, 45, 70, 55, 35, 20];
    const rampResults = ramp.map((dy, i) => stepper.feed(0, dy, 0, i * 16));
    assert.equal(rampResults.filter((r) => r !== 0).length, 1);

    assert.equal(stepper.feed(0, 55, 0, 112), 1);
  });

  test('steps immediately on direction reversal and after silence pause', () => {
    const stepper = stage.createWheelStepper();
    assert.equal(stepper.feed(0, 50, 0, 0), 1);
    assert.equal(stepper.feed(0, -55, 0, 200), -1);

    assert.equal(stepper.feed(0, 55, 0, 232), 1);
    assert.equal(stepper.feed(0, 100, 0, 410), 1);

    stepper.reset();
    assert.equal(stepper.feed(-30, 4, 0, 0), -1);
  });

  test('steps continuously on rapid constant mouse-wheel notches without locking up', () => {
    const pxStepper = stage.createWheelStepper();
    const pxResults = [0, 100, 200, 300].map((t) => pxStepper.feed(0, 100, 0, t));
    assert.deepEqual(pxResults, [1, 1, 1, 1]);

    const revResults = [0, 95, 190, 285].map((t) => pxStepper.feed(0, -100, 0, 500 + t));
    assert.deepEqual(revResults, [-1, -1, -1, -1]);

    const lineStepper = stage.createWheelStepper();
    const lineResults = [0, 100, 200, 300].map((t) => lineStepper.feed(0, 3, 1, t));
    assert.deepEqual(lineResults, [1, 1, 1, 1]);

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

describe('book-editions.ts', () => {
  test('returns exact 5 codex clothbound editions for core subjects', () => {
    assert.deepEqual(editions.getBookEdition('cloud', 0), {
      cloth: '#153d43',
      ink: '#fff2cf',
      foil: '#e7c185',
      spot: '#ff8750',
      plate: 'cloud',
    });
    assert.deepEqual(editions.getBookEdition('coa', 1), {
      cloth: '#ede4ce',
      ink: '#162e40',
      foil: '#254664',
      spot: '#cb492b',
      plate: 'coa',
    });
    assert.deepEqual(editions.getBookEdition('javaee', 2), {
      cloth: '#314464',
      ink: '#ffefd6',
      foil: '#b6dbea',
      spot: '#f2b85a',
      plate: 'javaee',
    });
    assert.deepEqual(editions.getBookEdition('maogai', 3), {
      cloth: '#763432',
      ink: '#fff1ce',
      foil: '#f1cb8d',
      spot: '#ffb355',
      plate: 'maogai',
    });
    assert.deepEqual(editions.getBookEdition('sqt', 4), {
      cloth: '#c65830',
      ink: '#fff5da',
      foil: '#ffe1ab',
      spot: '#332d26',
      plate: 'sqt',
    });
    assert.deepEqual(editions.getBookEdition(' SQT ', 99), editions.getBookEdition('sqt', 0));
  });

  test('deterministically maps unknown and key-activated subjects across all 3 archival fallback editions', () => {
    const allowedClothes = new Set(['#223c33', '#493852', '#3d342b']);
    const allowedPlates = new Set(['arch', 'prism', 'fan']);
    const seenPlates = new Set();

    for (const id of ['dip', 'custom-os', 'net', 'algo', 'db', 'ml', 'ai', 'compiler']) {
      const a = editions.getBookEdition(id, 0);
      const b = editions.getBookEdition(id, 7);
      assert.deepEqual(a, b, `edition for "${id}" must be stable across sort indices`);
      assert.ok(allowedClothes.has(a.cloth), `unexpected fallback cloth ${a.cloth}`);
      assert.ok(allowedPlates.has(a.plate), `unexpected fallback plate ${a.plate}`);
      seenPlates.add(a.plate);
    }
    assert.equal(seenPlates.size, 3, 'fallback hash should span all 3 archival plates');

    const vars = editions.editionStyleVars(editions.getBookEdition('cloud', 0));
    assert.equal(vars, '--cloth:#153d43;--ink:#fff2cf;--foil:#e7c185;--spot:#ff8750');
  });

  test('scales standing spine dimensions monotonically with question count', () => {
    const thin = editions.computeSpineDimensions(80, 0);
    const thick = editions.computeSpineDimensions(650, 0);
    assert.ok(thin.widthPx >= 54 && thick.widthPx > thin.widthPx);
    assert.ok(thin.heightPx >= 220 && thick.heightPx > thin.heightPx);
  });
});

describe('BookPlate.svelte SSR & craft contract', () => {
  test('renders distinct full-bleed engraved woodcut SVG for all 8 plates with zero text/hardcoded colors', () => {
    const source = readFileSync(resolve(ROOT, 'src/client/components/BookPlate.svelte'), 'utf8');
    assertSvelte5RunesOnly(source, 'BookPlate.svelte');
    assertNoForbiddenCopy(source, 'BookPlate.svelte');
    assert.doesNotMatch(source, /<text\b/i);
    assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/);

    const plates = ['cloud', 'coa', 'javaee', 'maogai', 'sqt', 'arch', 'prism', 'fan'];
    const bodies = new Set();
    for (const plate of plates) {
      const { body } = renderSvelte(BookPlate, { props: { plate } });
      assert.ok(body.includes('viewBox="0 0 360 265"'));
      assert.ok(body.includes(`data-plate="${plate}"`));
      assert.ok(body.includes('aria-hidden="true"'));
      assert.ok(body.includes('var(--spot)'), `plate ${plate} should use var(--spot)`);
      assert.doesNotMatch(body, /<text\b/i);
      bodies.add(body);
    }
    assert.equal(bodies.size, 8, 'all 8 woodcut plates must have distinct markup');
  });
});

describe('BookCover.svelte SSR & zero-filler contract', () => {
  test('renders adaptive title, plate, count, pin badge, and inline rename without filler copy', () => {
    const source = readFileSync(resolve(ROOT, 'src/client/components/BookCover.svelte'), 'utf8');
    assertSvelte5RunesOnly(source, 'BookCover.svelte');
    assertNoForbiddenCopy(source, 'BookCover.svelte');

    const maogai = SAMPLE_SUBJECTS[3];
    const edition = editions.getBookEdition(maogai.id, 3);
    const { body } = renderSvelte(BookCover, {
      props: { title: maogai.name, total: 486, edition, pinned: true },
    });
    assert.ok(body.includes('bk-binding eh-glow-surface'));
    assert.ok(body.includes('bk-cover-title is-long'));
    assert.ok(body.includes(maogai.name));
    assert.ok(body.includes('486 题'));
    assert.ok(body.includes('置顶'));
    assert.ok(body.includes('data-plate="maogai"'));
    assertNoForbiddenCopy(body, 'BookCover SSR');

    const { body: renameBody } = renderSvelte(BookCover, {
      props: {
        title: maogai.name,
        total: 486,
        edition,
        isRenaming: true,
        editingName: '毛概新名',
        renameError: '重名冲突',
      },
    });
    assert.ok(renameBody.includes('bk-cover-rename'));
    assert.ok(renameBody.includes('毛概新名'));
    assert.ok(renameBody.includes('重名冲突'));
  });
});

describe('BookSpread.svelte SSR & study dashboard contract', () => {
  test('renders 2-page spread with real stats, type chips, cover-flip leaf, and direct SPA CTAs', () => {
    const source = readFileSync(resolve(ROOT, 'src/client/components/BookSpread.svelte'), 'utf8');
    assertSvelte5RunesOnly(source, 'BookSpread.svelte');
    assertNoForbiddenCopy(source, 'BookSpread.svelte');
    assert.doesNotMatch(source, /<a\b[^>]*href=/i, 'BookSpread must use SPA callbacks, not full-page <a href>');

    const subject = SAMPLE_SUBJECTS[1]; // coa
    const edition = editions.getBookEdition(subject.id, 1);
    const stats = makeStats(subject);
    const baseProps = {
      subject,
      edition,
      stats,
      pinned: true,
      onClose: () => {},
      onOpenSubject: () => {},
      onStartPractice: () => {},
      onStartTypePractice: () => {},
    };

    const { body } = renderSvelte(BookSpread, { props: baseProps });
    assert.ok(body.includes('bk-frontispiece'));
    assert.ok(body.includes('bk-stats-page'));
    assert.ok(body.includes('bk-spread-leaf'));
    assert.ok(body.includes('class="eh-progress"'));
    assert.ok(body.includes('正确率'));
    assert.ok(body.includes('已掌握'));
    assert.ok(body.includes('待消错题'));
    assert.ok(body.includes('未做新题'));
    assert.ok(body.includes('合上书'));
    assert.ok(body.includes('开始刷题'));
    assert.ok(body.includes('科目书架'));
    assert.ok(body.includes('刷错题'));
    assert.ok(body.includes('背题'));
    assert.ok(body.includes('未做'));
    assert.ok(body.includes('连线'));
    assert.ok(body.includes('data-plate="coa"'));
    assertNoForbiddenCopy(body, 'BookSpread SSR');

    const { body: resumeBody } = renderSvelte(BookSpread, {
      props: {
        ...baseProps,
        resumeAnchor: { examId: 'coa-exam', mode: 'practice', qid: 'q-42' },
      },
    });
    assert.ok(resumeBody.includes('继续刷题'));
  });
});

describe('HomeBookshelf.svelte SSR across all 3 physical views & subject counts', () => {
  test('renders carousel, spines, and stack cleanly for 0, 1, 3, 5, and 7 subjects with zero filler copy', () => {
    const source = readFileSync(resolve(ROOT, 'src/client/components/HomeBookshelf.svelte'), 'utf8');
    assertSvelte5RunesOnly(source, 'HomeBookshelf.svelte');
    assertNoForbiddenCopy(source, 'HomeBookshelf.svelte');

    const makeProps = (viewMode, list) => ({
      viewMode,
      subjects: list,
      getStats: makeStats,
      getResumeAnchor: (s) => (s.id === 'sqt' ? { examId: 'sqt-401', mode: 'practice', qid: 'q1' } : null),
      pinnedIds: ['sqt'],
      editingOrder: false,
      isAdmin: false,
      editingSubjectId: null,
      editingName: '',
      renameSaving: false,
      renameError: '',
      onOpenSubject: () => {},
      onStartPractice: () => {},
      onStartTypePractice: () => {},
      onStartRename: () => {},
      onEditingNameChange: () => {},
      onCommitRename: () => {},
      onCancelRename: () => {},
      onContextMenu: () => {},
      onMoveSubject: () => {},
      onTogglePin: () => {},
    });

    // Empty shelf renders safely without crashing
    for (const mode of ['carousel', 'spines', 'stack']) {
      const { body } = renderSvelte(HomeBookshelf, { props: makeProps(mode, []) });
      assert.equal(body.includes('bk-shelf'), false);
    }

    // 1, 3, 5, and 7 subjects (including key-activated dip & custom-os)
    for (const n of [1, 3, 5, 7]) {
      const slice = SAMPLE_SUBJECTS.slice(0, n);

      const { body: carouselBody } = renderSvelte(HomeBookshelf, {
        props: makeProps('carousel', slice),
      });
      assert.ok(carouselBody.includes('bk-rail'));
      assert.match(carouselBody, /--drag:\s*0px/);
      assert.ok(carouselBody.includes('bk-spine'));
      assert.ok(carouselBody.includes('bk-pages'));
      assert.ok(carouselBody.includes('data-slot="0"'));
      assertNoForbiddenCopy(carouselBody, `HomeBookshelf carousel n=${n}`);

      const { body: spinesBody } = renderSvelte(HomeBookshelf, {
        props: makeProps('spines', slice),
      });
      assert.ok(spinesBody.includes('bk-spines-view'));
      assert.ok(spinesBody.includes('bk-spine-book'));
      assert.ok(spinesBody.includes('bk-spine-readout'));
      for (const s of slice) {
        assert.ok(spinesBody.includes(`data-book-id="${s.id}"`), `spines missing ${s.id}`);
      }
      assertNoForbiddenCopy(spinesBody, `HomeBookshelf spines n=${n}`);

      const { body: stackBody } = renderSvelte(HomeBookshelf, {
        props: makeProps('stack', slice),
      });
      assert.ok(stackBody.includes('bk-stack-deck'));
      assert.ok(stackBody.includes('bk-stack-card'));
      for (const s of slice) {
        assert.ok(stackBody.includes(`data-book-id="${s.id}"`), `stack missing ${s.id}`);
      }
      assertNoForbiddenCopy(stackBody, `HomeBookshelf stack n=${n}`);
    }
  });
});

describe('bookshelf.css & CRLF craft invariants', () => {
  test('enforces @layer scoping, true 3D geometry, single-var GPU rail, zero blur, and full mode parity', () => {
    const css = readFileSync(resolve(ROOT, 'src/client/components/bookshelf.css'), 'utf8');

    assert.ok(css.includes('@layer pages'), 'bookshelf.css must scope main rules in @layer pages');
    assert.ok(css.includes('@layer overrides'), 'bookshelf.css must scope overrides in @layer overrides');
    assert.doesNotMatch(css, /filter\s*:\s*blur\s*\(/i, 'bookshelf.css must have ZERO filter: blur()');
    assert.ok(css.includes('transform: rotateY(90deg)'), 'left spine must project backward with rotateY(90deg)');
    assert.ok(css.includes('transform: rotateY(-90deg)'), 'right pages must project backward with rotateY(-90deg)');
    assert.ok(css.includes('translate3d(var(--drag, 0px), 0, 0)'), 'rail must drag with single --drag GPU variable');
    assert.ok(css.includes('corner-shape: round'), 'classic book edges and circular controls must keep corner-shape: round');
    assert.ok(css.includes('[data-theme="dark"]'), 'dark mode parity required');
    assert.ok(css.includes('html[data-eink="on"]'), 'e-ink mode parity required');
    assert.ok(css.includes('prefers-reduced-motion: reduce'), 'reduced motion parity required');
    assert.ok(css.includes('forced-colors: active'), 'forced-colors parity required');
    assert.ok(css.includes('pointer: coarse'), 'coarse pointer 44px touch targets required');

    // Regression checks for vertical-rl spine truncation, squircle specificity, and dark+eink frontispiece parity
    const spineTitleBlock = css.match(/\.bk-spine-title\s*\{[\s\S]*?\}/);
    assert.ok(spineTitleBlock, '.bk-spine-title rule must exist');
    assert.ok(spineTitleBlock[0].includes('flex: 1 1 0'), '.bk-spine-title must use flex: 1 1 0');
    assert.ok(spineTitleBlock[0].includes('min-height: 0'), '.bk-spine-title must use physical min-height: 0');
    assert.ok(spineTitleBlock[0].includes('max-height: 100%'), '.bk-spine-title must use physical max-height: 100%');
    assert.ok(spineTitleBlock[0].includes('display: block'), '.bk-spine-title must use display: block for ellipsis');
    assert.ok(spineTitleBlock[0].includes('padding-top: 4px'), '.bk-spine-title must use physical padding-top');
    assert.ok(spineTitleBlock[0].includes('padding-bottom: 4px'), '.bk-spine-title must use physical padding-bottom');

    const squircleBlock = css.match(/@supports\s*\(corner-shape:\s*squircle\)\s*\{[\s\S]*?\n\s*\}/);
    assert.ok(squircleBlock, '@supports (corner-shape: squircle) override block must exist');
    assert.ok(squircleBlock[0].includes(':is('), 'squircle round exemption must use :is(...) to outrank :where(*)');
    assert.equal(squircleBlock[0].includes(':where('), false, 'squircle round exemption must not tie :where(*)');

    assert.ok(
      css.includes('html:not([data-eink="on"])[data-theme="dark"] .bk-spread-wrap[data-plate="sqt"] .bk-frontispiece-print'),
      'dark SQT frontispiece spot override must exclude e-ink'
    );
    assert.ok(
      css.includes('.bk-frontispiece-print') &&
        /html\[data-eink="on"\]\s+\.bk-shelf\s+:is\([^)]*\.bk-frontispiece-print[^)]*\)/.test(css),
      'e-ink palette reset must include .bk-frontispiece-print'
    );

    const shelfSrc = readFileSync(resolve(ROOT, 'src/client/components/HomeBookshelf.svelte'), 'utf8');
    assert.ok(
      shelfSrc.includes('if (editingOrder || editingSubjectId !== null) return;'),
      'openSpreadFor must bail during editingOrder or active rename to prevent 1-frame flash'
    );
    assert.ok(
      shelfSrc.includes("e.key === 'Enter' && !editingOrder"),
      'Enter shortcut must not trigger openSpreadFor while editingOrder is active'
    );
  });

  test('preserves CRLF line endings across all owned shelf files', () => {
    const ownedFiles = [
      'src/client/lib/book-editions.ts',
      'src/client/lib/book-stage.ts',
      'src/client/components/BookPlate.svelte',
      'src/client/components/BookCover.svelte',
      'src/client/components/BookSpread.svelte',
      'src/client/components/HomeBookshelf.svelte',
      'src/client/components/bookshelf.css',
      'scripts/test-book-stage.mjs',
    ];
    for (const rel of ownedFiles) {
      const raw = readFileSync(resolve(ROOT, rel), 'utf8');
      const bareLf = raw.replace(/\r\n/g, '').includes('\n');
      assert.equal(bareLf, false, `${rel} must use CRLF line endings (bareLF=0)`);
    }
  });
});

describe('SubjectBookArt.svelte clean-room contract', () => {
  test('implements Svelte 5 Runes clean-room hairline SVG for all 8 variants with zero forbidden strings', () => {
    const artPath = resolve(ROOT, 'src/client/components/SubjectBookArt.svelte');
    const source = readFileSync(artPath, 'utf8');

    assertSvelte5RunesOnly(source, 'SubjectBookArt.svelte');
    assert.match(source, /\$derived\s*\(/);

    assert.ok(source.includes('viewBox="0 0 180 112"'));
    assert.ok(source.includes('fill="none"'));
    assert.ok(source.includes('stroke="currentColor"'));
    assert.ok(source.includes('aria-hidden="true"'));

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

    assert.doesNotMatch(source, /<text\b/i);
    assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/);
    assert.doesNotMatch(source, /\brgba?\s*\(/i);
    assert.doesNotMatch(source, /\bhsla?\s*\(/i);
    assertNoForbiddenCopy(source, 'SubjectBookArt.svelte');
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
