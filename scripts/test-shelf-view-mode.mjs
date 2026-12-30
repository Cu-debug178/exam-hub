import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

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
}

class ThrowingStorage {
  getItem() {
    throw new Error('SecurityError: storage blocked');
  }
  setItem() {
    throw new Error('QuotaExceededError: storage full');
  }
  removeItem() {
    throw new Error('SecurityError: storage blocked');
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function syncPage(body, settings = null) {
  return {
    userId: body.userId,
    serverTime: Date.now(),
    resetGeneration: body.resetGeneration,
    resetAt: 0,
    processedChanges: body.changes.length,
    version: body.sinceVersion,
    hasMore: false,
    settings,
    ...(body.settingsBase !== undefined ? { settingsApplied: true } : {}),
    changes: [],
  };
}

let server;
let syncFilterMod;
let shelfOrderMod;
let syncMod;

before(async () => {
  server = await createServer({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-shelf-view-mode',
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

  syncFilterMod = await server.ssrLoadModule('/src/shared/sync-filter.ts');
  shelfOrderMod = await server.ssrLoadModule('/src/client/lib/shelf-order.ts');
  syncMod = await server.ssrLoadModule('/src/client/stores/sync.svelte.ts');
});

after(async () => {
  await server?.close();
});

describe('sync-filter shelfViewMode validation & legacy compatibility', () => {
  const baseFilter = {
    includeTypes: [],
    excludeTypes: [],
    topics: [],
    skipMastered: false,
  };

  test('defaultFilter omits shelfViewMode instead of forcing a default', () => {
    const def = syncFilterMod.defaultFilter();
    assert.equal(def.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in def, false);
  });

  test('validateFilterConfig accepts omitted or undefined shelfViewMode without injecting default', () => {
    const omitted = syncFilterMod.validateFilterConfig({ ...baseFilter });
    assert.equal(omitted.ok, true);
    assert.equal(omitted.value.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in omitted.value, false);

    const explicitUndef = syncFilterMod.validateFilterConfig({
      ...baseFilter,
      shelfViewMode: undefined,
    });
    assert.equal(explicitUndef.ok, true);
    assert.equal(explicitUndef.value.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in explicitUndef.value, false);
  });

  test('validateFilterConfig accepts carousel, spines, stack and maps legacy grid to spines', () => {
    for (const mode of ['carousel', 'spines', 'stack']) {
      const res = syncFilterMod.validateFilterConfig({
        ...baseFilter,
        shelfViewMode: mode,
      });
      assert.equal(res.ok, true, `expected ${mode} to be valid`);
      assert.equal(res.value.shelfViewMode, mode);
    }

    const legacyGrid = syncFilterMod.validateFilterConfig({
      ...baseFilter,
      shelfViewMode: 'grid',
    });
    assert.equal(legacyGrid.ok, true);
    assert.equal(legacyGrid.value.shelfViewMode, 'spines');
  });

  test('validateFilterConfig rejects invalid shelfViewMode values', () => {
    for (const bad of ['3d', 'list', 'GRID', 'SPINES', '', null, 123, true, {}, ['spines']]) {
      const res = syncFilterMod.validateFilterConfig({
        ...baseFilter,
        shelfViewMode: bad,
      });
      assert.equal(res.ok, false, `expected invalid shelfViewMode ${JSON.stringify(bad)} to fail`);
      assert.match(res.error, /shelfViewMode/);
    }
  });

  test('deserializeFilter handles legacy filter_json without shelfViewMode cleanly', () => {
    const legacyRaw = JSON.stringify({
      includeTypes: ['single'],
      excludeTypes: [],
      topics: ['Ch1'],
      skipMastered: true,
      shelfSortMode: 'custom',
      shelfOrder: ['sqt', 'coa'],
    });
    const parsed = syncFilterMod.deserializeFilter(legacyRaw);
    assert.deepEqual(parsed.includeTypes, ['single']);
    assert.equal(parsed.shelfSortMode, 'custom');
    assert.deepEqual(parsed.shelfOrder, ['sqt', 'coa']);
    assert.equal(parsed.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in parsed, false);
  });

  test('deserializeFilter preserves 3-layout modes, maps legacy grid to spines, and falls back on invalid value', () => {
    for (const mode of ['carousel', 'spines', 'stack']) {
      const valid = syncFilterMod.deserializeFilter(
        JSON.stringify({ ...baseFilter, shelfViewMode: mode })
      );
      assert.equal(valid.shelfViewMode, mode);
    }

    const legacyGrid = syncFilterMod.deserializeFilter(
      JSON.stringify({ ...baseFilter, shelfViewMode: 'grid' })
    );
    assert.equal(legacyGrid.shelfViewMode, 'spines');

    const invalid = syncFilterMod.deserializeFilter(
      JSON.stringify({ ...baseFilter, shelfViewMode: '3d' })
    );
    assert.equal(invalid.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in invalid, false);
  });
});

describe('shelf-order shelfViewMode sanitization & e-ink resolution', () => {
  test('sanitizeShelfViewMode keeps carousel/spines/stack, maps legacy grid to spines, and strips others', () => {
    assert.equal(typeof shelfOrderMod.sanitizeShelfViewMode, 'function');
    assert.equal(shelfOrderMod.sanitizeShelfViewMode('carousel'), 'carousel');
    assert.equal(shelfOrderMod.sanitizeShelfViewMode('spines'), 'spines');
    assert.equal(shelfOrderMod.sanitizeShelfViewMode('stack'), 'stack');
    assert.equal(shelfOrderMod.sanitizeShelfViewMode('grid'), 'spines');

    for (const bad of [undefined, null, '', 'list', '3d', 'GRID', 'SPINES', 123, false, {}, []]) {
      assert.equal(
        shelfOrderMod.sanitizeShelfViewMode(bad),
        undefined,
        `expected sanitizeShelfViewMode(${JSON.stringify(bad)}) to be undefined`
      );
    }
  });

  test('resolveShelfViewMode applies e-ink spines fallback only when mode is undefined', () => {
    assert.equal(typeof shelfOrderMod.resolveShelfViewMode, 'function');
    assert.equal(shelfOrderMod.resolveShelfViewMode(undefined, false), 'carousel');
    assert.equal(shelfOrderMod.resolveShelfViewMode(undefined, true), 'spines');
    assert.equal(shelfOrderMod.resolveShelfViewMode('carousel', true), 'carousel');
    assert.equal(shelfOrderMod.resolveShelfViewMode('carousel', false), 'carousel');
    assert.equal(shelfOrderMod.resolveShelfViewMode('spines', false), 'spines');
    assert.equal(shelfOrderMod.resolveShelfViewMode('spines', true), 'spines');
    assert.equal(shelfOrderMod.resolveShelfViewMode('stack', false), 'stack');
    assert.equal(shelfOrderMod.resolveShelfViewMode('stack', true), 'stack');
  });
});

describe('shelf-order dual-weight dynamic sorting', () => {
  const DAY_MS = 86_400_000;
  const NOW = 1_760_000_000_000;
  const ids = (arr) => arr.map((s) => s.id).join(',');

  test('ranks later catalog subjects higher when unvisited and no addedAt is set, handling 0/1 subjects cleanly', () => {
    const subs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    const sorted = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map(),
      nowMs: NOW,
    });
    assert.equal(ids(sorted), 'd,c,b,a');

    assert.equal(
      ids(
        shelfOrderMod.sortShelfSubjects([{ id: 'only' }], {
          mode: 'recent',
          customOrder: [],
          pinned: [],
          lastActivityAt: new Map(),
          nowMs: NOW,
        })
      ),
      'only'
    );
    assert.deepEqual(
      shelfOrderMod.sortShelfSubjects([], {
        mode: 'recent',
        customOrder: [],
        pinned: [],
        lastActivityAt: new Map(),
        nowMs: NOW,
      }),
      []
    );
  });

  test('combines 0.65 accessScore (7-day half-life) and 0.35 addedScore (14-day half-life / catalog rank)', () => {
    const subs = [{ id: 'oldest' }, { id: 'mid' }, { id: 'newest' }];
    // oldest: addedScore = 0; visited 3 days ago -> accessScore = 2^(-3/7) ~= 0.743 -> score ~= 0.483
    // mid:    addedScore = 0.5; studied 14 days ago -> accessScore = 0.25 -> score = 0.1625 + 0.175 = 0.3375
    // newest: addedScore = 1; never accessed -> accessScore = 0 -> score = 0.35
    const sorted = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map([['mid', NOW - 14 * DAY_MS]]),
      lastVisitedAt: new Map([['oldest', NOW - 3 * DAY_MS]]),
      nowMs: NOW,
    });
    assert.equal(ids(sorted), 'oldest,newest,mid');
  });

  test('uses max(lastActivityAt, lastVisitedAt) per subject and clamps future timestamps to score <= 1', () => {
    const subs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    // a: stale activity (21d ago) but visited right now -> lastAccessAt = NOW -> accessScore = 1, score = 0.65
    // b: stale visit (21d ago) but studied 1d ago -> lastAccessAt = NOW - 1d -> accessScore = 2^(-1/7) ~= 0.9057, score = 0.65*0.9057 + 0.175 ~= 0.7637
    // c: future visit (NOW + 5d) clamps delta to 0 -> accessScore = 1, addedScore = 1 -> score = 1.0
    const sorted = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map([
        ['a', NOW - 21 * DAY_MS],
        ['b', NOW - 1 * DAY_MS],
      ]),
      lastVisitedAt: new Map([
        ['a', NOW],
        ['b', NOW - 21 * DAY_MS],
        ['c', NOW + 5 * DAY_MS],
      ]),
      nowMs: NOW,
    });
    assert.equal(ids(sorted), 'c,b,a');
  });

  test('honors explicit positive finite addedAt with 14-day half-life decay over catalog position', () => {
    const subs = [
      { id: 'early-fresh', addedAt: NOW },
      { id: 'mid-stale', addedAt: NOW - 28 * DAY_MS },
      { id: 'late-mid', addedAt: NOW - 14 * DAY_MS },
    ];
    // Unvisited scores: early-fresh = 0.35, late-mid = 0.175, mid-stale = 0.0875
    const sorted = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map(),
      nowMs: NOW,
    });
    assert.equal(ids(sorted), 'early-fresh,late-mid,mid-stale');

    // Non-positive / non-finite addedAt falls back cleanly to catalog position
    const fallbackSubs = [
      { id: 'bad-zero', addedAt: 0 },
      { id: 'bad-neg', addedAt: -100 },
      { id: 'bad-nan', addedAt: Number.NaN },
    ];
    const fallbackSorted = shelfOrderMod.sortShelfSubjects(fallbackSubs, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map(),
      nowMs: NOW,
    });
    assert.equal(ids(fallbackSorted), 'bad-nan,bad-neg,bad-zero');
  });

  test('breaks exact dual-weight score ties (within 1e-9) by lastAccessAt desc, then catalogIndex asc', () => {
    const accessTau = (7 * DAY_MS) / Math.LN2;
    // Craft equal dual-weight score = 0.825:
    // y (catalogIndex 0): addedAt = NOW (addedScore = 1.0), accessScore = 19/26 -> score = 0.65*(19/26) + 0.35 = 0.825
    // x (catalogIndex 1): addedAt = NOW - 14d (addedScore = 0.5), accessScore = 1.0 (at NOW) -> score = 0.65 + 0.175 = 0.825
    // x has higher lastAccessAt so x must win over y despite later catalogIndex!
    const yDelta = -accessTau * Math.log(19 / 26);
    const subsTieAccess = [
      { id: 'y', addedAt: NOW },
      { id: 'x', addedAt: NOW - 14 * DAY_MS },
    ];
    const byAccess = shelfOrderMod.sortShelfSubjects(subsTieAccess, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map([
        ['y', NOW - yDelta],
        ['x', NOW],
      ]),
      nowMs: NOW,
    });
    assert.equal(ids(byAccess), 'x,y');

    // Identical score AND identical lastAccessAt -> catalogIndex ascending
    const subsTieCatalog = [
      { id: 'first', addedAt: NOW - 7 * DAY_MS },
      { id: 'second', addedAt: NOW - 7 * DAY_MS },
    ];
    const byCatalog = shelfOrderMod.sortShelfSubjects(subsTieCatalog, {
      mode: 'recent',
      customOrder: [],
      pinned: [],
      lastActivityAt: new Map([
        ['first', NOW - 2 * DAY_MS],
        ['second', NOW - 2 * DAY_MS],
      ]),
      nowMs: NOW,
    });
    assert.equal(ids(byCatalog), 'first,second');
  });

  test('keeps pinned, custom, and default semantics 100% intact', () => {
    const subs = [
      { id: 'a', addedAt: NOW - 30 * DAY_MS },
      { id: 'b', addedAt: NOW - 20 * DAY_MS },
      { id: 'c', addedAt: NOW - 10 * DAY_MS },
      { id: 'd', addedAt: NOW },
    ];

    // pinned stays first in pinned order under recent, rest sorted by dual-weight
    const recentPinned = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'recent',
      customOrder: [],
      pinned: ['b', 'gone', 'a', 'b'],
      lastActivityAt: new Map([['c', NOW]]),
      nowMs: NOW,
    });
    assert.equal(ids(recentPinned), 'b,a,c,d');

    // custom honors customOrder + pinned, ignores gone IDs, appends remaining in catalog order
    const custom = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'custom',
      customOrder: ['c', 'gone', 'a'],
      pinned: ['d'],
      lastActivityAt: new Map([['b', NOW]]),
      nowMs: NOW,
    });
    assert.equal(ids(custom), 'd,c,a,b');

    // default keeps exact catalog order and ignores pinned/activity/visits/addedAt
    const def = shelfOrderMod.sortShelfSubjects(subs, {
      mode: 'default',
      customOrder: ['d'],
      pinned: ['d', 'c'],
      lastActivityAt: new Map([['d', NOW]]),
      lastVisitedAt: new Map([['c', NOW]]),
      nowMs: NOW,
    });
    assert.equal(ids(def), 'a,b,c,d');
  });
});

