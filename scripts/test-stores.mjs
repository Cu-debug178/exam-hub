import assert from 'node:assert/strict';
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTests() {
  const mockBank = FIXTURE_BANK;

  // Compile `.svelte.ts` modules in Svelte 5 CLIENT signal mode so `$state` proxies and
  // `$derived` signal graphs run identically to the browser bundle.
  const server = await createServer({
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true },
    appType: 'custom',
    plugins: [svelte({ compilerOptions: { generate: 'client' } })],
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
          return jsonResponse({
            serverTime: clock + 50,
            settings: remoteSettingsReply,
            changes: remoteChangesReply,
          });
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
          return jsonResponse({
            serverTime: Date.now(),
            settings: null,
            changes: body.changes ?? [],
          });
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
      assert.equal(sync.pendingChangeCount, 1, '401 fallback must preserve unsynced local changes');

      // Wrong mode filters strictly to mistakes
      const quiz = createQuizStore({ sync });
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
      assert.equal(sync.isMistake('blueprint-sample', secondQ.id), true);

      // Self-grade subjective & application questions -> aggregates live into 100-pt total
      quiz.setMockSelfScore('bp-sh1', 25);
      quiz.setMockSelfScore('bp-app-1', 10);
      quiz.setMockSelfScore('bp-app-2', 8.5);
      quiz.setMockSelfScore('bp-app-3', 10);
      assert.equal(quiz.mockScoreSummary.subjectiveScore, 53.5);
      assert.equal(quiz.mockScoreSummary.totalScore, 68.5);
      assert.equal(quiz.mockScoreSummary.gradedSubjectiveCount, 4);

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
          'exam_hub_v2_quiz_session',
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

      // 同步分片：pending > 2000 分两轮推完且时间戳跨片严格递增；新编辑越过增量游标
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
            return jsonResponse({
              serverTime: Date.now(),
              settings: null,
              changes: remoteChanges ?? body.changes ?? [],
            });
          }
          return jsonResponse({ ok: true });
        };
        const sync = createSyncStore({
          storage: null,
          documentTarget: null,
          windowTarget: null,
          autoAttachListeners: false,
          fetch: mockFetch,
        });
        await sync.login('bulk', 'pw');
        bodies.length = 0;
        for (let i = 0; i < 2005; i++) {
          sync.updateQuestionState('bulk-bank', `q${i}`, { result: 'other', isMistake: true });
        }
        assert.equal(sync.pendingChangeCount, 2005);
        await sync.syncNow('manual');
        await sleep(30);
        assert.deepEqual(bodies.map((b) => b.changes.length), [2000, 5]);
        assert.equal(sync.pendingChangeCount, 0);
        assert.ok(
          bodies[0].changes.at(-1).updatedAt < bodies[1].changes[0].updatedAt,
          'Chunk timestamps must strictly increase so cursors cannot skip the tail chunk'
        );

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

    console.log('\nAll 25 store verification suites passed (Svelte 5 client signal mode)!');
  } finally {
    await server.close();
  }
}

runTests().catch((err) => {
  console.error('Store verification failed:', err);
  process.exitCode = 1;
});
