import { timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// 管理员回归还需读取静态资源。只处理本项目测试用到的路径和 _headers 缓存规则。
function localAssets() {
  const rules = readFileSync('public/_headers', 'utf8').trim().split(/\n\s*\n/).map(block => ({
    pattern: block.split('\n')[0], cache: block.match(/Cache-Control: (.+)/i)?.[1],
  }));
  return { async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!/^\/(banks|images)\/[\w./-]+$/.test(path)) return new Response(null, { status: 404 });
    const headers = new Headers({ 'Content-Type': path.endsWith('.json') ? 'application/json' : 'image/webp' });
    for (const { pattern, cache } of rules) {
      if (cache && matchesGlob(path, pattern)) headers.set('Cache-Control', cache);
    }
    try { return new Response(readFileSync('public' + path), { headers }); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return new Response(null, { status: 404 });
    }
  } };
}

let registered = false;
export function registerWorkerImports() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
      if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
        if (specifier.endsWith('.sql')) {
          const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
          return { shortCircuit: true, url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)) };
        }
        if (specifier.endsWith('.json')) return next(specifier, context);
        if (!specifier.endsWith('.ts')) return next(specifier + '.ts', context);
      }
      return next(specifier, context);
    },
  });
}

// 仅用于无法监听本地端口的 Node 24 沙箱。和 test-audit-batch1 一样运行真实路由、鉴权与 SQL。
export async function localWorker(bindings = {}) {
  crypto.subtle.timingSafeEqual ??= timingSafeEqual;
  registerWorkerImports();
  const { default: app } = await import('../src/worker/index.ts');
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
  const env = { DB: db, ASSETS: localAssets(), ...bindings };
  return { worker: { fetch: (url, init) => app.request(url, init, env) }, db, close: () => sqlite.close() };
}
