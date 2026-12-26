import { registerHooks } from 'node:module';
import { createWorkerFixture } from './offline-worker.mjs';

// 同步测试用 Wrangler 的真实拆分规则验证 0015 触发器，离线模式只替换启动器。
export { unstable_splitSqlQuery } from 'wrangler';

// 仅在显式 --import ./scripts/offline-wrangler.mjs 时替换测试启动器。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'wrangler' && context.parentURL?.includes('/scripts/test-')) {
      return { shortCircuit: true, url: import.meta.url };
    }
    return next(specifier, context);
  },
});

export function createTestHarness({ workers }) {
  const fixture = createWorkerFixture(workers[0].secrets);
  return {
    async listen() {},
    close: () => fixture.sqlite.close(),
    getWorker: () => ({
      applyD1Migrations: fixture.migrate, getEnv: () => fixture.env, fetch: fixture.request,
    }),
  };
}
