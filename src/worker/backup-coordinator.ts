import { DurableObject } from 'cloudflare:workers';
import type {
  BackupProvider, BackupProviderResult, FullBackupFile, FullBackupStatus,
  QuestionStateRecord, UserSettingsRecord,
} from '../shared/types';
import type { WorkerBindings } from './types';
import { loadBackupConfig, postBackup, validateBackupConfig } from './lib/backup-stash';
import { backupTables } from './lib/backup-tables';
import { exportBatch, type ExportCursor } from './lib/backup-export';
import { getD1BudgetState } from './lib/d1-budget';
import { logWorkerError } from './lib/error-log';

// DO storage.put 的单值上限包含序列化开销，临时块预留 8 KiB。64 块拼成最多 7.5 MiB 的 KV 值。
const TEMP_BYTES = 120 * 1024;
const GROUP = 64;
const partKey = (id: string, part: number | 'manifest') => `backup_full:${id}:${part}`;
const tempKey = (index: number) => 'tmp:' + index;
const fail = (error: string, status: number) => Response.json({ error }, { status });

interface Job extends ExportCursor {
  trigger: 'manual' | 'cron';
  providers: BackupProvider[];
  results: BackupProviderResult[];
  chunks: number;
  hashes: string[];
}
interface State {
  job?: Job;
  last: FullBackupStatus['last'];
  files: (FullBackupFile & { hashes: string[] })[];
  garbage: { id: string; parts: number }[];
  clearTemp?: boolean;
}
function status(state: State): FullBackupStatus {
  return {
    lastFullBackupAt: state.last?.at ?? null, last: state.last, running: state.job?.file ?? null,
    files: state.files.map(({ hashes, ...file }) => file),
    cleanupPending: !!state.clearTemp || !!state.garbage.length,
  };
}
async function digest(data: ArrayBuffer) {
  const bytes = await crypto.subtle.digest('SHA-256', data);
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function coordinator(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('full-v1'));
}

/**
 * 管理员专用备用同步库（Cu 2026-12-30 定版：备用只让管理员使用）。
 * D1 写额度用完时，管理员的题态/设置先落这个 DO 实例并正常回执，
 * 普通用户仍走既有暂存+退避；额度恢复后由同步路由把这里的内容搬回 D1 并清空。
 * 与全量备份共用 BackupCoordinator 类、独立实例名，不需要新增 DO 迁移。
 */
export interface AdminFallbackState {
  changes: QuestionStateRecord[];
  settings: Partial<UserSettingsRecord> | null;
  resetGeneration: number;
}

const EMPTY_FALLBACK: AdminFallbackState = { changes: [], settings: null, resetGeneration: 0 };

function adminFallbackStub(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('admin-fallback-v1'));
}

export async function adminFallbackMerge(
  env: WorkerBindings, userId: number,
  body: { changes: QuestionStateRecord[]; settings?: Partial<UserSettingsRecord>; resetGeneration: number },
): Promise<AdminFallbackState | null> {
  const stub = adminFallbackStub(env);
  if (!stub) return null;
  try {
    const res = await stub.fetch('https://backup/admin-sync', {
      method: 'POST', body: JSON.stringify({ userId, ...body }),
    });
    return res.ok ? await res.json() as AdminFallbackState : null;
  } catch (err) {
    logWorkerError('backup-stash', err);
    return null;
  }
}

export async function adminFallbackPull(env: WorkerBindings, userId: number): Promise<AdminFallbackState> {
  const stub = adminFallbackStub(env);
  if (!stub) return EMPTY_FALLBACK;
  try {
    const res = await stub.fetch(`https://backup/admin-sync?userId=${userId}`);
    return res.ok ? await res.json() as AdminFallbackState : EMPTY_FALLBACK;
  } catch {
    return EMPTY_FALLBACK;
  }
}

export async function adminFallbackClear(env: WorkerBindings, userId: number): Promise<void> {
  const stub = adminFallbackStub(env);
  if (!stub) return;
  try {
    await stub.fetch(`https://backup/admin-sync?userId=${userId}`, { method: 'DELETE' });
  } catch (err) {
    logWorkerError('backup-stash', err);
  }
}

