import { timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// Node 24 离线运行真实 Hono / Drizzle 路由。SQLite 逐句准备并在同一事务中执行 D1 batch。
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
crypto.subtle.timingSafeEqual ??= timingSafeEqual;
export const sqlite = new DatabaseSync(':memory:');
export const db = {
  prepare(sql) {
    let args = [];
    return {
      bind(...params) { args = params; return this; },
      async run() { return { meta: sqlite.prepare(sql).run(...args) }; },
      async first(column) {
        const row = sqlite.prepare(sql).get(...args);
        return (column ? row?.[column] : row) ?? null;
      },
      execute() {
        const results = sqlite.prepare(sql).all(...args);
        // D1 按语句返回影响行数，必须在 batch 的下一条写入前读取。
        return { results, meta: { changes: sqlite.prepare('SELECT changes() AS n').get().n } };
      },
      async all() { return this.execute(); },
      raw() { const stmt = sqlite.prepare(sql); stmt.setReturnArrays(true); return stmt.all(...args); },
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

export function migrate() {
  for (const file of readdirSync('drizzle/migrations').filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync('drizzle/migrations/' + file, 'utf8'));
  }
}

// 无法监听本地端口的沙箱使用构建产物，读取项目实际的 _headers 规则。
export async function offlineWorker(secret) {
  migrate();
  const { default: app } = await import('../src/worker/index.ts');
  const rules = readFileSync('dist/client/_headers', 'utf8').trim().split(/\n\n+/);
  const env = {
    ADMIN_SECRET: secret, DB: db,
    ASSETS: { async fetch(request) {
      const path = new URL(request.url).pathname;
      const headers = new Headers({ 'Content-Type': path.endsWith('.json') ? 'application/json' : 'image/webp' });
      for (const rule of rules) {
        const [pattern, ...lines] = rule.split('\n');
        if (!path.match(new RegExp('^' + pattern.replaceAll('.', '\\.').replace('*', '.*') + '$'))) continue;
        for (const line of lines) {
          if (line.trim().startsWith('!')) headers.delete(line.trim().slice(1).trim());
          else {
            const [name, value] = line.trim().split(': ');
            headers.set(name, value);
          }
        }
      }
      try { return new Response(readFileSync('dist/client' + path), { headers }); }
      catch (err) { if (err.code === 'ENOENT') return new Response(null, { status: 404 }); throw err; }
    } },
  };
  return { env, fetch: (path, init) => app.request(path, init, env) };
}
