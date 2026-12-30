import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

/**
 * TDD test suite for universal Admin Shift+Click quick-edit:
 * 1. `resolveAdminQuickEditTarget` (all 4 kinds + nested children + malformed/missing attrs)
 * 2. `attachAdminShiftClick` (non-admin inert, Shift cue lifecycle, input/dialog guards, announcement dialog allowlist)
 * 3. `quizStore.patchQuestionInPlace` (live update without losing index/drafts, fenlu preservation, multi-bank mock)
 * 4. Static contract checks across all 6 instrumented views + `AdminQuickEditDialog.svelte`
 */

class MockStorage {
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
}

class MockElement {
  constructor(tagName, attrs = {}, textContent = '', parent = null) {
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.textContent = textContent;
    this.parentElement = parent;
    this.isContentEditable =
      attrs.contenteditable === '' ||
      attrs.contenteditable === 'true' ||
      attrs.contenteditable === 'plaintext-only';
  }

  getAttribute(name) {
    return this.attrs.has(name) ? String(this.attrs.get(name)) : null;
  }

  hasAttribute(name) {
    return this.attrs.has(name);
  }

  matchesSingle(selector) {
    const s = selector.trim();
    if (s === '[data-admin-edit]') return this.hasAttribute('data-admin-edit');
    if (s === 'dialog[open]') return this.tagName === 'DIALOG' && this.hasAttribute('open');
    if (s === 'input') return this.tagName === 'INPUT';
    if (s === 'textarea') return this.tagName === 'TEXTAREA';
    if (s === 'select') return this.tagName === 'SELECT';
    if (s === '[contenteditable=""]') return this.getAttribute('contenteditable') === '';
    if (s === '[contenteditable="true"]') return this.getAttribute('contenteditable') === 'true';
    if (s === '[contenteditable="plaintext-only"]') {
      return this.getAttribute('contenteditable') === 'plaintext-only';
    }
    return false;
  }