export async function scheduled(event: { scheduledTime: number }, env: WorkerBindings) {
  if (!env.OPS_KV || !(await loadBackupConfig(env.OPS_KV)).full?.intervalHours) return;
  // 关闭时每小时只读一次配置，不增加任何用户请求或 D1 读写。
  if ((await getD1BudgetState(env)).level >= 2) return;
  const res = await coordinator(env)?.fetch('https://backup/cron', { method: 'POST', body: String(event.scheduledTime) });
  if (!res?.ok) throw new Error('未能调度全量备份');
}

/** 只有已鉴权后台和 Cron 持有此单例的调用入口。用 DO 的持久任务串行化调度，避免用最终一致的 KV 当锁。 */
export class BackupCoordinator extends DurableObject<WorkerBindings> {
  private async state(): Promise<State> {
    return await this.ctx.storage.get<State>('state') ?? { last: null, files: [], garbage: [] };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/admin-sync') return this.adminSync(request, url);
    if (path === '/admin-session') return this.adminSession(request, url, 'admin_session:');
    if (path === '/admin-device') return this.adminSession(request, url, 'admin_device:');
    if (request.method === 'GET') {
      const state = await this.state();
      if (path === '/') return Response.json(status(state));
      const file = state.files.find(f => path === '/file/' + f.id);
      return file ? this.download(file) : fail('备份不存在或已清理', 404);
    }
    if (request.method !== 'POST' || (path !== '/manual' && path !== '/cron')) return fail('无效操作', 400);
    const trigger = path === '/manual' ? 'manual' : 'cron';
    const body = await request.text();
    const config = await loadBackupConfig(this.env.OPS_KV!);
    if (trigger === 'manual') {
      // KV 可能短暂返回旧配置。不能把本次用户确认的目标替换成旧地址，也不能接受临时 URL。
      const expected = validateBackupConfig(JSON.parse(body));
      if (!expected.ok || JSON.stringify(expected.value) !== JSON.stringify(config)) return fail('备份配置已变化，请稍后刷新', 409);
    }
    const full = config.full;
    if (trigger === 'cron' && !full?.intervalHours) return new Response(null, { status: 204 });
    if (!full?.targets.length) return fail('请先保存全量备份目标', 400);
    const providers = config.providers.filter(p => p.enabled && full.targets.includes(p.name));
    return this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.state();
      const at = trigger === 'manual' ? Date.now() : Number(body);
      if (trigger === 'cron' && (state.job || (state.last && at - state.last.at < full.intervalHours * 3_600_000))) {
        return new Response(null, { status: 204 });
      }
      if (state.job || state.clearTemp) return fail('上一份备份仍在处理，请稍后刷新', 409);
      state.job = { file: { id: crypto.randomUUID(), at, bytes: 0 }, trigger, providers, keep: full.keep,
        table: 0, row: null, chunks: 0, hashes: [], results: [] };
      await this.save(state);
      return Response.json(status(state), { status: 202 });
    });
  }

  // 管理员备用同步：单键存合并后的题态（LWW）与设置，DO 串行执行天然防并发覆盖。
  // 入口只在同步路由确认管理员身份后调用，DO 本身不对外暴露。
  private async adminSync(request: Request, url: URL): Promise<Response> {
    if (request.method === 'POST') {
      const body = await request.json() as {
        userId: number; changes: QuestionStateRecord[];
        settings?: Partial<UserSettingsRecord>; resetGeneration: number;
      };
      const key = `admin_fallback:${body.userId}`;
      const stored = await this.ctx.storage.get<AdminFallbackState>(key) ?? { ...EMPTY_FALLBACK };
      // 代次变了（清空进度）旧备用内容作废，从新代次重新积累。
      const base = stored.resetGeneration === body.resetGeneration ? stored : { ...EMPTY_FALLBACK };
      const latest = new Map(base.changes.map(c => [JSON.stringify([c.examId, c.qid]), c]));
      for (const change of body.changes) {
        const k = JSON.stringify([change.examId, change.qid]);
        const previous = latest.get(k);
        if (!previous || change.updatedAt >= previous.updatedAt) latest.set(k, change);
      }
      const settings = body.settings &&
        (body.settings.updatedAt ?? 0) >= (base.settings?.updatedAt ?? 0)
        ? { ...base.settings, ...body.settings }
        : base.settings;
      const next: AdminFallbackState = {
        // 与 D1 每用户题态上限同口径，防异常客户端把 DO 撑爆；保留最近更新的。
        changes: [...latest.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-6000),
        settings, resetGeneration: body.resetGeneration,
      };
      await this.ctx.storage.put(key, next);
      return Response.json(next);
    }
    const userId = Number(url.searchParams.get('userId'));
    if (!Number.isSafeInteger(userId) || userId <= 0) return fail('无效操作', 400);
    const key = `admin_fallback:${userId}`;
    if (request.method === 'DELETE') {
      await this.ctx.storage.delete(key);
      return Response.json(EMPTY_FALLBACK);
    }
    if (request.method === 'GET') {
      return Response.json(await this.ctx.storage.get<AdminFallbackState>(key) ?? EMPTY_FALLBACK);
    }
    return fail('无效操作', 400);
  }

  // 管理员备用登录会话：键为 token 摘要。入口只在登录路由验密且确认管理员、
  // 且 D1 会话写入失败后调用；鉴权回查与退出删除同理，DO 本身不对外暴露。
  private async adminSession(request: Request, url: URL, prefix: string): Promise<Response> {
    if (request.method === 'POST') {
      const body = await request.json() as {
        tokenHash: string; user: { id: number; username: string; displayName: string; role: string };
        expiresAt: number;
        device?: { id: number; label: string; expiresAt: number };
      };
      if (!/^[a-f0-9]{64}$/.test(body.tokenHash) || !body.user?.id || !(body.expiresAt > Date.now())) {
        return fail('无效操作', 400);
      }
      // 顺手清过期会话并限量，防反复登录把 DO 撑爆；管理员本人设备数远小于上限。
      const existing = await this.ctx.storage.list<{ expiresAt: number }>({ prefix });
      const now = Date.now();
      const alive = [...existing.entries()].filter(([, v]) => v.expiresAt > now);
      const stale = [...existing.keys()].filter(k => !alive.some(([a]) => a === k));
      if (stale.length) await this.ctx.storage.delete(stale);
      if (alive.length >= 20 && !existing.has(prefix + body.tokenHash)) return fail('备用会话过多', 429);
      await this.ctx.storage.put(prefix + body.tokenHash, {
        user: body.user, expiresAt: body.expiresAt, ...(body.device ? { device: body.device } : {}),
      });
      return Response.json({ ok: true });
    }
    const hash = url.searchParams.get('hash') ?? '';
    if (!/^[a-f0-9]{64}$/.test(hash)) return fail('无效操作', 400);
    if (request.method === 'DELETE') {
      await this.ctx.storage.delete(prefix + hash);
      return Response.json({ ok: true });
    }
    if (request.method === 'GET') {
      const session = await this.ctx.storage.get<{ user: unknown; expiresAt: number; device?: unknown }>(prefix + hash);
      if (!session) return fail('会话不存在', 404);
      if (session.expiresAt <= Date.now()) {
        await this.ctx.storage.delete(prefix + hash);
        return fail('会话已过期', 404);
      }
      return Response.json(session);
    }
    return fail('无效操作', 400);
  }

  // 同一事件内不插入其他 await，让 DO 同时持久化进度和下一次唤醒。
  private async save(state: State, delay = 0) {
    const storage = this.ctx.storage;
    const write = storage.put('state', state);
    if (state.job || state.clearTemp || state.garbage.length) await storage.setAlarm(Date.now() + delay);
    await write;
  }

  async alarm(info?: { retryCount: number }) {
    const state = await this.state();
    const { job } = state;
    if (!job) return this.cleanup(state);
    try {
      // 强制终止（如 CPU 超限）不会进入 catch，平台重投数次后主动收尾，避免永远显示运行中。
      if ((info?.retryCount ?? 0) >= 3 || Date.now() - job.file.at > 45 * 60_000) throw new Error('任务超时');
      if (job.table < backupTables.length) {
        const bytes = await exportBatch(this.env.DB, job);
        for (let i = 0; i < bytes.length; i += TEMP_BYTES) {
          await this.ctx.storage.put(tempKey(job.chunks++), bytes.slice(i, i + TEMP_BYTES));
        }
      } else {
        await this.publish(job, state);
      }
    } catch (err) {
      logWorkerError('full-backup', err);
      for (const provider of job.providers.slice(job.results.length)) {
        job.results.push({ name: provider.name, ok: false, error: '导出中断，请检查 D1、账号变动或存储额度' });
        if (provider.type === 'kv' && job.hashes.length) state.garbage.push({ id: job.file.id, parts: job.hashes.length });
      }
    }
    if (job.results.length === job.providers.length) {
      state.last = { ...job.file, trigger: job.trigger, results: job.results };
      delete state.job;
      state.clearTemp = true;
    }
    await this.save(state);
  }

  private stream(start: number, end: number) {
    const storage = this.ctx.storage;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const data = await storage.get<Uint8Array>(tempKey(start++));
        if (!data) throw new Error('临时分片缺失');
        controller.enqueue(data);
        if (start === end) controller.close();
      },
    });
  }

  private async publish(job: Job, state: State) {
    const provider = job.providers[job.results.length];
    const { name } = provider;
    const { id } = job.file;
    const kv = this.env.OPS_KV!;
    // 期间停用、删除或改址时停止投递。任务内各目标共用同一次导出。
    const config = await loadBackupConfig(kv);
    if (!config.full?.targets.includes(name) || !config.providers.some(p => JSON.stringify(p) === JSON.stringify(provider))) {
      job.results.push({ name, ok: false, error: '备份目标已改变' });
      if (provider.type === 'kv' && job.hashes.length) state.garbage.push({ id, parts: job.hashes.length });
      return;
    }
    if (provider.type === 'http') {
      job.results.push(await postBackup(this.env, provider, this.stream(0, job.chunks), 60_000));
      return;
    }
    const part = job.hashes.length;
    try {
      const end = Math.min(job.chunks, (part + 1) * GROUP);
      const data = await new Response(this.stream(part * GROUP, end)).arrayBuffer();
      const hash = await digest(data);
      await kv.put(partKey(id, part), data);
      job.hashes.push(hash);
      if (end < job.chunks) return;
      // 最后写清单。只有完整发布的新 KV 文件才允许淘汰旧 KV 份数，HTTP 成功不算。
      const file = { ...job.file, hashes: job.hashes };
      await kv.put(partKey(id, 'manifest'), JSON.stringify(file));
      state.files.unshift(file);
      for (const old of state.files.splice(job.keep)) state.garbage.push({ id: old.id, parts: old.hashes.length });
      job.results.push({ name, ok: true });
    } catch (err) {
      logWorkerError('full-backup', err);
      state.garbage.push({ id, parts: part + 1 });
      job.results.push({ name, ok: false, error: 'KV 发布失败' });
    }
  }

  private async cleanup(state: State) {
    const storage = this.ctx.storage;
    try {
      if (state.clearTemp) {
        const keys = [...(await storage.list({ prefix: 'tmp:', limit: GROUP })).keys()];
        if (keys.length) await storage.delete(keys);
        state.clearTemp = keys.length === GROUP;
      }
      // 先撤清单，再分批删除旧分片。失败时保留待删范围，重试不触碰已发布副本或答题暂存。
      const old = state.garbage[0];
      if (old) {
        const kv = this.env.OPS_KV!;
        await kv.delete(partKey(old.id, 'manifest'));
        for (let n = 0; n < 16 && old.parts; n++) {
          await kv.delete(partKey(old.id, old.parts - 1));
          old.parts--;
        }
        if (!old.parts) state.garbage.shift();
      }
    } catch (err) {
      logWorkerError('full-backup', err);
      return this.saveCleanup(state, 300_000);
    }
    await this.saveCleanup(state, 1500);
  }

  private async saveCleanup(state: State, delay: number) {
    // 删除 KV 的网络等待期间可以接受新任务。只合并清理进度，不能覆盖刚入队的任务或推迟它的 alarm。
    const current = await this.state();
    current.garbage = state.garbage;
    current.clearTemp = state.clearTemp;
    await this.save(current, current.job ? 0 : delay);
  }

  private async download(file: State['files'][number]) {
    const kv = this.env.OPS_KV!;
    const part = async (n: number) => {
      const bytes = await kv.get(partKey(file.id, n), 'arrayBuffer');
      if (!bytes || await digest(bytes) !== file.hashes[n]) throw new Error('分片缺失或校验失败');
      return new Uint8Array(bytes);
    };
    // KV 可见性延迟或损坏时不能拼出一个看似正常的残缺文件。
    const first = await part(0).catch(() => null);
    if (!first) return fail('分片尚不可读或校验失败，请稍后重试', 503);
    let n = 0;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        controller.enqueue(n === 0 ? first : await part(n));
        if (++n === file.hashes.length) controller.close();
      },
    }), { headers: {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="exam-hub-${file.at}-${file.id}.json"`,
      'X-Content-Type-Options': 'nosniff',
    } });
  }
}
