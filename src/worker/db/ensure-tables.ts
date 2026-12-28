// 只用于不含触发器、字符串内分号的幂等迁移。每个绑定共享一次初始化，
// 同时到达的首批请求等待同一批 D1 语句，失败则允许下一次请求重试。
export function tableInitializer(migration: string) {
  const statements = migration.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
  const ready = new WeakMap<D1Database, Promise<void>>();
  async function initialize(db: D1Database) {
    await db.batch(statements.map(sql => db.prepare(sql)));
  }

  return function ensure(db: D1Database): Promise<void> {
    let pending = ready.get(db);
    if (!pending) {
      pending = initialize(db).catch(error => {
        ready.delete(db);
        throw error;
      });
      ready.set(db, pending);
    }
    return pending;
  };
}