  closest(selectorList) {
    const selectors = selectorList.split(',');
    let cur = this;
    while (cur) {
      if (selectors.some((sel) => cur.matchesSingle(sel))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

class MockDomTarget {
  #listeners = new Map();
  documentElement = { dataset: {} };
  visibilityState = 'visible';
  activeElement = null;

  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? 'cap' : 'bub'}`;
    if (!this.#listeners.has(key)) this.#listeners.set(key, new Set());
    this.#listeners.get(key).add(fn);
  }

  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? 'cap' : 'bub'}`;
    this.#listeners.get(key)?.delete(fn);
  }

  listenerCount(type) {
    return (
      (this.#listeners.get(`${type}:cap`)?.size ?? 0) +
      (this.#listeners.get(`${type}:bub`)?.size ?? 0)
    );
  }

  dispatch(type, event = {}, capture = false) {
    const key = `${type}:${capture ? 'cap' : 'bub'}`;
    for (const fn of [...(this.#listeners.get(key) ?? [])]) {
      fn(event);
    }
  }
}

function makeClickEvent(target, overrides = {}) {
  let prevented = false;
  let stopped = false;
  return {
    target,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    button: 0,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    get defaultPrevented() {
      return prevented;
    },
    get propagationStopped() {
      return stopped;
    },
    ...overrides,
  };
}

function readWorkspaceFile(relPath) {
  return readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
}

async function runTests() {
  const server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-admin-quick-edit',
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false, watch: null },
    appType: 'custom',
    plugins: [
      svelte({ compilerOptions: { generate: 'client' } }),
      {
        name: 'test-durable-object',
        resolveId(id) {
          if (id === 'cloudflare:workers') return 'virtual:durable-object';
        },
        load(id) {
          if (id === 'virtual:durable-object') {
            return 'export class DurableObject { constructor(ctx) { this.ctx = ctx; } }';
          }
        },
      },
    ],
    assetsInclude: ['**/*.sql'],
    resolve: { conditions: ['browser', 'module', 'import', 'default'] },
    ssr: { resolve: { conditions: ['browser', 'module', 'import', 'default'] } },
  });

  try {
    const quickEditMod = await server.ssrLoadModule('/src/client/lib/admin-quick-edit.ts');
    const { resolveAdminQuickEditTarget, attachAdminShiftClick } = quickEditMod;

    // -----------------------------------------------------------------------
    // 1. resolveAdminQuickEditTarget across all 4 kinds + edge cases
    // -----------------------------------------------------------------------
    {
      // Subject target (direct & nested)
      const subjEl = new MockElement(
        'h1',
        { 'data-admin-edit': 'subject', 'data-admin-subject': 'sqt', 'data-admin-name': '软件质量与测试' },
        '软件质量与测试'
      );
      const subjChild = new MockElement('span', {}, '软件质量与测试', subjEl);
      assert.deepEqual(resolveAdminQuickEditTarget(subjEl), {
        kind: 'subject',
        subjectId: 'sqt',
        currentName: '软件质量与测试',
      });
      assert.deepEqual(resolveAdminQuickEditTarget(subjChild), {
        kind: 'subject',
        subjectId: 'sqt',
        currentName: '软件质量与测试',
      });

      // Subject fallback to textContent when data-admin-name omitted
      const subjTextOnly = new MockElement(
        'h1',
        { 'data-admin-edit': 'subject', 'data-admin-subject': 'coa' },
        '  计算机组成原理  '
      );
      assert.deepEqual(resolveAdminQuickEditTarget(subjTextOnly), {
        kind: 'subject',
        subjectId: 'coa',
        currentName: '计算机组成原理',
      });

      // Missing subject id -> null
      assert.equal(
        resolveAdminQuickEditTarget(new MockElement('h1', { 'data-admin-edit': 'subject' }, 'x')),
        null
      );

      // Bank target (direct & nested)
      const bankBtn = new MockElement('button', {
        'data-admin-edit': 'bank',
        'data-admin-bank': 'sqt-401',
        'data-admin-title': '软件测试全量题库',
      });
      const bankTitleSpan = new MockElement('span', {}, '全量题库', bankBtn);
      assert.deepEqual(resolveAdminQuickEditTarget(bankTitleSpan), {
        kind: 'bank',
        bankId: 'sqt-401',
        currentTitle: '软件测试全量题库',
      });
      assert.equal(
        resolveAdminQuickEditTarget(new MockElement('button', { 'data-admin-edit': 'bank' })),
        null
      );

      // Question targets: stem, option (with optionKey), answer, analysis, meta
      const stemWrap = new MockElement('div', {
        'data-admin-edit': 'question',
        'data-admin-bank': 'javaee-exam',
        'data-admin-qid': 'javaee-mock-41',
        'data-admin-field': 'stem',
      });
      const stemCode = new MockElement('code', {}, '______1______', stemWrap);
      assert.deepEqual(resolveAdminQuickEditTarget(stemCode), {
        kind: 'question',
        bankId: 'javaee-exam',
        qid: 'javaee-mock-41',
        focusField: 'stem',
      });

      const optBtn = new MockElement('button', {
        'data-admin-edit': 'question',
        'data-admin-bank': 'sqt-401',
        'data-admin-qid': 'sqt-12',
        'data-admin-field': 'option',
        'data-admin-opt-key': 'B',
      });
      const optSpan = new MockElement('span', {}, '选项 B 文本', optBtn);
      assert.deepEqual(resolveAdminQuickEditTarget(optSpan), {
        kind: 'question',
        bankId: 'sqt-401',
        qid: 'sqt-12',
        focusField: 'option',
        optionKey: 'B',
      });

      for (const field of ['answer', 'analysis', 'meta']) {
        const el = new MockElement('div', {
          'data-admin-edit': 'question',
          'data-admin-bank': 'sqt-401',
          'data-admin-qid': 'sqt-12',
          'data-admin-field': field,
        });
        assert.deepEqual(resolveAdminQuickEditTarget(el), {
          kind: 'question',
          bankId: 'sqt-401',
          qid: 'sqt-12',
          focusField: field,
        });
      }

      // Invalid focusField omitted cleanly; missing bankId or qid -> null
      const unknownFieldEl = new MockElement('div', {
        'data-admin-edit': 'question',
        'data-admin-bank': 'sqt-401',
        'data-admin-qid': 'sqt-12',
        'data-admin-field': 'bogus',
      });
      assert.deepEqual(resolveAdminQuickEditTarget(unknownFieldEl), {
        kind: 'question',
        bankId: 'sqt-401',
        qid: 'sqt-12',
      });
      assert.equal(
        resolveAdminQuickEditTarget(
          new MockElement('div', { 'data-admin-edit': 'question', 'data-admin-bank': 'sqt-401' })
        ),
        null
      );
      assert.equal(
        resolveAdminQuickEditTarget(
          new MockElement('div', { 'data-admin-edit': 'question', 'data-admin-qid': 'sqt-12' })
        ),
        null
      );

      // Announcement target (direct & nested + invalid IDs)
      const annCard = new MockElement('article', {
        'data-admin-edit': 'announcement',
        'data-admin-ann-id': '42',
      });
      const annBody = new MockElement('p', {}, '公告正文', annCard);
      assert.deepEqual(resolveAdminQuickEditTarget(annBody), {
        kind: 'announcement',
        announcementId: 42,
      });
      for (const badId of ['', '0', '-5', 'abc', '1.5']) {
        assert.equal(
          resolveAdminQuickEditTarget(
            new MockElement('article', {
              'data-admin-edit': 'announcement',
              'data-admin-ann-id': badId,
            })
          ),
          null
        );
      }

      // Null / unknown kind / plain element -> null
      assert.equal(resolveAdminQuickEditTarget(null), null);
      assert.equal(
        resolveAdminQuickEditTarget(new MockElement('div', { 'data-admin-edit': 'unknown' })),
        null
      );
      assert.equal(resolveAdminQuickEditTarget(new MockElement('div', {}, 'plain')), null);
      console.log('✓ Test 1 passed: resolveAdminQuickEditTarget handles all 4 kinds, nested children & invalid attrs');
    }

    // -----------------------------------------------------------------------
    // 2. attachAdminShiftClick: non-admin inert, Shift cue, guards, cleanup
    // -----------------------------------------------------------------------
    {
      const doc = new MockDomTarget();
      const win = new MockDomTarget();
      let admin = false;
      const selected = [];

      const detach = attachAdminShiftClick({
        isAdmin: () => admin,
        onSelect: (t) => selected.push(t),
        doc,
        win,
      });

      const stemEl = new MockElement('div', {
        'data-admin-edit': 'question',
        'data-admin-bank': 'sqt-401',
        'data-admin-qid': 'q-1',
        'data-admin-field': 'stem',
      });

      // Non-admin: completely inert
      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, undefined, 'Non-admin must not get adminShift cue');
      const nonAdminClick = makeClickEvent(stemEl);
      doc.dispatch('click', nonAdminClick, true);
      assert.equal(selected.length, 0);
      assert.equal(nonAdminClick.defaultPrevented, false);
      assert.equal(nonAdminClick.propagationStopped, false);

      // Admin: Shift cue toggles on keydown / keyup / blur / visibilitychange
      admin = true;
      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, 'on');
      doc.dispatch('keyup', { key: 'Shift', shiftKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, undefined);

      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, 'on');
      win.dispatch('blur', {});
      assert.equal(doc.documentElement.dataset.adminShift, undefined);

      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, 'on');
      doc.visibilityState = 'hidden';
      doc.dispatch('visibilitychange', {});
      assert.equal(doc.documentElement.dataset.adminShift, undefined);
      doc.visibilityState = 'visible';

      // Typing uppercase in an input must not flash Shift cue
      doc.activeElement = new MockElement('input', {});
      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, undefined);
      doc.activeElement = null;

      // Normal click (no shiftKey) and multi-modifier Shift+Ctrl/Meta/Alt clicks are ignored
      for (const mods of [
        { shiftKey: false },
        { shiftKey: true, ctrlKey: true },
        { shiftKey: true, metaKey: true },
        { shiftKey: true, altKey: true },
      ]) {
        const ev = makeClickEvent(stemEl, mods);
        doc.dispatch('click', ev, true);
        assert.equal(ev.defaultPrevented, false);
        assert.equal(selected.length, 0);
      }

      // Clicks inside editable inputs are ignored even when nested inside [data-admin-edit]
      for (const inputEl of [
        new MockElement('input', {}, '', stemEl),
        new MockElement('textarea', {}, '', stemEl),
        new MockElement('select', {}, '', stemEl),
        new MockElement('div', { contenteditable: 'true' }, '', stemEl),
      ]) {
        const ev = makeClickEvent(inputEl);
        doc.dispatch('click', ev, true);
        assert.equal(ev.defaultPrevented, false);
        assert.equal(selected.length, 0);
      }

      // Clicks inside a generic <dialog open> are ignored
      const regularDialog = new MockElement('dialog', { open: '' });
      const insideDialogEl = new MockElement(
        'div',
        { 'data-admin-edit': 'question', 'data-admin-bank': 'sqt-401', 'data-admin-qid': 'q-1' },
        '',
        regularDialog
      );
      const dialogClick = makeClickEvent(insideDialogEl);
      doc.dispatch('click', dialogClick, true);
      assert.equal(dialogClick.defaultPrevented, false);
      assert.equal(selected.length, 0);

      // Clicks inside AnnouncementModals (<dialog open data-admin-allow-shift-edit="true">) ARE allowed
      const annDialog = new MockElement('dialog', { open: '', 'data-admin-allow-shift-edit': 'true' });
      const annItem = new MockElement(
        'article',
        { 'data-admin-edit': 'announcement', 'data-admin-ann-id': '7' },
        '',
        annDialog
      );
      const annClick = makeClickEvent(annItem);
      doc.dispatch('click', annClick, true);
      assert.equal(annClick.defaultPrevented, true);
      assert.equal(annClick.propagationStopped, true);
      assert.deepEqual(selected.at(-1), { kind: 'announcement', announcementId: 7 });

      // Valid admin Shift+Click on question stem triggers onSelect, prevents default, stops propagation & clears cue
      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, 'on');
      const stemClick = makeClickEvent(stemEl);
      doc.dispatch('click', stemClick, true);
      assert.equal(stemClick.defaultPrevented, true);
      assert.equal(stemClick.propagationStopped, true);
      assert.equal(doc.documentElement.dataset.adminShift, undefined);
      assert.deepEqual(selected.at(-1), {
        kind: 'question',
        bankId: 'sqt-401',
        qid: 'q-1',
        focusField: 'stem',
      });