describe('shelf-order local subject visit-history helpers', () => {
  test('exports storage key and reads/records visits safely with sanitization and 64-entry cap', () => {
    assert.equal(shelfOrderMod.SUBJECT_VISITS_STORAGE_KEY, 'eh_subject_visits_v1');
    assert.equal(typeof shelfOrderMod.readSubjectVisits, 'function');
    assert.equal(typeof shelfOrderMod.recordSubjectVisit, 'function');

    const storage = new MemoryStorage();
    assert.deepEqual(shelfOrderMod.readSubjectVisits(storage), {});

    const afterFirst = shelfOrderMod.recordSubjectVisit(' sqt ', 1_700_000_001_000, storage);
    assert.deepEqual(afterFirst, { sqt: 1_700_000_001_000 });
    assert.deepEqual(shelfOrderMod.readSubjectVisits(storage), { sqt: 1_700_000_001_000 });

    const afterSecond = shelfOrderMod.recordSubjectVisit('coa', 1_700_000_002_000, storage);
    assert.deepEqual(afterSecond, {
      coa: 1_700_000_002_000,
      sqt: 1_700_000_001_000,
    });

    // Blank / invalid IDs are ignored
    const afterBlank = shelfOrderMod.recordSubjectVisit('   ', 1_700_000_003_000, storage);
    assert.deepEqual(afterBlank, {
      coa: 1_700_000_002_000,
      sqt: 1_700_000_001_000,
    });

    // Corrupt / dirty persisted JSON is safely handled and sanitized
    storage.setItem(shelfOrderMod.SUBJECT_VISITS_STORAGE_KEY, '{broken json');
    assert.deepEqual(shelfOrderMod.readSubjectVisits(storage), {});

    storage.setItem(shelfOrderMod.SUBJECT_VISITS_STORAGE_KEY, JSON.stringify(['not', 'an', 'object']));
    assert.deepEqual(shelfOrderMod.readSubjectVisits(storage), {});

    storage.setItem(
      shelfOrderMod.SUBJECT_VISITS_STORAGE_KEY,
      JSON.stringify({
        ' good ': 5000,
        zero: 0,
        neg: -10,
        str: '1234',
        '': 9999,
      })
    );
    assert.deepEqual(shelfOrderMod.readSubjectVisits(storage), { good: 5000 });

    // Caps to max 64 entries, retaining the 64 most recent visits
    const cappedStorage = new MemoryStorage();
    let latest = {};
    for (let i = 1; i <= 70; i += 1) {
      latest = shelfOrderMod.recordSubjectVisit(`sub-${i}`, 1_700_000_000_000 + i * 1000, cappedStorage);
    }
    const keys = Object.keys(latest);
    assert.equal(keys.length, 64);
    assert.equal('sub-70' in latest, true);
    assert.equal('sub-7' in latest, true);
    assert.equal('sub-6' in latest, false);
    assert.equal('sub-1' in latest, false);
    assert.equal(Object.keys(shelfOrderMod.readSubjectVisits(cappedStorage)).length, 64);

    // Null / restricted storage never throws
    assert.deepEqual(shelfOrderMod.readSubjectVisits(null), {});
    assert.deepEqual(shelfOrderMod.recordSubjectVisit('cloud', 1_700_000_010_000, null), {
      cloud: 1_700_000_010_000,
    });
    const throwing = new ThrowingStorage();
    assert.deepEqual(shelfOrderMod.readSubjectVisits(throwing), {});
    assert.deepEqual(shelfOrderMod.recordSubjectVisit('cloud', 1_700_000_010_000, throwing), {
      cloud: 1_700_000_010_000,
    });
  });
});

