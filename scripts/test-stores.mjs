import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

/**
 * Minimal unit test runner for Step 2 stores (`sync.svelte.ts` & `quiz.svelte.ts`).
 * Compiles and executes the real Svelte 5 Runes `.svelte.ts` modules in CLIENT signal mode
 * against `public/banks/mock-sample.json` without adding any test-framework dependencies.
 */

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
  const mockBankPath = resolve('public/banks/mock-sample.json');
  const mockBank = JSON.parse(await readFile(mockBankPath, 'utf8'));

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
    const syncMod = await server.ssrLoadModule('/src/client/stores/sync.svelte.ts');
    const quizMod = await server.ssrLoadModule('/src/client/stores/quiz.svelte.ts');
    const { createSyncStore } = syncMod;
    const { createQuizStore } = quizMod;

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

      // resetFilter() must preserve masteryThreshold, batchSize, crossDeviceResume, cursorGlow
      quiz.setMasteryThreshold(3);
      quiz.setBatchSize(20);
      sync.updateFilter({ crossDeviceResume: false, cursorGlow: false });
      quiz.toggleIncludeType('single');
      quiz.resetFilter();
      assert.deepEqual(quiz.filter.includeTypes, []);
      assert.equal(quiz.masteryThreshold, 3);
      assert.equal(quiz.batchSize, 20);
      assert.equal(sync.crossDeviceResumeEnabled, false);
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

      // Drafts must NEVER leak into localStorage or pending sync payloads
      assert.equal(JSON.stringify(syncStorage.dump()).includes('本组内保留的简答草稿'), false);
      assert.equal(JSON.stringify(streakStorage.dump()).includes('本组内保留的简答草稿'), false);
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

    console.log('\nAll 10 store verification suites passed (Svelte 5 client signal mode)!');
  } finally {
    await server.close();
  }
}

runTests().catch((err) => {
  console.error('Store verification failed:', err);
  process.exitCode = 1;
});