      // Cleanup clears active Shift cue and removes all listeners
      doc.dispatch('keydown', { key: 'Shift', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
      assert.equal(doc.documentElement.dataset.adminShift, 'on');
      detach();
      assert.equal(doc.documentElement.dataset.adminShift, undefined);
      assert.equal(doc.listenerCount('click'), 0);
      assert.equal(doc.listenerCount('keydown'), 0);
      assert.equal(doc.listenerCount('keyup'), 0);
      assert.equal(doc.listenerCount('visibilitychange'), 0);
      assert.equal(win.listenerCount('blur'), 0);
      console.log('✓ Test 2 passed: attachAdminShiftClick non-admin inertness, Shift cue lifecycle, guards & cleanup');
    }

    // -----------------------------------------------------------------------
    // 3. quizStore.patchQuestionInPlace (live update, position/drafts, fenlu, extraBanks)
    // -----------------------------------------------------------------------
    {
      const syncMod = await server.ssrLoadModule('/src/client/stores/sync.svelte.ts');
      const quizMod = await server.ssrLoadModule('/src/client/stores/quiz.svelte.ts');
      const sync = syncMod.createSyncStore({
        storage: new MockStorage(),
        documentTarget: null,
        windowTarget: null,
        autoAttachListeners: false,
      });
      const quiz = quizMod.createQuizStore({ sync, storage: new MockStorage(), defaultBatchSize: 10 });

      const javaeeBank = {
        id: 'javaee-test',
        subjectId: 'javaee',
        title: 'JavaWeb 测试库',
        version: 2,
        questions: [
          {
            id: 'q-single-1',
            type: 'single',
            topic: '第一章',
            examTag: '单选',
            stem: '原题干 1',
            options: [
              { key: 'A', text: '旧 A' },
              { key: 'B', text: '旧 B' },
            ],
            correctAnswer: 'A',
            answerFormats: { points: ['旧要点'], brief: '旧速记', detail: '旧解析' },
          },
          {
            id: 'q-fenlu-1',
            type: 'fenlu',
            topic: '代码分录',
            examTag: '分录',
            stem: '补全代码：\n```java\nMap<String, String> m = ______1______;\nString s = ______2______;\n```',
            options: [],
            correctAnswer: ['new HashMap<>()', 'm.get("k")'],
            answerFormats: { points: [], brief: '', detail: '原分录解析' },
          },
        ],
      };

      quiz.loadBank(javaeeBank, { mode: 'practice', ordered: true });
      // Answer question 0, then move to question 1 (fenlu) and type partial blank 0
      quiz.selectOption('A');
      assert.equal(quiz.goToIndex(1), true);
      quiz.setBlankInput(0, 'new HashMap<>()');
      assert.equal(quiz.currentIndex, 1);

      // Patch question 0 (not current) and verify position stays at index 1 and question 0 updated
      const patchedSingle = {
        ...javaeeBank.questions[0],
        topic: '新第一章',
        stem: '修订后的题干 1',
        options: [
          { key: 'A', text: '新 A' },
          { key: 'B', text: '新 B' },
          { key: 'C', text: '新 C' },
        ],
        correctAnswer: 'C',
        answerFormats: { points: ['新要点'], brief: '新速记', detail: '新解析' },
      };
      assert.equal(quiz.patchQuestionInPlace('javaee-test', patchedSingle), true);
      assert.equal(quiz.currentIndex, 1, 'Must preserve current index');
      assert.equal(quiz.getQuestionById('q-single-1')?.stem, '修订后的题干 1');
      assert.equal(quiz.currentSet[0]?.options?.length, 3);
      assert.ok(quiz.availableTopics.includes('新第一章'));

      // Patch current fenlu question (add a 3rd blank) -> strictly preserves type 'fenlu' & typed blank 0
      const patchedFenlu = {
        ...javaeeBank.questions[1],
        stem: '补全代码（修订）：\n```java\nMap<String, String> m = ______1______;\nString s = ______2______;\nint n = ______3______;\n```',
        correctAnswer: ['new HashMap<>()', 'm.get("k")', 's.length()'],
        answerFormats: { points: [], brief: '', detail: '修订后的分录解析' },
      };
      assert.equal(quiz.patchQuestionInPlace('javaee-test', patchedFenlu), true);
      assert.equal(quiz.currentIndex, 1, 'Must stay on index 1');
      assert.equal(quiz.currentQuestion?.type, 'fenlu', 'Must strictly preserve fenlu type');
      assert.deepEqual(quiz.currentFenluAnswers, ['new HashMap<>()', 'm.get("k")', 's.length()']);
      assert.equal(quiz.expectedBlankCount, 3);
      assert.deepEqual(quiz.blankInputs, ['new HashMap<>()', '', ''], 'Must preserve typed input and resize blanks');

      // Non-matching bank or unknown qid returns false cleanly
      assert.equal(quiz.patchQuestionInPlace('other-bank', patchedSingle), false);
      assert.equal(quiz.patchQuestionInPlace('javaee-test', { ...patchedSingle, id: 'no-such-qid' }), false);

      // Multi-bank mock extra bank patching
      const extraBank = {
        id: 'extra-supp',
        subjectId: 'javaee',
        title: '补充库',
        version: 2,
        questions: [
          {
            id: 'extra-1',
            type: 'short',
            topic: '补充章节',
            stem: '补充原题干',
            correctAnswer: '旧答案',
            answerFormats: { points: ['旧'], brief: '旧', detail: '旧' },
          },
        ],
      };
      quiz.loadBank(javaeeBank, { mode: 'practice', ordered: true, extraBanks: [extraBank] });
      assert.equal(
        quiz.patchQuestionInPlace('extra-supp', { ...extraBank.questions[0], stem: '补充新题干' }),
        true
      );
      assert.equal(quiz.getQuestionById('extra-1')?.stem, '补充新题干');

      sync.destroy();
      console.log('✓ Test 3 passed: quizStore.patchQuestionInPlace preserves position, drafts, fenlu & multi-bank mock');
    }

    // -----------------------------------------------------------------------
    // 4. Static contract checks across all 6 views + AdminQuickEditDialog
    // -----------------------------------------------------------------------
    {
      const subjectSpace = readWorkspaceFile('src/client/pages/SubjectSpace.svelte');
      assert.match(subjectSpace, /class="subject-hero-title"[^>]*data-admin-edit="subject"/s);
      assert.match(subjectSpace, /data-admin-subject=\{subject\.id\}/);
      assert.match(subjectSpace, /data-admin-edit="bank"/);
      assert.match(subjectSpace, /data-admin-bank=\{b\.id\}/);
      assert.match(subjectSpace, /data-admin-bank=\{activeBankEntry\.id\}/);
      assert.match(subjectSpace, /data-admin-bank=\{authoritativeMockBank\.id\}/);

      const quizPage = readWorkspaceFile('src/client/pages/Quiz.svelte');
      assert.match(quizPage, /data-admin-edit="question"/);
      assert.match(quizPage, /data-admin-field="stem"/);
      assert.match(quizPage, /data-admin-field="option"/);
      assert.match(quizPage, /data-admin-opt-key=\{opt\.originKey\}/);
      assert.match(quizPage, /data-admin-field="meta"/);
      assert.match(quizPage, /shiftKey\s*&&\s*syncStore\.isAdmin/);
      assert.match(quizPage, /<AnswerBox[\s\S]*?adminBankId=/);
      assert.match(quizPage, /<RecitePanel[\s\S]*?adminBankId=/);
      assert.match(quizPage, /<MockReviewView[\s\S]*?adminBankId=/);

      const answerBox = readWorkspaceFile('src/client/components/AnswerBox.svelte');
      assert.match(answerBox, /adminBankId\??:/);
      assert.match(answerBox, /data-admin-field="answer"/);
      assert.match(answerBox, /data-admin-field="analysis"/);

      const recitePanel = readWorkspaceFile('src/client/components/RecitePanel.svelte');
      assert.match(recitePanel, /adminBankId\??:/);
      assert.match(recitePanel, /data-admin-edit="question"/);
      assert.match(recitePanel, /data-admin-field="stem"/);
      assert.match(recitePanel, /data-admin-field="option"/);
      assert.match(recitePanel, /data-admin-field="meta"/);
      assert.match(recitePanel, /<AnswerBox[\s\S]*?adminBankId=/);

      const mockReview = readWorkspaceFile('src/client/components/MockReviewView.svelte');
      assert.match(mockReview, /adminBankId\??:/);
      assert.match(mockReview, /data-admin-edit="question"/);
      assert.match(mockReview, /data-admin-field="stem"/);
      assert.match(mockReview, /data-admin-field="option"/);
      assert.match(mockReview, /data-admin-field="meta"/);
      assert.match(mockReview, /<AnswerBox[\s\S]*?adminBankId=/);

      const annModals = readWorkspaceFile('src/client/components/AnnouncementModals.svelte');
      assert.match(annModals, /data-admin-allow-shift-edit="true"/);
      assert.match(annModals, /data-admin-edit="announcement"/);
      assert.match(annModals, /data-admin-ann-id=\{item\.id\}/);

      const appSrc = readWorkspaceFile('src/client/App.svelte');
      assert.match(
        appSrc,
        /\{#if\s+syncStore\.isAdmin\}[\s\S]*?<AdminQuickEditDialog[\s\S]*?onSubjectUpdated=\{\(\)\s*=>\s*void\s+fetchCatalog\(true\)\}[\s\S]*?onBankUpdated=\{\(\)\s*=>\s*void\s+fetchCatalog\(true\)\}[\s\S]*?quizStore\.patchQuestionInPlace\(bankId,\s*updated\)[\s\S]*?onAnnouncementUpdated=\{\(\)\s*=>\s*void\s+fetchAnnouncements\(true\)\}[\s\S]*?\{\/if\}/
      );
      assert.match(appSrc, /attachAdminShiftClick\s*\(/);
      assert.match(
        appSrc,
        /class="topbar-crumb"[\s\S]*?data-admin-edit="subject"[\s\S]*?data-admin-subject=\{activeSubject\.id\}/
      );
      assert.match(
        appSrc,
        /class="eh-ann-banner-trigger"[\s\S]*?data-admin-edit="announcement"[\s\S]*?data-admin-ann-id=\{ann\.id\}/
      );
      assert.ok(
        appSrc.includes('今日云端读写额度已达 90% 保护线，已启动本机离线预案：刷题照常，进度保存在本机，恢复后自动同步。'),
        'App.svelte must display 90% D1 cutoff copy when catalogBudgetLevel >= 3'
      );

      const homeShelfSrc = readWorkspaceFile('src/client/components/HomeBookshelf.svelte');
      assert.match(homeShelfSrc, /class="bk-volume"[\s\S]*?data-admin-edit="subject"/);
      assert.match(homeShelfSrc, /class="bk-spine-book[^"]*"[\s\S]*?data-admin-edit="subject"/);
      assert.match(homeShelfSrc, /class="bk-stack-card[^"]*"[\s\S]*?data-admin-edit="subject"/);

      const bookSpreadSrc = readWorkspaceFile('src/client/components/BookSpread.svelte');
      assert.match(
        bookSpreadSrc,
        /class="bk-running-title"[\s\S]*?data-admin-edit="subject"[\s\S]*?data-admin-subject=\{subject\.id\}/
      );
      assert.match(
        bookSpreadSrc,
        /class="bk-frontispiece-title"[\s\S]*?data-admin-edit="subject"[\s\S]*?data-admin-subject=\{subject\.id\}/
      );

      const dialogPath = new URL('../src/client/components/admin/AdminQuickEditDialog.svelte', import.meta.url);
      assert.equal(existsSync(dialogPath), true, 'AdminQuickEditDialog.svelte must exist');
      const dialogSrc = readFileSync(dialogPath, 'utf8');
      for (const propName of [
        'target:',
        'onClose:',
        'onSubjectUpdated?:',
        'onBankUpdated?:',
        'onQuestionUpdated?:',
        'onAnnouncementUpdated?:',
      ]) {
        assert.ok(dialogSrc.includes(propName), `AdminQuickEditDialog must declare prop ${propName}`);
      }
      assert.match(dialogSrc, /eh-dialog eh-dialog-wide/);
      assert.match(dialogSrc, /VersionConflictDialog/);
      assert.match(dialogSrc, /invalidateBankCache/);
      assert.match(dialogSrc, /'fenlu'/);
      assert.match(dialogSrc, /validFenluPayload/);
      assert.match(dialogSrc, /@layer components/);
      assert.match(dialogSrc, /html\[data-admin-shift="on"\][^}]*\[data-admin-edit\]/);
      assert.match(dialogSrc, /data-eink="on"/);
      assert.doesNotMatch(dialogSrc, /linear-gradient\([^)]*(purple|violet|indigo|#7c3aed|#6366f1|#8b5cf6)/i);
      console.log('✓ Test 4 passed: Static contracts verified across all 6 views and AdminQuickEditDialog');
    }

    console.log('\nAll admin quick-edit tests passed!');
  } finally {
    await server.close();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
