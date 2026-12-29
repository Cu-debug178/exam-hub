import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

/**
 * Minimal unit test runner for stores (`sync.svelte.ts` & `quiz.svelte.ts`).
 * Compiles and executes the real Svelte 5 Runes `.svelte.ts` modules in CLIENT signal mode
 * against an inline fixture covering all 6 question types and `examBlueprint` mock exams.
 */

const FIXTURE_BANK = {
  id: 'mock-sample',
  subjectId: 'demo',
  title: '开发联调样题库（5题基础覆盖）',
  version: 2,
  questions: [
    {
      id: 'demo-1',
      type: 'single',
      topic: '基础架构',
      examTag: '单选',
      stem: '以下哪项最适合作为本刷题网站的云端增量同步方案？',
      options: [
        { key: 'A', text: '每次切题整包覆盖全部试卷 JSON' },
        { key: 'B', text: '本地乐观更新 + 按单题 (user_id, exam_id, qid) 增量合并' },
        { key: 'C', text: '完全不存本地，每次点击等待服务器返回' },
        { key: 'D', text: '仅使用 Cookie 保存全部错题' },
      ],
      correctAnswer: 'B',
      answerFormats: {
        points: ['1. 本地优先保证零延迟。', '2. 按单题粒度增量合并。'],
        brief: '本地乐观更新 + 按单题粒度增量合并（选 B）。',
        detail: '整包覆盖易冲突，单题 LWW 安全省流量。',
      },
    },
    {
      id: 'demo-2',
      type: 'multi',
      topic: '筛选与复习',
      examTag: '多选',
      stem: '关于新版题型筛选器，以下哪些行为是正确的？（多选）',
      options: [
        { key: 'A', text: '第一层级固定为标准题型' },
        { key: 'B', text: '支持剔除某个或某几个题型' },
        { key: 'C', text: '原有多个任务简答题类别合并为统一简答' },
        { key: 'D', text: '拆成十几个平级筛选按钮' },
      ],
      correctAnswer: ['A', 'B', 'C'],
      answerFormats: {
        points: ['1. 标准题型三态筛选。', '2. 任务降级到专题筛选。'],
        brief: '选 A、B、C。',
        detail: 'D 选项是旧版问题。',
      },
    },
    {
      id: 'demo-3',
      type: 'judge',
      topic: '同步与错题',
      examTag: '判断',
      stem: '判断题：看答案但未作答切题时应自动记入错题集。',
      options: [
        { key: 'T', text: '正确' },
        { key: 'F', text: '错误' },
      ],
      correctAnswer: 'T',
      answerFormats: {
        points: ['1. 正确。'],
        brief: '正确，看答案不做自动入错题。',
        detail: '强化真实掌握度。',
      },
    },
    {
      id: 'demo-4',
      type: 'blank',
      topic: '记忆强化',
      examTag: '填空',
      stem: '填空题答错时，系统会立即将该题计入____，并锁定____按钮直到填对。',
      correctAnswer: ['错题集', '下一题'],
      answerFormats: {
        points: ['1. 错题集', '2. 下一题'],
        brief: '错题集；下一题。',
        detail: '答错先入错题集再强制订正。',
      },
    },
    {
      id: 'demo-5',
      type: 'short',
      topic: '展示与背题',
      examTag: '简答·基本概念',
      stem: '简答题：新版背题模式有哪些改进？',
      correctAnswer: '移除答题框，支持眼睛显隐与多形式分点排版。',
      answerFormats: {
        points: ['1. 去掉答题框。', '2. 单题与全局眼睛开关。'],
        brief: '去答题框 + 眼睛显隐 + 分点排版。',
        detail: '提升手机与水墨屏背诵效率。',
      },
    },
  ],
};

const BLUEPRINT_FIXTURE_BANK = {
  id: 'blueprint-sample',
  subjectId: 'sqt',
  title: '蓝图模拟卷测试库',
  version: 2,
  examBlueprint: {
    title: '期末模拟卷（100分）',
    totalScore: 100,
    durationMinutes: 100,
    sections: [
      {
        id: 'sec-single',
        title: '一、单项选择题',
        type: 'single',
        examTag: '单选',
        count: 2,
        scorePerQuestion: 15,
        totalScore: 30,
      },
      {
        id: 'sec-judge',
        title: '二、判断题',
        type: 'judge',
        examTag: '判断',
        count: 2,
        scorePerQuestion: 5,
        totalScore: 10,
      },
      {
        id: 'sec-short',
        title: '三、简答题',
        type: 'short',
        examTag: '简答·静态分析',
        count: 1,
        scorePerQuestion: 30,
        totalScore: 30,
      },
      {
        id: 'sec-app-path',
        title: '四、应用题（基本路径）',
        type: 'application',
        examTag: '应用·基本路径',
        count: 3,
        scorePerQuestion: 10,
        totalScore: 30,
        keepOrder: true,
      },
    ],
  },
  questions: [
    {
      id: 'bp-s1',
      type: 'single',
      topic: 'Ch1',
      examTag: '单选',
      stem: 'S1',
      options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
      correctAnswer: 'A',
      answerFormats: { points: ['A'], brief: 'A', detail: 'A' },
    },
    {
      id: 'bp-s2',
      type: 'single',
      topic: 'Ch1',
      examTag: '单选',
      stem: 'S2',
      options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
      correctAnswer: 'B',
      answerFormats: { points: ['B'], brief: 'B', detail: 'B' },
    },
    {
      id: 'bp-s3',
      type: 'single',
      topic: 'Ch1',
      examTag: '单选',
      stem: 'S3',
      options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
      correctAnswer: 'A',
      answerFormats: { points: ['A'], brief: 'A', detail: 'A' },
    },
    {
      id: 'bp-j1',
      type: 'judge',
      topic: 'Ch2',
      examTag: '判断',
      stem: 'J1',
      options: [{ key: 'T', text: '正确' }, { key: 'F', text: '错误' }],
      correctAnswer: 'T',
      answerFormats: { points: ['T'], brief: 'T', detail: 'T' },
    },
    {
      id: 'bp-j2',
      type: 'judge',
      topic: 'Ch2',
      examTag: '判断',
      stem: 'J2',
      options: [{ key: 'T', text: '正确' }, { key: 'F', text: '错误' }],
      correctAnswer: 'F',
      answerFormats: { points: ['F'], brief: 'F', detail: 'F' },
    },
    {
      id: 'bp-sh1',
      type: 'short',
      topic: 'Ch3',
      examTag: '简答·静态分析',
      stem: 'SH1',
      correctAnswer: '参考答案',
      answerFormats: { points: ['要点1'], brief: '速记', detail: '详析' },
    },
    {
      id: 'bp-app-1',
      type: 'application',
      topic: 'Ch4',
      examTag: '应用·基本路径',
      stem: '第1问：求环路复杂度\n```c\nint f(int x) { return x > 0 ? 1 : 0; }\n```',
      correctAnswer: 'V(G) = 2',
      answerFormats: { points: ['V(G) = 2'], brief: 'V(G)=2', detail: '详情' },
    },
    {
      id: 'bp-app-2',
      type: 'application',
      topic: 'Ch4',
      examTag: '应用·基本路径',
      stem: '第2问：列出独立路径',
      correctAnswer: 'Path1, Path2',
      answerFormats: { points: ['Path1', 'Path2'], brief: '两条路径', detail: '详情' },
    },
    {
      id: 'bp-app-3',
      type: 'application',
      topic: 'Ch4',
      examTag: '应用·基本路径',
      stem: '第3问：设计测试用例',
      correctAnswer: 'x=1, x=-1',
      answerFormats: { points: ['x=1', 'x=-1'], brief: '两个用例', detail: '详情' },
    },
  ],
};

class MemoryStorage {
  #map = new Map();
  getItem(key) {
    return this.#map.has(key) ? this.#map.get(key) : null;
  }
  setItem(key, value) {
    this.#map.set(key, String(value));
  }
  removeItem(key) {
    this.#map.delete(key);
  }
  dump() {
    return Object.fromEntries(this.#map.entries());
  }
}

class CountingStorage extends MemoryStorage {
  writes = new Map();
  setItem(key, value) {
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
    super.setItem(key, value);
  }
}

class MockEventTarget {
  #listeners = new Map();
  visibilityState = 'visible';

  addEventListener(type, fn) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.#listeners.get(type)?.delete(fn);
  }