describe('SyncStore shelfViewMode persistence, sanitization & sync', () => {
  test('createDefaultFilter omits shelfViewMode', () => {
    const def = syncMod.createDefaultFilter();
    assert.equal(def.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in def, false);
  });

  test('persists explicit 3-layout modes, maps legacy grid to spines, strips invalid values, and omits key when cleared', async () => {
    const storage = new MemoryStorage();
    const store = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      autoAttachListeners: false,
    });
    await store.ready;

    assert.equal('shelfViewMode' in store.settings.filter, false);

    store.updateFilter({ shelfViewMode: 'spines' });
    assert.equal(store.settings.filter.shelfViewMode, 'spines');

    // Hydrate a second store from the same local storage
    const hydrated = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      autoAttachListeners: false,
    });
    await hydrated.ready;
    assert.equal(hydrated.settings.filter.shelfViewMode, 'spines');

    // Stack mode persists cleanly
    hydrated.updateFilter({ shelfViewMode: 'stack' });
    assert.equal(hydrated.settings.filter.shelfViewMode, 'stack');

    // Legacy 'grid' maps smoothly to 'spines'
    hydrated.updateSettings({
      filter: { ...hydrated.settings.filter, shelfViewMode: 'grid' },
    });
    assert.equal(hydrated.settings.filter.shelfViewMode, 'spines');

    // Invalid values passed to updateFilter/updateSettings are stripped and omitted
    hydrated.updateSettings({
      filter: { ...hydrated.settings.filter, shelfViewMode: '3d' },
    });
    assert.equal(hydrated.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in hydrated.settings.filter, false);

    // Explicit value -> reset back to undefined clears & persists cleanly
    hydrated.updateFilter({ shelfViewMode: 'carousel' });
    assert.equal(hydrated.settings.filter.shelfViewMode, 'carousel');
    hydrated.updateFilter({ shelfViewMode: undefined });
    assert.equal(hydrated.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in hydrated.settings.filter, false);

    const hydratedAfterReset = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      autoAttachListeners: false,
    });
    await hydratedAfterReset.ready;
    assert.equal(hydratedAfterReset.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in hydratedAfterReset.settings.filter, false);

    store.destroy();
    hydrated.destroy();
    hydratedAfterReset.destroy();
  });

  test('syncs explicit shelfViewMode, reset-to-undefined, and legacy remote grid -> spines cleanly', async () => {
    const storage = new MemoryStorage();
    const syncPayloads = [];
    let remoteSettings = null;
    let clock = 50_000;

    const mockFetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (url.endsWith('/api/auth/login')) {
        return jsonResponse({
          user: { id: 12, username: 'reader', displayName: 'Reader', role: 'user' },
        });
      }
      if (url.endsWith('/api/sync')) {
        syncPayloads.push(body);
        if (body.settings) {
          remoteSettings = {
            ...syncMod.createDefaultSettings(),
            ...remoteSettings,
            ...body.settings,
            filter: body.settings.filter ?? remoteSettings?.filter ?? syncFilterMod.defaultFilter(),
            updatedAt: body.settings.updatedAt ?? clock,
          };
        }
        return jsonResponse(syncPage(body, remoteSettings));
      }
      return jsonResponse({ error: 'Not Found' }, 404);
    };

    const store = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      autoAttachListeners: false,
      now: () => (clock += 10),
      fetch: mockFetch,
    });

    const login = await store.login('reader', 'secret');
    assert.equal(login.ok, true);

    store.updateFilter({ shelfViewMode: 'stack' });
    assert.equal(store.hasPendingSync, true);
    assert.equal(await store.syncNow('manual'), true);
    assert.equal(syncPayloads.at(-1).settings.filter.shelfViewMode, 'stack');
    assert.equal(store.hasPendingSync, false);

    // Resetting only shelfViewMode back to undefined must still register as a change and sync
    store.updateFilter({ shelfViewMode: undefined });
    assert.equal(store.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store.settings.filter, false);
    assert.equal(store.hasPendingSync, true);
    assert.equal(await store.syncNow('manual'), true);
    assert.equal('shelfViewMode' in syncPayloads.at(-1).settings.filter, false);
    assert.equal(store.hasPendingSync, false);

    // Pulling legacy remote settings with shelfViewMode='grid' migrates cleanly to 'spines'
    remoteSettings = {
      answerFormat: 'points',
      theme: 'light',
      lastExamId: null,
      lastMode: null,
      lastQid: null,
      filter: {
        includeTypes: [],
        excludeTypes: [],
        topics: [],
        skipMastered: false,
        shelfViewMode: 'grid',
      },
      updatedAt: clock + 250,
    };
    assert.equal(await store.syncNow('manual'), true);
    assert.equal(store.settings.filter.shelfViewMode, 'spines');

    // Pulling legacy remote settings (missing shelfViewMode) keeps key omitted
    remoteSettings = {
      answerFormat: 'points',
      theme: 'light',
      lastExamId: null,
      lastMode: null,
      lastQid: null,
      filter: {
        includeTypes: [],
        excludeTypes: [],
        topics: [],
        skipMastered: false,
      },
      updatedAt: clock + 500,
    };
    assert.equal(await store.syncNow('manual'), true);
    assert.equal(store.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store.settings.filter, false);

    store.destroy();
  });

  test('in-flight afterAck preserves concurrent shelfViewMode reset when unrelated filter edit is acked', async () => {
    const storage = new MemoryStorage();
    const syncPayloads = [];
    let clock = 80_000;
    let releaseFirstEdit = null;
    let holdNextSync = false;
    let remoteSettings = {
      ...syncMod.createDefaultSettings(),
      filter: { ...syncFilterMod.defaultFilter(), batchSize: 10, shelfViewMode: 'spines' },
      updatedAt: 79_000,
    };

    const mockFetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (url.endsWith('/api/auth/login')) {
        return jsonResponse({
          user: { id: 21, username: 'inflight', displayName: 'Inflight', role: 'user' },
        });
      }
      if (url.endsWith('/api/sync')) {
        syncPayloads.push(body);
        if (holdNextSync) {
          holdNextSync = false;
          await new Promise((resolve) => {
            releaseFirstEdit = resolve;
          });
        }
        if (body.settings) {
          remoteSettings = {
            ...remoteSettings,
            ...body.settings,
            filter: body.settings.filter ?? remoteSettings.filter,
            updatedAt: body.settings.updatedAt ?? clock,
          };
        }
        return jsonResponse(syncPage(body, remoteSettings));
      }
      return jsonResponse({ error: 'Not Found' }, 404);
    };

    const store = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      debounceMs: 60_000,
      autoAttachListeners: false,
      now: () => (clock += 10),
      fetch: mockFetch,
    });

    assert.equal((await store.login('inflight', 'secret')).ok, true);
    assert.equal(store.settings.filter.shelfViewMode, 'spines');

    // Start syncing an unrelated filter change (batchSize: 20) while shelfViewMode is still 'spines'
    store.updateFilter({ batchSize: 20 });
    holdNextSync = true;
    const inFlight = store.syncNow('manual');
    // Wait a tick so Request 1 is in flight with sent.filter = { batchSize: 20 }
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof releaseFirstEdit, 'function');

    // While Request 1 is in flight, reset shelfViewMode back to undefined
    store.updateFilter({ shelfViewMode: undefined });
    assert.equal(store.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store.settings.filter, false);

    // Release Request 1 (server replies with batchSize: 20 and stale shelfViewMode: 'spines')
    releaseFirstEdit();
    assert.equal(await inFlight, true);

    // Local reset must NOT be dropped by afterAck or reverted to 'spines'
    assert.equal(store.settings.filter.batchSize, 20);
    assert.equal(store.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store.settings.filter, false);
    assert.equal(store.hasPendingSync, true);

    // Subsequent sync pushes the cleared filter and settles cleanly
    assert.equal(await store.syncNow('manual'), true);
    assert.equal('shelfViewMode' in syncPayloads.at(-1).settings.filter, false);
    assert.equal(store.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store.settings.filter, false);
    assert.equal(store.hasPendingSync, false);

    store.destroy();
  });

  test('offline shelfViewMode reset survives JSON storage reload and remote conflict rebase', async () => {
    const storage = new MemoryStorage();
    const syncPayloads = [];
    let clock = 90_000;
    let remoteSettings = {
      ...syncMod.createDefaultSettings(),
      theme: 'light',
      filter: { ...syncFilterMod.defaultFilter(), shelfViewMode: 'stack' },
      updatedAt: 89_000,
    };

    const makeFetch = () => async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (url.endsWith('/api/auth/login')) {
        return jsonResponse({
          user: { id: 22, username: 'rebase', displayName: 'Rebase', role: 'user' },
        });
      }
      if (url.endsWith('/api/sync')) {
        syncPayloads.push(body);
        if (body.settings) {
          if (body.settingsBase !== remoteSettings.updatedAt) {
            return jsonResponse({
              ...syncPage(body, remoteSettings),
              settingsApplied: false,
            });
          }
          remoteSettings = {
            ...remoteSettings,
            ...body.settings,
            filter: body.settings.filter ?? remoteSettings.filter,
            updatedAt: body.settings.updatedAt ?? clock,
          };
        }
        return jsonResponse(syncPage(body, remoteSettings));
      }
      return jsonResponse({ error: 'Not Found' }, 404);
    };

    const store1 = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      debounceMs: 60_000,
      autoAttachListeners: false,
      now: () => (clock += 10),
      fetch: makeFetch(),
    });

    assert.equal((await store1.login('rebase', 'secret')).ok, true);
    assert.equal(store1.settings.filter.shelfViewMode, 'stack');

    // Reset shelfViewMode offline (persisted to JSON-backed InjectedSyncStorage, not yet pushed)
    store1.updateFilter({ shelfViewMode: undefined });
    assert.equal(store1.settings.filter.shelfViewMode, undefined);
    assert.equal(store1.hasPendingSync, true);
    store1.destroy();

    // Another device updates theme='dark' on the server while keeping shelfViewMode='stack'
    remoteSettings = {
      ...remoteSettings,
      theme: 'dark',
      filter: { ...remoteSettings.filter, shelfViewMode: 'stack' },
      updatedAt: 95_000,
    };

    // Reload a fresh SyncStore from storage and sync (triggers settingsApplied: false conflict rebase)
    const store2 = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      debounceMs: 60_000,
      autoAttachListeners: false,
      now: () => (clock += 10),
      fetch: makeFetch(),
    });
    await store2.ready;
    assert.equal(store2.settings.filter.shelfViewMode, undefined);
    assert.equal(store2.hasPendingSync, true);

    store2.user = { id: 22, username: 'rebase', displayName: 'Rebase', role: 'user' };
    assert.equal(await store2.syncNow('manual'), true);

    // Must adopt remote theme='dark' while preserving the offline shelfViewMode reset
    assert.equal(store2.settings.theme, 'dark');
    assert.equal(store2.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store2.settings.filter, false);
    assert.equal('shelfViewMode' in syncPayloads.at(-1).settings.filter, false);
    assert.equal('shelfViewMode' in remoteSettings.filter, false);
    assert.equal(store2.hasPendingSync, false);

    store2.destroy();
  });
});
