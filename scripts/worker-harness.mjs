import { timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// 管理员回归还需读取静态资源。只处理本项目测试用到的路径和 _headers 缓存规则。
function localAssets() {
  const rules = readFileSync('dist/client/_headers', 'utf8').replaceAll('\r', '').trim().split(/\n\s*\n/).map(block => ({
    pattern: block.split('\n')[0], cache: block.match(/Cache-Control: (.+)/i)?.[1],
  }));
  return { async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!/^\/(banks|images)\/[\w./-]+$/.test(path)) return new Response(null, { status: 404 });
    const headers = new Headers({ 'Content-Type': path.endsWith('.json') ? 'application/json' : 'image/webp' });
    for (const { pattern, cache } of rules) {
      if (cache && matchesGlob(path, pattern)) headers.set('Cache-Control', cache);
    }
    try { return new Response(readFileSync('dist/client' + path), { headers }); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return new Response(null, { status: 404 });
    }
  } };
}

let instance = 0;
function registerWorkerImports() {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
      const scope = context.parentURL?.match(/\.ts(\?worker=\d+)$/)?.[1];
      if (scope && specifier.startsWith('.')) {
        if (specifier.endsWith('.sql')) {
          const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
          return { shortCircuit: true, url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)) };
        }
        if (specifier.endsWith('.json')) return next(specifier, context);
        const path = specifier.endsWith('.ts') ? specifier : specifier + '.ts';
        return next(path + scope, context);
      }
      return next(specifier, context);
    },
  });
}

// 仅用于无法监听本地端口的 Node 24 沙箱。和 test-audit-batch1 一样运行真实路由、鉴权与 SQL。
async function localWorker(bindings) {
  crypto.subtle.timingSafeEqual ??= timingSafeEqual;
  // 每个临时库配独立模块实例，目录等模块级缓存不能从前一个测试泄漏。
  if (!instance) registerWorkerImports();
  const scope = ++instance;
  const workerMod = await import('../src/worker/index.ts?worker=' + scope);
  const { default: app, BackupCoordinator } = workerMod;
  const sqlite = new DatabaseSync(':memory:');
  for (const name of readdirSync('drizzle/migrations').filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync('drizzle/migrations/' + name, 'utf8'));
  }
  const db = {
    prepare(sql) {
      let args = [];
      return {
        bind(...params) {
          // node:sqlite 把 ?1、?2 当作具名参数，D1 则按位置绑定。
          args = /\?\d/.test(sql) ? [Object.fromEntries(params.map((v, i) => ['?' + (i + 1), v]))] : params;
          return this;
        },
        execute() {
          const results = sqlite.prepare(sql).all(...args);
          return { results, meta: { changes: sqlite.prepare('SELECT changes() AS n').get().n } };
        },
        async run() { return this.execute(); },
        async all() { return this.execute(); },
        async first(key) { const row = this.execute().results[0]; return (key ? row?.[key] : row) ?? null; },
        raw() { const stmt = sqlite.prepare(sql); stmt.setReturnArrays(true); return stmt.all(...args); },
      };
    },
    async batch(queries) {
      sqlite.exec('BEGIN');
      try {
        const result = queries.map(q => q.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { DB: db, ASSETS: localAssets() };
  const doInstances = new Map();
  env.BACKUP_COORDINATOR = {
    idFromName: (name) => name,
    get: (name) => {
      let inst = doInstances.get(name);
      if (!inst) {
        const storage = new Map();
        let alarmAt = null;
        inst = new BackupCoordinator();
        inst.env = env;
        inst.ctx = {
          blockConcurrencyWhile: (task) => task(),
          storage: {
            async get(k) {
              if (Array.isArray(k)) return new Map(k.filter((key) => storage.has(key)).map((key) => [key, structuredClone(storage.get(key))]));
              return structuredClone(storage.get(k));
            },
            async put(k, v) { storage.set(k, structuredClone(v)); },
            async delete(k) {
              if (Array.isArray(k)) {
                let n = 0;
                for (const item of k) if (storage.delete(item)) n += 1;
                return n;
              }
              return storage.delete(k);
            },
            async list({ prefix = '', limit } = {}) {
              const entries = [...storage.entries()].filter(([key]) => key.startsWith(prefix));
              return new Map((typeof limit === 'number' ? entries.slice(0, limit) : entries).map(([k, v]) => [k, structuredClone(v)]));
            },
            async setAlarm(ts) { alarmAt = ts; },
            async getAlarm() { return alarmAt; },
            async deleteAlarm() { alarmAt = null; },
          },
        };
        doInstances.set(name, inst);
      }
      return {
        fetch: (url, init) => inst.fetch(new Request(url, init)),
      };
    },
  };
  Object.assign(env, bindings);
  const worker = {
    async fetch(url, init) {
      const pending = [];
      const response = await app.request(url, init, env, { waitUntil: task => pending.push(task) });
      await Promise.all(pending);
      return response;
    },
  };
  return { worker, db, close: () => sqlite.close() };
}

// 直接运行时保留 Wrangler 的临时 D1。无端口验收在启动前选定 SQLite，不能把失败重试成通过。
export async function startTestWorker(secrets = {}) {
  if (process.env.EXAM_HUB_OFFLINE === '1') {
    return localWorker(secrets);
  }

  const { createTestHarness } = await import('wrangler');
  const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc', secrets }] });
  try {
    const worker = server.getWorker();
    await server.listen();
    await worker.applyD1Migrations('DB');
    return { worker, db: (await worker.getEnv()).DB, close: () => server.close() };
  } catch (error) {
    await server.close();
    throw error;
  }
}
