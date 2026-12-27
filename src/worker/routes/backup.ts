import { Hono } from 'hono';
import { isPlainObject } from '../../shared/validation';
import {
  getBackupStatus, loadBackupConfig, replayBackups, saveBackupConfig, testBackupProvider, validateBackupConfig,
} from '../lib/backup-stash';
import type { WorkerAppEnv } from '../types';

const unavailable = { error: '未绑定 OPS_KV，仅启用本地队列' };

// 仅挂在 protectedAdminRoutes 下。所有操作均无需查询或更新 D1 配置表。
export const adminBackupRoutes = new Hono<WorkerAppEnv>()
  .get('/', async c => c.json(await getBackupStatus(c.env.OPS_KV)))
  .put('/config', async c => {
    const kv = c.env.OPS_KV;
    if (!kv) return c.json(unavailable, 503);
    const parsed = validateBackupConfig(await c.req.json().catch(() => null));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    await saveBackupConfig(kv, parsed.value);
    return c.json(parsed.value);
  })
  .post('/test', async c => {
    const kv = c.env.OPS_KV;
    if (!kv) return c.json(unavailable, 503);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || typeof body.name !== 'string') return c.json({ error: '请指定备份方式' }, 400);
    // 探针只访问已保存的端点，忽略请求中自带的 URL 和密钥名。
    const provider = (await loadBackupConfig(kv)).providers.find(p => p.name === body.name);
    if (!provider) return c.json({ error: '未找到此备份方式，请刷新后重试' }, 404);
    return c.json(await testBackupProvider(c.env, provider));
  })
  .post('/replay', async c => {
    const kv = c.env.OPS_KV;
    if (!kv) return c.json(unavailable, 503);
    const cursor = c.req.query('cursor');
    return c.json(await replayBackups(kv, c.env.DB, cursor));
  });
