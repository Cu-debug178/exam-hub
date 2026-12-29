import { timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Node 24 离线运行真实 Worker。仅替换 DO 基类、D1 传输层和静态资源绑定，不启动监听端口。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      if (specifier.endsWith('.sql')) {
        const sql = readFileSync(new URL(specifier, context.parentURL), 'utf8');
        return { shortCircuit: true, url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(sql)) };
      }
      if (specifier.endsWith('.json')) return next(specifier, context);
      if (specifier.endsWith('.json')) return next(specifier, context);
      if (!specifier.endsWith('.ts')) return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const app = (await import('../src/worker/index.ts')).default;
const contentTypes = { '.json': 'application/json', '.webp': 'image/webp', '.html': 'text/html' };

export function createWorkerFixture(bindings = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const statements = [];
  const assets = [];
  const DB = {
    prepare(sql) {
      let args = [];
      function prepare() {
        statements.push({ sql, args });
        return sqlite.prepare(sql);
      }
      return {
        bind(...params) { args = params; return this; },
        async run() { const info = prepare().run(...args); return { meta: { changes: info.changes } }; },
        execute() {
          const results = prepare().all(...args);
          return { results, meta: { changes: sqlite.prepare('SELECT changes() AS n').get().n } };
        },
        async all() { return this.execute(); },
        async first(column) {
          const row = prepare().get(...args);
          return (column ? row?.[column] : row) ?? null;
        },
        raw() { const stmt = prepare(); stmt.setReturnArrays(true); return stmt.all(...args); },
      };
    },
    async batch(queries) {
      sqlite.exec('BEGIN');
      try {
        const result = queries.map((query) => query.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const ASSETS = {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      assets.push(pathname);
      if (bindings.ASSETS) return bindings.ASSETS.fetch(request);
      try {
        const content = readFileSync('dist/client' + pathname);
        const headers = new Headers({ 'Content-Type': contentTypes[extname(pathname)] ?? 'application/octet-stream' });
        for (const line of readFileSync('dist/client/_headers', 'utf8').trim().split(/\n\n/)) {
          const [pattern, ...rules] = line.split('\n');
          if (!new RegExp('^' + pattern.replaceAll('.', '\\.').replaceAll('*', '[^/]*') + '$').test(pathname)) continue;
          for (const rule of rules.map((r) => r.trim()).filter(Boolean)) {
            if (rule.startsWith('! ')) headers.delete(rule.slice(2));
            else headers.set(...rule.split(': '));
          }
        }
        return new Response(content, { headers });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return new Response(null, { status: 404 });
      }
    },
  };
  const env = { DB, ...bindings, ASSETS };
  function migrate() {
    for (const file of readdirSync('drizzle/migrations').filter((f) => f.endsWith('.sql')).sort()) {
      sqlite.exec(readFileSync('drizzle/migrations/' + file, 'utf8'));
    }
  }
  async function request(path, init) {
    const pending = [];
    const response = await app.request(path, init, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
    return response;
  }
  return { request, sqlite, env, statements, assets, migrate };
}
