import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// 与 test-question-types 同口径：Node 直接跑纯逻辑模块，不装载 Runes 编译器。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      assert.doesNotMatch(specifier, /\.svelte(?:\.ts)?$/);
      if (!specifier.endsWith('.ts')) return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { isValidLocalMeta, isValidLocalQuestion } = await import('../src/client/lib/sync-storage.ts');
const {
  DEFAULT_SHORTCUTS, MARK_KEY_GUARD_STORAGE_KEY, markMarkKeyGuardSeen,
  resolveShortcutMap, shouldGuardMarkKey,
} = await import('../src/client/lib/shortcuts.ts');

const validMeta = {
  generation: 0, resetAt: 0, version: 3, revision: 5,
  settings: { theme: 'light', filter: {} }, pendingSettings: null,
  dismissedResumeUpdatedAt: 0,
};
const validRow = {
  pending: true,
  record: {
    examId: 'javaee-exam', qid: 'q1', result: 'correct',
    isMistake: false, isMastered: true, updatedAt: 123,
  },
};

test('IndexedDB 自愈校验：有效 meta/题行保留，垃圾行识别为损坏', () => {
  assert.equal(isValidLocalMeta(validMeta), true);
  assert.equal(isValidLocalMeta('垃圾字符串'), false);
  assert.equal(isValidLocalMeta({ ...validMeta, settings: null }), false);
  assert.equal(isValidLocalMeta({ ...validMeta, revision: undefined }), false);
  assert.equal(isValidLocalMeta(null), false);
  assert.equal(isValidLocalQuestion(validRow), true);
  assert.equal(isValidLocalQuestion('垃圾行'), false);
  assert.equal(isValidLocalQuestion({ pending: 'yes', record: validRow.record }), false);
  assert.equal(
    isValidLocalQuestion({ pending: false, record: { ...validRow.record, result: 'maybe' } }),
    false
  );
  assert.equal(
    isValidLocalQuestion({ pending: false, record: { ...validRow.record, qid: '' } }),
    false
  );
});

test('键盘 c/x 守卫：默认绑定首次拦截、标记后放行、自定义绑定不拦截', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  const defaults = resolveShortcutMap(null);
  assert.equal(shouldGuardMarkKey('toggleMastered', defaults, storage), true);
  assert.equal(shouldGuardMarkKey('toggleMistake', defaults, storage), true);
  markMarkKeyGuardSeen(storage);
  assert.equal(store.get(MARK_KEY_GUARD_STORAGE_KEY), '1');
  assert.equal(shouldGuardMarkKey('toggleMastered', defaults, storage), false);
  // 自定义过掌握键的用户明确知道该键用途，不再拦截。
  const custom = resolveShortcutMap({ toggleMastered: 'm' });
  assert.equal(shouldGuardMarkKey('toggleMastered', custom, { getItem: () => null }), false);
  assert.equal(DEFAULT_SHORTCUTS.toggleMastered, 'c');
  assert.equal(DEFAULT_SHORTCUTS.toggleMistake, 'x');
});

test('Service Worker：/api 与隐藏题库禁缓存，导航 network-first，版本占位符在位', () => {
  const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /__EXAM_HUB_CACHE_VERSION__/);
  assert.match(sw, /pathname\.startsWith\('\/api\/'\)/);
  assert.match(sw, /\/banks\/dip-exam\.json/);
  assert.match(sw, /request\.mode === 'navigate'/);
  assert.match(sw, /bankNetworkFirst\(request, BANK_CACHE\)/);
  assert.match(sw, /hasNoStoreCacheControl\(response\)/);
  assert.match(sw, /request\.method !== 'GET'/);
  // 导航不得 cache-first：壳只作离线回退。
  assert.doesNotMatch(sw, /cacheFirst\(request, SHELL_CACHE\)[\s\S]{0,80}navigate/);
});
