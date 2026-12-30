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

  test('validateFilterConfig accepts carousel and grid', () => {
    const carousel = syncFilterMod.validateFilterConfig({
      ...baseFilter,
      shelfViewMode: 'carousel',
    });
    assert.equal(carousel.ok, true);
    assert.equal(carousel.value.shelfViewMode, 'carousel');

    const grid = syncFilterMod.validateFilterConfig({
      ...baseFilter,
      shelfViewMode: 'grid',
    });
    assert.equal(grid.ok, true);
    assert.equal(grid.value.shelfViewMode, 'grid');
  });

  test('validateFilterConfig rejects invalid shelfViewMode values', () => {
    for (const bad of ['3d', 'list', '', null, 123, true, {}, ['grid']]) {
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

  test('deserializeFilter preserves valid shelfViewMode and falls back on invalid value', () => {
    const valid = syncFilterMod.deserializeFilter(
      JSON.stringify({ ...baseFilter, shelfViewMode: 'grid' })
    );
    assert.equal(valid.shelfViewMode, 'grid');

    const invalid = syncFilterMod.deserializeFilter(
      JSON.stringify({ ...baseFilter, shelfViewMode: '3d' })
    );
    assert.equal(invalid.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in invalid, false);
  });
});

describe('shelf-order shelfViewMode sanitization & e-ink resolution', () => {
  test('sanitizeShelfViewMode keeps valid modes and strips everything else to undefined', () => {
    assert.equal(typeof shelfOrderMod.sanitizeShelfViewMode, 'function');
    assert.equal(shelfOrderMod.sanitizeShelfViewMode('carousel'), 'carousel');
    assert.equal(shelfOrderMod.sanitizeShelfViewMode('grid'), 'grid');

    for (const bad of [undefined, null, '', 'list', '3d', 'GRID', 123, false, {}, []]) {
      assert.equal(
        shelfOrderMod.sanitizeShelfViewMode(bad),
        undefined,
        `expected sanitizeShelfViewMode(${JSON.stringify(bad)}) to be undefined`
      );
    }
  });

  test('resolveShelfViewMode applies e-ink fallback only when mode is undefined', () => {
    assert.equal(typeof shelfOrderMod.resolveShelfViewMode, 'function');
    assert.equal(shelfOrderMod.resolveShelfViewMode(undefined, false), 'carousel');
    assert.equal(shelfOrderMod.resolveShelfViewMode(undefined, true), 'grid');
    assert.equal(shelfOrderMod.resolveShelfViewMode('carousel', true), 'carousel');
    assert.equal(shelfOrderMod.resolveShelfViewMode('carousel', false), 'carousel');
    assert.equal(shelfOrderMod.resolveShelfViewMode('grid', false), 'grid');
    assert.equal(shelfOrderMod.resolveShelfViewMode('grid', true), 'grid');
  });
});

describe('SyncStore shelfViewMode persistence, sanitization & sync', () => {
  test('createDefaultFilter omits shelfViewMode', () => {
    const def = syncMod.createDefaultFilter();
    assert.equal(def.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in def, false);
  });

  test('persists explicit shelfViewMode, strips invalid values, and omits key when cleared', async () => {
    const storage = new MemoryStorage();
    const store = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      autoAttachListeners: false,
    });
    await store.ready;

    assert.equal('shelfViewMode' in store.settings.filter, false);

    store.updateFilter({ shelfViewMode: 'grid' });
    assert.equal(store.settings.filter.shelfViewMode, 'grid');

    // Hydrate a second store from the same local storage
    const hydrated = syncMod.createSyncStore({
      storage,
      documentTarget: null,
      windowTarget: null,
      autoAttachListeners: false,
    });
    await hydrated.ready;
    assert.equal(hydrated.settings.filter.shelfViewMode, 'grid');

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

  test('syncs explicit shelfViewMode and reset-to-undefined to cloud without leaking undefined key', async () => {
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

    store.updateFilter({ shelfViewMode: 'grid' });
    assert.equal(store.hasPendingSync, true);
    assert.equal(await store.syncNow('manual'), true);
    assert.equal(syncPayloads.at(-1).settings.filter.shelfViewMode, 'grid');
    assert.equal(store.hasPendingSync, false);

    // Resetting only shelfViewMode back to undefined must still register as a change and sync
    store.updateFilter({ shelfViewMode: undefined });
    assert.equal(store.settings.filter.shelfViewMode, undefined);
    assert.equal('shelfViewMode' in store.settings.filter, false);
    assert.equal(store.hasPendingSync, true);
    assert.equal(await store.syncNow('manual'), true);
    assert.equal('shelfViewMode' in syncPayloads.at(-1).settings.filter, false);
    assert.equal(store.hasPendingSync, false);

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
      filter: { ...syncFilterMod.defaultFilter(), batchSize: 10, shelfViewMode: 'grid' },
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
    assert.equal(store.settings.filter.shelfViewMode, 'grid');

    // Start syncing an unrelated filter change (batchSize: 20) while shelfViewMode is still 'grid'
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

    // Release Request 1 (server replies with batchSize: 20 and stale shelfViewMode: 'grid')
    releaseFirstEdit();
    assert.equal(await inFlight, true);

    // Local reset must NOT be dropped by afterAck or reverted to 'grid'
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
      filter: { ...syncFilterMod.defaultFilter(), shelfViewMode: 'grid' },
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
    assert.equal(store1.settings.filter.shelfViewMode, 'grid');

    // Reset shelfViewMode offline (persisted to JSON-backed InjectedSyncStorage, not yet pushed)
    store1.updateFilter({ shelfViewMode: undefined });
    assert.equal(store1.settings.filter.shelfViewMode, undefined);
    assert.equal(store1.hasPendingSync, true);
    store1.destroy();

    // Another device updates theme='dark' on the server while keeping shelfViewMode='grid'
    remoteSettings = {
      ...remoteSettings,
      theme: 'dark',
      filter: { ...remoteSettings.filter, shelfViewMode: 'grid' },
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