  dispatch(type, event = {}) {
    for (const fn of this.#listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function syncPage(body, changes = [], settings = null, overrides = {}) {
  const cursor = body.sinceVersion;
  return {
    userId: body.userId, serverTime: Date.now(), resetGeneration: body.resetGeneration, resetAt: 0,
    processedChanges: (overrides.resetGeneration ?? body.resetGeneration) === body.resetGeneration ? body.changes.length : 0,
    version: cursor + changes.length, hasMore: false, settings,
    ...(body.settingsBase !== undefined ? { settingsApplied: !overrides.resetGeneration || overrides.resetGeneration === body.resetGeneration } : {}),
    changes: changes.map((row, i) => ({ ...row, version: cursor + i + 1 })), ...overrides,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTests() {
  const mockBank = FIXTURE_BANK;

  // Compile `.svelte.ts` modules in Svelte 5 CLIENT signal mode so `$state` proxies and
  // `$derived` signal graphs run identically to the browser bundle.
  const server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-stores',
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false },
    appType: 'custom',
    plugins: [
      svelte({ compilerOptions: { generate: 'client' } }),
      // 只替换 Cloudflare 运行时基类，房间下发、提交、揭晓走实际 Worker 实现。
      {
        name: 'test-durable-object',
        resolveId(id) { if (id === 'cloudflare:workers') return 'virtual:durable-object'; },
        load(id) {
          if (id === 'virtual:durable-object') return 'export class DurableObject { constructor(ctx) { this.ctx = ctx; } }';
        },
      },
    ],
    assetsInclude: ['**/*.sql'],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['browser', 'module', 'import', 'default'] } },
  });

  try {
    // 从书架入口加载时也必须区分原始题型，不能因初始化环全部被归为简答题。
    await server.ssrLoadModule('/src/client/lib/banks.ts');
    const { evaluateMockPool, matchesBlueprintSection } = await server.ssrLoadModule('/src/client/lib/mock-sources.ts');
    const pool = evaluateMockPool(null, [mockBank]);
    assert.deepEqual(pool.typeCounts, { single: 1, multi: 1, judge: 1, blank: 1, short: 1, application: 0 });
    assert.equal(matchesBlueprintSection(mockBank.questions[0], { type: 'judge', examTag: '单选' }), false);
    const syncMod = await server.ssrLoadModule('/src/client/stores/sync.svelte.ts');
    const quizMod = await server.ssrLoadModule('/src/client/stores/quiz.svelte.ts');
    const { isQuizCheckpoint, checkpointSummary, CHECKPOINT_BYTES } = await server.ssrLoadModule('/src/shared/checkpoints.ts');
    const mockPapersMod = await server.ssrLoadModule('/src/client/stores/mock-papers.svelte.ts');
    const { createSyncStore } = syncMod;
    const { createQuizStore } = quizMod;
    const { createMockPaperStore, getMockPaperAnsweredCount, getMockPaperProgressPct } = mockPapersMod;

    // -------------------------------------------------------------------------
    // Test 1: Local-First unauthenticated operation & localStorage hydration
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      let fetchCalls = 0;
      const store = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        debounceMs: 20,
        autoAttachListeners: false,
        fetch: async () => {
          fetchCalls += 1;
          return jsonResponse({});
        },
      });

      const rec = store.updateQuestionState('mock-sample', 'demo-1', {
        result: 'correct',
        isMistake: false,
        isMastered: true,
      });
      assert.equal(rec.result, 'correct');
      assert.equal(rec.isMastered, true);
      assert.equal(store.pendingChangeCount, 1);

      store.updateSettings({ theme: 'eink', answerFormat: 'brief' });
      await sleep(45);
      assert.equal(fetchCalls, 0, 'Unauthenticated store must run purely locally without fetch calls');

      // Hydrate a second store from the same localStorage snapshot
      const hydrated = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      assert.equal(hydrated.getQuestionState('mock-sample', 'demo-1')?.isMastered, true);
      assert.equal(hydrated.settings.theme, 'eink');
      assert.equal(hydrated.settings.answerFormat, 'brief');
      assert.equal(hydrated.pendingChangeCount, 1);

      store.destroy();
      hydrated.destroy();
      console.log('✓ Test 1 passed: Local-First offline persistence & hydration');
    }

    // -------------------------------------------------------------------------
    // Test 2: Debounced batch incremental push + visibilitychange / pageshow + remote resume
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      const doc = new MockEventTarget();
      const win = new MockEventTarget();
      const requests = [];
      let clock = 10_000;

      let remoteSettingsReply = null;
      let remoteChangesReply = [];

      const mockFetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        requests.push({ url, method: init?.method ?? 'GET', body, init });

        if (url.endsWith('/api/auth/login')) {
          return jsonResponse({
            user: { id: 7, username: 'tester', displayName: 'Tester', role: 'user' },
          });
        }
        if (url.endsWith('/api/sync')) {
          const settings = remoteSettingsReply ?? (body.settings && { ...syncMod.createDefaultSettings(), ...body.settings });
          return jsonResponse(syncPage(body, remoteChangesReply, settings, { serverTime: clock + 50 }));
        }
        if (url.endsWith('/api/auth/logout')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ error: 'Not Found' }, 404);
      };

      const store = createSyncStore({
        storage,
        documentTarget: doc,
        windowTarget: win,
        debounceMs: 40,
        foregroundCoalesceMs: 0,
        now: () => clock,
        fetch: mockFetch,
      });

      const loginRes = await store.login('tester', 'secret');
      assert.equal(loginRes.ok, true);
      assert.equal(store.isAuthenticated, true);
      // Login triggers initial sync
      const syncsAfterLogin = requests.filter((r) => r.url.endsWith('/api/sync')).length;
      assert.equal(syncsAfterLogin, 1);

      // 3 rapid local edits should debounce into ONE POST /api/sync
      store.updateQuestionState('mock-sample', 'demo-1', { result: 'other', isMistake: true });
      store.updateQuestionState('mock-sample', 'demo-2', { result: 'correct', isMistake: false });
      store.updateQuestionState('mock-sample', 'demo-1', { result: 'correct', isMastered: true });

      assert.equal(store.pendingChangeCount, 2, 'Same qid updates should deduplicate in pending queue');
      await sleep(75);

      const syncCalls = requests.filter((r) => r.url.endsWith('/api/sync'));
      assert.equal(syncCalls.length, 2, 'Rapid edits must batch into one debounced sync');
      const pushedChanges = syncCalls[1].body.changes;
      assert.equal(pushedChanges.length, 2);
      // Verify minimal record shape (exact 6 keys, zero draft bloat)
      for (const item of pushedChanges) {
        assert.deepEqual(
          Object.keys(item).sort(),
          ['examId', 'isMastered', 'isMistake', 'qid', 'result', 'updatedAt']
        );
      }
      assert.equal(store.pendingChangeCount, 0);

      // Set local anchor so we can detect cross-device progress drift
      store.recordResumeAnchor('mock-sample', 'practice', 'demo-1');
      await store.syncNow('manual');
      const localAnchorTs = store.settings.updatedAt;

      // Another device advances to demo-5 with newer updatedAt
      remoteSettingsReply = {
        answerFormat: 'detail',
        theme: 'dark',
        lastExamId: 'mock-sample',
        lastMode: 'recite',
        lastQid: 'demo-5',
        filter: { includeTypes: [], excludeTypes: [], topics: [], skipMastered: false },
        updatedAt: localAnchorTs + 5000,
      };
      remoteChangesReply = [
        {
          examId: 'mock-sample',
          qid: 'demo-5',
          result: 'correct',
          isMistake: false,
          isMastered: true,
          updatedAt: localAnchorTs + 5000,
        },
      ];

      // Returning tab to foreground triggers visibilitychange -> pull
      doc.visibilityState = 'visible';
      doc.dispatch('visibilitychange');
      await sleep(20);

      // Must NOT force jump local anchor, MUST expose pendingRemoteResume
      assert.equal(store.settings.lastQid, 'demo-1', 'Must not silently overwrite local qid');
      assert.equal(store.settings.theme, 'dark', 'Non-navigation preferences should merge immediately');
      assert.equal(store.settings.answerFormat, 'detail');
      assert.deepEqual(store.pendingRemoteResume, {
        lastExamId: 'mock-sample',
        lastMode: 'recite',
        lastQid: 'demo-5',
        updatedAt: localAnchorTs + 5000,
      });
      assert.equal(store.isMastered('mock-sample', 'demo-5'), true);

      // Dismiss banner; subsequent pageshow with same timestamp must not re-open it
      store.dismissRemoteResume();
      assert.equal(store.pendingRemoteResume, null);

      win.dispatch('pageshow', { persisted: true });
      await sleep(20);
      assert.equal(store.pendingRemoteResume, null, 'Dismissed remote resume must not reappear');

      // Newer remote progress arrives on another exam -> pageshow pops banner again
      remoteSettingsReply = {
        ...remoteSettingsReply,
        lastExamId: 'sqt-401',
        lastQid: 'sqt-99',
        updatedAt: localAnchorTs + 9000,
      };
      win.dispatch('pageshow', { persisted: true });
      await sleep(20);
      assert.equal(store.pendingRemoteResume?.lastExamId, 'sqt-401');
      assert.equal(store.pendingRemoteResume?.lastQid, 'sqt-99');

      let appliedAnchor = null;
      store.onApplyRemoteResume((anchor) => {
        appliedAnchor = anchor;
      });
      const applied = store.applyRemoteResume();
      assert.equal(applied?.lastQid, 'sqt-99');
      assert.equal(appliedAnchor?.lastExamId, 'sqt-401');
      assert.equal(store.settings.lastExamId, 'sqt-401');
      assert.equal(store.settings.lastQid, 'sqt-99');
      assert.equal(store.pendingRemoteResume, null);

      // Hidden visibilitychange flushes pending changes immediately with keepalive: true
      store.updateQuestionState('mock-sample', 'demo-3', { result: 'other', isMistake: true });
      doc.visibilityState = 'hidden';
      doc.dispatch('visibilitychange');
      await sleep(15);
      const lastSyncReq = requests.filter((r) => r.url.endsWith('/api/sync')).at(-1);
      assert.equal(lastSyncReq.init.keepalive, true, 'Background hide flush should set keepalive: true');
      assert.equal(store.pendingChangeCount, 0);

      store.destroy();
      console.log('✓ Test 2 passed: Debounced batch sync, visibilitychange/pageshow pull, keepalive hide flush & remote resume banner');
    }

    // -------------------------------------------------------------------------
    // Test 3: Filtering (Tier-1 include/exclude, Tier-2 topic, skipMastered)
    // -------------------------------------------------------------------------
    {
      const sync = createSyncStore({
        storage: new MemoryStorage(),
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync, defaultBatchSize: 5 });
      quiz.loadBank(mockBank, { ordered: true });

      assert.equal(quiz.eligibleQuestions.length, 5);
      assert.deepEqual(quiz.availableTopics, [
        '基础架构',
        '筛选与复习',
        '同步与错题',
        '记忆强化',
        '展示与背题',
      ]);

      // Multi-include: single + blank
      quiz.toggleIncludeType('single');
      quiz.toggleIncludeType('blank');
      assert.deepEqual(
        quiz.eligibleQuestions.map((q) => q.id),
        ['demo-1', 'demo-4']
      );

      // Switching 'blank' to exclude must remove it from includeTypes automatically
      quiz.toggleExcludeType('blank');
      assert.equal(quiz.getTypeFilterState('single'), 'include');
      assert.equal(quiz.getTypeFilterState('blank'), 'exclude');
      assert.deepEqual(
        quiz.eligibleQuestions.map((q) => q.id),
        ['demo-1']
      );

      // Reset and test exclude-only (one-click exclude)
      quiz.resetFilter();
      quiz.toggleExcludeType('short');
      quiz.toggleExcludeType('judge');
      assert.deepEqual(
        quiz.eligibleQuestions.map((q) => q.id),
        ['demo-1', 'demo-2', 'demo-4']
      );

      // Tri-state cycle
      quiz.resetFilter();
      assert.equal(quiz.cycleTypeFilter('single'), 'include');
      assert.equal(quiz.cycleTypeFilter('single'), 'exclude');
      assert.equal(quiz.cycleTypeFilter('single'), 'neutral');

      // Tier-2 topic filter
      quiz.toggleTopic('记忆强化');
      assert.deepEqual(
        quiz.eligibleQuestions.map((q) => q.id),
        ['demo-4']
      );
      quiz.clearTopics();

      // skipMastered
      sync.updateQuestionState('mock-sample', 'demo-1', { isMastered: true });
      quiz.setSkipMastered(true);
      assert.equal(quiz.eligibleQuestions.length, 4);
      assert.equal(
        quiz.eligibleQuestions.some((q) => q.id === 'demo-1'),
        false
      );

      sync.destroy();
      console.log('✓ Test 3 passed: Tier-1 include/exclude, Tier-2 topic, and skipMastered filters');
    }

    // -------------------------------------------------------------------------
    // Test 4: "再来一组" non-repeating draw pool (`seenInCycle`)
    // -------------------------------------------------------------------------
    {
      const sync = createSyncStore({
        storage: new MemoryStorage(),
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      // Deterministic PRNG for reproducible test execution
      let seed = 42;
      const rng = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };

      const quiz = createQuizStore({ sync, defaultBatchSize: 2, rng });
      quiz.loadBank(mockBank, { mode: 'practice', batchSize: 2 });

      const round1Ids = [];
      // Set 1 (drawn during loadBank): 2 questions
      assert.equal(quiz.currentSet.length, 2);
      assert.equal(quiz.cycleJustReset, false);
      assert.equal(quiz.seenInCycle.size, 2);
      assert.equal(quiz.remainingInCycleCount, 3);
      round1Ids.push(...quiz.currentSet.map((q) => q.id));

      // Set 2: 2 unseen questions
      const res2 = quiz.nextSet();
      assert.equal(res2.blockedByLock, false);
      assert.equal(res2.cycleReset, false);
      assert.equal(res2.drawn.length, 2);
      assert.equal(quiz.seenInCycle.size, 4);
      assert.equal(quiz.remainingInCycleCount, 1);
      round1Ids.push(...res2.drawn.map((q) => q.id));

      // Set 3: last 1 unseen question (completes round 1 with zero duplicates)
      const res3 = quiz.nextSet();
      assert.equal(res3.cycleReset, false);
      assert.equal(res3.drawn.length, 1);
      assert.equal(quiz.seenInCycle.size, 5);
      assert.equal(quiz.remainingInCycleCount, 0);
      round1Ids.push(...res3.drawn.map((q) => q.id));

      // All 5 questions appeared exactly once before any reset!
      assert.equal(round1Ids.length, 5);
      assert.equal(new Set(round1Ids).size, 5, 'Every eligible question must appear once without repeat in a cycle');

      // Set 4: cycle exhausted -> notifies user and resets seenInCycle for round 2
      const res4 = quiz.nextSet();
      assert.equal(res4.cycleReset, true);
      assert.ok(res4.notice && res4.notice.includes('第 2 轮'));
      assert.equal(quiz.cycleCount, 2);
      assert.equal(res4.drawn.length, 2);
      assert.equal(quiz.seenInCycle.size, 2);
      assert.equal(quiz.remainingInCycleCount, 3);

      sync.destroy();
      console.log('✓ Test 4 passed: Non-repeating "再来一组" cycle pool & reset notice');
    }

    // -------------------------------------------------------------------------
    // Test 5: Peek answer without answering -> auto-mistake + draft cleanup
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });

      // demo-1 (single): answer correctly first -> no mistake
      assert.equal(quiz.currentQuestion?.id, 'demo-1');
      const r1 = quiz.selectOption('B');
      assert.equal(r1?.ok, true);
      assert.equal(sync.getQuestionState('mock-sample', 'demo-1')?.result, 'correct');
      assert.equal(sync.isMistake('mock-sample', 'demo-1'), false);

      // Jump to demo-3 (judge): peek answer, then hide answer, then leave without answering
      assert.equal(quiz.goToQuestion('demo-3'), true);
      assert.equal(quiz.isAnswerVisible, false);
      assert.equal(quiz.hasPeeked, false);

      quiz.toggleAnswerVisibility(); // show
      assert.equal(quiz.isAnswerVisible, true);
      assert.equal(quiz.hasPeeked, true);

      quiz.toggleAnswerVisibility(); // hide
      assert.equal(quiz.isAnswerVisible, false);
      assert.equal(quiz.hasPeeked, true, 'hasPeeked must remain true after hiding answer');

      // Leave demo-3 without answering -> auto-mark mistake
      assert.equal(quiz.nextQuestion(), true);
      assert.equal(quiz.currentQuestion?.id, 'demo-4');

      const demo3State = sync.getQuestionState('mock-sample', 'demo-3');
      assert.equal(demo3State?.isMistake, true, 'Peeked-without-answer question must auto-enter mistakes');
      assert.equal(demo3State?.result, 'other');

      // Verify transient state wiped on leave
      assert.equal(quiz.hasPeeked, false);
      assert.equal(quiz.isAnswerVisible, false);
      assert.equal(quiz.hasAnswered, false);

      sync.destroy();
      console.log('✓ Test 5 passed: Peek/hide toggle & auto-mistake on unsubmitted skip');
    }

    // -------------------------------------------------------------------------
    // Test 6: Blank-fill wrong-answer lock, correction unlock & mistake retention
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });

      // Navigate to demo-4 (blank: ["错题集", "下一题"])
      assert.equal(quiz.goToIndex(3), true);
      assert.equal(quiz.currentQuestion?.id, 'demo-4');
      assert.deepEqual(quiz.blankInputs, ['', '']);
      assert.equal(quiz.isNextLocked, false);

      // Submit blank 0 wrong, blank 1 right
      quiz.setBlankInput(0, '错误本');
      quiz.setBlankInput(1, '下一题');
      const fail1 = quiz.submitBlankAnswer();
      assert.equal(fail1.ok, false);
      assert.deepEqual(fail1.wrongIndices, [0]);
      assert.equal(fail1.locked, true);
      assert.equal(quiz.isNextLocked, true);
      assert.equal(quiz.canGoNext, false);

      // Immediately written as mistake + result='other'
      const stateAfterFail = sync.getQuestionState('mock-sample', 'demo-4');
      assert.equal(stateAfterFail?.isMistake, true);
      assert.equal(stateAfterFail?.result, 'other');

      // Next question & nextSet must be blocked while locked
      assert.equal(quiz.nextQuestion(), false);
      assert.equal(quiz.currentQuestion?.id, 'demo-4');
      assert.equal(quiz.goToIndex(4), false);
      assert.equal(quiz.nextSet().blockedByLock, true);

      // Fix blank 0 but break blank 1 -> stays locked with wrongIndices = [1]
      const fail2 = quiz.submitBlankAnswer(['错题集', '上一题']);
      assert.equal(fail2.ok, false);
      assert.deepEqual(fail2.wrongIndices, [1]);
      assert.equal(quiz.isNextLocked, true);

      // Fix all blanks (with surrounding spaces to test normalization) -> unlocks Next!
      const pass = quiz.submitBlankAnswer(['  错题集 ', '下一题　']);
      assert.equal(pass.ok, true);
      assert.deepEqual(pass.wrongIndices, []);
      assert.equal(pass.locked, false);
      assert.equal(quiz.isNextLocked, false);
      assert.equal(quiz.canGoNext, true);

      // Mistake status MUST remain preserved after correction
      const stateAfterCorrection = sync.getQuestionState('mock-sample', 'demo-4');
      assert.equal(stateAfterCorrection?.isMistake, true, 'Mistake flag must stay true after unlocking');
      assert.equal(stateAfterCorrection?.result, 'other');

      // Now nextQuestion() succeeds and wipes blank draft
      assert.equal(quiz.nextQuestion(), true);
      assert.equal(quiz.currentQuestion?.id, 'demo-5');
      assert.deepEqual(quiz.blankInputs, []);
      assert.deepEqual(quiz.wrongBlankIndices, []);

      // Ensure raw typed draft strings never leaked into localStorage
      const dumped = JSON.stringify(storage.dump());
      assert.equal(dumped.includes('错误本'), false, 'Draft input text must never be persisted');

      sync.destroy();
      console.log('✓ Test 6 passed: Blank-fill wrong-answer lock, unlock & mistake preservation');
    }

    // -------------------------------------------------------------------------
    // Test 7: Mastered auto-reveal (and cancel) + Recite mode eye toggles + draft wipe
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });
      quiz.goToIndex(4); // demo-5 (short)

      quiz.setShortDraft('临时背诵草稿内容');
      assert.equal(quiz.isAnswerVisible, false);
      assert.equal(quiz.hasPeeked, false);

      // Clicking "已掌握" auto-reveals answer and marks mastered without penalizing as peek-mistake
      assert.equal(quiz.toggleMastered(), true);
      assert.equal(quiz.isAnswerVisible, true, 'Marking mastered must auto-reveal answer');
      assert.equal(quiz.hasPeeked, false);
      assert.equal(quiz.currentIsMastered, true);

      // Moving away does not mark it as mistake and wipes shortDraft
      assert.equal(quiz.prevQuestion(), true);
      assert.equal(quiz.shortDraft, '');
      assert.equal(sync.isMistake('mock-sample', 'demo-5'), false);
      assert.equal(JSON.stringify(storage.dump()).includes('临时背诵草稿内容'), false);

      // Cancel mastered
      quiz.goToIndex(4);
      assert.equal(quiz.toggleMastered(), false);
      assert.equal(quiz.currentIsMastered, false);

      // Recite mode eye-icon visibility controls
      quiz.setMode('recite');
      assert.equal(quiz.isReciteAnswerVisible('demo-1'), true);
      assert.equal(quiz.toggleReciteAnswerVisible('demo-1'), false);
      assert.equal(quiz.isReciteAnswerVisible('demo-1'), false);
      assert.equal(quiz.isReciteAnswerVisible('demo-2'), true);
      assert.equal(quiz.toggleReciteAllRevealed(false), false);
      assert.equal(quiz.isReciteAnswerVisible('demo-2'), false);
      assert.equal(quiz.toggleReciteAllRevealed(true), true);
      assert.equal(quiz.isReciteAnswerVisible('demo-1'), true);

      sync.destroy();
      console.log('✓ Test 7 passed: Mastered auto-reveal/cancel, draft cleanup & recite eye toggles');
    }

    // -------------------------------------------------------------------------
    // Test 8: In-flight edit race safety, 401 graceful fallback, wrong mode & resume jump
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      let syncAttempt = 0;
      let resolveFirstSync;
      let return401 = false;

      const mockFetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.endsWith('/api/auth/login')) {
          return jsonResponse({
            user: { id: 1, username: 'zhoushoutong', displayName: 'Admin', role: 'admin' },
          });
        }
        if (url.endsWith('/api/sync')) {
          if (return401) return jsonResponse({ error: '请先登录' }, 401);
          syncAttempt += 1;
          const body = JSON.parse(String(init.body));
          if (syncAttempt === 2) {
            // Hold second sync in flight to simulate concurrent user edit
            await new Promise((r) => {
              resolveFirstSync = r;
            });
          }
          return jsonResponse(syncPage(body, body.changes));
        }
        return jsonResponse({ ok: true });
      };

      const sync = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        debounceMs: 25,
        autoAttachListeners: false,
        fetch: mockFetch,
      });
      await sync.login('zhoushoutong', 'pw');
      assert.equal(sync.isAdmin, true);

      // Queue edit E1 and start sync S2 (held in flight)
      sync.updateQuestionState('mock-sample', 'demo-2', { result: 'other', isMistake: true });
      const inflight = sync.syncNow('manual');
      await sleep(5);

      // While S2 is in flight, make newer edit E2 on the SAME question
      sync.updateQuestionState('mock-sample', 'demo-2', { result: 'correct', isMistake: true, isMastered: true });
      resolveFirstSync();
      await inflight;

      // E2 must NOT have been wiped when S2 resolved!
      assert.equal(sync.pendingChangeCount, 1, 'Newer in-flight edit must remain queued for next sync');

      // Wait for follow-up debounced sync to drain E2
      await sleep(50);
      assert.equal(sync.pendingChangeCount, 0);

      // 401 session expiry must degrade to local-only without losing pending edits
      return401 = true;
      sync.updateQuestionState('mock-sample', 'demo-1', { result: 'other', isMistake: true });
      const okAfter401 = await sync.syncNow('manual');
      assert.equal(okAfter401, false);
      assert.equal(sync.isAuthenticated, false);
      assert.equal(sync.localOwnerId, 0);
      assert.equal(sync.pendingChangeCount, 0, 'Guests cannot see the previous account queue');
      assert.equal(sync.getQuestionState('mock-sample', 'demo-2'), undefined);

      // Wrong mode filters strictly to mistakes
      const quiz = createQuizStore({ sync });
      quiz.loadBank(mockBank, { mode: 'wrong', ordered: true });
      assert.deepEqual(quiz.eligibleQuestions, []);
      return401 = false;
      assert.equal((await sync.login('zhoushoutong', 'pw')).ok, true);
      assert.equal(sync.getQuestionState('mock-sample', 'demo-1')?.isMistake, true);
      assert.equal(sync.pendingChangeCount, 0, 'The original account must upload its restored queue');
      quiz.loadBank(mockBank, { mode: 'wrong', ordered: true });
      assert.deepEqual(
        quiz.eligibleQuestions.map((q) => q.id),
        ['demo-1', 'demo-2']
      );

      // Multi-select answer evaluation
      quiz.goToQuestion('demo-2');
      quiz.selectOption('A');
      quiz.selectOption('B');
      quiz.selectOption('C');
      const multiRes = quiz.submitAnswer();
      assert.equal(multiRes?.ok, true);
      assert.equal(sync.getQuestionState('mock-sample', 'demo-2')?.result, 'correct');

      sync.destroy();
      console.log('✓ Test 8 passed: In-flight race safety, 401 fallback, wrong mode & multi-select');
    }

    // -------------------------------------------------------------------------
    // Test 9: Auto-mastery threshold (0/1/2/3), localStorage correctStreak & manual override
    // -------------------------------------------------------------------------
    {
      const syncStorage = new MemoryStorage();
      const streakStorage = new MemoryStorage();
      const sync = createSyncStore({
        storage: syncStorage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync, storage: streakStorage });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });

      // Default masteryThreshold is 2 (连对 2 次)
      assert.equal(quiz.masteryThreshold, 2);

      // 1st correct on demo-1 -> streak=1, not mastered yet
      const firstRight = quiz.selectOption('B');
      assert.equal(firstRight?.ok, true);
      assert.equal(firstRight?.autoMastered, false);
      assert.equal(quiz.getCorrectStreak('mock-sample', 'demo-1'), 1);
      assert.equal(sync.isMastered('mock-sample', 'demo-1'), false);

      // Repeated click on already-answered card in same set must NOT double-count streak
      assert.equal(quiz.selectOption('B'), null);
      assert.equal(quiz.getCorrectStreak('mock-sample', 'demo-1'), 1);

      // Start new set so demo-1 can be answered a 2nd consecutive time -> auto-mastered!
      quiz.clearSetDrafts();
      const secondRight = quiz.selectOption('B');
      assert.equal(secondRight?.ok, true);
      assert.equal(secondRight?.autoMastered, true);
      assert.equal(quiz.getCorrectStreak('mock-sample', 'demo-1'), 2);
      assert.equal(sync.isMastered('mock-sample', 'demo-1'), true);

      // Verify streak persists across fresh QuizStore hydration from same localStorage
      const hydratedQuiz = createQuizStore({ sync, storage: streakStorage });
      assert.equal(hydratedQuiz.getCorrectStreak('mock-sample', 'demo-1'), 2);

      // Wrong answer immediately clears streak to 0 AND auto-cancels isMastered
      quiz.clearSetDrafts();
      const wrongAns = quiz.selectOption('A');
      assert.equal(wrongAns?.ok, false);
      assert.equal(quiz.getCorrectStreak('mock-sample', 'demo-1'), 0);
      assert.equal(sync.isMastered('mock-sample', 'demo-1'), false);
      assert.equal(sync.isMistake('mock-sample', 'demo-1'), true);

      // Threshold 0 (仅手动) never auto-masters even after consecutive right answers
      quiz.setMasteryThreshold(0);
      assert.equal(quiz.masteryThreshold, 0);
      quiz.clearSetDrafts();
      quiz.selectOption('B');
      assert.equal(quiz.getCorrectStreak('mock-sample', 'demo-1'), 1);
      assert.equal(sync.isMastered('mock-sample', 'demo-1'), false);

      // Threshold 1 (对 1 次) auto-masters immediately on next right answer
      quiz.setMasteryThreshold(1);
      quiz.goToQuestion('demo-3');
      const judgeRight = quiz.selectOption('T');
      assert.equal(judgeRight?.ok, true);
      assert.equal(judgeRight?.autoMastered, true);
      assert.equal(sync.isMastered('mock-sample', 'demo-3'), true);

      // Manual toggleMastered can override at any time and resets streak on un-master
      assert.equal(quiz.toggleMastered('demo-3'), false);
      assert.equal(sync.isMastered('mock-sample', 'demo-3'), false);
      assert.equal(quiz.getCorrectStreak('mock-sample', 'demo-3'), 0);
      assert.equal(quiz.toggleMastered('demo-3'), true);
      assert.equal(sync.isMastered('mock-sample', 'demo-3'), true);

      // resetFilter() must preserve masteryThreshold, batchSize, crossDeviceResume, autoNextOnCorrect, cursorGlow
      assert.equal(sync.autoNextOnCorrect, true);
      quiz.setMasteryThreshold(3);
      quiz.setBatchSize(20);
      sync.updateFilter({ crossDeviceResume: false, autoNextOnCorrect: false, cursorGlow: false });
      quiz.toggleIncludeType('single');
      quiz.resetFilter();
      assert.deepEqual(quiz.filter.includeTypes, []);
      assert.equal(quiz.masteryThreshold, 3);
      assert.equal(quiz.batchSize, 20);
      assert.equal(sync.crossDeviceResumeEnabled, false);
      assert.equal(sync.autoNextOnCorrect, false);
      assert.equal(sync.cursorGlowEnabled, false);

      sync.destroy();
      console.log('✓ Test 9 passed: Auto-mastery threshold, correctStreak persistence & filter pref preservation');
    }

    // -------------------------------------------------------------------------
    // Test 10: In-set draft retention, answer sheet status & cleanup on nextSet/clearSetDrafts
    // -------------------------------------------------------------------------
    {
      const syncStorage = new MemoryStorage();
      const streakStorage = new MemoryStorage();
      const sync = createSyncStore({
        storage: syncStorage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync, storage: streakStorage });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });

      // Q1 (demo-1): answer right
      quiz.selectOption('B');
      assert.equal(quiz.getSetQuestionOutcome('demo-1'), 'correct');

      // Q2 (demo-2): partial selection without submit, move to Q5 (demo-5) and type draft
      quiz.nextQuestion();
      quiz.selectOption('A');
      quiz.selectOption('D');
      quiz.goToIndex(4); // demo-5 (short)
      quiz.setShortDraft('本组内保留的简答草稿');
      quiz.selfGradeShort(false);
      assert.equal(quiz.getSetQuestionOutcome('demo-5'), 'other');

      // Jump back to Q1 & Q2 via answer sheet: drafts MUST still be intact in memory!
      quiz.goToIndex(0);
      assert.equal(quiz.hasAnswered, true);
      assert.equal(quiz.lastSubmissionCorrect, true);
      assert.deepEqual(quiz.selectedOptions, ['B']);

      quiz.goToIndex(1);
      assert.equal(quiz.hasAnswered, false);
      assert.deepEqual(quiz.selectedOptions, ['A', 'D']);

      quiz.goToIndex(4);
      assert.equal(quiz.shortDraft, '本组内保留的简答草稿');
      assert.equal(quiz.lastSubmissionCorrect, false);

      // Summary reflects active set answer sheet accurately
      assert.equal(quiz.setProgressSummary.total, 5);
      assert.equal(quiz.setProgressSummary.correct, 1);
      assert.equal(quiz.setProgressSummary.other, 1);
      assert.equal(quiz.setProgressSummary.unanswered, 3);
      assert.equal(quiz.setProgressSummary.completed, false);

      // 已答记录只进本地会话 localStorage（继续上次恢复），绝不进同步存储/待同步 payload（不进 D1）
      assert.equal(JSON.stringify(syncStorage.dump()).includes('本组内保留的简答草稿'), false);
      assert.equal(JSON.stringify(streakStorage.dump()).includes('本组内保留的简答草稿'), true);
      for (const item of sync.getPendingChanges()) {
        assert.deepEqual(
          Object.keys(item).sort(),
          ['examId', 'isMastered', 'isMistake', 'qid', 'result', 'updatedAt']
        );
      }

      // nextSet() clears all temporary drafts from the completed/previous set
      quiz.nextSet();
      assert.equal(quiz.hasSetDrafts, false);
      assert.equal(quiz.setProgressSummary.answered, 0);
      assert.equal(quiz.shortDraft, '');

      sync.destroy();
      console.log('✓ Test 10 passed: In-set draft retention, answer sheet summary & nextSet draft cleanup');
    }

    // -------------------------------------------------------------------------
    // Test 11: Auto-remove mistake on reaching masteryThreshold + once-only localStorage notice
    // -------------------------------------------------------------------------
    {
      const syncStorage = new MemoryStorage();
      const quizStorage = new MemoryStorage();
      const sync = createSyncStore({
        storage: syncStorage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync, storage: quizStorage });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });
      assert.equal(quiz.masteryThreshold, 2);

      // Fail demo-1 so it enters mistakes
      const wrong1 = quiz.selectOption('A');
      assert.equal(wrong1?.ok, false);
      assert.equal(sync.isMistake('mock-sample', 'demo-1'), true);

      // 1st consecutive correct -> still in mistakes (streak=1 < 2)
      quiz.clearSetDrafts();
      const right1 = quiz.selectOption('B');
      assert.equal(right1?.ok, true);
      assert.equal(right1?.autoClearedMistake, false);
      assert.equal(right1?.notifyAutoClearedMistake, false);
      assert.equal(sync.isMistake('mock-sample', 'demo-1'), true);

      // 2nd consecutive correct -> auto-clears mistake AND triggers once-only notice!
      quiz.clearSetDrafts();
      const right2 = quiz.selectOption('B');
      assert.equal(right2?.ok, true);
      assert.equal(right2?.autoClearedMistake, true);
      assert.equal(right2?.notifyAutoClearedMistake, true);
      assert.equal(sync.isMistake('mock-sample', 'demo-1'), false);
      assert.equal(sync.isMastered('mock-sample', 'demo-1'), true);
      assert.equal(quizStorage.getItem('exam_hub_v2_auto_clear_mistake_noticed'), '1');

      // Second question (demo-3) auto-clears mistake -> MUST be completely silent!
      quiz.goToQuestion('demo-3');
      quiz.selectOption('F'); // wrong -> enters mistakes
      assert.equal(sync.isMistake('mock-sample', 'demo-3'), true);
      quiz.clearSetDrafts();
      quiz.goToQuestion('demo-3');
      quiz.selectOption('T'); // streak=1
      quiz.clearSetDrafts();
      quiz.goToQuestion('demo-3');
      const silentClear = quiz.selectOption('T'); // streak=2 -> auto-clear silently
      assert.equal(silentClear?.autoClearedMistake, true);
      assert.equal(silentClear?.notifyAutoClearedMistake, false, 'Notice must only trigger once site-wide');
      assert.equal(sync.isMistake('mock-sample', 'demo-3'), false);

      // Fresh QuizStore hydrated from same storage also stays silent
      const quiz2 = createQuizStore({ sync, storage: quizStorage });
      quiz2.loadBank(mockBank, { mode: 'practice', ordered: true });
      quiz2.setMasteryThreshold(1);
      sync.updateQuestionState('mock-sample', 'demo-1', { isMistake: true, isMastered: false });
      quiz2.selectOption('B');
      assert.equal(sync.isMistake('mock-sample', 'demo-1'), false);
      assert.equal(quizStorage.getItem('exam_hub_v2_auto_clear_mistake_noticed'), '1');

      sync.destroy();
      console.log('✓ Test 11 passed: Auto-clear mistake on masteryThreshold & once-only notice');
    }

    // -------------------------------------------------------------------------
    // Test 12: application type, examTag filter, batchSize=0 (全部) & custom shortcuts sync
    // -------------------------------------------------------------------------
    {
      const syncStorage = new MemoryStorage();
      const sync = createSyncStore({
        storage: syncStorage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync });
      quiz.loadBank(BLUEPRINT_FIXTURE_BANK, { mode: 'practice', ordered: true });

      assert.equal(quiz.typeCounts.application, 3);
      assert.ok(quiz.availableExamTags.includes('应用·基本路径'));

      // Filter by application type
      quiz.toggleIncludeType('application');
      assert.equal(quiz.eligibleQuestions.length, 3);
      assert.equal(quiz.activeFilterCount, 1);

      // Independent examTag filter
      quiz.resetFilter();
      quiz.toggleExamTag('简答·静态分析');
      assert.deepEqual(
        quiz.eligibleQuestions.map((q) => q.id),
        ['bp-sh1']
      );

      // Batch size 0 ("全部") draws all eligible questions
      quiz.resetFilter();
      quiz.setBatchSize(0);
      assert.equal(quiz.batchSize, 0);
      const allDraw = quiz.nextSet();
      assert.equal(allDraw.drawn.length, BLUEPRINT_FIXTURE_BANK.questions.length);

      // Custom shortcuts persistence + swap + reset
      assert.equal(sync.shortcuts.opt1, 'a');
      assert.equal(sync.shortcuts.opt2, 's');
      assert.equal(sync.shortcuts.opt3, 'd');
      assert.equal(sync.shortcuts.opt4, 'f');
      sync.setShortcut('toggleAnswer', 'v');
      assert.equal(sync.shortcuts.toggleAnswer, 'v');
      sync.swapShortcuts('opt1', 'opt2', 's');
      assert.equal(sync.shortcuts.opt1, 's');
      assert.equal(sync.shortcuts.opt2, 'a');

      const hydrated = createSyncStore({
        storage: syncStorage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      assert.equal(hydrated.shortcuts.toggleAnswer, 'v');
      assert.equal(hydrated.shortcuts.opt1, 's');

      sync.resetShortcuts();
      assert.equal(sync.shortcuts.opt1, 'a');
      assert.equal(sync.shortcuts.toggleAnswer, 'r');

      sync.destroy();
      hydrated.destroy();
      console.log('✓ Test 12 passed: application type, examTag filter, batchSize=0 & custom shortcuts');
    }

    // -------------------------------------------------------------------------
    // Test 13: Final Mock Exam blueprint draw (keepOrder: true), auto-score & 100-pt self-score
    // -------------------------------------------------------------------------
    {
      const sync = createSyncStore({
        storage: new MemoryStorage(),
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      let seed = 99;
      const rng = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };
      const quiz = createQuizStore({ sync, rng });
      quiz.loadBank(BLUEPRINT_FIXTURE_BANK, { mode: 'mock' });

      assert.equal(quiz.hasExamBlueprint, true);
      assert.equal(quiz.mockPaper.length, 8);
      assert.equal(quiz.mockScoreSummary.totalMax, 100);
      assert.equal(quiz.mockScoreSummary.objectiveMax, 40);
      assert.equal(quiz.mockScoreSummary.subjectiveMax, 60);

      // Verify keepOrder: true preserves exact 1 -> 2 -> 3 order on basis-path application questions!
      const appItems = quiz.mockPaper.filter((i) => i.sectionId === 'sec-app-path');
      assert.deepEqual(
        appItems.map((i) => i.qid),
        ['bp-app-1', 'bp-app-2', 'bp-app-3']
      );

      // Answer first objective question correctly without spoiler reveal prior to submit
      const firstQ = quiz.currentQuestion;
      assert.ok(firstQ);
      quiz.selectOption(String(firstQ.correctAnswer));
      assert.equal(quiz.isAnswerVisible, false, 'Mock mode must not reveal answers before submission');
      assert.equal(quiz.mockScoreSummary.answeredCount, 1);

      // Answer second objective question wrongly
      quiz.nextQuestion();
      const secondQ = quiz.currentQuestion;
      assert.ok(secondQ);
      const wrongChoice = secondQ.correctAnswer === 'A' ? 'B' : 'A';
      quiz.selectOption(wrongChoice);

      // Submit mock exam -> objective auto-graded (15 + 0 + 0 + 0 = 15), wrong attempted enters mistakes
      const submitRes = quiz.submitMockExam();
      assert.equal(quiz.mockSubmitted, true);
      assert.equal(submitRes.summary.objectiveScore, 15);
      assert.equal(submitRes.summary.objectiveWrongCount, 1);
      assert.equal(submitRes.summary.objectiveUnansweredCount, submitRes.summary.objectiveTotalCount - 2);
      assert.equal(submitRes.summary.objectivePartialCount, 0);
      assert.equal(submitRes.summary.pendingSubjectiveCount, 4);
      assert.equal(sync.isMistake('blueprint-sample', secondQ.id), true);

      // Self-grade subjective & application questions -> aggregates live into 100-pt total
      quiz.setMockSelfScore('bp-sh1', 25);
      quiz.setMockSelfScore('bp-app-1', 10);
      quiz.setMockSelfScore('bp-app-2', 8.5);
      quiz.setMockSelfScore('bp-app-3', 10);
      assert.equal(quiz.mockScoreSummary.subjectiveScore, 53.5);
      assert.equal(quiz.mockScoreSummary.totalScore, 68.5);
      assert.equal(quiz.mockScoreSummary.gradedSubjectiveCount, 4);
      assert.equal(quiz.mockScoreSummary.pendingSubjectiveCount, 0);

      sync.destroy();
      console.log('✓ Test 13 passed: 100-point blueprint mock exam draw (keepOrder), auto-score & self-score');
    }

    // -------------------------------------------------------------------------
    // Test 14: Saved Mock Papers persistence/restore + Subject Space filterPreset
    // -------------------------------------------------------------------------
    {
      const syncStorage = new MemoryStorage();
      const mockStorage = new MemoryStorage();
      const sync = createSyncStore({
        storage: syncStorage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const mockPapers = createMockPaperStore({ storage: mockStorage, now: () => 1700000000000 });
      const quiz = createQuizStore({ sync, mockPapers });

      // Entering a per-type book applies filterPreset cleanly
      quiz.loadBank(BLUEPRINT_FIXTURE_BANK, {
        mode: 'practice',
        filterPreset: { includeTypes: ['single'], excludeTypes: [], examTags: [], topics: [] },
      });
      assert.deepEqual(quiz.filter.includeTypes, ['single']);
      assert.equal(quiz.eligibleQuestions.every((q) => q.type === 'single'), true);

      // Entering Full Bank clears type filters
      quiz.loadBank(BLUEPRINT_FIXTURE_BANK, {
        mode: 'practice',
        filterPreset: { includeTypes: [], excludeTypes: [], examTags: [], topics: [] },
      });
      assert.deepEqual(quiz.filter.includeTypes, []);
      assert.equal(quiz.eligibleQuestions.length, BLUEPRINT_FIXTURE_BANK.questions.length);

      // Generate & save Mock Paper #1
      const p1 = quiz.createSavedMockPaper('sqt');
      assert.ok(p1);
      assert.equal(p1.serial, 1);
      assert.equal(p1.title, '模拟卷 · 第 1 套');
      assert.equal(mockPapers.listBySubject('sqt').length, 1);

      // Answer first question -> persists into saved paper without touching syncStore drafts
      const firstQ = quiz.currentQuestion;
      assert.ok(firstQ);
      quiz.selectOption(String(firstQ.correctAnswer));
      const updatedP1 = mockPapers.getById(p1.id);
      assert.ok(updatedP1);
      assert.equal(getMockPaperAnsweredCount(updatedP1), 1);
      assert.equal(getMockPaperProgressPct(updatedP1), Math.round((1 / updatedP1.items.length) * 100));

      // Submit & self-score -> persisted into saved paper
      quiz.submitMockExam();
      quiz.setMockSelfScore('bp-sh1', 20);
      const scoredP1 = mockPapers.getById(p1.id);
      assert.ok(scoredP1);
      assert.equal(scoredP1.submitted, true);
      assert.equal(scoredP1.totalScore, 35); // 15 objective + 20 subjective

      // Generate Mock Paper #2 -> serial increments to 2
      const p2 = quiz.createSavedMockPaper('sqt');
      assert.ok(p2);
      assert.equal(p2.serial, 2);
      assert.equal(mockPapers.listBySubject('sqt').length, 2);

      // Hydrate fresh MockPaperStore from localStorage & reload Paper #1 verbatim
      const hydratedPapers = createMockPaperStore({ storage: mockStorage });
      const loadedP1 = hydratedPapers.getById(p1.id);
      assert.ok(loadedP1);
      const quiz2 = createQuizStore({ sync, mockPapers: hydratedPapers });
      quiz2.loadBank(BLUEPRINT_FIXTURE_BANK, { mode: 'mock', savedMockPaper: loadedP1 });
      assert.equal(quiz2.activeMockPaperId, p1.id);
      assert.equal(quiz2.mockSubmitted, true);
      assert.equal(quiz2.mockScoreSummary.totalScore, 35);

      // Deleting Paper #2 removes it cleanly
      assert.equal(hydratedPapers.remove(p2.id), true);
      assert.equal(hydratedPapers.listBySubject('sqt').length, 1);

      // A fixed paper can be taken and resumed even when the bank has no random draw.
      const preset = {
        id: 'fixed', title: '固定卷', durationMinutes: 90, totalScore: 3,
        sections: [{ id: 'fixed-1', title: '第一组', scorePerQuestion: 1.5, questionIds: ['demo-3', 'demo-1'] }],
      };
      const fixedBank = { ...FIXTURE_BANK, presetPapers: [preset] };
      quiz2.loadBank(fixedBank, { mode: 'practice' });
      const fixed = quiz2.createPresetMockPaper(preset.id);
      assert.ok(fixed);
      assert.equal(quiz2.hasExamBlueprint, false);
      assert.equal(quiz2.activeMockExam.durationMinutes, 90);
      assert.deepEqual(quiz2.currentSetIds, preset.sections[0].questionIds);
      quiz2.selectOption('T');
      quiz2.loadBank(fixedBank, { mode: 'mock', savedMockPaper: hydratedPapers.getById(fixed.id) });
      assert.equal(quiz2.mode, 'mock');
      assert.equal(quiz2.activeMockPaperId, fixed.id);
      assert.deepEqual(quiz2.selectedOptions, ['T']);
      assert.equal(quiz2.submitMockExam().summary.objectiveScore, 1.5);

      sync.destroy();
      console.log('✓ Test 14 passed: Saved mock paper shelf persistence, restore, delete & per-type book presets');
    }

    // -------------------------------------------------------------------------
    // Test 15: Mode switching (`practice <-> recite`) with `batchSize = 0` must NOT falsely complete a round
    // -------------------------------------------------------------------------
    {
      const sync = createSyncStore({
        storage: new MemoryStorage(),
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync });
      quiz.loadBank(BLUEPRINT_FIXTURE_BANK, { mode: 'practice', batchSize: 0 });
      assert.equal(quiz.currentSet.length, BLUEPRINT_FIXTURE_BANK.questions.length);
      assert.equal(quiz.cycleCount, 1);

      const initialOrder = [...quiz.currentSetIds];
      // Switch to recite and back to practice multiple times without answering
      for (let i = 0; i < 3; i++) {
        quiz.setMode('recite');
        assert.equal(quiz.mode, 'recite');
        assert.equal(quiz.cycleCount, 1);
        quiz.setMode('practice');
        assert.equal(quiz.mode, 'practice');
        assert.equal(quiz.cycleCount, 1);
        assert.equal(quiz.cycleJustReset, false);
        assert.equal(quiz.cycleResetNotice, null);
        assert.deepEqual(quiz.currentSetIds, initialOrder);
      }

      // Changing filter while in recite and returning to practice also keeps cycleCount=1
      quiz.setMode('recite');
      quiz.toggleIncludeType('single');
      quiz.setMode('practice');
      assert.equal(quiz.cycleCount, 1);
      assert.equal(quiz.cycleJustReset, false);
      assert.equal(quiz.cycleResetNotice, null);

      sync.destroy();
      console.log('✓ Test 15 passed: Recite mode-switch preserves practice batch without bogus cycle reset');
    }

    // -------------------------------------------------------------------------
    // Test 16: `by-type-topic` sequential practice order, live switching & persistence
    // -------------------------------------------------------------------------
    {
      const CHAPTER_INTERLEAVED_BANK = {
        id: 'chapter-interleaved',
        subjectId: 'sqt',
        title: '章节交错题型样库',
        version: 2,
        questions: [
          {
            id: 's-1-1',
            type: 'single',
            topic: '1.1 基础概念',
            stem: '1.1 单选',
            options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
            correctAnswer: 'A',
            answerFormats: { points: ['A'], brief: 'A', detail: 'A' },
          },
          {
            id: 'm-1-1',
            type: 'multi',
            topic: '1.1 基础概念',
            stem: '1.1 多选',
            options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
            correctAnswer: ['A', 'B'],
            answerFormats: { points: ['AB'], brief: 'AB', detail: 'AB' },
          },
          {
            id: 'j-1-1',
            type: 'judge',
            topic: '1.1 基础概念',
            stem: '1.1 判断',
            options: [{ key: 'T', text: '正确' }, { key: 'F', text: '错误' }],
            correctAnswer: 'T',
            answerFormats: { points: ['T'], brief: 'T', detail: 'T' },
          },
          {
            id: 's-1-2',
            type: 'single',
            topic: '1.2 过程模型',
            stem: '1.2 单选',
            options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
            correctAnswer: 'B',
            answerFormats: { points: ['B'], brief: 'B', detail: 'B' },
          },
          {
            id: 'j-1-2',
            type: 'judge',
            topic: '1.2 过程模型',
            stem: '1.2 判断',
            options: [{ key: 'T', text: '正确' }, { key: 'F', text: '错误' }],
            correctAnswer: 'F',
            answerFormats: { points: ['F'], brief: 'F', detail: 'F' },
          },
          {
            id: 's-2-1',
            type: 'single',
            topic: '2.1 黑盒测试',
            stem: '2.1 单选',
            options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
            correctAnswer: 'A',
            answerFormats: { points: ['A'], brief: 'A', detail: 'A' },
          },
          {
            id: 'm-2-1',
            type: 'multi',
            topic: '2.1 黑盒测试',
            stem: '2.1 多选',
            options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
            correctAnswer: ['A', 'B'],
            answerFormats: { points: ['AB'], brief: 'AB', detail: 'AB' },
          },
          {
            id: 'sh-2-1',
            type: 'short',
            topic: '2.1 黑盒测试',
            stem: '2.1 简答',
            correctAnswer: '要点',
            answerFormats: { points: ['要点'], brief: '要点', detail: '要点' },
          },
        ],
      };

      const storage = new MemoryStorage();
      let seed = 7;
      const rng = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };
      const sync = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync, rng });

      // Start with default 'by-type' (random draw) and batchSize=3, untouched
      quiz.loadBank(CHAPTER_INTERLEAVED_BANK, { mode: 'practice', batchSize: 3 });
      assert.equal(quiz.practiceOrder, 'by-type');

      // Switching to 'by-type-topic' before any progress redraws from earliest type+chapter without cycle reset
      quiz.setPracticeOrder('by-type-topic');
      assert.equal(quiz.practiceOrder, 'by-type-topic');
      assert.equal(quiz.cycleCount, 1);
      assert.equal(quiz.cycleJustReset, false);
      assert.deepEqual(quiz.currentSetIds, ['s-1-1', 's-1-2', 's-2-1']);

      // Subsequent batches follow exact type -> chapter/bank order without repeats
      const b2 = quiz.nextSet();
      assert.equal(b2.cycleReset, false);
      assert.deepEqual(b2.drawn.map((q) => q.id), ['m-1-1', 'm-2-1', 'j-1-1']);

      const b3 = quiz.nextSet();
      assert.equal(b3.cycleReset, false);
      assert.deepEqual(b3.drawn.map((q) => q.id), ['j-1-2', 'sh-2-1']);

      // Exhausted cycle resets cleanly and restarts from the very first question in type+chapter order
      const b4 = quiz.nextSet();
      assert.equal(b4.cycleReset, true);
      assert.equal(quiz.cycleCount, 2);
      assert.deepEqual(b4.drawn.map((q) => q.id), ['s-1-1', 's-1-2', 's-2-1']);

      // Switching mid-batch with an active draft reorders in-place into exact (type, bankIndex) order
      // while keeping drafts and staying on the active question
      quiz.setBatchSize(0);
      quiz.setPracticeOrder('random');
      quiz.loadBank(CHAPTER_INTERLEAVED_BANK, { mode: 'practice', batchSize: 0 });
      const activeQ = quiz.currentQuestion;
      assert.ok(activeQ);
      quiz.showAnswer();
      assert.equal(quiz.hasSetDrafts, true);

      quiz.setPracticeOrder('by-type-topic');
      assert.deepEqual(quiz.currentSetIds, [
        's-1-1',
        's-1-2',
        's-2-1',
        'm-1-1',
        'm-2-1',
        'j-1-1',
        'j-1-2',
        'sh-2-1',
      ]);
      assert.equal(quiz.currentQuestion?.id, activeQ.id);
      assert.equal(quiz.isAnswerVisible, true, 'In-place reorder must preserve active draft');

      // resetFilter() & localStorage hydration preserve practiceOrder='by-type-topic'
      quiz.toggleIncludeType('single');
      quiz.resetFilter();
      assert.equal(quiz.practiceOrder, 'by-type-topic');

      const hydrated = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      assert.equal(hydrated.practiceOrder, 'by-type-topic');

      sync.destroy();
      hydrated.destroy();
      console.log('✓ Test 16 passed: by-type-topic sequential ordering, live switch & persistence');
    }

    // -------------------------------------------------------------------------
    // Test 17: eh-widget root `bank.widgets` reuse (`use` + shallow override + `activePath`)
    // -------------------------------------------------------------------------
    {
      const widgetsMod = await server.ssrLoadModule('/src/client/lib/widgets.ts');
      const textBlocksMod = await server.ssrLoadModule('/src/client/lib/text-blocks.ts');

      const bankWidgets = {
        'cfg-shared': {
          kind: 'cfg',
          title: '默认控制流图',
          nodes: [
            { id: '1', label: 'entry' },
            { id: '2', label: 'if (x > 0)', shape: 'diamond' },
            { id: '3', label: 'return 1' },
            { id: '4', label: 'return 0' },
          ],
          edges: [
            { from: '1', to: '2' },
            { from: '2', to: '3', label: '真', tone: 'true' },
            { from: '2', to: '4', label: '假', tone: 'false' },
          ],
          paths: [
            { id: 'p1', label: '路径 1', nodes: ['1', '2', '3'] },
            { id: 'p2', label: '路径 2', nodes: ['1', '2', '4'] },
          ],
        },
      };

      const refBlock = '说明文本\n```eh-widget\n{"use":"cfg-shared","activePath":"p2","title":"覆盖标题"}\n```';
      const blocks = textBlocksMod.parseRichBlocks(refBlock, bankWidgets);
      const widgetBlock = blocks.find((b) => b.type === 'widget');
      assert.ok(widgetBlock && widgetBlock.spec && !widgetBlock.error);
      assert.equal(widgetBlock.spec.title, '覆盖标题');
      assert.equal(widgetBlock.spec.activePath, 'p2');
      assert.equal(widgetBlock.spec.nodes.length, 4);

      // Missing `use` key produces friendly diagnostic error
      const badUse = widgetsMod.parseWidgetSpec('{"use":"missing-key"}', bankWidgets);
      assert.equal(badUse.ok, false);

      // Nonexistent `activePath` rejected cleanly
      const badPath = widgetsMod.parseWidgetSpec(
        '{"use":"cfg-shared","activePath":"p999"}',
        bankWidgets
      );
      assert.equal(badPath.ok, false);

      // Inline JSON without `use` stays 100% backward compatible
      const inlineRes = widgetsMod.parseWidgetSpec(JSON.stringify(bankWidgets['cfg-shared']));
      assert.equal(inlineRes.ok, true);
      assert.equal(inlineRes.spec.title, '默认控制流图');

      console.log('✓ Test 17 passed: eh-widget root widgets reuse, activePath & inline compat');

      // -----------------------------------------------------------------------
      // Test 18: eh-widget `kind: "grid-stepper"` inline, root reuse, activeMode/activeStep & validation
      // -----------------------------------------------------------------------
      const gridTemplate = {
        kind: 'grid-stepper',
        title: '主存交叉编址解析',
        modes: [
          {
            id: 'low',
            label: '低位交叉编址',
            summary: 'M0 -> M1 -> M2 -> M3',
            columns: [
              {
                id: 'm0',
                title: 'M0',
                cells: [
                  { id: 'a0', title: '地址 0', sub: '000 · 体内0' },
                  { id: 'a4', title: '地址 4', sub: '100 · 体内1' },
                ],
              },
              {
                id: 'm1',
                title: 'M1',
                cells: [{ id: 'a1', title: '地址 1', sub: '001 · 体内0' }],
              },
            ],
            steps: [
              { label: '地址 0', activeCol: 'm0', activeCells: ['a0'], desc: '命中 M0' },
              { label: '地址 1', activeCol: 'm1', activeCells: ['a1'], desc: '命中 M1' },
            ],
          },
          {
            id: 'high',
            label: '高位交叉编址',
            summary: 'M0 -> M0',
            columns: [
              {
                id: 'm0',
                title: 'M0',
                cells: [
                  { id: 'h0', title: '地址 0' },
                  { id: 'h1', title: '地址 1' },
                ],
              },
            ],
            steps: [
              { label: '地址 0', activeCol: 'm0', activeCells: ['h0'], desc: '高位步骤0' },
              { label: '地址 1', activeCol: 'm0', activeCells: ['h1'], desc: '高位步骤1' },
            ],
          },
        ],
      };

      // Inline parse
      const gsInline = widgetsMod.parseWidgetSpec(JSON.stringify(gridTemplate));
      assert.equal(gsInline.ok, true);
      assert.equal(gsInline.spec.kind, 'grid-stepper');
      assert.equal(gsInline.spec.modes.length, 2);

      // Root widgets reuse with `activeMode` + numeric/string `activeStep`
      const gsBankWidgets = { 'mem-interleave': gridTemplate };
      const gsUseBlock = '```eh-widget\n{"use":"mem-interleave","activeMode":"high","activeStep":1,"title":"高位演示"}\n```';
      const gsParsedBlocks = textBlocksMod.parseRichBlocks(gsUseBlock, gsBankWidgets);
      const gsWidgetBlock = gsParsedBlocks.find((b) => b.type === 'widget');
      assert.ok(gsWidgetBlock && gsWidgetBlock.spec && !gsWidgetBlock.error);
      assert.equal(gsWidgetBlock.spec.kind, 'grid-stepper');
      assert.equal(gsWidgetBlock.spec.title, '高位演示');
      assert.equal(gsWidgetBlock.spec.activeMode, 'high');
      assert.equal(gsWidgetBlock.spec.activeStep, 1);
      assert.equal(
        widgetsMod.resolveGridStepperInitialStep(gsWidgetBlock.spec.modes[1], gsWidgetBlock.spec.activeStep),
        1
      );

      // String `activeStep` matching step label
      const gsStrStep = widgetsMod.parseWidgetSpec(
        '{"use":"mem-interleave","activeMode":"high","activeStep":"地址 1"}',
        gsBankWidgets
      );
      assert.equal(gsStrStep.ok, true);
      assert.equal(
        widgetsMod.resolveGridStepperInitialStep(gsStrStep.spec.modes[1], gsStrStep.spec.activeStep),
        1
      );

      // Invalid `activeCol`, `activeCells`, `activeMode`, `activeStep` must be rejected
      const badCol = structuredClone(gridTemplate);
      badCol.modes[0].steps[0].activeCol = 'm99';
      assert.equal(widgetsMod.parseWidgetSpec(JSON.stringify(badCol)).ok, false);

      const badCell = structuredClone(gridTemplate);
      badCell.modes[0].steps[0].activeCells = ['missing-cell'];
      assert.equal(widgetsMod.parseWidgetSpec(JSON.stringify(badCell)).ok, false);

      assert.equal(
        widgetsMod.parseWidgetSpec('{"use":"mem-interleave","activeMode":"none"}', gsBankWidgets).ok,
        false
      );
      assert.equal(
        widgetsMod.parseWidgetSpec('{"use":"mem-interleave","activeMode":"high","activeStep":9}', gsBankWidgets).ok,
        false
      );

      // Built-in authoring template must itself parse cleanly
      const tmplSpecs = widgetsMod.extractWidgetSpecs(widgetsMod.GRID_STEPPER_WIDGET_TEMPLATE);
      assert.equal(tmplSpecs.length, 1);
      assert.equal(tmplSpecs[0].kind, 'grid-stepper');

      console.log('✓ Test 18 passed: eh-widget grid-stepper parsing, root widgets reuse & validation');
    }

    // -------------------------------------------------------------------------
    // Test 19: Option Shuffling (`shuffleOptions` default true, canonical grading,
    //          answer letter remapping, recite/judge exclusions, mock paper persistence)
    // -------------------------------------------------------------------------
    {
      const banksMod = await server.ssrLoadModule('/src/client/lib/banks.ts');
      const { resolveDisplayedCorrectAnswer } = banksMod;

      const storage = new MemoryStorage();
      const mockStorage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const mockPapers = createMockPaperStore({ storage: mockStorage });

      // Sequence PRNG so shuffles are deterministic and change across rounds.
      let rngTick = 0;
      const seqRng = () => {
        rngTick += 1;
        return ((rngTick * 0.371) % 1);
      };
      const quiz = createQuizStore({ sync, mockPapers, rng: seqRng, storage });

      // Default enabled
      assert.equal(sync.shuffleOptions, true);
      assert.equal(quiz.shuffleOptions, true);

      quiz.loadBank(mockBank, { mode: 'practice', batchSize: 5, ordered: true });
      const singleQ = mockBank.questions[0]; // correctAnswer: 'B'
      const multiQ = mockBank.questions[1]; // correctAnswer: ['A', 'B', 'C']
      const judgeQ = mockBank.questions[2]; // T / F

      // Single & multi options are visibly shuffled while displayKey stays A,B,C,D
      const singleOpts = quiz.getDisplayOptions(singleQ);
      assert.deepEqual(
        singleOpts.map((o) => o.displayKey),
        ['A', 'B', 'C', 'D']
      );
      assert.notDeepEqual(
        singleOpts.map((o) => o.originKey),
        ['A', 'B', 'C', 'D'],
        'single options should not remain in identity order when shuffleOptions is on'
      );
      // Every option's text matches its originKey
      for (const opt of singleOpts) {
        const canon = singleQ.options.find((o) => o.key === opt.originKey);
        assert.ok(canon);
        assert.equal(opt.text, canon.text);
      }

      // Multi options also shuffle and answer resolver sorts displayed letters in visual order
      const multiOpts = quiz.getDisplayOptions(multiQ);
      assert.deepEqual(
        multiOpts.map((o) => o.displayKey),
        ['A', 'B', 'C', 'D']
      );
      assert.notDeepEqual(
        multiOpts.map((o) => o.originKey),
        ['A', 'B', 'C', 'D']
      );
      const multiResolved = resolveDisplayedCorrectAnswer(multiQ, multiOpts);
      assert.equal(multiResolved.originalText, 'A、B、C');
      const expectedMultiVisual = multiOpts
        .filter((o) => ['A', 'B', 'C'].includes(o.originKey))
        .map((o) => o.displayKey)
        .join('、');
      assert.equal(multiResolved.displayText, expectedMultiVisual);

      // A compact answer must grade and shuffle like an array without mutating the source bank.
      const { normalizeObjectiveQuestions } = await server.ssrLoadModule('/src/shared/judge.ts');
      const compact = { ...multiQ, correctAnswer: 'ABC' };
      const custom = { ...compact, options: [...compact.options, { key: 'ABC', text: '组合键' }] };
      const unknown = { ...compact, correctAnswer: 'AX' };
      const normalized = normalizeObjectiveQuestions({ questions: [compact, custom, unknown, multiQ] });
      assert.equal(compact.correctAnswer, 'ABC');
      assert.deepEqual(normalized.questions[0].correctAnswer, multiQ.correctAnswer);
      assert.deepEqual(resolveDisplayedCorrectAnswer(normalized.questions[0], multiOpts), multiResolved);
      assert.equal(normalized.questions[1], custom);
      assert.equal(normalized.questions[2], unknown);
      assert.equal(normalized.questions[3], multiQ);

      // Single answer resolution maps canonical 'B' to its current visual letter
      const singleResolved = resolveDisplayedCorrectAnswer(singleQ, singleOpts);
      const correctVisualSlot = singleOpts.find((o) => o.originKey === 'B');
      assert.equal(singleResolved.displayText, correctVisualSlot.displayKey);
      assert.equal(singleResolved.originalText, 'B');
      assert.equal(singleResolved.isRemapped, correctVisualSlot.displayKey !== 'B');

      // Judge options (T / F) are NEVER shuffled
      const judgeOpts = quiz.getDisplayOptions(judgeQ);
      assert.deepEqual(
        judgeOpts.map((o) => o.originKey),
        ['T', 'F']
      );
      assert.deepEqual(
        judgeOpts.map((o) => o.displayKey),
        ['T', 'F']
      );

      // Canonical grading works regardless of visual slot
      quiz.goToQuestion(singleQ.id);
      const gradeRes = quiz.selectOption(correctVisualSlot.originKey);
      assert.equal(gradeRes?.ok, true);

      // Order remains stable while navigating away & back within the same set
      quiz.nextQuestion();
      quiz.prevQuestion();
      assert.deepEqual(
        quiz.getDisplayOptions(singleQ).map((o) => o.originKey),
        singleOpts.map((o) => o.originKey)
      );

      // Recite mode always shows original canonical order, and returning to practice preserves batch order
      quiz.setMode('recite');
      assert.deepEqual(
        quiz.getDisplayOptions(singleQ).map((o) => o.originKey),
        ['A', 'B', 'C', 'D']
      );
      quiz.setMode('practice');
      assert.deepEqual(
        quiz.getDisplayOptions(singleQ).map((o) => o.originKey),
        singleOpts.map((o) => o.originKey)
      );

      // Disabling shuffle immediately restores original order while preserving answered state
      quiz.setShuffleOptions(false);
      assert.equal(sync.shuffleOptions, false);
      assert.deepEqual(
        quiz.getDisplayOptions(singleQ).map((o) => o.originKey),
        ['A', 'B', 'C', 'D']
      );
      assert.equal(quiz.lastSubmissionCorrect, true);

      // `resetFilter()` preserves `shuffleOptions` preference
      quiz.resetFilter();
      assert.equal(sync.shuffleOptions, false);

      // Re-enabling shuffle immediately shuffles again and persists to storage
      quiz.setShuffleOptions(true);
      assert.equal(sync.shuffleOptions, true);
      const reshuffled = quiz.getDisplayOptions(singleQ).map((o) => o.originKey);
      assert.notDeepEqual(reshuffled, ['A', 'B', 'C', 'D']);

      // Mock paper saves and restores its per-paper optionOrders verbatim
      quiz.loadBank(BLUEPRINT_FIXTURE_BANK, { mode: 'mock' });
      const mockSingleQ = BLUEPRINT_FIXTURE_BANK.questions.find(
        (q) => q.id === quiz.mockPaper[0].qid
      );
      const mockInitialOrder = quiz.getDisplayOptions(mockSingleQ).map((o) => o.originKey);
      assert.notDeepEqual(mockInitialOrder, ['A', 'B', 'C', 'D']);

      const savedPaper = mockPapers.getById(quiz.activeMockPaperId);
      assert.ok(savedPaper?.optionOrders?.[mockSingleQ.id]);
      assert.deepEqual(savedPaper.optionOrders[mockSingleQ.id], mockInitialOrder);

      // Reloading saved mock paper preserves the exact same option order
      const quizReloaded = createQuizStore({ sync, mockPapers, rng: () => 0.123, storage });
      quizReloaded.loadBank(BLUEPRINT_FIXTURE_BANK, {
        mode: 'mock',
        savedMockPaper: savedPaper,
      });
      assert.deepEqual(
        quizReloaded.getDisplayOptions(mockSingleQ).map((o) => o.originKey),
        mockInitialOrder
      );

      console.log('✓ Test 19 passed: shuffleOptions default on, canonical grading, answer remapping & mock persistence');
    }


    // -------------------------------------------------------------------------
    // Test 20: 「继续上次」整组恢复已答记录（退出/重载后不只恢复位置）
    // -------------------------------------------------------------------------
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({
        storage,
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = createQuizStore({ sync, storage });
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true });
      const setIds = [...quiz.currentSetIds];
      // Q1 答对、Q2 多选答错、停在 Q3
      quiz.selectOption('B');
      assert.equal(quiz.hasAnswered, true);
      assert.equal(quiz.nextQuestion(), true);
      quiz.selectOption('A');
      quiz.submitMultiAnswer();
      assert.equal(quiz.getSetQuestionOutcome('demo-2'), 'other');
      assert.equal(quiz.nextQuestion(), true);
      assert.equal(quiz.currentQuestion?.id, 'demo-3');

      // 模拟退出/刷新：全新 store + 同一 localStorage，点「继续上次」(startQid=锚点)
      const quiz2 = createQuizStore({ sync, storage });
      quiz2.loadBank(mockBank, { mode: 'practice', startQid: 'demo-3' });
      assert.deepEqual(quiz2.currentSetIds, setIds, 'Resume must restore the same set order');
      assert.equal(quiz2.currentQuestion?.id, 'demo-3', 'Resume must land on anchor question');
      assert.equal(quiz2.getSetQuestionOutcome('demo-1'), 'correct');
      assert.equal(quiz2.getSetQuestionOutcome('demo-2'), 'other');
      assert.equal(quiz2.goToIndex(0), true);
      assert.deepEqual(quiz2.selectedOptions, ['B'], 'Answered option record must survive resume');
      assert.equal(quiz2.hasAnswered, true);
      assert.equal(quiz2.lastSubmissionCorrect, true);
      assert.equal(quiz2.goToIndex(1), true);
      assert.deepEqual(quiz2.selectedOptions, ['A']);
      assert.equal(quiz2.lastSubmissionCorrect, false);

      sync.destroy();
      console.log('✓ Test 20 passed: resume restores set order + answered records, not just position');
    }

    // -------------------------------------------------------------------------
    // Test 21: 题库逻辑审查回归（组卷重叠节/判分归一化/周期回滚/恢复清洗/同步分片/统计封顶）
    // -------------------------------------------------------------------------
    {
      const { normalizeObjectiveQuestions } = await server.ssrLoadModule('/src/shared/judge.ts');
      const banksMod = await server.ssrLoadModule('/src/client/lib/banks.ts');
      const opt = (key, text) => ({ key, text });
      const baseQ = {
        topic: 't',
        stem: 's',
        answerFormats: { points: [], brief: '', detail: '' },
      };
      const norm = normalizeObjectiveQuestions({
        questions: [
          { ...baseQ, id: 'j1', type: 'judge', correctAnswer: '是', options: [opt('A', '正确。'), opt('B', '错误')] },
          { ...baseQ, id: 'j2', type: 'judge', correctAnswer: '否', options: [opt('A', '正确'), opt('B', '错误')] },
          { ...baseQ, id: 'j3', type: 'judge', correctAnswer: 'A', options: [opt('A', '错误。'), opt('B', '正确')] },
          { ...baseQ, id: 'm1', type: 'multi', correctAnswer: 'abd', options: [opt('A', '1'), opt('B', '2'), opt('C', '3'), opt('D', '4')] },
          { ...baseQ, id: 'm2', type: 'multi', correctAnswer: 'A,B,D', options: [opt('A', '1'), opt('B', '2'), opt('C', '3'), opt('D', '4')] },
          { ...baseQ, id: 'm3', type: 'multi', correctAnswer: ['AB', 'D'], options: [opt('A', '1'), opt('B', '2'), opt('C', '3'), opt('D', '4')] },
          { ...baseQ, id: 'm4', type: 'multi', correctAnswer: 'ABC', options: [opt('A', '1'), opt('B', '2'), opt('C', '3'), opt('ABC', '组合')] },
        ],
      });
      assert.equal(norm.questions[0].correctAnswer, 'T');
      assert.equal(norm.questions[1].correctAnswer, 'F');
      assert.equal(norm.questions[2].correctAnswer, 'F');
      assert.deepEqual(norm.questions[3].correctAnswer, ['A', 'B', 'D']);
      assert.deepEqual(norm.questions[4].correctAnswer, ['A', 'B', 'D']);
      assert.deepEqual(norm.questions[5].correctAnswer, ['A', 'B', 'D']);
      assert.equal(norm.questions[6].correctAnswer, 'ABC', 'Custom multi-char key must not split');
      assert.equal(
        banksMod.formatCorrectAnswerText({ ...baseQ, id: 's1', type: 'single', correctAnswer: 'b' }),
        'B'
      );

      // 统计封顶：孤儿状态记录不能让 correct/mistakes/mastered 超过题数
      const capped = banksMod.computeSubjectStats(
        { banks: [{ id: 'b1', questionCount: 10 }] },
        () => ({ answered: 15, correct: 12, mistakes: 11, mastered: 13 })
      );
      assert.deepEqual(capped, { total: 10, answered: 10, correct: 10, mistakes: 10, mastered: 10, pct: 100 });

      // 模拟卷重叠节：空 examTag 节与 tagged 节共享池，评价与抽题都不能抽不满/误判可生成
      const mkSingle = (id, examTag) => ({
        ...baseQ,
        id,
        type: 'single',
        examTag,
        options: [opt('A', '1'), opt('B', '2')],
        correctAnswer: 'A',
      });
      const overlapBank = {
        id: 'overlap-bank',
        subjectId: 'demo',
        title: '重叠节测试库',
        version: 2,
        examBlueprint: {
          title: '卷',
          totalScore: 10,
          durationMinutes: 60,
          sections: [
            { id: 'sec-any', title: '任意单选', type: 'single', examTag: '', count: 3, scorePerQuestion: 1, totalScore: 3 },
            { id: 'sec-x', title: 'X单选', type: 'single', examTag: 'X', count: 2, scorePerQuestion: 1, totalScore: 2 },
          ],
        },
        questions: [
          mkSingle('x1', 'X'),
          mkSingle('x2', 'X'),
          mkSingle('y1', ''),
          mkSingle('y2', ''),
          mkSingle('y3', ''),
        ],
      };
      const overlapPool = evaluateMockPool(overlapBank.examBlueprint, [overlapBank]);
      assert.equal(overlapPool.canGenerate, true);
      assert.equal(overlapPool.sections[0].effectiveAvailable, 3, 'Whole-type section must reserve tagged pool first');
      const infeasible = evaluateMockPool(
        {
          ...overlapBank.examBlueprint,
          sections: [
            { ...overlapBank.examBlueprint.sections[0], count: 4 },
            overlapBank.examBlueprint.sections[1],
          ],
        },
        [overlapBank]
      );
      assert.equal(infeasible.canGenerate, false, 'Total required 6 > pool 5 must not pass evaluation');

      {
        const sync = createSyncStore({ storage: new MemoryStorage(), documentTarget: null, windowTarget: null, autoAttachListeners: false });
        const quiz = createQuizStore({ sync, storage: new MemoryStorage(), rng: () => 0.999 });
        quiz.loadBank(overlapBank, { mode: 'mock' });
        assert.equal(quiz.mockPaper.length, 5);
        assert.deepEqual(
          quiz.mockPaper.filter((i) => i.sectionId === 'sec-x').map((i) => i.qid).sort(),
          ['x1', 'x2']
        );
        assert.deepEqual(
          quiz.mockPaper.filter((i) => i.sectionId === 'sec-any').map((i) => i.qid).sort(),
          ['y1', 'y2', 'y3']
        );
        // 模拟卷内不许自评落账绕过统一判分
        assert.equal(quiz.selfGradeShort(true).ok, false);
        assert.equal(sync.getQuestionState('overlap-bank', quiz.currentQuestion.id), undefined);
        sync.destroy();
      }

      // topic trim + wrong 模式改批量/筛选回滚未答题
      {
        const sync = createSyncStore({ storage: new MemoryStorage(), documentTarget: null, windowTarget: null, autoAttachListeners: false });
        const quiz = createQuizStore({ sync, storage: new MemoryStorage() });
        const topicBank = {
          id: 'topic-bank',
          subjectId: 'demo',
          title: 'topic',
          version: 2,
          questions: ['q1', 'q2', 'q3', 'q4'].map((id) => ({
            ...mkSingle(id, ''),
            topic: ' 章节一 ',
          })),
        };
        quiz.loadBank(topicBank, { mode: 'practice', ordered: true });
        assert.deepEqual(quiz.availableTopics, ['章节一']);
        quiz.toggleTopic('章节一');
        assert.equal(quiz.eligibleQuestions.length, 4, 'Trimmed topic filter must match spaced topic');
        quiz.clearTopics();
        for (const q of topicBank.questions) {
          sync.updateQuestionState('topic-bank', q.id, { result: 'other', isMistake: true });
        }
        quiz.loadBank(topicBank, { mode: 'wrong', batchSize: 2 });
        assert.equal(quiz.seenInCycle.size, 2);
        quiz.setBatchSize(3);
        assert.equal(quiz.seenInCycle.size, 0, 'Wrong-mode batch change must roll back unanswered');
        assert.equal(quiz.nextSet().drawn.length, 3);
        quiz.toggleIncludeType('single');
        assert.equal(quiz.seenInCycle.size, 0, 'Wrong-mode filter change must roll back unanswered');
        sync.destroy();
      }

      // 填空全角输入 + multi 空标准答案空选不判对
      {
        const sync = createSyncStore({ storage: new MemoryStorage(), documentTarget: null, windowTarget: null, autoAttachListeners: false });
        const quiz = createQuizStore({ sync, storage: new MemoryStorage() });
        const gradeBank = {
          id: 'grade-bank',
          subjectId: 'demo',
          title: 'grade',
          version: 2,
          questions: [
            { ...baseQ, id: 'b1', type: 'blank', correctAnswer: ['TCP', '--network'] },
            { ...baseQ, id: 'm-empty', type: 'multi', correctAnswer: '', options: [opt('A', '1'), opt('B', '2')] },
          ],
        };
        quiz.loadBank(gradeBank, { mode: 'practice', ordered: true });
        assert.equal(quiz.submitBlankAnswer(['ＴＣＰ', '－－network']).ok, true);
        assert.equal(quiz.nextQuestion(), true);
        assert.equal(quiz.submitMultiAnswer([]).ok, false);
        assert.equal(sync.getQuestionState('grade-bank', 'm-empty')?.result, 'other');
        sync.destroy();
      }

      // 继续上次恢复：去重 + isNextLocked 残留清洗
      {
        const storage = new MemoryStorage();
        const draft = {
          isAnswerVisible: true,
          hasPeeked: false,
          hasAnswered: true,
          lastSubmissionCorrect: false,
          selectedOptions: ['b', 'B', 'Z'],
          blankInputs: [],
          wrongBlankIndices: [0],
          shortDraft: '',
          isNextLocked: true,
          blankFailedOnce: true,
          markedMasteredOnVisit: false,
          streakBase: -2,
          setOutcome: 'other',
        };
        storage.setItem(
          'exam_hub_v2_quiz_session:owner:0',
          JSON.stringify({
            v: 1,
            bankId: 'mock-sample',
            mode: 'practice',
            currentSetIds: ['demo-1', 'demo-1', 'demo-3'],
            currentIndex: 0,
            drafts: { 'demo-1': draft },
            optionOrders: {},
            seenInCycleIds: ['demo-1', 'demo-1'],
            cycleCount: 1,
            updatedAt: 1,
          })
        );
        const sync = createSyncStore({ storage, documentTarget: null, windowTarget: null, autoAttachListeners: false });
        const quiz = createQuizStore({ sync, storage });
        quiz.loadBank(mockBank, { mode: 'practice', startQid: 'demo-1' });
        assert.deepEqual(quiz.currentSetIds, ['demo-1', 'demo-3']);
        assert.deepEqual(quiz.selectedOptions, ['B']);
        assert.equal(quiz.isNextLocked, false, 'Stale blank lock must not deadlock a single-choice question');
        assert.equal(quiz.nextQuestion(), true);
        sync.destroy();
      }

      // 同步分片：pending > 2000，第二批含迟到记录，游标只认服务端提交顺序。
      {
        const bodies = [];
        let remoteChanges = null;
        const mockFetch = async (input, init) => {
          const url = typeof input === 'string' ? input : input.url;
          if (url.endsWith('/api/auth/login')) {
            return jsonResponse({ user: { id: 9, username: 'bulk', displayName: 'Bulk', role: 'user' } });
          }
          if (url.endsWith('/api/sync')) {
            const body = JSON.parse(String(init.body));
            bodies.push(body);
            return jsonResponse(syncPage(body, remoteChanges ?? body.changes));
          }
          return jsonResponse({ ok: true });
        };
        const sync = createSyncStore({
          storage: null,
          documentTarget: null,
          windowTarget: null,
          autoAttachListeners: false,
          now: () => 1000,
          fetch: mockFetch,
        });
        await sync.login('bulk', 'pw');
        bodies.length = 0;
        for (let i = 0; i < 2005; i++) {
          sync.updateQuestionState('bulk-bank', `q${i}`, { result: 'other', isMistake: true });
        }
        sync.updateQuestionState('bulk-bank', 'q0', { isMastered: true });
        assert.equal(sync.pendingChangeCount, 2005);
        await sync.syncNow('manual');
        await sleep(30);
        assert.deepEqual(bodies.map((b) => b.changes.length), [2000, 5]);
        assert.equal(sync.pendingChangeCount, 0);
        assert.ok(
          Math.max(...bodies[0].changes.map(q => q.updatedAt)) > Math.max(...bodies[1].changes.map(q => q.updatedAt)),
          'B1 的第二批设备时间全部小于第一批峰值'
        );
        assert.deepEqual(bodies.map(b => b.sinceVersion), [0, 2000]);

        remoteChanges = [
          { examId: 'bulk-bank', qid: 'remote', result: 'correct', isMistake: false, isMastered: true, updatedAt: 9999999999 },
        ];
        await sync.syncNow('manual');
        const local = sync.updateQuestionState('bulk-bank', 'after-remote', { result: 'other', isMistake: true });
        assert.ok(local.updatedAt > 9999999999, 'Local edit must jump past the pulled cursor');
        sync.destroy();
      }

      console.log('✓ Test 21 passed: bank-logic audit regressions (mock overlap, grading, cycle, resume, sync chunking, stats)');
    }

    // -------------------------------------------------------------------------
    // Test 22: 知识点记忆卡归组/提炼 + 背题自评落账守卫（原模式保留不受影响）
    // -------------------------------------------------------------------------
    {
      const { buildKnowledgeCards } = await server.ssrLoadModule('/src/client/lib/knowledge-cards.ts');
      const mk = (id, topic, tags, brief, extra = {}) => ({
        id, type: extra.type ?? 'single', topic, tags, stem: extra.stem ?? id, correctAnswer: 'A',
        answerFormats: { points: extra.points ?? [`1. ${brief}`], brief, detail: extra.detail ?? '' },
      });
      const cards = buildKnowledgeCards([
        mk('k1', '计组', ['Cache'], 'Cache 命中率计算方法'),
        mk('k2', '计组', ['Cache', '映射'], '直接映射方式的特点'),
        mk('k3', '操作系统', [], '进程调度算法分类'),
        mk('k4', '操作系统', ['  '], '进程调度算法分类'),
      ]);
      assert.deepEqual(cards.map((c) => c.title), ['Cache', '操作系统']);
      assert.equal(cards[0].questions.length, 2);
      assert.ok(cards[0].points.includes('Cache 命中率计算方法'));
      assert.equal(cards[1].points.filter((p) => p === '进程调度算法分类').length, 1, '要点去重');

      // 来源/题型标签不作标题：退回章节 topic（真实题库首标签多为来源标签）
      const sourceCards = buildKnowledgeCards([
        mk('s1', '第3章 存储系统', ['高-题库'], '直接映射冲突率最高'),
        mk('s2', '第3章 存储系统', ['资料', '选择'], '组相联映射折中方案'),
        mk('s3', '第三章', ['学习通自测', '第三章'], '社会主义改造基本完成'),
      ]);
      assert.deepEqual(sourceCards.map((c) => c.title), ['第3章 存储系统', '第三章']);
      assert.equal(sourceCards[0].questions.length, 2);

      // 更细的真标签成组优先；孤题细标签并入 topic 卡，不出单题细卡
      const fineCards = buildKnowledgeCards([
        mk('f1', 'MyBatis', ['MyBatis', '动态 SQL'], 'where 标签自动去 AND'),
        mk('f2', 'MyBatis', ['资料', '动态 SQL'], 'set 标签自动去逗号'),
        mk('f3', 'MyBatis', ['资料', '孤立细标签'], '二级缓存作用域说明'),
      ]);
      assert.deepEqual(fineCards.map((c) => [c.title, c.questions.length]), [['动态 SQL', 2], ['MyBatis', 1]]);
      assert.equal(fineCards[0].topic, 'MyBatis', 'topic 取组内最常见章节');

      // 标题规范化同组：空格/全半角/章节前缀变体归一张卡
      const normCards = buildKnowledgeCards([
        mk('n1', 'Spring', ['Spring AOP'], '切面由通知与切点组成'),
        mk('n2', 'Spring', ['ＳｐｒｉｎｇＡＯＰ'], '连接点是可被拦截的点'),
        mk('n3', 'Spring', ['第03章 SpringAOP'], '切点表达式匹配连接点'),
      ]);
      assert.equal(normCards.length, 1, '规范化变体同组');
      assert.equal(normCards[0].questions.length, 3);

      // topic 是题型词时退回批次标签；无批次标签则用 topic 本身
      const typeCards = buildKnowledgeCards([
        mk('t1', '单选', ['单元测试1', '单选'], '云计算按需自助服务'),
        mk('t2', '单选', ['单元测试1', '单选'], '资源池化多租户共享'),
        mk('t3', '选择', ['资料', '选择'], '中值滤波去除椒盐噪声'),
      ]);
      assert.deepEqual(typeCards.map((c) => c.title), ['单元测试1', '选择']);

      // points 去套话前缀 + 规范化去重（标点差异不算两条）
      const pointCards = buildKnowledgeCards([
        mk('p1', '存储系统', [], '【参考答案】直接映射每个主存块只能固定放到唯一行', {
          points: ['1. 直接映射每个主存块只能固定放到唯一行。', '选B，因为冲突率最高但硬件最简单'],
        }),
        mk('p2', '存储系统', [], '正确答案：D', { points: [], detail: '全相联映射冲突率最低但硬件成本最高。' }),
      ]);
      assert.equal(pointCards[0].points.filter((p) => p.includes('直接映射每个主存块')).length, 1, '套话剥离后规范化去重');
      assert.ok(pointCards[0].points.some((p) => p.startsWith('因为冲突率最高')), '选X 前缀剥离保留后文');
      assert.ok(!pointCards[0].points.some((p) => p === 'D'), '纯字母答案不作要点');
      assert.ok(pointCards[0].points.some((p) => p.includes('全相联映射')), 'detail 首句兜底补要点');

      // pitfalls：提取易错线索句，无线索不凑
      const pitfallCards = buildKnowledgeCards([
        mk('w1', '存储系统', [], 'Cache 行替换策略包括随机替换。注意不要把脏位与有效位混淆'),
        mk('w2', '指令系统', [], '指令由操作码与地址码两部分组成'),
      ]);
      assert.ok(pitfallCards[0].pitfalls.some((p) => p.includes('不要把脏位与有效位混淆')), '易错线索句提取');
      assert.deepEqual(pitfallCards[1].pitfalls, [], '无线索 pitfalls 为空');

      // 过粗卡拆分：整章大卡按题型分块，标题写明不冒充知识点
      const coarse = buildKnowledgeCards(Array.from({ length: 40 }, (_, i) =>
        mk(`c${i}`, '第3章 存储系统', ['高-题库'], `存储系统要点第${i}条说明`, { type: i % 2 ? 'judge' : 'single' })));
      assert.deepEqual(coarse.map((c) => [c.title, c.questions.length]),
        [['第3章 存储系统 / 单选', 20], ['第3章 存储系统 / 判断', 20]]);

      // 一题只进一张卡：总题数守恒、卡 id 唯一
      for (const group of [cards, sourceCards, fineCards, normCards, typeCards, pointCards, pitfallCards, coarse]) {
        assert.equal(new Set(group.map((c) => c.id)).size, group.length, '卡 id 唯一');
      }
      assert.equal(coarse.reduce((n, c) => n + c.questions.length, 0), 40, '拆分不丢题不重题');

      const sync = createSyncStore({ storage: new MemoryStorage(), documentTarget: null, windowTarget: null, autoAttachListeners: false });
      const quiz = createQuizStore({ sync });
      quiz.loadBank(mockBank, { ordered: true });
      // 非背题模式不许自评落账
      assert.equal(quiz.knowledgeSelfGrade(['demo-1'], 'forgot').ok, false);
      quiz.setMode('recite');
      assert.equal(quiz.knowledgeSelfGrade(['demo-1'], 'fuzzy').graded, 0);
      assert.equal(sync.isMistake(mockBank.id, 'demo-1'), false, '模糊不改状态');
      quiz.knowledgeSelfGrade(['demo-1'], 'forgot');
      assert.equal(sync.isMistake(mockBank.id, 'demo-1'), true, '忘了进错题本');
      quiz.knowledgeSelfGrade(['demo-1'], 'remember');
      assert.equal(sync.getQuestionState(mockBank.id, 'demo-1')?.result, 'correct');
      sync.destroy();
      console.log('✓ Test 22 passed: knowledge cards grouping + recite self-grade guard');
    }


    // -------------------------------------------------------------------------
    // Test 23: 书架动态排序（最近刷题/自定义/默认/置顶/移位/清洗）
    // -------------------------------------------------------------------------
    {
      const { sortShelfSubjects, moveShelfSubject, dropShelfSubject, toggleShelfPinned, sanitizeShelfIds, sanitizeShelfSortMode } =
        await server.ssrLoadModule('/src/client/lib/shelf-order.ts');
      const subs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
      const ids = (arr) => arr.map((x) => x.id).join(',');
      // recent：最近刷的在前，没刷过的按目录顺序垫底
      assert.equal(ids(sortShelfSubjects(subs, { mode: 'recent', customOrder: [], pinned: [], lastActivityAt: new Map([['c', 300], ['a', 100]]) })), 'c,a,b,d');
      // recent + 置顶：置顶最前（按置顶先后），其余按最近
      assert.equal(ids(sortShelfSubjects(subs, { mode: 'recent', customOrder: [], pinned: ['d', 'b'], lastActivityAt: new Map([['c', 300]]) })), 'd,b,c,a');
      // custom：手动顺序优先，新科目补后面，失效 id 忽略
      assert.equal(ids(sortShelfSubjects(subs, { mode: 'custom', customOrder: ['c', 'gone', 'a'], pinned: [], lastActivityAt: new Map() })), 'c,a,b,d');
      // default：目录原样，置顶不生效
      assert.equal(ids(sortShelfSubjects(subs, { mode: 'default', customOrder: ['d'], pinned: ['d'], lastActivityAt: new Map([['d', 9]]) })), 'a,b,c,d');
      // 移位/拖拽/置顶切换
      assert.deepEqual(moveShelfSubject(['a', 'b', 'c'], 'b', -1), ['b', 'a', 'c']);
      assert.deepEqual(moveShelfSubject(['a', 'b'], 'a', -1), ['a', 'b']);
      assert.deepEqual(dropShelfSubject(['a', 'b', 'c'], 'a', 'c', true), ['b', 'c', 'a']);
      assert.deepEqual(dropShelfSubject(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
      assert.deepEqual(toggleShelfPinned(['a'], 'b'), ['a', 'b']);
      assert.deepEqual(toggleShelfPinned(['a', 'b'], 'a'), ['b']);
      // 清洗脏数据
      assert.deepEqual(sanitizeShelfIds([' a ', 'a', '', 3, 'b']), ['a', 'b']);
      assert.equal(sanitizeShelfSortMode('bogus'), 'recent');
      assert.equal(sanitizeShelfSortMode('custom'), 'custom');
      console.log('✓ Test 23 passed: shelf dynamic ordering');
    }

    // 本机选项只读当前管理员账号的值，无权用户不能继承、写入或调用自动作答。
    const admin = { id: 7, username: 'ZhouShouTong', role: 'admin', displayName: 'Cu' };
    {
      const storage = new MemoryStorage();
      const create = () => createSyncStore({ storage, autoAttachListeners: false });
      const sync = create();
      sync.user = admin;
      assert.equal(sync.adminAutoAnswer, false);
      assert.equal(sync.adminHighlight, false);
      sync.setAdminOption('highlight', true);
      assert.equal(sync.adminAutoAnswer, false);
      assert.equal(sync.adminHighlight, true);
      sync.setAdminOption('autoAnswer', true);
      assert.equal(sync.hasPendingSync, false);
      assert.equal(storage.getItem('exam_hub_v2_sync_store'), null);
      assert.doesNotMatch(JSON.stringify(sync.settings), /highlight|autoAnswer/);
      const restored = create();
      restored.user = admin;
      assert.equal(restored.adminAutoAnswer, true);
      assert.equal(restored.adminHighlight, true);
      const quiz = createQuizStore({ sync: restored, storage });
      quiz.loadBank(mockBank, { ordered: true });
      assert.equal(quiz.autoAnswerCurrent(), true);
      for (const other of [null, { ...admin, role: 'user' }, { ...admin, username: 'other' }]) {
        restored.user = other;
        assert.equal(restored.isAdmin, false);
        restored.setAdminOption('autoAnswer', true);
        restored.setAdminOption('highlight', true);
        assert.equal(restored.adminHighlight, false);
        assert.equal(restored.adminAutoAnswer, false);
        assert.equal(quiz.autoAnswerCurrent(), false);
        assert.equal(quiz.hasAnswered, false);
        assert.deepEqual(quiz.selectedOptions, []);
      }
      restored.user = { ...admin, id: 8 };
      assert.equal(restored.adminAutoAnswer, false);
      assert.equal(restored.adminHighlight, false);
      restored.user = admin;
      restored.setAdminOption('autoAnswer', false);
      assert.equal(restored.adminHighlight, true);
      assert.equal(quiz.autoAnswerCurrent(), false);
      sync.destroy();
      restored.destroy();
      console.log('✓ Test 24 passed: admin permissions and device-only switches');
    }

    // 同一组题使用独立答题卡，覆盖洗牌、填空锁、主观题和高亮下手动判分。
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage, rng: () => 0 });
      const app = { ...mockBank.questions[4], id: 'demo-6', type: 'application', correctAnswer: '' };
      quiz.loadBank({ ...mockBank, questions: [...mockBank.questions, app] }, { ordered: true });
      quiz.setMasteryThreshold(1);
      quiz.selectOption('B');
      assert.equal(quiz.currentCorrectStreak, 1);
      assert.equal(quiz.currentIsMastered, true);
      quiz.nextQuestion();
      quiz.selectOption('D');
      const baseline = storage.dump();
      const pending = sync.pendingChangeCount;
      sync.user = admin;
      sync.setAdminOption('autoAnswer', true);
      assert.equal(quiz.currentIndex, 1);
      assert.deepEqual(quiz.selectedOptions, []);
      quiz.prevQuestion();
      assert.ok(quiz.getDisplayOptions(quiz.currentQuestion).some((o) => o.displayKey !== o.originKey));
      for (let i = 0; i < 6; i++) {
        assert.equal(quiz.currentIndex, i);
        assert.equal(quiz.autoAnswerCurrent(), true);
        assert.equal(quiz.lastSubmissionCorrect, true);
        assert.equal(quiz.autoAnswerCurrent(), false);
        if (i < 3) assert.deepEqual(quiz.selectedOptions, [['B'], ['A', 'B', 'C'], ['T']][i]);
        else if (i === 3) assert.deepEqual(quiz.blankInputs, ['错题集', '下一题']);
        else assert.equal(quiz.shortDraft, quiz.currentQuestion.answerFormats.brief);
        assert.equal(quiz.nextQuestion(), i < 5);
      }
      assert.equal(quiz.setProgressSummary.correct, 6);
      sync.setAdminOption('highlight', true);
      sync.setAdminOption('autoAnswer', false);
      assert.equal(quiz.currentIndex, 5);
      quiz.clearSetDrafts();
      quiz.selfGradeShort(false);
      quiz.goToIndex(0);
      quiz.selectOption('A');
      quiz.toggleMastered();
      quiz.toggleMistake();
      assert.equal(quiz.currentCorrectStreak, 1);
      assert.equal(quiz.currentIsMastered, true);
      quiz.nextQuestion();
      quiz.showAnswer();
      quiz.nextQuestion();
      quiz.gradeCurrentResult(true);
      quiz.nextQuestion();
      assert.equal(quiz.submitBlankAnswer(['', '']).locked, true);
      assert.equal(quiz.submitBlankAnswer(['错题集', '下一题']).locked, false);
      quiz.flushPendingSessionPersist();
      assert.equal(sync.pendingChangeCount, pending);
      for (const [key, value] of Object.entries(baseline)) assert.equal(storage.getItem(key), value, key);
      assert.equal(Object.keys(sync.questionStates).length, 1);
      sync.setAdminOption('highlight', false);
      assert.equal(quiz.currentIndex, 1);
      assert.deepEqual(quiz.selectedOptions, ['D']);
      assert.equal(quiz.setProgressSummary.correct, 1);
      assert.equal(quiz.setProgressSummary.other, 0);
      sync.setAdminOption('autoAnswer', true);
      for (const mode of ['wrong', 'recite', 'mock']) {
        quiz.loadBank(BLUEPRINT_FIXTURE_BANK, { mode });
        assert.equal(quiz.assistedPractice, false);
        assert.equal(quiz.autoAnswerCurrent(), false);
      }
      sync.destroy();
      console.log('✓ Test 25 passed: auto answers and practice data isolation');
    }

    // Test 26: 注册和登录使用同一归一化规则，保留旧账号的精确匹配优先级。
    {
      const { authRoutes } = await server.ssrLoadModule('/src/worker/routes/auth.ts');
      const { DatabaseSync } = await import('node:sqlite');
      const { readFileSync } = await import('node:fs');
      const { timingSafeEqual } = await import('node:crypto');
      const sqlite = new DatabaseSync(':memory:');
      // 只适配 D1 的传输接口和 Workers 的比较函数，实际执行 Drizzle SQL 和密码校验。
      const DB = {
        prepare(query) {
          const stmt = sqlite.prepare(query);
          stmt.setReturnArrays(true);
          return { bind: (...args) => ({ raw: async () => stmt.all(...args), run: async () => stmt.run(...args) }) };
        },
      };
      const post = (path, username, password) => authRoutes.request(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
      }, { DB });
      const originalCompare = crypto.subtle.timingSafeEqual;
      crypto.subtle.timingSafeEqual ??= timingSafeEqual;
      try {
        sqlite.exec(readFileSync('drizzle/migrations/0000_legacy_tables.sql', 'utf8'));
        const raw = '测试周-之_父';
        const password = crypto.randomUUID();
        const registered = await post('/register', raw, password);
        assert.equal(registered.status, 201);
        const { user } = await registered.json();
        assert.equal(user.username, '测试周之子');
        for (const name of [raw, ' 测试周之父 ', user.username]) {
          const login = await post('/login', name, password);
          assert.equal(login.status, 200);
          assert.deepEqual((await login.json()).user, user);
          assert.match(login.headers.get('Set-Cookie'), /^exam_sid=/);
        }
        const wrong = await post('/login', raw, crypto.randomUUID());
        assert.equal(wrong.status, 401);
        assert.deepEqual(await wrong.json(), { error: '用户名或密码错误' });

        const otherPassword = crypto.randomUUID();
        const legacy = (await (await post('/register', '旧账号', otherPassword)).json()).user;
        sqlite.prepare('UPDATE users SET username = ? WHERE id = ?').run(raw, legacy.id);
        assert.equal((await post('/login', raw, password)).status, 401, '不能错密后换账号重试');
        const exact = await post('/login', raw, otherPassword);
        assert.equal((await exact.json()).user.id, legacy.id);
      } finally {
        if (!originalCompare) delete crypto.subtle.timingSafeEqual;
        sqlite.close();
      }
      console.log('✓ Test 26 passed: registration and login name resolution');
    }

    // Test 27: 昵称不参与席位校验，旧凭证兼容读取，失效只重置对应房间。
    {
      const pk = await server.ssrLoadModule('/src/client/lib/pk.ts');
      const storage = new MemoryStorage();
      const originalFetch = globalThis.fetch;
      const token = () => crypto.randomUUID().replaceAll('-', '').repeat(2);
      const legacy = { playerId: 'p_legacy', token: token() };
      storage.setItem('examhub_pk_name', '  测试周 之-父 ');
      storage.setItem('examhub_pk_player_id', legacy.playerId);
      storage.setItem('examhub_pk_token_ABC123', legacy.token);
      globalThis.window = { localStorage: storage, location: new URL('https://example.test/') };
      try {
        assert.equal(pk.getSavedPkName(), '测试周之子');
        assert.equal(storage.getItem('examhub_pk_name'), '测试周之子');
        assert.equal(pk.nicknameError('测试周之父'), null);
        assert.ok(pk.nicknameError('管 理 员'));
        pk.savePkName('自选昵称');
        assert.deepEqual(pk.getPkRoomSession('abc123'), legacy);

        const host = { playerId: 'p_server', token: token() };
        globalThis.fetch = async () => jsonResponse({ roomCode: 'DEF456', playerId: host.playerId, sessionToken: host.token }, 201);
        await pk.createPkRoom({ bankId: 'demo', count: 5, name: pk.getSavedPkName(), playerId: legacy.playerId });
        assert.deepEqual(pk.getPkRoomSession('DEF456'), host);
        pk.resetPkRoomSession('ABC123', legacy);
        const fresh = pk.getPkRoomSession('ABC123');
        assert.notEqual(fresh.playerId, legacy.playerId);
        assert.equal(fresh.token, null);
        const originalSocket = globalThis.WebSocket;
        let url;
        try {
          globalThis.WebSocket = class { constructor(target) { url = new URL(target); } };
          pk.openPkRoomSocket('ABC123', '测试周之父', fresh.playerId, fresh.token);
        } finally {
          globalThis.WebSocket = originalSocket;
        }
        assert.equal(url.searchParams.get('name'), '测试周之子');
        assert.equal(url.searchParams.has('token'), false);
        assert.equal(pk.getOrCreatePkPlayerId(), legacy.playerId, '大厅 ID 不变');
        assert.deepEqual(pk.getPkRoomSession('DEF456'), host);
        const guest = { playerId: fresh.playerId, token: token() };
        pk.savePkRoomSession('ABC123', guest);
        pk.resetPkRoomSession('ABC123', fresh);
        assert.deepEqual(pk.getPkRoomSession('ABC123'), guest, '迟到的拒绝不能清除新凭证');

        storage.setItem('examhub_pk_player_id', '无效');
        storage.setItem('examhub_pk_token_XYZ789', '{');
        assert.equal(pk.getPkRoomSession('XYZ789').token, null);
        assert.match(pk.getOrCreatePkPlayerId(), /^p_[a-z0-9]+$/);
        assert.deepEqual(pk.getPkRoomSession('DEF456'), host);
        Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage disabled'); } });
        const playerId = pk.getOrCreatePkPlayerId();
        assert.equal(pk.getOrCreatePkPlayerId(), playerId);
        pk.savePkRoomSession('DEF456', host);
        assert.deepEqual(pk.getPkRoomSession('DEF456'), host);
      } finally {
        globalThis.fetch = originalFetch;
        delete globalThis.window;
      }
      console.log('✓ Test 27 passed: PK names and room sessions');
    }

    {
      const { renameQuota } = await server.ssrLoadModule('/src/worker/lib/rename-quota.ts');
      const midnight = Date.parse('2028-02-29T16:00:00.000Z'); // 上海 3 月 1 日零点
      const day = 86_400_000;
      assert.deepEqual(renameQuota(null, midnight - 1), { remaining: 1, resetInMs: 1 });
      assert.deepEqual(renameQuota(midnight - day, midnight - 1), { remaining: 0, resetInMs: 1 });
      assert.deepEqual(renameQuota(midnight - 1, midnight), { remaining: 1, resetInMs: day });
      assert.equal(renameQuota(midnight, midnight + day - 1).remaining, 0);
      assert.equal(renameQuota(midnight + 1, midnight).remaining, 0);
      console.log('✓ Test 28 passed: Shanghai midnight rename quota');
    }

    {
      const storage = new MemoryStorage();
      const playerId = 'local-player';
      const token = crypto.randomUUID();
      storage.setItem('examhub_pk_name', '自选昵称');
      storage.setItem('examhub_pk_player_id', playerId);
      storage.setItem('examhub_pk_token_ABC123', token);
      let status = { userId: 7, displayName: '原名', remaining: 1, resetInMs: 1000 };
      const store = createSyncStore({
        storage, documentTarget: null, windowTarget: null,
        fetch: async (url, init) => {
          if (!url.endsWith('/api/auth/display-name')) return jsonResponse({}, 404);
          if (init.method === 'GET') return jsonResponse(status);
          const { displayName } = JSON.parse(init.body);
          if (displayName === '管理员') return jsonResponse({ error: '昵称不可用' }, 400);
          if (!status.remaining) return jsonResponse({ ...status, error: '今天已改过，明天再来' }, 429);
          status = { ...status, displayName: '周之子', remaining: 0 };
          return jsonResponse(status);
        },
      });
      const user = { id: 7, username: 'reader', displayName: '原名', role: 'user' };
      store.user = { ...user };
      assert.deepEqual(await store.getDisplayNameStatus(new AbortController().signal), status);
      assert.deepEqual(await store.renameDisplayName('管理员'), { ok: false, error: '昵称不可用' });
      assert.deepEqual(store.user, user);
      assert.equal(storage.getItem('examhub_pk_name'), '自选昵称');
      const renamed = await store.renameDisplayName('周之父');
      assert.equal(renamed.ok, true);
      assert.equal(renamed.status.remaining, 0);
      assert.deepEqual(store.user, { ...user, displayName: '周之子' });
      assert.equal(storage.getItem('examhub_pk_name'), '周之子');
      assert.equal(store.hasPendingSync, false);
      status = { ...status, displayName: '另一台设备已改名' };
      const limited = await store.renameDisplayName('再改');
      assert.deepEqual([limited.ok, limited.error, limited.status.remaining], [false, '今天已改过，明天再来', 0]);
      assert.equal(store.user.displayName, status.displayName);
      assert.equal(storage.getItem('examhub_pk_name'), status.displayName);
      assert.equal(storage.getItem('examhub_pk_player_id'), playerId);
      assert.equal(storage.getItem('examhub_pk_token_ABC123'), token);
      store.destroy();
      console.log('✓ Test 29 passed: rename updates the user and saved PK name while preserving PK identity');
    }

    // 非对称置换能区分正向、逆向和二次映射；选项文本用来独立验证字母对应的内容。
    const { buildDisplayOptions, canShuffleOptions, toOriginKeys, toDisplayKeys } =
      await server.ssrLoadModule('/src/shared/option-mapping.ts');
    const { remapOptionRefs, displayAnswerFormats, objectiveAnalysisText } =
      await server.ssrLoadModule('/src/shared/option-references.ts');
    const { resolveDisplayedCorrectAnswer } = await server.ssrLoadModule('/src/client/lib/banks.ts');
    const { resolveOptionByShortcut, DEFAULT_SHORTCUTS } = await server.ssrLoadModule('/src/client/lib/shortcuts.ts');
    const six = [...'ABCDEF'].map((key, i) => ({ key, text: '甲乙丙丁戊己'[i] }));
    const order = [...'CABFDE'];
    const multi = {
      ...mockBank.questions[1], options: six, correctAnswer: ['aF', 'Ｅ'],
      answerFormats: { detail: '选A项，F 选项和选项 E。', points: ['A项正确，排除 C。'], brief: '答案为 A、E、F。' },
    };
    const single = {
      ...mockBank.questions[0], options: six.map((o) => ({ ...o, key: o.key.toLowerCase() })),
      correctAnswer: ' Ｃ ', answerFormats: { detail: 'C项正确。', points: ['选 C。'], brief: 'C' },
    };
    const legacyJudge = {
      ...mockBank.questions[2], options: [{ key: 'A', text: '错' }, { key: 'B', text: '对' }],
      correctAnswer: 'A', answerFormats: { detail: '故选A。', points: [], brief: '错' },
    };
    const mappingBank = {
      ...mockBank, questions: [single, multi, legacyJudge, ...mockBank.questions.slice(3)],
      presetPapers: [{ id: 'fixed', title: '原卷', durationMinutes: 30, totalScore: 10, sections: [
        { id: 'multi', title: '多选', questionIds: [multi.id], scorePerQuestion: 10 },
      ] }],
    };
    const view = buildDisplayOptions(multi, order);
    const origins = (options) => options.map((o) => o.originKey);
    {
      assert.deepEqual(view.map((o) => o.text), [...'丙甲乙己丁戊']);
      assert.deepEqual(toOriginKeys(view, ['b', 'Ｄ', 'F']), ['A', 'F', 'E']);
      assert.equal(toOriginKeys(view, ['A', 'X']), null);
      assert.deepEqual(toDisplayKeys(view, ['ｅ', 'F', 'a']), ['B', 'D', 'F']);
      assert.deepEqual(resolveDisplayedCorrectAnswer(multi, view), {
        originalText: 'A、F、E', displayText: 'B、D、F', isRemapped: true,
      });
      assert.equal(resolveDisplayedCorrectAnswer(multi, buildDisplayOptions(multi)).isRemapped, false);
      assert.equal(remapOptionRefs('故选B项，选项 C，D 选项，E项错误，答案：ＡＦ。', view),
        '故选C项，选项 A，E 选项，F项错误，答案：BD。');
      assert.equal(remapOptionRefs('选 A E F。A、C 两项，B 和 E 均正确。', view), '选 B F D。B、A 两项，C 和 F 均正确。');
      assert.equal(remapOptionRefs('【答案】a、e、f。\nC. 原因\nD：说明。', view), '【答案】B、F、D。\nA. 原因\nE：说明。');
      // maogai-chapter-6-single-1：原 A 显示为 B，其余三项的解析也必须沿同一方向轮换。
      const four = buildDisplayOptions({ type: 'single', options: six.slice(0, 4) }, [...'DABC']);
      assert.equal(remapOptionRefs('B是“三个代表”重要思想回答的问题，C是科学发展观回答的问题，D是习近平新时代中国特色社会主义思想回答的问题，均不选。', four),
        'C是“三个代表”重要思想回答的问题，D是科学发展观回答的问题，A是习近平新时代中国特色社会主义思想回答的问题，均不选。');
      for (const [source, expected] of [
        ['A对应邓小平理论，B对应科学发展观。', 'B对应邓小平理论，C对应科学发展观。'],
        ['A、B、D属于一般要求，B、C、D描述正确，A、C不选。', 'B、C、A属于一般要求，C、D、A描述正确，B、D不选。'],
        ['A、C分别对应两阶段，B、D均属于后者。', 'B、D分别对应两阶段，C、A均属于后者。'],
        ['A为第一步，B描述的是第二步，C只描述了结果，D说明原因。', 'B为第一步，C描述的是第二步，D只描述了结果，A说明原因。'],
        ['A表述错误，B表述不准，C说法错误，D说反了。', 'B表述错误，C表述不准，D说法错误，A说反了。'],
        ['D顺序颠倒，A、B均不符合，C、D均不选。', 'A顺序颠倒，B、C均不符合，D、A均不选。'],
        ['故ABCD分别对应四个阶段。CD正确。AB不选。', '故BCDA分别对应四个阶段。DA正确。BC不选。'],
        ['其中A为指令地址码，A为PC相对间址。', '其中A为指令地址码，B为PC相对间址。'],
        ['A对应变量 B，C描述正确。', 'A对应变量 B，D描述正确。'],
        ['A是1949年著作，B、C全部属于其他时期。', 'B是1949年著作，C、D全部属于其他时期。'],
        ['A的错误在于顺序颠倒，D也混淆了二者。', 'B的错误在于顺序颠倒，A也混淆了二者。'],
      ]) assert.equal(remapOptionRefs(source, four), expected);
      assert.equal(remapOptionRefs('其余 A~E 均违反长度要求，故 A～E 均为无效等价类。', view),
        '其余 B、C、A、E、F 均违反长度要求，故 B、C、A、E、F 均为无效等价类。');
      assert.equal(remapOptionRefs('A~D均不选。', four.filter((o) => o.originKey !== 'C')), 'A~D均不选。');
      // maogai-chapter-1-multi-8 的原文是 ABC。C/D 互换后，结论和紧接着的错项说明都要按原键重写一次。
      const quoted = {
        type: 'multi', correctAnswer: ['A', 'B', 'C'],
        options: [...six.slice(0, 3), { key: 'D', text: '土地革命和工人起义' }],
      };
      const swapped = buildDisplayOptions(quoted, [...'ABDC']);
      assert.equal(resolveDisplayedCorrectAnswer(quoted, swapped).displayText, 'A、B、D');
      assert.deepEqual(displayAnswerFormats({
        detail: '故ABC正确。D“土地革命和工人起义”表述错误',
        brief: 'D表述错误', points: ['D土地革命和工人起义不符合题意。', '土地革命和工人起义（D）。'],
      }, swapped), {
        detail: '故ABD正确。C“土地革命和工人起义”表述错误',
        brief: 'C表述错误', points: ['C土地革命和工人起义不符合题意。', '土地革命和工人起义（C）。'],
      });
      assert.equal(remapOptionRefs('故ABD正确。D“…”表述错误', swapped), '故ABC正确。C“…”表述错误');
      assert.equal(remapOptionRefs('D土地革命不够全面，工人起义（D，后半句）。D无关内容，其他内容（D）。', swapped),
        'C土地革命不够全面，工人起义（C，后半句）。D无关内容，其他内容（D）。');
      for (const [source, expected] of [
        ['A「甲」不妥，B的“乙”说法有误，Ｃ ‘丙’不准确。', 'B「甲」不妥，C的“乙”说法有误，D ‘丙’不准确。'],
        ['比较A“甲”和B“乙”，再看C「丙」。', '比较B“甲”和C“乙”，再看D「丙」。'],
        ['A"甲"、B『乙』，C 的 表述有误，D丁表述有误。', 'B"甲"、C『乙』，D 的 表述有误，A丁表述有误。'],
        ['A中“关键词”有误，B说法不当，C（另一个说法）表述错误。', 'B中“关键词”有误，C说法不当，D（另一个说法）表述错误。'],
        ['A、B的表述不严谨，C把顺序颠倒了，D认为两者相同。', 'B、C的表述不严谨，D把顺序颠倒了，A认为两者相同。'],
        ['选A，n为正整数。选A，a为常数。选A，C++。选A，C语言。', '选B，n为正整数。选B，a为常数。选B，C++。选B，C语言。'],
        ['选A, C 语言。选A，B=2。选A，B是变量。', '选B, C 语言。选B，B=2。选B，B是变量。'],
        ['选A，C为2。选A，C₆H₁₂O₆。选项B对应1位寄存器。', '选B，C为2。选B，C₆H₁₂O₆。选项C对应1位寄存器。'],
        ['选a、b。选a, b。选a、b、c。a项正确，a正确。', '选B、C。选B, C。选B、C、D。B项正确，B正确。'],
        ['选A，B，C。A, B, D均正确。A，C++语言中的变量 B。', '选B，C，D。B, C, A均正确。A，C++语言中的变量 B。'],
      ]) assert.equal(remapOptionRefs(source, four), expected, source);
      const nonOptions = 'API“接口”、BCD“编码”、ABC是缩写。变量 D“默认值”，a为常数，b为正整数，C++、C 语言。' +
        'C6H12O6、CaCO3、H₂O、CO₂、NaCl、元素 C“碳”。若 A 为常数，B 为变量。A + B 为两数之和。' +
        '变量 D 表述错误。变量：A“输入值”。字母 B“示例”。Z“未列出”表述错误。C(OH)是结构片段，C是化学元素。' +
        'ADD“加法”、Bad“单词”、ABC“缩写”。`D“引用”`、$D表述错误$。';
      assert.equal(remapOptionRefs(nonOptions, four), nonOptions);
      const symbols = 'A对应变量B。A 对应变量 B。寄存器 A 是累加器，变量 B 为 1。A、B分别对应寄存器 C、D。' +
        'A是地址，B为数值，C是8位寄存器，形式地址 A 为数组首址。若 a 为 1 则 b 必为 0。' +
        'A为0，B是A的值。A + B 为两数之和。变量 A~D均为有效值。AC只是暂存部件，DB为32根，BCD是编码。' +
        'C是一种编程语言。' +
        'E是干扰项，A、Z均不选。C语言、`A为第一步`、$B是常量$、https://example.com/C是示例';
      assert.equal(remapOptionRefs(symbols, four), symbols);
      const protectedText = 'CPU、API、寄存器 A 对应变量 B、C 语言、选项 A1、选项Z、`选A`、$A项$。\n' +
        '```eh-widget\n{"title":"选项A"}\n```\n```c\n// 选B\n```';
      assert.equal(remapOptionRefs(protectedText, view), protectedText);
      const mapped = displayAnswerFormats(multi.answerFormats, view);
      assert.deepEqual(mapped, { detail: '选B项，D 选项和选项 F。', points: ['B项正确，排除 A。'], brief: '答案为 B、F、D。' });
      assert.equal(objectiveAnalysisText({ ...mapped, detail: 'B。' }, 'B'), 'B项正确，排除 A。');
      assert.equal(objectiveAnalysisText({ ...mapped, detail: '', points: [] }, 'B'), mapped.brief);
      assert.equal(objectiveAnalysisText({ ...mapped, detail: 'API 与选项 B。' }, 'A'), 'API 与选项 B。');
      assert.equal(multi.answerFormats.detail, '选A项，F 选项和选项 E。');
      for (const text of ['以上都对', 'A 和 B', '前两项', 'None of the above']) {
        const positional = { ...single, options: [...six.slice(0, 5), { key: 'F', text }] };
        assert.equal(canShuffleOptions(positional), false);
        assert.deepEqual(origins(buildDisplayOptions(positional, order)), [...'ABCDEF']);
      }
      for (const bad of [['B', 'B', 'C', 'D', 'E', 'F'], [...'ABCDEZ'], ['A'], [null, ...'BCDEF']]) {
        assert.deepEqual(origins(buildDisplayOptions(multi, bad)), [...'ABCDEF']);
      }
      for (const type of ['blank', 'short', 'application', 'judge']) {
        assert.deepEqual(origins(buildDisplayOptions({ ...multi, type }, order)), [...'ABCDEF']);
      }
      console.log('✓ Test 30 passed: non-involutive permutations, option references, fallback analysis & protected text');
    }

    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const mockPapers = createMockPaperStore({ storage });
      const newQuiz = () => createQuizStore({ storage, sync, mockPapers, rng: () => 0 });
      const quiz = newQuiz();
      quiz.loadBank(mappingBank, { mode: 'practice', ordered: true });
      const singleView = quiz.getDisplayOptions(quiz.currentQuestion);
      assert.deepEqual(origins(singleView), [...'bcdefa']);
      assert.equal(resolveOptionByShortcut(singleView, DEFAULT_SHORTCUTS, 's'), 'c');
      assert.equal(resolveOptionByShortcut(singleView, DEFAULT_SHORTCUTS, '2'), 'c');
      assert.equal(resolveOptionByShortcut(singleView, { ...DEFAULT_SHORTCUTS, next: '2' }, '2'), null);
      assert.equal(resolveOptionByShortcut(singleView, { ...DEFAULT_SHORTCUTS, opt2: 'j' }, 'j'), 'c');
      assert.equal(quiz.selectOption(singleView[1].originKey).ok, true);
      assert.equal(resolveDisplayedCorrectAnswer(single, singleView).displayText, 'b');
      quiz.goToQuestion(multi.id);
      for (const key of ['h', '5', 'f']) {
        quiz.selectOption(resolveOptionByShortcut(quiz.getDisplayOptions(multi), DEFAULT_SHORTCUTS, key));
      }
      assert.equal(quiz.submitMultiAnswer().ok, true);
      assert.equal(quiz.getSetQuestionOutcome(multi.id), 'correct');
      quiz.goToQuestion(legacyJudge.id);
      assert.deepEqual(origins(quiz.getDisplayOptions(quiz.currentQuestion)), ['T', 'F']);
      assert.equal(quiz.currentQuestion.answerFormats.detail, '故选F。');
      assert.equal(quiz.selectOption('F').ok, true);
      assert.equal(quiz.setProgressSummary.correct, 3);
      const resumed = newQuiz();
      resumed.loadBank(mappingBank, { mode: 'practice', startQid: single.id });
      assert.deepEqual(resumed.selectedOptions, ['C']);
      assert.deepEqual(resumed.getDisplayOptions(single), singleView);
      // 辅助作答按原键判分，切回刷题时只恢复普通答题卡和当时的题面。
      sync.user = admin;
      sync.setAdminOption('autoAnswer', true);
      resumed.goToQuestion(multi.id);
      assert.equal(resumed.autoAnswerCurrent(), true);
      assert.deepEqual(resumed.selectedOptions, ['A', 'F', 'E']);
      assert.equal(resumed.lastSubmissionCorrect, true);
      resumed.setMode('recite');
      assert.deepEqual(origins(resumed.getDisplayOptions(single)), [...'abcdef']);
      sync.setAdminOption('autoAnswer', false);
      resumed.setMode('practice');
      assert.equal(resumed.currentQuestion.id, single.id);
      assert.deepEqual(resumed.selectedOptions, ['C']);
      assert.deepEqual(resumed.getDisplayOptions(single), singleView);
      resumed.setShuffleOptions(false);
      assert.deepEqual(JSON.parse(storage.getItem('exam_hub_v2_quiz_session:owner:0')).optionOrders, {});
      resumed.setShuffleOptions(true);
      assert.deepEqual(JSON.parse(storage.getItem('exam_hub_v2_quiz_session:owner:0')).optionOrders[single.id], [...'bcdefa']);
      sync.updateQuestionState(mappingBank.id, single.id, { result: 'other', isMistake: true });
      resumed.loadBank(mappingBank, { mode: 'wrong', ordered: true });
      assert.equal(resumed.selectOption(resumed.getDisplayOptions(single)[1].originKey).ok, true);
      assert.equal(resumed.getSetQuestionOutcome(single.id), 'correct');
      resumed.setShuffleOptions(false);
      sync.updateFilter({ shuffleOptions: true });
      const searchView = resumed.getDisplayOptions(multi);
      resumed.goToQuestion(multi.id);
      assert.deepEqual(resumed.getDisplayOptions(multi), searchView);
      const restoredWrong = newQuiz();
      restoredWrong.loadBank(mappingBank, { mode: 'wrong', startQid: multi.id });
      assert.deepEqual(restoredWrong.getDisplayOptions(multi), searchView);
      sync.destroy();
      console.log('✓ Test 31 passed: shortcuts, grading, sheet, recite, wrong mode, search & restored choices');
    }

    // E/W 自评守卫：客观题未答、未看答案不能直接判分；看过答案后允许改判。
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage, rng: () => 0 });
      quiz.loadBank(mockBank, { ordered: true });
      assert.equal(quiz.gradeCurrentResult(true), null);
      assert.equal(quiz.gradeCurrentResult(false), null);
      assert.equal(quiz.hasAnswered, false);
      quiz.showAnswer();
      assert.notEqual(quiz.gradeCurrentResult(false), null);
      assert.equal(quiz.lastSubmissionCorrect, false);
      sync.destroy();
      console.log('✓ Test 31b passed: objective self-grade guard (E/W)');
    }

    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const mockPapers = createMockPaperStore({ storage });
      const quiz = createQuizStore({ storage, sync, mockPapers });
      quiz.loadBank(mappingBank, { mode: 'practice' });
      const paper = quiz.createPresetMockPaper('fixed');
      quiz.loadSavedMockPaper({ ...paper, optionOrders: { [multi.id]: order }, drafts: {
        [multi.id]: { selectedOptions: ['ｅ', 'e', 'X'], blankInputs: [], shortDraft: '' },
      } });
      assert.deepEqual(quiz.selectedOptions, ['E']);
      assert.deepEqual(quiz.getDisplayOptions(quiz.currentQuestion), view);
      quiz.selectOption(view[3].originKey);
      quiz.selectOption(view[1].originKey);
      assert.equal(quiz.isAnswerVisible, false);
      assert.equal(quiz.submitMockExam().summary.totalScore, 10);
      const saved = mockPapers.getById(paper.id);
      assert.deepEqual(saved.drafts[multi.id].selectedOptions, ['E', 'F', 'A']);
      quiz.setShuffleOptions(false);
      quiz.loadSavedMockPaper(saved);
      assert.deepEqual(quiz.getDisplayOptions(multi), view, '交卷后的复盘沿用作答时顺序');
      const { buildExportIR, buildPairedExportIRs, resolveDefaultExportOptions } =
        await server.ssrLoadModule('/src/client/lib/export/ir-builder.ts');
      const params = {
        bank: mappingBank, savedMockPapers: [saved], getQuestionState: () => undefined,
        options: resolveDefaultExportOptions({ view: 'quiz', studyMode: 'mock', activeMockPaper: saved }),
      };
      const ir = buildExportIR(params);
      const [item] = ir.flatItems;
      assert.deepEqual(item.displayOptions, view);
      assert.equal(item.answerText, 'B、D、F');
      assert.equal(item.userRecord.userAnswerText, item.answerText);
      assert.equal(item.analysis, '选B项，D 选项和选项 F。');
      assert.equal(item.brief, '答案为 B、F、D。');
      assert.deepEqual(item.points, ['B项正确，排除 A。']);
      const current = buildExportIR({ ...params, options: { ...params.options, scope: 'current-set' },
        currentSetIds: [multi.id], currentOptionOrders: quiz.getCurrentOptionOrders() });
      assert.deepEqual(current.flatItems[0].displayOptions, view);
      const { blankIR, answerIR } = buildPairedExportIRs({ ...params,
        options: { ...params.options, shuffleOptions: true, seed: 'MAP123' } });
      const [reshuffled] = answerIR.flatItems;
      assert.deepEqual(reshuffled.displayOptions, blankIR.flatItems[0].displayOptions);
      assert.notDeepEqual(reshuffled.displayOptions, view);
      assert.equal(reshuffled.userRecord.userAnswerText, reshuffled.answerText);
      const label = (text) => reshuffled.displayOptions.find((o) => o.text === text).displayKey;
      assert.equal(reshuffled.analysis, '选' + label('甲') + '项，' + label('己') + ' 选项和选项 ' + label('戊') + '。');
      const { serializeMarkdown } = await server.ssrLoadModule('/src/client/lib/export/adapters/markdown.ts');
      const { serializePlainText } = await server.ssrLoadModule('/src/client/lib/export/adapters/txt.ts');
      const { buildAnkiExport } = await server.ssrLoadModule('/src/client/lib/export/adapters/anki-tsv.ts');
      const { buildDocxBlob } = await server.ssrLoadModule('/src/client/lib/export/adapters/docx.ts');
      const { default: JSZip } = await import('jszip');
      const zip = await JSZip.loadAsync(await (await buildDocxBlob(ir)).arrayBuffer());
      const word = await zip.file('word/document.xml').async('string');
      for (const out of [serializeMarkdown(ir), serializePlainText(ir), buildAnkiExport(ir).rows[0].back, word]) {
        assert.ok(out.includes(item.answerText));
        assert.ok(out.includes(item.analysis));
      }
      assert.ok(!serializeMarkdown(blankIR).includes(reshuffled.analysis));
      quiz.setShuffleOptions(true);
      const unshuffled = quiz.createPresetMockPaper('fixed');
      quiz.setShuffleOptions(false);
      assert.equal(mockPapers.getById(unshuffled.id).optionOrders, undefined);
      quiz.submitMockExam();
      quiz.setShuffleOptions(true);
      quiz.loadSavedMockPaper(mockPapers.getById(unshuffled.id));
      assert.deepEqual(origins(quiz.getDisplayOptions(multi)), [...'ABCDEF']);
      sync.destroy();
      console.log('✓ Test 32 passed: saved mock layout, grading, current-set/paired exports, Anki, Markdown, TXT & DOCX');
    }

    {
      const { questionContext } = await server.ssrLoadModule('/src/worker/lib/ai-context.ts');
      const { askAiStream, explainQuestion } = await server.ssrLoadModule('/src/client/lib/ai-client.ts');
      const context = questionContext(multi, order);
      assert.ok(context.includes('选项：A. 丙；B. 甲；C. 乙；D. 己；E. 丁；F. 戊'));
      assert.ok(context.includes('标准答案：B、D、F'));
      assert.ok(context.includes('1. B项正确，排除 A。'));
      assert.ok(context.includes('参考解析：选B项，D 选项和选项 F。'));
      assert.notEqual(questionContext(multi), context, '讲解缓存按实际题面区分');
      assert.equal(questionContext(multi, [...'AABCDE']), null);
      assert.equal(questionContext(multi, ['A', 'B', 'C', 'D', 'E', '任意文本']), null);
      assert.equal(questionContext(legacyJudge, ['B', 'A']), null);
      assert.ok(questionContext(mockBank.questions[3]).includes('标准答案：错题集、下一题'));
      const originalFetch = globalThis.fetch;
      const requests = [];
      try {
        globalThis.fetch = async (url, init) => {
          requests.push(JSON.parse(init.body));
          return url.endsWith('/ask') ? new Response('data: [DONE]\n\n') : jsonResponse({ text: '选B项' });
        };
        await explainQuestion(mappingBank.id, multi.id, undefined, order);
        await askAiStream({ bankId: mappingBank.id, questionId: multi.id, optionOrder: order,
          selection: 'B. 甲', messages: [{ role: 'user', content: '为什么选B？' }] }, () => {});
      } finally {
        globalThis.fetch = originalFetch;
      }
      assert.deepEqual(requests.map((r) => r.optionOrder), [order, order]);
      assert.equal(requests[1].selection, 'B. 甲');
      assert.equal(requests[1].messages[0].content, '为什么选B？');
      console.log('✓ Test 33 passed: AI explain/ask requests, server context & rejected invalid orders');
    }

    {
      const { PkRoom } = await server.ssrLoadModule('/src/worker/pk-room.ts');
      const storage = new Map();
      storage.put = (key, value) => storage.set(key, structuredClone(value));
      storage.setAlarm = () => {};
      const messages = [];
      const ws = { send: (data) => messages.push(JSON.parse(data)) };
      const players = ['left', 'right'].map((id) => ({ id, score: 0, correct: 0, answered: 0, totalTimeMs: 0 }));
      const sockets = players.map(({ id }) => ({
        readyState: WebSocket.OPEN, deserializeAttachment: () => ({ playerId: id }), send() {},
      }));
      const pk = new PkRoom({ storage, getWebSockets: () => sockets });
      const room = { mode: 'race', status: 'playing', players, startedAt: Date.now(), questions: [
        { ...single, index: 0 }, { ...mockBank.questions[2], index: 1 },
      ] };
      // 管理员拿到的答案须对应当前席位的题面，兼容旧房间的连写多选。
      const answerKeyFor = async (playerId) => {
        const tokenHash = crypto.randomUUID();
        storage.put('room', room);
        storage.put('tok:' + playerId, tokenHash);
        const response = await pk.fetch(new Request('https://pk-room/answer-key', {
          method: 'POST', body: JSON.stringify({ playerId, tokenHash }),
        }));
        assert.equal(response.status, 200);
        return (await response.json()).choices;
      };
      const state = (id) => pk.buildStatePayload(room, id, storage.get('ans:' + id) ?? {});
      const labelsFor = (q, texts) => q.options.filter((o) => texts.includes(o.text)).map((o) => o.key);
      const race = state('left').questions[0];
      assert.deepEqual(Object.keys(race.options[0]).sort(), ['key', 'text']);
      assert.ok(!('correctAnswer' in race) && !('answerFormats' in race));
      assert.deepEqual(state('left').questions[1].options, mockBank.questions[2].options);
      await pk.handleRaceAnswer(ws, room, 'left', 0, 'Z');
      assert.equal(messages.at(-1).type, 'error');
      const [choice] = labelsFor(race, '丙');
      assert.deepEqual(await answerKeyFor('left'), { 0: [choice], 1: ['T'] });
      await pk.handleRaceAnswer(ws, room, 'left', 0, choice);
      assert.deepEqual(messages.at(-1).choice, [choice]);
      assert.equal(messages.at(-1).correct, true);
      assert.deepEqual(storage.get('ans:left')[0].choice, ['C']);
      assert.deepEqual(state('left').myAnswers[0].choice, [choice]);
      assert.deepEqual(state('left').questions[0], race);
      room.status = 'finished';
      assert.deepEqual(state('left').myAnswers[0].choice, ['C']);
      assert.deepEqual(state('left').reviewQuestions[0].options, single.options);

      storage.clear();
      room.status = 'round';
      room.mode = 'duel';
      room.questions = [{ ...multi, index: 0, correctAnswer: 'aef' }];
      room.duel = {
        roundIndex: 0, roundStartedAt: Date.now(), limitMs: 30000, phaseEndsAt: Date.now() + 30000,
        players: players.map(({ id }) => ({ id, hp: 1000, streak: 0, missedRounds: 0, answeredThisRound: false })),
      };
      const left = state('left').duel.currentQuestion;
      const right = state('right').duel.currentQuestion;
      assert.notDeepEqual(left.options, right.options);
      assert.deepEqual(await answerKeyFor('left'), { 0: labelsFor(left, '甲戊己') });
      assert.deepEqual(await answerKeyFor('right'), { 0: labelsFor(right, '甲戊己') });
      await pk.handleDuelAnswer(ws, room, 'left', 0, labelsFor(left, '甲戊己').reverse());
      assert.equal(messages.at(-1).type, 'answer_ack');
      assert.deepEqual(state('left').myAnswers, []);
      assert.equal(state('left').duel.lastResult, null);
      assert.equal(state('right').reviewQuestions, undefined);
      await pk.handleDuelAnswer(ws, room, 'right', 0, labelsFor(right, '丙'));
      assert.equal(room.status, 'reveal');
      for (const id of ['left', 'right']) {
        const { duel, myAnswers } = state(id);
        const displayed = duel.currentQuestion;
        const reveal = duel.lastResult;
        assert.deepEqual(reveal.correctAnswer, labelsFor(displayed, '甲戊己'));
        assert.deepEqual(reveal.results[0].choice, reveal.correctAnswer);
        assert.equal(reveal.results[0].correct, true);
        assert.deepEqual(reveal.results[1].choice, labelsFor(displayed, '丙'));
        assert.equal(reveal.results[1].correct, false);
        assert.deepEqual(myAnswers[0].choice, reveal.results.find((r) => r.playerId === id).choice);
      }
      room.status = 'finished';
      assert.deepEqual(state('right').duel.lastResult.correctAnswer, ['A', 'E', 'F']);
      assert.deepEqual(state('right').myAnswers[0].choice, ['C']);
      assert.deepEqual(state('right').reviewQuestions[0].correctAnswer, ['A', 'E', 'F']);
      assert.deepEqual(state('right').reviewQuestions[0].answerFormats, multi.answerFormats);
      console.log('✓ Test 34 passed: PK race, reconnect, per-viewer duel reveal & canonical finished review');
    }


    // Test 41: 节点经过和本机 / 云端相同的 JSON 往返，逐题核对答题卡与当前题界面。
    {
      const sync = createSyncStore({ storage: new MemoryStorage(), documentTarget: null, windowTarget: null, autoAttachListeners: false });
      const quiz = createQuizStore({ sync, defaultBatchSize: 5, storage: new MemoryStorage() });
      const card = () => ({
        qid: quiz.currentQuestion.id, selectedOptions: [...quiz.selectedOptions], blankInputs: [...quiz.blankInputs],
        shortDraft: quiz.shortDraft, hasAnswered: quiz.hasAnswered, isAnswerVisible: quiz.isAnswerVisible,
        lastSubmissionCorrect: quiz.lastSubmissionCorrect, setOutcome: quiz.getSetQuestionOutcome(quiz.currentQuestion.id),
        isNextLocked: quiz.isNextLocked, blankFailedOnce: quiz.blankFailedOnce, wrongBlankIndices: [...quiz.wrongBlankIndices],
        result: quiz.currentQuestionState?.result, isMistake: quiz.currentIsMistake, isMastered: quiz.currentIsMastered,
        streak: quiz.currentCorrectStreak, flagged: quiz.flaggedIds.includes(quiz.currentQuestion.id),
      });
      quiz.loadBank(mockBank, { ordered: true });
      const order = [...quiz.currentSetIds];
      assert.equal(quiz.selectOption('B').ok, true);
      quiz.toggleMastered();
      const cards = [card()];
      quiz.nextQuestion();
      quiz.selectOption('D'); quiz.selectOption('A');
      assert.equal(quiz.submitMultiAnswer().ok, false);
      quiz.toggleFlag();
      cards.push(card());
      quiz.nextQuestion();
      cards.push(card()); // 保存时未答，之后的对错和掌握状态都不能透过节点。
      quiz.nextQuestion();
      assert.equal(quiz.submitBlankAnswer(['错题集', '上一题']).locked, true);
      assert.equal(quiz.submitBlankAnswer(['错题集', '下一题']).ok, true);
      cards.push(card()); // 订正后最后一次答对，本组判错。
      quiz.nextQuestion();
      quiz.setTimerPaused(true);
      quiz.setShortDraft('尚未提交');
      cards.push(card());
      const original = quiz.captureCheckpoint('槽一', '演示科目');
      const slot1 = JSON.parse(JSON.stringify(original));
      assert.ok(isQuizCheckpoint(slot1));
      assert.equal(checkpointSummary(1, slot1).answered, 3);
      const slot2 = quiz.captureCheckpoint('槽二', '演示科目');
      assert.equal(slot1.seeds.pool.length > 0 && slot1.seeds.order.length > 0 && slot1.seeds.options.length > 0, true);
      assert.equal(slot1.paused, true);
      assert.deepEqual(slot1.flaggedIds, ['demo-2']);
      // 已答单选同组内不能改选，先换组，确保确实产生了相反结果。
      quiz.nextSet();
      quiz.goToQuestion('demo-1');
      assert.equal(quiz.selectOption('A').ok, false);
      quiz.goToQuestion('demo-2');
      assert.equal(quiz.submitMultiAnswer(['A', 'B', 'C']).ok, true);
      quiz.goToQuestion('demo-3');
      assert.equal(quiz.selectOption('T').ok, true);
      quiz.toggleMastered(); quiz.toggleFlag();
      quiz.goToQuestion('demo-4');
      quiz.submitBlankAnswer(['另一个', '答案']);
      const pending = sync.getPendingChanges();
      assert.equal(quiz.restoreCheckpoint(mockBank, slot1), 0);
      assert.deepEqual(quiz.currentSetIds, order);
      assert.equal(quiz.currentIndex, 4);
      assert.deepEqual(card(), cards[4]);
      assert.deepEqual(quiz.flaggedIds, ['demo-2']);
      assert.equal(quiz.paused, true);
      assert.deepEqual(quiz.getCurrentOptionOrders(), slot1.optionOrders);
      assert.equal(quiz.setProgressSummary.answered, 3);
      for (const [index, expected] of cards.entries()) {
        assert.equal(quiz.goToIndex(index), true);
        assert.deepEqual(card(), expected, expected.qid);
      }
      quiz.goToIndex(0);
      assert.deepEqual(quiz.selectedOptions, ['B']);
      assert.deepEqual(sync.getPendingChanges(), pending, '恢复和回看不能重写待同步题目');
      // 恢复不污染其他槽快照对象
      assert.deepEqual(slot1, original);
      assert.deepEqual(slot2.drafts, slot1.drafts);
      // 旧 v1 导入
      const imported = quiz.importLastSession(mockBank, '导入', '演示科目');
      assert.ok(isQuizCheckpoint(imported));
      assert.deepEqual(imported.currentSetIds, slot1.currentSetIds);
      // 恢复后首次操作只能改动该字段，保存后产生的错题 / 掌握标记不能复活。
      quiz.toggleMastered();
      assert.equal(quiz.currentQuestionState.result, 'correct');
      assert.equal(quiz.currentIsMistake, false);
      quiz.goToQuestion('demo-3');
      assert.equal(quiz.selectOption('T').ok, true);
      assert.equal(quiz.currentCorrectStreak, 1);
      assert.equal(quiz.currentIsMastered, false);
      sync.destroy();
      console.log('✓ Test 41 passed: 节点逐题还原、改答隔离、恢复后继续判分、旧 v1 导入');
    }

    // Test 47: 搜索把上一组的一题插到本组开头，不能丢掉该题答案，也不能夹带其余题。
    {
      const sync = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage: new MemoryStorage() });
      quiz.setPracticeOrder('by-type-topic');
      quiz.loadBank(mockBank, { batchSize: 2 });
      quiz.selectOption('D'); quiz.nextQuestion(); quiz.submitMultiAnswer(['A', 'C']);
      quiz.nextSet();
      assert.equal(quiz.setProgressSummary.answered, 0);
      quiz.goToQuestion('demo-1'); quiz.nextQuestion();
      const saved = JSON.parse(JSON.stringify(quiz.captureCheckpoint('回看', '演示科目')));
      assert.ok(isQuizCheckpoint(saved));
      assert.deepEqual(saved.currentSetIds, ['demo-1', 'demo-3', 'demo-4']);
      assert.deepEqual(saved.drafts['demo-1']?.selectedOptions, ['D']);
      assert.equal(saved.drafts['demo-2'], undefined);
      quiz.nextSet(); quiz.restoreCheckpoint(mockBank, saved);
      assert.equal(quiz.prevQuestion(), true);
      assert.deepEqual(quiz.selectedOptions, ['D']);
      assert.equal(quiz.lastSubmissionCorrect, false);
      assert.equal(quiz.getSetQuestionOutcome('demo-1'), 'other');
      // 真实重抽时仍是新题，不能用全局对错标记推测选项。
      quiz.nextSet({ batchSize: 0 });
      quiz.nextSet({ batchSize: 0 });
      assert.equal(quiz.setProgressSummary.answered, 0);
      assert.deepEqual(quiz.selectedOptions, []);
      sync.destroy();
      console.log('✓ Test 47 passed: 跨组搜索回看的答案随节点保存，新轮不泄题');
    }

    // Test 48: 刷题切到背题时答题卡被挂起，换设备恢复节点后切回仍需保留原组。
    {
      const sync = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage: new MemoryStorage() });
      quiz.setPracticeOrder('by-type-topic');
      quiz.loadBank(mockBank, { batchSize: 3 });
      quiz.selectOption('B'); quiz.nextQuestion(); quiz.submitMultiAnswer(['D', 'B']);
      quiz.toggleFlag(); quiz.nextQuestion();
      const ids = [...quiz.currentSetIds];
      const orders = quiz.getCurrentOptionOrders();
      quiz.setMode('recite');
      const saved = JSON.parse(JSON.stringify(quiz.captureCheckpoint('背题', '演示科目')));
      assert.ok(isQuizCheckpoint(saved));
      sync.destroy();

      const requests = [];
      const other = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false, fetch: async (url, init) => {
        if (url.endsWith('/login')) return jsonResponse({ user: { id: 7, username: 'tester', role: 'user' } });
        const body = JSON.parse(init.body);
        requests.push(body);
        const remote = syncMod.createDefaultSettings();
        remote.filter.shuffleOptions = false;
        remote.updatedAt = Date.now() + 1000;
        return jsonResponse(syncPage(body, [{ examId: mockBank.id, qid: 'demo-1', updatedAt: remote.updatedAt,
          result: 'other', isMistake: true, isMastered: false }], { ...remote, ...body.settings }));
      } });
      await other.login('tester', 'test');
      const restored = createQuizStore({ sync: other, storage: new MemoryStorage() });
      restored.restoreCheckpoint(mockBank, saved);
      assert.equal(restored.mode, 'recite');
      assert.equal(restored.hasAnswered, false);
      assert.equal(other.hasPendingSync, false, '单独恢复节点不应调度同步');
      assert.equal(await other.syncNow(), true);
      assert.deepEqual(requests.at(-1).changes, []);
      assert.equal(requests.at(-1).settings, undefined);
      assert.equal(other.settings.lastQid, saved.currentSetIds[saved.currentIndex]);
      assert.equal(other.getQuestionState(mockBank.id, 'demo-1').result, 'correct');
      restored.setMode('practice');
      assert.deepEqual(restored.currentSetIds, ids);
      assert.equal(restored.currentIndex, 2);
      assert.deepEqual(restored.flaggedIds, ['demo-2']);
      assert.deepEqual(restored.getCurrentOptionOrders(), orders);
      restored.goToIndex(0);
      assert.deepEqual(restored.selectedOptions, ['B']);
      restored.nextQuestion();
      assert.deepEqual(restored.selectedOptions, ['D', 'B']);
      assert.equal(restored.lastSubmissionCorrect, false);
      assert.equal(other.pendingChangeCount, 0);
      // 题集收窄时，即使旧答题卡还在，也只能收录现有题号。
      restored.goToIndex(0);
      restored.currentSetIds = ['demo-1'];
      const narrowed = JSON.parse(JSON.stringify(restored.captureCheckpoint('收窄', '演示科目')));
      assert.ok(isQuizCheckpoint(narrowed));
      assert.deepEqual(Object.keys(narrowed.drafts), ['demo-1']);
      // 用户另行修改偏好时，只上传真实编辑，不能借机把节点的筛选 / 打乱选项写回云端。
      other.updateFilter({ cursorGlow: false });
      assert.equal(await other.syncNow(), true);
      assert.equal(requests.at(-1).settings.filter.shuffleOptions, false);
      assert.equal(requests.at(-1).settings.filter.cursorGlow, false);
      assert.equal(restored.shuffleOptions, true);
      restored.setShuffleOptions(false);
      assert.equal(restored.shuffleOptions, false);
      other.destroy();
      console.log('✓ Test 48 passed: 背题节点跨设备保留刷题答案、同步隔离、题集收窄');
    }

    // Test 49: 只回看已因偷看而判错的题，不应再次落账。
    {
      const sync = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage: new MemoryStorage() });
      quiz.loadBank(mockBank, { ordered: true });
      quiz.showAnswer(); quiz.nextQuestion();
      const saved = JSON.parse(JSON.stringify(quiz.captureCheckpoint('回看', '演示科目')));
      const pending = sync.getPendingChanges();
      quiz.restoreCheckpoint(mockBank, saved);
      quiz.prevQuestion(); quiz.nextQuestion();
      assert.deepEqual(sync.getPendingChanges(), pending);
      sync.destroy();
      console.log('✓ Test 49 passed: 节点回看已判错的偷看题不重复提交');
    }

    // 两个独立的 Store 共享同一个持久层，重开时必须读到两个标签的修改。
    {
      const storage = new MemoryStorage();
      const seen = [];
      let fail = true;
      const open = () => createSyncStore({ storage, autoAttachListeners: false, now: () => 1000,
        fetch: async (url, init) => {
          const body = JSON.parse(init.body ?? '{}');
          if (url.endsWith('/login')) return jsonResponse({ user: { id: Number(body.username), role: 'user', username: body.username } });
          if (url.endsWith('/logout')) return jsonResponse({ ok: true });
          seen.push(body);
          if (fail) return jsonResponse({ error: 'offline' }, 503);
          return jsonResponse(syncPage(body, body.changes, body.settings && { ...syncMod.createDefaultSettings(), ...body.settings }));
        },
      });
      const a = open(), b = open();
      a.updateQuestionState('bank', 'a', { isMistake: true });
      b.updateQuestionState('bank', 'b', { isMastered: true });
      a.destroy(); b.destroy();
      const c = open();
      assert.deepEqual(c.getPendingChanges().map(r => r.qid).sort(), ['a', 'b']);
      await c.login('1', 'test');
      assert.deepEqual(seen.at(-1).changes.map(r => r.qid).sort(), ['a', 'b']);
      c.updateSettings({ theme: 'dark' });
      await c.logout();
      await c.login('2', 'test');
      assert.equal(c.hasPendingSync, false);
      assert.equal(c.settings.theme, 'light');
      assert.deepEqual(c.questionStates, {});
      c.updateQuestionState('bank', 'c', { result: 'correct' });
      c.destroy();
      const d = open();
      assert.deepEqual(d.getPendingChanges().map(r => r.qid), ['c']);
      fail = false;
      await d.login('1', 'test');
      assert.equal(seen.at(-1).userId, 1);
      assert.equal(seen.at(-1).settings.theme, 'dark');
      assert.deepEqual(seen.at(-1).changes.map(r => r.qid).sort(), ['a', 'b']);
      assert.equal(d.hasPendingSync, false);
      await d.login('2', 'test');
      assert.deepEqual(seen.at(-1).changes.map(r => r.qid), ['c']);
      d.destroy();
      console.log('✓ Test 35 passed: 双标签离线合并、匿名迁入、503 后重开和账号切换续传');
    }
    {
      const storage = new MemoryStorage();
      const requests = [];
      let changeResponse = page => page;
      const opts = { storage, autoAttachListeners: false, fetch: async (url, init) => {
        if (url.endsWith('/login')) return jsonResponse({ user: { id: 5, username: 'five', role: 'user' } });
        const body = JSON.parse(init.body);
        requests.push(body);
        return jsonResponse(changeResponse(syncPage(body, body.changes, body.settings && { ...syncMod.createDefaultSettings(), ...body.settings })));
      } };
      const store = createSyncStore(opts);
      await store.login('five', 'test');
      store.updateQuestionState('bank', 'q', { isMistake: true });
      store.recordResumeAnchor('bank', 'practice', 'q');
      for (const corrupt of [
        () => ({}), p => ({ ...p, changes: {} }), p => ({ ...p, changes: [{ ...p.changes[0], result: 'bad' }] }),
        p => ({ ...p, settings: {} }), p => ({ ...p, settings: { ...p.settings, filter: null } }),
        p => ({ ...p, serverTime: 'oops' }), p => ({ ...p, version: 99 }), p => ({ ...p, userId: 6 }),
        p => ({ ...p, changes: [], version: 0, hasMore: true }), p => ({ ...p, resetGeneration: -1 }),
        p => ({ ...p, settingsApplied: undefined }), p => ({ ...p, settingsApplied: 'yes' }),
        p => ({ ...p, processedChanges: undefined }), p => ({ ...p, processedChanges: 0 }),
        p => ({ ...p, settings: { ...p.settings, updatedAt: 0 } }),
        p => ({ ...p, changes: [{ ...p.changes[0], qid: ' q' }] }),
        p => ({ ...p, changes: [{ ...p.changes[0], updatedAt: 0.9 }] }),
        p => ({ ...p, resetAt: 50 }), p => ({ ...p, settings: null }),
        p => ({ ...p, resetGeneration: 1, resetAt: 50, settingsApplied: true }),
        p => ({ ...p, changes: [...p.changes, { ...p.changes[0], version: 2 }], version: 2 }),
      ]) {
        changeResponse = corrupt;
        assert.equal(await store.syncNow(), false);
        assert.match(store.lastError, /格式异常/);
        assert.equal(store.pendingChangeCount, 1);
        assert.equal(store.lastSyncSince, 0);
        const after = createSyncStore(opts);
        assert.equal(after.pendingChangeCount, 1);
        assert.equal(after.settings.lastQid, 'q');
        assert.equal(requests.at(-1).settings.lastQid, 'q');
        assert.equal(after.lastSyncSince, 0);
        after.destroy();
      }
      changeResponse = p => ({ ...p, settings: { ...p.settings, theme: 'dark' } });
      assert.equal(await store.syncNow(), true);
      assert.equal(requests.at(-1).settings.theme, undefined);
      assert.equal(requests.at(-1).settings.lastQid, 'q');
      assert.equal(store.settings.theme, 'dark');
      assert.equal(store.hasPendingSync, false);
      assert.equal(store.lastSyncSince, 1);
      store.destroy();
      console.log('✓ Test 36 passed: 异常 200 不确认题态、设置或版本，切题不回写旧主题');
    }
    {
      const storage = new MemoryStorage();
      const initial = { examId: 'bank', qid: 'v2', isMastered: false, isMistake: true, result: 'other', updatedAt: 7000 };
      const old = { version: 2, syncedUserId: 8, lastSyncSince: 500000, settingsDirty: true,
        settings: { ...syncMod.createDefaultSettings(), theme: 'eink', lastQid: 'old', updatedAt: 100 },
        questionStates: { old: initial }, pendingChanges: { old: initial }, dismissedResumeUpdatedAt: 44 };
      storage.setItem('exam_hub_v2_sync_store', JSON.stringify(old));
      const requests = [];
      const opts = { storage, now: () => 10, autoAttachListeners: false, fetch: async (url, init) => {
        if (url.endsWith('/login')) return jsonResponse({ user: { id: 8, username: 'eight', role: 'user' } });
        const body = JSON.parse(init.body);
        requests.push(body);
        if (requests.length === 1) return jsonResponse(syncPage(body, [initial], old.settings, { hasMore: true }));
        if (requests.length === 2) return jsonResponse({ error: 'page failure' }, 503);
        if (requests.length === 3) return jsonResponse(syncPage(body, [{ ...initial, qid: 'late', updatedAt: 100 }]));
        if (requests.length === 4) return jsonResponse(syncPage({ ...body, sinceVersion: 0 },
          [{ ...initial, qid: 'new', updatedAt: 1 }], { ...syncMod.createDefaultSettings(), theme: 'eink', updatedAt: 300 },
          { resetAt: 300, resetGeneration: 2 }));
        return jsonResponse(syncPage(body, body.changes, null, { resetAt: 300 }));
      } };
      const one = createSyncStore(opts);
      await one.ready;
      assert.equal(storage.getItem('exam_hub_v2_sync_store'), null);
      assert.equal(one.settings.theme, 'eink');
      assert.equal(one.pendingChangeCount, 1);
      await one.login('eight', 'test');
      assert.equal(one.syncStatus, 'error');
      assert.equal(one.lastSyncSince, 1);
      assert.equal(requests[0].sinceVersion, 0);
      assert.deepEqual(requests[0].changes, [initial]);
      assert.equal(requests[0].settings.theme, 'eink');
      one.destroy();
      const two = createSyncStore(opts);
      await two.login('eight', 'test');
      assert.deepEqual(requests.map(b => b.sinceVersion), [0, 1, 1]);
      assert.equal(two.isMistake('bank', 'late'), true);
      const staleTab = createSyncStore(opts);
      two.updateQuestionState('bank', 'future', { isMistake: true });
      two.recordResumeAnchor('bank', 'practice', 'future');
      await two.syncNow();
      assert.deepEqual(Object.values(two.questionStates).map(q => q.qid), ['new']);
      assert.equal(two.settings.lastQid, null);
      assert.equal(two.hasPendingSync, false);
      staleTab.updateQuestionState('bank', 'stale', { isMistake: true });
      staleTab.destroy();
      two.destroy();
      const three = createSyncStore(opts);
      assert.equal(three.pendingChangeCount, 0);
      assert.deepEqual(Object.values(three.questionStates).map(q => q.qid), ['new']);
      await three.login('eight', 'test');
      assert.equal(requests.at(-1).resetGeneration, 2);
      assert.equal(requests.at(-1).sinceVersion, 1);
      assert.deepEqual(requests.at(-1).changes, []);
      three.destroy();
      console.log('✓ Test 37 passed: v2 单键升级、分页中断续拉、清空旧代次、拦截旧标签写回');
    }
    {
      const storage = new MemoryStorage();
      const seen = [];
      let session = null;
      const opts = { storage, autoAttachListeners: false, now: () => 99, fetch: async (url, init) => {
        if (url.endsWith('/me')) return jsonResponse({ user: session });
        if (url.endsWith('/login')) {
          session = { id: 7, username: 'offline', role: 'user' };
          return jsonResponse({ user: session });
        }
        const body = JSON.parse(init.body);
        seen.push(body);
        return jsonResponse({ error: 'offline' }, 503);
      } };
      const first = createSyncStore(opts);
      await first.login('offline', 'test');
      const second = createSyncStore(opts);
      first.updateQuestionState('d', 'same', { isMistake: true });
      second.updateQuestionState('d', 'same', { isMastered: true });
      first.updateSettings({ theme: 'dark' });
      second.updateFilter({ batchSize: 30 });
      first.destroy(); second.destroy();
      const reloaded = createSyncStore(opts);
      assert.equal(reloaded.getPendingChanges()[0].updatedAt, 100);
      assert.equal(reloaded.isMastered('d', 'same'), true);
      assert.equal(reloaded.theme, 'dark');
      assert.equal(reloaded.preferredBatchSize, 30);
      session = null;
      await reloaded.checkSession();
      assert.equal(reloaded.pendingChangeCount, 0);
      assert.equal(reloaded.theme, 'light');
      assert.equal(reloaded.getQuestionState('d', 'same'), undefined);
      await reloaded.login('offline', 'test');
      assert.equal(seen.at(-1).changes[0].updatedAt, 100);
      assert.equal(seen.at(-1).settings.theme, 'dark');
      assert.equal(seen.at(-1).settings.filter.batchSize, 30);
      assert.equal(reloaded.pendingChangeCount, 1);
      reloaded.destroy();
      console.log('✓ Test 38 passed: 同毫秒跨页改同题和不同设置，过期会话回到匿名仓，重新登录续传');
    }

    // 审计 P1-7。直接注入 650 个已答槽位，避免用几百次实际提交干扰计数。
    {
      const storage = new CountingStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false, windowTarget: null });
      const bank = { ...mockBank, questions: Array.from({ length: 683 }, (_, i) => ({ ...mockBank.questions[0], id: 'q' + i })) };
      const key = 'exam_hub_v2_quiz_session:owner:0';
      const first = createQuizStore({ sync, storage });
      first.loadBank(bank, { batchSize: 0 });
      first.selectOption('B');
      const saved = JSON.parse(storage.getItem(key));
      const ids = saved.currentSetIds;
      const answer = saved.drafts[ids[0]];
      saved.drafts = Object.fromEntries(ids.slice(0, 650).map(id => [id, answer]));
      storage.setItem(key, JSON.stringify(saved));
      const quiz = createQuizStore({ sync, storage });
      quiz.loadBank(bank, { startQid: ids[0] });
      storage.writes.clear();
      for (let i = 0; i < 12; i++) {
        assert.equal(i % 2 ? quiz.prevQuestion() : quiz.nextQuestion(), true);
        assert.equal(quiz.hasAnswered, true);
        assert.equal(storage.writes.get(key), i + 1);
        assert.equal(JSON.parse(storage.getItem(key)).currentIndex, quiz.currentIndex);
      }
      assert.equal(quiz.goToQuestion(ids[456]), true);
      quiz.flushPendingSessionPersist();
      assert.equal(storage.writes.get(key), 13, '按题号跳转也只写一次');
      const restored = createQuizStore({ sync, storage });
      restored.loadBank(bank, { startQid: sync.settings.lastQid });
      assert.equal(restored.currentIndex, 456);
      assert.deepEqual(restored.currentSetIds, ids);
      assert.deepEqual(restored.selectedOptions, ['B']);
      assert.deepEqual(restored.getCurrentOptionOrders(), saved.optionOrders);
      const after = JSON.parse(storage.getItem(key));
      assert.deepEqual(after.seenInCycleIds, saved.seenInCycleIds);
      assert.equal(after.cycleCount, saved.cycleCount);
      assert.equal(Object.keys(after.drafts).length, 650);
      sync.destroy();
      console.log('✓ Test 39 passed: 12 navigations / 12 writes, full 683-question session restored');
    }

    // 审计 P1-8。注入的 v3 存储每次提交只写一次分仓头，题态分行写入。
    {
      const storage = new CountingStorage();
      const sync = createSyncStore({
        storage, autoAttachListeners: false, windowTarget: null, now: () => 100,
        fetch: async (url, init) => {
          if (url.endsWith('/login')) return jsonResponse({ user: { id: 7, username: 'grader', role: 'user' } });
          return jsonResponse(syncPage(JSON.parse(init.body)));
        },
      });
      assert.equal((await sync.login('grader', 'test')).ok, true);
      const quiz = createQuizStore({ sync, storage });
      const bank = { ...mockBank, questions: Array.from({ length: 100 }, (_, i) => ({ ...mockBank.questions[0], id: 'q' + i })) };
      const { buildKnowledgeCards } = await server.ssrLoadModule('/src/client/lib/knowledge-cards.ts');
      const cards = buildKnowledgeCards(bank.questions);
      assert.equal(cards.length, 1);
      const ids = cards[0].questions.map(q => q.id);
      const streakKey = 'exam_hub_v2_correct_streaks:owner:7';
      const syncKey = 'exam_hub_v3_sync_7';
      const noticeKey = 'exam_hub_v2_auto_clear_mistake_noticed';
      sync.updateQuestionState('other-bank', ids[0], { isMistake: true });
      quiz.loadBank(bank, { mode: 'recite' });
      quiz.setMasteryThreshold(1);
      storage.writes.clear();
      // 只数请求会漏掉逐题取消并重设防抖计时器的退化。
      const timer = mock.method(globalThis, 'setTimeout');
      try {
        assert.deepEqual(sync.updateQuestionStates([]), []);
        assert.equal(quiz.knowledgeSelfGrade(ids, 'fuzzy').graded, 0);
        assert.equal(storage.writes.size, 0);
        assert.equal(timer.mock.callCount(), 0);
        assert.equal(quiz.knowledgeSelfGrade([...ids, ids[0], 'outside'], 'remember').graded, 100);
        assert.equal(timer.mock.callCount(), 1);
      } finally {
        timer.mock.restore();
      }
      assert.equal(storage.writes.get(streakKey), 1);
      assert.equal(storage.writes.get(syncKey), 1);
      assert.equal(storage.writes.has('exam_hub_v3_preview_7'), false);
      assert.equal(storage.getItem('exam_hub_v2_sync_store'), null);
      assert.equal(sync.pendingChangeCount, 101);
      assert.equal(sync.isMistake('other-bank', ids[0]), true);
      const timestamps = ids.map(id => sync.getQuestionState(bank.id, id).updatedAt);
      assert.ok(timestamps.every((v, i) => i === 0 || v > timestamps[i - 1]));
      const reloaded = createSyncStore({ storage, autoAttachListeners: false });
      assert.deepEqual(reloaded.getPendingChanges(), sync.getPendingChanges());
      reloaded.destroy();
      const restored = createQuizStore({ sync, storage });
      assert.ok(ids.every(id => restored.getCorrectStreak(bank.id, id) === 1));
      assert.equal(sync.getExamStats(bank.id).mastered, 100);
      for (const first of [true, false]) {
        storage.writes.clear();
        quiz.knowledgeSelfGrade(ids, 'forgot');
        assert.equal(sync.getExamStats(bank.id).mistakes, 100);
        assert.equal(storage.getItem(streakKey), '{}');
        assert.equal(quiz.knowledgeSelfGrade(ids, 'remember').notifyAutoClearedMistake, first);
        assert.equal(sync.getExamStats(bank.id).mistakes, 0);
        assert.equal(storage.writes.get(noticeKey) ?? 0, first ? 1 : 0);
        assert.equal(storage.writes.get(streakKey), 2);
        assert.equal(storage.writes.get(syncKey), 2);
      }
      sync.destroy();
      console.log('✓ Test 40 passed: 100-question knowledge grade / one commit and sync timer, unique timestamps and one notice');
    }

    // Test 42: 未做书、标签和继续上次都以本地可见记录为准，无需等云同步。
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage });
      const bankId = mockBank.id;
      const remaining = () => mockBank.questions.length - sync.getExamStats(bankId).answered;
      const eligibleIds = () => quiz.eligibleQuestions.map(q => q.id);
      sync.updateQuestionState(bankId, 'demo-1', { result: 'correct' });
      sync.updateQuestionState(bankId, 'demo-2', { result: 'other', isMistake: true });
      quiz.loadBank(mockBank, { mode: 'undone', ordered: true, filterPreset: {} });
      assert.deepEqual({
        recorded: sync.hasQuestionRecord(bankId, 'demo-1'),
        untouched: sync.hasQuestionRecord(bankId, 'demo-3'),
        eligible: eligibleIds(),
      }, { recorded: true, untouched: false, eligible: ['demo-3', 'demo-4', 'demo-5'] });
      assert.equal(quiz.typeCounts.single, 0);
      assert.equal(quiz.typeCounts.judge, 1);
      assert.equal(quiz.examTagCounts.get('判断'), 1);
      assert.deepEqual(quiz.availableTopics, ['同步与错题', '记忆强化', '展示与背题']);
      const before = remaining();
      assert.equal(quiz.selectOption('T')?.ok, true);
      assert.equal(sync.pendingChangeCount, 3);
      assert.equal(sync.hasQuestionRecord(bankId, 'demo-3'), true);
      assert.equal(remaining(), before - 1);
      assert.deepEqual(eligibleIds(), ['demo-4', 'demo-5']);
      assert.equal(quiz.typeCounts.judge, 0);
      assert.equal(quiz.examTagCounts.has('判断'), false);
      assert.deepEqual(quiz.availableTopics, ['记忆强化', '展示与背题']);

      // 旧会话和最后停留的位置都可能包含已答题，重进不得插回本组。
      storage.setItem('exam_hub_v2_quiz_session:owner:0', JSON.stringify({
        v: 1, bankId, mode: 'undone', currentSetIds: ['demo-3', 'demo-4'], currentIndex: 0,
      }));
      const restored = createSyncStore({ storage, autoAttachListeners: false });
      await restored.ready;
      const { lastMode, lastQid } = restored.settings;
      assert.equal(lastMode, 'undone');
      assert.equal(lastQid, 'demo-3');
      const { validateSettings } = await server.ssrLoadModule('/src/shared/sync-validation.ts');
      assert.equal(validateSettings({ lastMode }).ok, true);
      const resumed = createQuizStore({ sync: restored, storage });
      resumed.loadBank(mockBank, { mode: lastMode, startQid: lastQid, ordered: true });
      assert.deepEqual(resumed.currentSetIds, ['demo-4', 'demo-5']);
      assert.equal(restored.settings.lastQid, 'demo-4');
      resumed.loadBank(mockBank, { mode: 'undone', startQid: 'demo-5', ordered: true });
      assert.equal(resumed.currentQuestion.id, 'demo-5', '仍未做的定位题应继续可用');
      restored.pendingRemoteResume = {
        lastExamId: bankId, lastMode: 'undone', lastQid, updatedAt: restored.settings.updatedAt + 1,
      };
      resumed.applyRemoteResumeAndJump();
      assert.deepEqual(resumed.currentSetIds, ['demo-4', 'demo-5']);
      restored.destroy();

      assert.deepEqual(quiz.nextSet().drawn.map(q => q.id).sort(), ['demo-4', 'demo-5']);
      quiz.setMode('wrong', { ordered: true });
      assert.deepEqual(eligibleIds(), ['demo-2'], '正确作答不改变错题池');
      quiz.setMode('undone');
      assert.deepEqual([...quiz.currentSetIds].sort(), ['demo-4', 'demo-5']);
      quiz.goToQuestion('demo-5');
      quiz.selfGradeShort(false);
      quiz.loadBank(mockBank, { mode: 'undone', filterPreset: {} });
      assert.deepEqual(quiz.currentSetIds, ['demo-4']);
      quiz.submitBlankAnswer(['错题集', '下一题']);
      quiz.loadBank(mockBank, { mode: 'undone', startQid: 'demo-4' });
      assert.deepEqual(quiz.currentSetIds, []);
      assert.equal(sync.settings.lastQid, null);
      assert.equal(remaining(), 0);
      quiz.setMode('wrong', { ordered: true });
      assert.deepEqual(eligibleIds(), ['demo-2', 'demo-5']);
      sync.destroy();
      console.log('✓ Test 42 passed: local undone pool, counts, re-entry, resume and mistakes');
    }

    // Test 43: 跨库定位的题按归属写入，两个库的同名题号互不影响。
    {
      const sync = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false });
      const quiz = createQuizStore({ sync });
      const extra = { ...mockBank, id: 'extra', questions: [
        mockBank.questions[0], { ...mockBank.questions[2], id: 'extra-judge' },
      ] };
      quiz.loadBank(mockBank, { mode: 'practice', ordered: true, extraBanks: [extra] });
      assert.equal(quiz.selectOption('B')?.ok, true);
      assert.equal(quiz.goToQuestion('extra-judge'), true);
      assert.equal(quiz.getOwnerBankId('extra-judge'), extra.id);
      assert.equal(quiz.selectOption('T')?.ok, true);
      assert.equal(sync.hasQuestionRecord(extra.id, 'extra-judge'), true);
      assert.equal(sync.hasQuestionRecord(mockBank.id, 'extra-judge'), false);
      quiz.loadBank(extra, { mode: 'undone', ordered: true, extraBanks: [mockBank] });
      assert.deepEqual(quiz.currentSetIds, ['demo-1']);
      assert.equal(quiz.selectOption('B')?.ok, true);
      assert.equal(quiz.eligibleQuestions.length, 0);
      assert.equal(sync.getExamStats(mockBank.id).answered, 1);
      sync.destroy();
      console.log('✓ Test 43 passed: owner bank grading and undone filtering');
    }

    {
      const requests = [];
      let offline = false;
      const sync = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false,
        fetch: async (url, init) => {
          const body = JSON.parse(init.body);
          if (url.endsWith('/login')) return jsonResponse({ user: { id: Number(body.username), role: 'user', username: body.username } });
          requests.push(body);
          if (offline) return jsonResponse({ error: 'offline' }, 503);
          return jsonResponse(syncPage(body, body.changes, body.settings && { ...syncMod.createDefaultSettings(), ...body.settings }));
        },
      });
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
      const tick = async ms => {
        mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
      };
      try {
        await sync.login('1', 'test');
        offline = true;
        assert.equal(await sync.syncNow(), false);
        await tick(60_000);
        assert.equal(requests.length, 2, '纯拉取失败没有待传记录，不应定时轮询');
        offline = false;
        assert.equal(await sync.syncNow(), true);
        offline = true;
        sync.updateSettings({ theme: 'dark' });
        assert.equal(await sync.syncNow(), false);
        await tick(29_999);
        assert.equal(requests.length, 4);
        await tick(1);
        assert.equal(requests.length, 5, '仅设置待传也要重试');
        await tick(59_000);
        sync.updateQuestionState('demo', 'late', { result: 'correct' });
        await tick(999);
        assert.equal(requests.length, 5);
        await tick(1);
        assert.equal(requests.length, 6, '退避期末的新编辑不能延后重试');
        assert.equal(requests.at(-1).changes[0].qid, 'late');
        for (const delay of [120_000, 240_000, 300_000, 300_000]) {
          const before = requests.length;
          await tick(delay - 1);
          assert.equal(requests.length, before);
          await tick(1);
          assert.equal(requests.length, before + 1);
        }
        offline = false;
        await tick(300_000);
        assert.equal(sync.hasPendingSync, false);
        const synced = requests.length;
        await tick(600_000);
        assert.equal(requests.length, synced);
        offline = true;
        sync.updateQuestionState('demo', 'switch', { isMistake: true });
        assert.equal(await sync.syncNow(), false);
        await tick(30_000);
        assert.equal(requests.length, synced + 2, '成功后重新从 30 秒退避');
        await sync.login('2', 'test');
        await tick(300_000);
        assert.equal(requests.length, synced + 3);
        assert.equal(requests.at(-1).userId, 2);
        assert.deepEqual(requests.at(-1).changes, []);
      } finally {
        sync.destroy();
        mock.timers.reset();
      }
      console.log('✓ Test 44 passed: pending-only automatic retries, backoff cap, coalescing, recovery and account switch');
    }

    {
      const storage = new MemoryStorage();
      const win = new MockEventTarget();
      const doc = new MockEventTarget();
      const requests = [];
      let offline = false;
      const open = () => createSyncStore({ storage, documentTarget: doc, windowTarget: win,
        fetch: async (url, init) => {
          if (url.endsWith('/me')) return jsonResponse({ user: { id: 14, username: 'reopen', role: 'user' } });
          const body = JSON.parse(init.body);
          requests.push({ body, keepalive: init.keepalive });
          if (offline) return jsonResponse({ error: 'offline' }, 503);
          return jsonResponse(syncPage(body, body.changes, body.settings && { ...syncMod.createDefaultSettings(), ...body.settings }));
        },
      });
      const first = open();
      await first.checkSession();
      await sleep(0);
      win.dispatch('pagehide');
      assert.equal(requests.length, 1);
      first.updateQuestionState('demo', 'saved', { isMistake: true });
      first.recordResumeAnchor('demo', 'undone', 'saved');
      offline = true;
      win.dispatch('pagehide');
      assert.equal(requests.at(-1).keepalive, true);
      await sleep(0);
      assert.equal(first.hasPendingSync, true);
      first.destroy();
      const reopened = open();
      assert.equal(reopened.pendingChangeCount, 1);
      offline = false;
      await reopened.checkSession();
      await sleep(0);
      assert.equal(requests.length, 3);
      assert.deepEqual(requests.at(-1).body, requests[1].body);
      assert.equal(requests.at(-1).body.settings.lastMode, 'undone');
      assert.equal(reopened.hasPendingSync, false);
      reopened.updateQuestionState('demo', 'extra', { result: 'correct' });
      doc.visibilityState = 'hidden';
      doc.dispatch('visibilitychange');
      win.dispatch('pagehide');
      await sleep(0);
      assert.equal(requests.length, 4, 'hidden + pagehide 只提交一次');
      reopened.destroy();
      const verified = open();
      assert.equal(verified.hasPendingSync, false);
      verified.destroy();
      console.log('✓ Test 45 passed: pagehide keepalive, 503, reopen and session-init upload');
    }

    {
      const storage = new MemoryStorage();
      const win = new MockEventTarget();
      const requests = [];
      let remote = null;
      let fail = false;
      const sync = createSyncStore({ storage, windowTarget: win, fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/login')) {
          remote = null;
          return jsonResponse({ user: { id: Number(body.username), username: body.username, role: 'user' } });
        }
        requests.push(body);
        if (fail) return jsonResponse({ error: 'offline' }, 503);
        if (body.settings) remote = { ...syncMod.createDefaultSettings(), ...remote, ...body.settings };
        return jsonResponse(syncPage(body, body.changes, remote));
      } });
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
      const calls = mock.method(sync, 'syncNow');
      let settledCalls = 0;
      const tick = async ms => {
        mock.timers.tick(ms);
        // 等待这一轮定时器实际启动的同步，包含异步落盘和下一次计时器的挂载。
        while (settledCalls < calls.mock.calls.length) await calls.mock.calls[settledCalls++].result;
      };
      const anchor = qid => sync.recordResumeAnchor('demo', 'practice', qid);
      try {
        await sync.login('20', 'test');
        anchor('q1');
        await tick(8000);
        assert.equal(remote.lastQid, 'q1');
        anchor('q2');
        await tick(10000);
        assert.equal(requests.length, 2, '锚点单独待传时不空拉取');
        remote = { ...remote, theme: 'dark', updatedAt: Date.now() };
        sync.updateQuestionState('demo', 'q2', { result: 'correct' });
        await tick(7000);
        anchor('q3');
        await tick(1000);
        assert.equal(requests.length, 3, '切题不能推迟原有题态防抖');
        assert.equal(requests.at(-1).changes.length, 1);
        assert.equal(requests.at(-1).settings, undefined);
        assert.equal(requests.at(-1).settingsBase, undefined);
        assert.equal(sync.settings.theme, 'dark');
        assert.equal(sync.settings.lastQid, 'q3');
        assert.ok(sync.hasPendingSync);
        const reopened = createSyncStore({ storage, autoAttachListeners: false });
        assert.equal(reopened.settings.lastQid, 'q3');
        assert.ok(reopened.hasPendingSync);
        reopened.destroy();
        await tick(41_999);
        anchor('q4');
        assert.equal(requests.length, 3);
        await tick(1);
        assert.equal(requests.at(-1).settings.lastQid, 'q4');
        assert.equal(requests.at(-1).settingsBase, 118_000);
        assert.equal(sync.hasPendingSync, false);
        anchor('q5');
        sync.updateSettings({ theme: 'eink' });
        await tick(8000);
        assert.equal(remote.theme, 'eink');
        assert.equal(remote.lastQid, 'q5');
        anchor('q6');
        await sync.syncNow('manual');
        assert.equal(remote.lastQid, 'q6');
        anchor('q7');
        fail = true;
        win.dispatch('pagehide');
        await tick(0);
        assert.equal(requests.at(-1).settings.lastQid, 'q7');
        assert.ok(sync.hasPendingSync);
        fail = false;
        anchor('q8');
        await tick(30_000);
        assert.equal(remote.lastQid, 'q8', '重试不受一分钟窗口推迟');
        await sync.login('21', 'test');
        anchor('another');
        await tick(8000);
        assert.equal(remote.lastQid, 'another', '账号之间不共享节流窗口');
      } finally {
        calls.mock.restore();
        sync.destroy();
        mock.timers.reset();
      }
      console.log('✓ Test 46 passed: throttled anchors, independent questions, rebase, explicit flush, retry and switch');
    }

    // Test 50: 以实际单选草稿构造 486 题全答节点，按 Worker 的 UTF-8 字节上限核对。
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage });
      const bank = { ...mockBank, questions: Array.from({ length: 486 }, (_, i) => ({
        ...mockBank.questions[0], id: 'demo-large-question-' + i,
      })) };
      quiz.loadBank(bank, { batchSize: 0 });
      quiz.selectOption('B');
      const saved = quiz.captureCheckpoint('全量练习', '演示科目');
      const first = saved.currentSetIds[0];
      for (const id of saved.currentSetIds) {
        saved.drafts[id] = saved.drafts[first];
        saved.states[id] = saved.states[first];
        saved.streaks[id] = 1;
      }
      quiz.restoreCheckpoint(bank, JSON.parse(JSON.stringify(saved)));
      const json = JSON.stringify(quiz.captureCheckpoint('全量练习', '演示科目'));
      const bytes = Buffer.byteLength(json);
      assert.ok(bytes <= CHECKPOINT_BYTES);
      const parsed = JSON.parse(json);
      assert.ok(isQuizCheckpoint(parsed));
      assert.equal(checkpointSummary(1, parsed).correct, 486);
      assert.equal(sync.pendingChangeCount, 1);
      sync.destroy();
      console.log('✓ Test 50 passed: 486 题全答节点 ' + bytes + ' bytes');
    }

    {
      const { deviceToken } = await server.ssrLoadModule('/src/client/lib/platform-adapter.ts');
      const originalFetch = globalThis.fetch;
      const user = { id: 42, username: 'app', displayName: '同学', role: 'user' };
      const calls = [];
      globalThis.window = { __TAURI__: {}, innerWidth: 390 };
      try {
        for (const [endpoint, signIn] of [
          ['register', store => store.register(user.username, crypto.randomUUID())],
          ['reset-password', store => store.resetPassword(user.username, crypto.randomUUID(), crypto.randomUUID())],
          ['device-login', store => store.login(user.username, crypto.randomUUID())],
        ]) {
          const token = crypto.randomUUID();
          globalThis.fetch = async (url, init) => {
            const path = new URL(url).pathname;
            const body = JSON.parse(init.body);
            calls.push({ path, body, auth: new Headers(init.headers).get('Authorization'), init });
            if (path === '/api/sync') return jsonResponse(syncPage(body));
            if (path === '/api/telemetry/beacon') return jsonResponse({ ok: true });
            return jsonResponse({ user, token }, endpoint === 'register' ? 201 : 200);
          };
          const store = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false });
          try {
            assert.equal((await signIn(store)).ok, true);
            assert.deepEqual(calls.map(c => c.path), ['/api/auth/' + endpoint, '/api/telemetry/beacon', '/api/sync']);
            assert.equal(calls[0].body[endpoint === 'device-login' ? 'label' : 'deviceLabel'], 'ExamHub App · phone');
            assert.equal(calls[1].body.type, 'auth');
            assert.equal(calls[1].init.keepalive, true);
            assert.ok(calls.every(c => c.init.credentials === 'omit'));
            assert.ok(calls.slice(1).every(c => c.auth === 'Bearer ' + token));
          } finally {
            store.destroy();
            await deviceToken.clear();
            calls.length = 0;
          }
        }
      } finally {
        globalThis.fetch = originalFetch;
        delete globalThis.window;
      }
      console.log('✓ Test 51 passed: App 注册、改密和登录只签发一次，关联访客与首次同步使用新令牌');
    }

    {
      const storage = new MemoryStorage();
      const practiceKey = 'exam_hub_v2_quiz_session';
      const paperKey = 'exam_hub_v2_mock_papers';
      const streakKey = 'exam_hub_v2_correct_streaks';
      const open = () => {
        const sync = createSyncStore({ storage, autoAttachListeners: false, fetch: async (url, init) => {
          if (url.endsWith('/logout')) return jsonResponse({ ok: true });
          const body = JSON.parse(init.body);
          if (url.endsWith('/login')) {
            return jsonResponse({ user: { id: Number(body.username), username: body.username, role: 'user' } });
          }
          return jsonResponse(syncPage(body, body.changes));
        } });
        const papers = createMockPaperStore({ storage });
        const quiz = createQuizStore({ sync, mockPapers: papers, storage, rng: () => 0 });
        return { sync, papers, quiz };
      };
      const a = open();
      try {
        assert.equal((await a.sync.login('61', 'test')).ok, true);
        a.quiz.loadBank(mockBank, { batchSize: 0, ordered: true });
        a.quiz.selectOption('B');
        assert.ok(a.quiz.hasAnswered);
        // Use valid payloads so the test distinguishes ownership checks from schema checks.
        storage.setItem(practiceKey, storage.getItem(practiceKey + ':owner:61'));
        storage.setItem(streakKey, storage.getItem(streakKey + ':owner:61'));
        a.quiz.loadBank(BLUEPRINT_FIXTURE_BANK, { mode: 'practice' });
        const paper = a.quiz.createSavedMockPaper('sqt');
        assert.ok(paper?.persisted);
        storage.setItem(paperKey, storage.getItem(paperKey + ':owner:61'));
        assert.equal(a.quiz.goToQuestion('bp-sh1'), true);
        a.quiz.setShortDraft('仅 A 可见的未提交主观题输入');

        await a.sync.logout();
        assert.equal(a.sync.localOwnerId, 0);
        assert.equal(a.quiz.bank, null);
        assert.equal(a.quiz.activeMockPaperId, null);
        assert.equal(a.papers.getById(paper.id), null);
        a.quiz.loadBank(mockBank, { batchSize: 0, ordered: true });
        assert.deepEqual(a.quiz.selectedOptions, []);
        assert.equal(a.quiz.getCorrectStreak(mockBank.id, a.quiz.currentQuestion.id), 0);
        assert.equal((await a.sync.login('62', 'test')).ok, true);
        assert.equal(a.sync.localOwnerId, 62);
        assert.equal(a.papers.getById(paper.id), null);
        a.quiz.loadBank(mockBank, { batchSize: 0, ordered: true });
        assert.deepEqual(a.quiz.selectedOptions, []);
        assert.equal(a.quiz.getCorrectStreak(mockBank.id, a.quiz.currentQuestion.id), 0);
        for (const key of [practiceKey, streakKey, paperKey]) assert.ok(storage.getItem(key), key);

        assert.equal((await a.sync.login('61', 'test')).ok, true);
        assert.equal(a.sync.localOwnerId, 61);
        const restored = a.papers.getById(paper.id);
        assert.equal(restored.submitted, false);
        assert.equal(restored.drafts['bp-sh1'].shortDraft, '仅 A 可见的未提交主观题输入');
        a.sync.destroy();
        const b = open();
        try {
          await b.sync.ready;
          assert.equal(b.sync.localOwnerId, 61);
          assert.deepEqual(b.papers.getById(paper.id), restored);
          await b.sync.logout();
        } finally { b.sync.destroy(); }
        const guest = open();
        try {
          await guest.sync.ready;
          assert.equal(guest.sync.localOwnerId, 0);
          assert.equal(guest.papers.getById(paper.id), null);
        } finally { guest.sync.destroy(); }
      } finally { a.sync.destroy(); }
      console.log('✓ Test 52 passed: 退出、换号、重启分仓，旧键不认领，待写模拟卷主观题只保存在 A 仓');
    }

    {
      const auth = id => ({ user: { id, username: String(id), role: 'user' } });
      const lateSync = Promise.withResolvers();
      const sentSync = Promise.withResolvers();
      const lateMe = Promise.withResolvers();
      const sentMe = Promise.withResolvers();
      const store = createSyncStore({ storage: new MemoryStorage(), autoAttachListeners: false,
        fetch: async (url, init) => {
          if (url.endsWith('/me')) { sentMe.resolve(); return lateMe.promise; }
          const body = JSON.parse(init.body);
          if (url.endsWith('/login')) return jsonResponse(auth(Number(body.username)));
          if (body.changes.some(q => q.qid === 'a-only')) { sentSync.resolve(); return lateSync.promise; }
          return jsonResponse(syncPage(body, body.changes));
        },
      });
      try {
        await store.login('61', 'test');
        store.updateQuestionState('demo', 'a-only', { isMistake: true });
        const oldSync = store.syncNow();
        await sentSync.promise;
        const next = await store.login('62', 'test');
        assert.equal(next.ok, true);
        lateSync.resolve(jsonResponse({ error: 'expired' }, 401));
        assert.equal(await oldSync, false);
        assert.equal(store.user.id, 62);
        assert.equal(store.localOwnerId, 62);
        assert.deepEqual(store.getPendingChanges(), []);
        assert.equal(Object.values(store.questionStates).some(q => q.qid === 'a-only'), false);
        const check = store.checkSession();
        await sentMe.promise;
        store.destroy();
        lateMe.resolve(jsonResponse(auth(63)));
        await check;
        assert.equal(store.localOwnerId, 62);
      } finally { store.destroy(); }
      console.log('✓ Test 53 passed: 旧账号 401 和销毁后的会话回包不能覆盖当前仓');
    }

    const { buildDailyReview, dailyReviewKey, dailyReviewPreferenceKey, makeReviewEvent, nextReviewDay,
      parseReviewLedger, reviewBankAllowed, reviewDay, reviewEventKey } = await server.ssrLoadModule('/src/client/lib/daily-review.ts');

    // Test 54: 本地日历、题库复合键、蓝图匹配及复测优先级。
    {
      assert.equal(reviewDay(new Date(2028, 1, 29, 23, 59).valueOf()), '2028-02-29');
      assert.equal(nextReviewDay('2028-02-28'), '2028-02-29');
      assert.equal(nextReviewDay('2028-02-29'), '2028-03-01');
      assert.equal(nextReviewDay('2027-12-31'), '2028-01-01');
      const day = '2028-03-01';
      const first = { ...mockBank, questions: mockBank.questions.map((q, i) => i === 0
        ? { ...q, tags: [q.examTag, '共同知识点', '共同知识点'] } : q) };
      const second = { ...first, id: 'second', questions: first.questions.map(q => ({ ...q, type: 'judge', examTag: '单选' })) };
      const third = { ...first, id: 'third' };
      const events = [makeReviewEvent(second.id, 'demo-1', '2028-02-28', 'due', 'other', 'objective'),
        makeReviewEvent(first.id, 'demo-1', '2028-02-29', 'mistake', 'correct', 'objective'),
        makeReviewEvent(third.id, 'demo-1', day, 'mistake', 'correct', 'objective')];
      const ledger = parseReviewLedger(JSON.stringify([...events, { ...events[0], day: '2027-02-29' }, { ...events[0], dueDay: '2028-03-30' }]));
      assert.equal(ledger.size, 3);
      const plan = buildDailyReview([first, second, third], (_id, qid) => ({ isMistake: true, isMastered: qid === 'demo-5' }),
        ledger, day, BLUEPRINT_FIXTURE_BANK.examBlueprint);
      assert.deepEqual([...plan.groups.keys()], ['second', first.id, 'third']);
      assert.deepEqual(plan.groups.get(first.id)[0], { qid: 'demo-1', kind: 'due' });
      assert.deepEqual(plan.groups.get(second.id)[0], { qid: 'demo-1', kind: 'due' });
      assert.equal(plan.groups.get(third.id).some(item => item.qid === 'demo-1'), false);
      assert.equal([...plan.groups.values()].flat().length, 10);
      assert.equal(plan.dueCount, 2);
      assert.equal(plan.completedToday, 1);
      assert.equal(plan.weakTopics.find(([tag]) => tag === '共同知识点')[1], 3);
      assert.equal(plan.sections.find(row => row.section.id === 'sec-single').mistakes, 2, '同标签不同题型不得算入蓝图');
      assert.equal(reviewBankAllowed({ id: 'llm-mock-01' }, 'llm-mock-01'), false);
      assert.equal(reviewBankAllowed({ id: 'private', requiresActivation: true }, 'llm-mock-01'), false);
      assert.equal(reviewBankAllowed({ id: 'low', lowWeight: true }, 'llm-mock-01'), false);
      console.log('✓ Test 54 passed: 日历、跨库同号、十题建议、重复标签和模拟卷蓝图');
    }

    // Test 55: 真实提交、空输入与提前看答案、次日复测、自评、原练习恢复。
    {
      const storage = new MemoryStorage();
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      let now = new Date(2028, 1, 29, 23, 59).valueOf();
      const quiz = createQuizStore({ sync, storage, now: () => now });
      const items = mockBank.questions.map(q => ({ qid: q.id, kind: 'mistake' }));
      const read = qid => quiz.dailyReviewRecords.get(reviewEventKey(mockBank.id, qid));
      try {
        sync.updateFilter({ masteryThreshold: 1, instantGrade: true, topics: ['筛选与复习'] });
        quiz.loadBank(mockBank, { mode: 'practice', ordered: true });
        assert.equal(quiz.submitMultiAnswer(['A']).ok, false);
        const practiceKey = 'exam_hub_v2_quiz_session:owner:0';
        const oldDraft = storage.getItem(practiceKey);
        assert.ok(oldDraft);
        const persisted = JSON.parse(oldDraft);
        assert.equal(persisted.mode, 'practice');
        assert.deepEqual(persisted.currentSetIds, ['demo-2']);
        assert.deepEqual(persisted.drafts['demo-2'].selectedOptions, ['A']);
        for (const { qid } of items) sync.updateQuestionState(mockBank.id, qid, { result: 'other', isMistake: true, isMastered: false });
        assert.equal(quiz.loadDailyReview(mockBank, items), false);
        assert.equal(quiz.setDailyReviewEnabled(true), true);
        assert.equal(quiz.loadDailyReview(mockBank, items), true);
        assert.deepEqual(quiz.currentSetIds, items.map(item => item.qid));
        assert.equal(quiz.selectOption('B')?.ok, true);
        assert.equal(read('demo-1').dueDay, '2028-03-01');
        assert.equal(sync.getQuestionState(mockBank.id, 'demo-1').isMastered, true);
        assert.equal(quiz.nextQuestion(), true);
        quiz.submitMultiAnswer([]);
        assert.equal(quiz.hasAnswered, false);
        assert.equal(read('demo-2'), undefined);
        quiz.showAnswer();
        assert.equal(quiz.gradeCurrentResult(true), null);
        quiz.submitMultiAnswer(['A', 'B', 'C']);
        assert.equal(read('demo-2'), undefined);
        assert.equal(sync.getQuestionState(mockBank.id, 'demo-2').isMastered, false);
        assert.equal(sync.getQuestionState(mockBank.id, 'demo-2').isMistake, true);
        assert.equal(quiz.goToQuestion('demo-4'), true);
        assert.equal(quiz.submitBlankAnswer([' ', '']).locked, false);
        assert.equal(quiz.hasAnswered, false);
        assert.equal(read('demo-4'), undefined);
        assert.equal(quiz.submitBlankAnswer(['错', '']).locked, true);
        assert.equal(quiz.submitBlankAnswer(['错题集', '下一题']).ok, true);
        assert.equal(read('demo-4').result, 'other');
        assert.equal(quiz.nextQuestion(), true);
        assert.equal(quiz.selfGradeShort(true).ok, false);
        quiz.showAnswer();
        quiz.selfGradeShort(false);
        quiz.selfGradeShort(true);
        assert.equal(read('demo-5').grading, 'self');
        assert.equal(read('demo-5').result, 'other');
        assert.equal(quiz.dailyReviewAnswered, 3);
        assert.equal(storage.getItem(practiceKey), oldDraft);
        assert.equal(sync.settings.lastQid, 'demo-2');
        assert.equal(quiz.setDailyReviewEnabled(false), true);
        assert.equal(quiz.goToQuestion('demo-3'), true);
        quiz.selectOption('T');
        assert.equal(quiz.dailyReviewAnswered, 4, '关闭入口后现有复习组仍可做完');
        quiz.leaveDailyReview();
        assert.equal(quiz.bank, null);
        assert.equal(quiz.dailyReviewActive, false);
        now = new Date(2028, 2, 1, 0, 1).valueOf();
        assert.equal(quiz.loadDailyReview(mockBank, items), false);
        quiz.setDailyReviewEnabled(true);
        assert.equal(quiz.loadDailyReview(mockBank, items), true);
        assert.equal(quiz.dailyReviewKind('demo-1'), 'due', '自动掌握后仍按期复测');
        quiz.selectOption('B');
        assert.equal(read('demo-1').dueDay, null);
        assert.equal(quiz.goToQuestion('demo-5'), true);
        quiz.showAnswer();
        quiz.selfGradeShort(false);
        assert.equal(read('demo-5').dueDay, '2028-03-02');
        quiz.leaveDailyReview();
        quiz.loadBank(mockBank, { mode: 'practice', startQid: sync.settings.lastQid });
        assert.deepEqual(sync.settings.filter.topics, ['筛选与复习']);
        assert.deepEqual(quiz.selectedOptions, ['A']);
        assert.deepEqual(quiz.currentSetIds, ['demo-2']);
      } finally { sync.destroy(); }
      console.log('✓ Test 55 passed: 提交、看答案、填空订正、主观自评、跨午夜复测和正常草稿恢复');
    }

    // Test 56: 同一账号的多个标签页读取最新日账本，账号及访客互不串仓。
    {
      const storage = new MemoryStorage();
      const open = () => {
        const sync = createSyncStore({ storage, autoAttachListeners: false, fetch: async (url, init) => {
          if (url.endsWith('/logout')) return jsonResponse({ ok: true });
          const body = JSON.parse(init.body);
          if (url.endsWith('/login')) return jsonResponse({ user: { id: Number(body.username), username: body.username, role: 'user' } });
          return jsonResponse(syncPage(body, body.changes));
        } });
        return { sync, quiz: createQuizStore({ sync, storage }) };
      };
      const a = open();
      let b;
      try {
        assert.equal((await a.sync.login('61', 'test')).ok, true);
        a.quiz.setDailyReviewEnabled(true);
        b = open();
        assert.equal((await b.sync.login('61', 'test')).ok, true);
        assert.equal(b.quiz.dailyReviewEnabled, true);
        const items = [{ qid: 'demo-1', kind: 'mistake' }];
        for (const { quiz, sync } of [a, b]) {
          sync.updateFilter({ instantGrade: true });
          sync.updateQuestionState(mockBank.id, 'demo-1', { result: 'other', isMistake: true, isMastered: false });
          assert.equal(quiz.loadDailyReview(mockBank, items), true);
        }
        a.quiz.selectOption('B');
        b.quiz.selectOption('A');
        assert.equal(b.quiz.dailyReviewAnswered, 0);
        const first = storage.getItem(dailyReviewKey(61));
        assert.equal(parseReviewLedger(first).get(reviewEventKey(mockBank.id, 'demo-1')).result, 'correct');
        await a.sync.logout();
        assert.equal(a.quiz.dailyReviewEnabled, false);
        assert.equal(a.quiz.dailyReviewActive, false);
        assert.equal(a.quiz.dailyReviewRecords.size, 0);
        assert.equal(storage.getItem(dailyReviewKey(0)), null);
        assert.equal((await a.sync.login('62', 'test')).ok, true);
        assert.equal(a.quiz.dailyReviewEnabled, false);
        a.quiz.refreshDailyReview();
        assert.equal(a.quiz.dailyReviewRecords.size, 0);
        assert.equal(storage.getItem(dailyReviewPreferenceKey(62)), null);
        await a.sync.logout();
        assert.equal((await a.sync.login('61', 'test')).ok, true);
        assert.equal(a.quiz.dailyReviewEnabled, true);
        a.quiz.refreshDailyReview();
        assert.equal(a.quiz.dailyReviewRecords.size, 1);
        assert.equal(storage.getItem(dailyReviewKey(61)), first);
      } finally { a.sync.destroy(); b?.sync.destroy(); }
      console.log('✓ Test 56 passed: 双标签页不覆盖当日复测，访客、换号和回登分仓');
    }

    // Test 57: 本地存储损坏或拒写时报告状态，保留本次记录，恢复可写后重试。
    {
      const backing = new MemoryStorage();
      const key = dailyReviewKey(0);
      let refuse = true;
      const storage = {
        getItem: k => backing.getItem(k), removeItem: k => backing.removeItem(k),
        setItem(k, v) { if (refuse && k === key) throw new Error('fixture quota'); backing.setItem(k, v); },
      };
      const sync = createSyncStore({ storage, autoAttachListeners: false });
      const quiz = createQuizStore({ sync, storage });
      try {
        backing.setItem(key, '{bad json');
        quiz.setDailyReviewEnabled(true);
        quiz.refreshDailyReview();
        assert.equal(quiz.dailyReviewStorageError, true);
        const items = ['demo-1', 'demo-3'].map(qid => ({ qid, kind: 'mistake' }));
        sync.updateFilter({ instantGrade: true });
        for (const { qid } of items) sync.updateQuestionState(mockBank.id, qid, { result: 'other', isMistake: true });
        assert.equal(quiz.loadDailyReview(mockBank, items), true);
        quiz.selectOption('B');
        assert.equal(quiz.dailyReviewStorageError, true);
        assert.equal(quiz.dailyReviewRecords.size, 1);
        refuse = false;
        quiz.nextQuestion();
        quiz.selectOption('T');
        assert.equal(quiz.dailyReviewStorageError, false);
        assert.equal(parseReviewLedger(storage.getItem(key)).size, 2);
      } finally { sync.destroy(); }
      console.log('✓ Test 57 passed: 复测账本损坏、拒写、会话内保留及恢复');
    }

    console.log('\nAll 57 store verification suites passed (Svelte 5 client signal mode)!');
  } finally {
    await server.close();
  }
}

runTests().catch((err) => {
  console.error('Store verification failed:', err);
  process.exitCode = 1;
});
