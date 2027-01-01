import { DurableObject } from 'cloudflare:workers';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { CHECKPOINT_BYTES } from '../shared/checkpoints';
import type {
  AdminApiRouteMetric,
  AutoDrainStatus,
  AutoDrainSummary,
  BackupProvider,
  BackupProviderResult,
  BankLoadSource,
  CheckpointSlot,
  CheckpointSummary,
  FullBackupFile,
  FullBackupStatus,
  QuestionStateRecord,
  QuizCheckpoint,
  UserSettingsRecord,
} from '../shared/types';
import { userSync } from './db/schema';
import type {
  CheckpointFallbackMeta,
  FallbackStatusSnapshot,
  FallbackUserSnapshot,
} from './lib/admin-fallback-session';
import { kickAutoDrain } from './lib/auto-drain';
import { exportBatch, type ExportCursor } from './lib/backup-export';
import {
  loadBackupConfig,
  postBackup,
  restoreStashedEntry,
  StashPermanentError,
  validateBackupConfig,
} from './lib/backup-stash';
import { backupTables } from './lib/backup-tables';
import { getD1BudgetState } from './lib/d1-budget';
import { logWorkerError } from './lib/error-log';
import type { StoredApiMetric, StoredBankLoadMetric, StoredDeviceMetric } from './lib/ops-metrics';
import { applySyncWrites } from './sync/write';
import type { PublicUser, WorkerBindings } from './types';

// DO storage.put 的单值上限包含序列化开销，临时块预留 8 KiB。64 块拼成最多 7.5 MiB 的 KV 值。
const TEMP_BYTES = 120 * 1024;
const GROUP = 64;
const partKey = (id: string, part: number | 'manifest') => `backup_full:${id}:${part}`;
const tempKey = (index: number) => 'tmp:' + index;
const fail = (error: string, status: number) => Response.json({ error }, { status });

// DO fallback constants
const PER_USER_SESSION_CAP = 10;
const GLOBAL_SESSION_CAP = 500;
const CP_CHUNK_MAX_BYTES = 100 * 1024;
const CP_MAX_CHUNKS = 6;
const DRAIN_MAX_SYNC_USERS = 5;
const DRAIN_MAX_SYNC_CHANGES = 500;
const DRAIN_MAX_CHECKPOINTS = 3;
const DRAIN_MAX_KV_ENTRIES = 5;
const DRAIN_ARM_DELAY_MS = 60_000;
const DRAIN_NEXT_BATCH_DELAY_MS = 5_000;
const DRAIN_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000, 900_000] as const;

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
interface StoredFallbackSession {
  user: PublicUser;
  expiresAt: number;
  createdAt?: number;
  device?: { id: number; label: string; expiresAt: number };
}
interface DrainState extends AutoDrainStatus {
  kvCursor: string | null;
}

const DEFAULT_DRAIN_STATUS: AutoDrainStatus = {
  pending: false,
  nextAlarmAt: null,
  backoffStep: 0,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastSummary: null,
};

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

const utf8Encoder = new TextEncoder();

/** 将 UTF-8 文本按 <= 100 KiB 切块，避免截断 UTF-16 代理对，确保单值远低于 DO 128 KiB 限制。 */
function splitUtf8Chunks(text: string): string[] {
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + CP_CHUNK_MAX_BYTES);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    let slice = text.slice(i, end);
    let bytes = utf8Encoder.encode(slice).byteLength;
    while (bytes > CP_CHUNK_MAX_BYTES) {
      const ratio = CP_CHUNK_MAX_BYTES / bytes;
      end = i + Math.max(1, Math.floor((end - i) * ratio * 0.96));
      if (end < text.length) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end--;
      }
      if (end <= i) end = i + 1;
      slice = text.slice(i, end);
      bytes = utf8Encoder.encode(slice).byteLength;
    }
    chunks.push(slice);
    i = end;
  }
  return chunks;
}

const readyCheckpointDbs = new WeakSet<D1Database>();

async function ensureCheckpointsTableForDrain(db: D1Database): Promise<void> {
  if (readyCheckpointDbs.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS quiz_checkpoints (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK (slot IN (1, 2, 3)),
    saved_at INTEGER NOT NULL,
    summary_json TEXT NOT NULL,
    snapshot_json TEXT NOT NULL CHECK (length(CAST(snapshot_json AS BLOB)) <= 524288),
    PRIMARY KEY (user_id, slot)
  )`).run();
  readyCheckpointDbs.add(db);
}

export function coordinator(env: WorkerBindings) {
  const ns = env.BACKUP_COORDINATOR;
  return ns?.get(ns.idFromName('full-v1'));
}

/**
 * 超级管理员与特权用户备用同步库。
 * D1 写额度用完时，授权用户的题态/设置先落 `admin-fallback-v1` DO 实例并正常回执，
 * 普通用户仍走既有 KV+Altare 暂存+退避；额度恢复后由同步路由或自动排空搬回 D1 并清空。
 * 与全量备份共用 BackupCoordinator 类、独立实例名，不需要新增 DO 迁移。
 */
export interface AdminFallbackState {
  changes: QuestionStateRecord[];
  settings: Partial<UserSettingsRecord> | null;
  resetGeneration: number;
  rev?: number;
}

const EMPTY_FALLBACK: AdminFallbackState = { changes: [], settings: null, resetGeneration: 0, rev: 0 };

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

export async function adminFallbackClear(
  env: WorkerBindings, userId: number, expectedRev?: number,
): Promise<void> {
  const stub = adminFallbackStub(env);
  if (!stub) return;
  try {
    const qs = expectedRev !== undefined
      ? `userId=${userId}&expectedRev=${expectedRev}`
      : `userId=${userId}`;
    await stub.fetch(`https://backup/admin-sync?${qs}`, { method: 'DELETE' });
  } catch (err) {
    logWorkerError('backup-stash', err);
  }
}

export async function scheduled(event: { scheduledTime: number }, env: WorkerBindings) {
  const budget = await getD1BudgetState(env);
  // 兜底自动排空与定时全量备份：60% 省流档或 90% 本地保命档一律跳过，零 D1 额外消耗。
  if (budget.degrade.effectiveMode === 'normal' && budget.level < 2) {
    await kickAutoDrain(env).catch((err) => logWorkerError('backup-replay', err, 'cron-auto-drain'));
  }
  if (!env.OPS_KV || !(await loadBackupConfig(env.OPS_KV)).full?.intervalHours) return;
  if (budget.degrade.effectiveMode !== 'normal' || budget.level >= 2) return;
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
    if (path === '/fallback-user') return this.fallbackUser(request, url);
    if (path === '/checkpoint-fallback') return this.checkpointFallback(request, url);
    if (path === '/fallback-user-data') return this.fallbackUserData(request, url);
    if (path === '/fallback-status') return this.fallbackStatus(request);
    if (path === '/drain/arm') return this.drainArm(request);
    if (path === '/drain/kick') return this.drainKick(request, url);
    if (path.startsWith('/metrics/')) return this.handleMetrics(request, url);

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

  // 授权用户备用同步：单键存合并后的题态（LWW）与设置，带单调 rev 防回写并发删新数据。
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
      // 补齐 settings.updatedAt，避免旧协议漏传时间导致回写时覆盖 D1 更新设置。
      const incomingSettings = body.settings
        ? { ...body.settings, updatedAt: body.settings.updatedAt ?? Date.now() }
        : undefined;
      const settings = incomingSettings &&
        (incomingSettings.updatedAt ?? 0) >= (base.settings?.updatedAt ?? 0)
        ? { ...base.settings, ...incomingSettings }
        : base.settings;
      const next: AdminFallbackState = {
        // 与 D1 每用户题态上限同口径，防异常客户端把 DO 撑爆；保留最近更新的。
        changes: [...latest.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-6000),
        settings,
        resetGeneration: body.resetGeneration,
        rev: (stored.rev ?? 0) + 1,
      };
      await this.ctx.storage.put(key, next);
      return Response.json(next);
    }
    const userId = Number(url.searchParams.get('userId'));
    if (!Number.isSafeInteger(userId) || userId <= 0) return fail('无效操作', 400);
    const key = `admin_fallback:${userId}`;
    if (request.method === 'DELETE') {
      const expectedRevRaw = url.searchParams.get('expectedRev');
      if (expectedRevRaw !== null) {
        const expectedRev = Number(expectedRevRaw);
        const current = await this.ctx.storage.get<AdminFallbackState>(key);
        if (current && (current.rev ?? 0) !== expectedRev) {
          return Response.json(current);
        }
      }
      await this.ctx.storage.delete([key]);
      return Response.json(EMPTY_FALLBACK);
    }
    if (request.method === 'GET') {
      return Response.json(await this.ctx.storage.get<AdminFallbackState>(key) ?? EMPTY_FALLBACK);
    }
    return fail('无效操作', 400);
  }

  // 备用登录会话与设备令牌：单用户上限 10（淘汰同用户最旧），全局上限 500（super_admin 永远豁免）。
  private async adminSession(request: Request, url: URL, prefix: string): Promise<Response> {
    if (request.method === 'POST') {
      const body = await request.json() as {
        tokenHash: string;
        user: PublicUser;
        expiresAt: number;
        device?: { id: number; label: string; expiresAt: number };
      };
      if (!/^[a-f0-9]{64}$/.test(body.tokenHash) || !body.user?.id || !(body.expiresAt > Date.now())) {
        return fail('无效操作', 400);
      }
      const existing = await this.ctx.storage.list<StoredFallbackSession>({ prefix });
      const now = Date.now();
      const targetKey = prefix + body.tokenHash;
      const alive: [string, StoredFallbackSession][] = [];
      const stale: string[] = [];
      for (const [k, v] of existing.entries()) {
        if (v.expiresAt > now) alive.push([k, v]);
        else stale.push(k);
      }
      if (stale.length) await this.ctx.storage.delete(stale);

      // 每用户上限 10，超出时只淘汰该用户自己最旧的凭据，不影响他人。
      const sameUserOthers = alive
        .filter(([k, v]) => k !== targetKey && v.user?.id === body.user.id)
        .sort((a, b) => (a[1].createdAt ?? a[1].expiresAt) - (b[1].createdAt ?? b[1].expiresAt));
      const toEvict = sameUserOthers.length >= PER_USER_SESSION_CAP
        ? sameUserOthers.slice(0, sameUserOthers.length - (PER_USER_SESSION_CAP - 1)).map(([k]) => k)
        : [];
      if (toEvict.length) await this.ctx.storage.delete(toEvict);

      const isSuperAdmin =
        body.user.role === 'super_admin' || body.user.username.toLowerCase() === 'zhoushoutong';
      const remainingCount = alive.filter(([k]) => k !== targetKey && !toEvict.includes(k)).length;
      if (!isSuperAdmin && remainingCount >= GLOBAL_SESSION_CAP) {
        return fail('备用会话过多', 429);
      }

      const record: StoredFallbackSession = {
        user: body.user,
        expiresAt: body.expiresAt,
        createdAt: now,
        ...(body.device ? { device: body.device } : {}),
      };
      await this.ctx.storage.put(targetKey, record);
      return Response.json({ ok: true });
    }
    const hash = url.searchParams.get('hash') ?? '';
    if (!/^[a-f0-9]{64}$/.test(hash)) return fail('无效操作', 400);
    if (request.method === 'DELETE') {
      await this.ctx.storage.delete([prefix + hash]);
      return Response.json({ ok: true });
    }
    if (request.method === 'GET') {
      const session = await this.ctx.storage.get<StoredFallbackSession>(prefix + hash);
      if (!session) return fail('会话不存在', 404);
      if (session.expiresAt <= Date.now()) {
        await this.ctx.storage.delete([prefix + hash]);
        return fail('会话已过期', 404);
      }
      return Response.json(session);
    }
    return fail('无效操作', 400);
  }

  // DO 认证镜像：仅保存 super_admin 与特权用户的 PBKDF2 盐+哈希，供 D1 读耗尽时登录验密。
  private async fallbackUser(request: Request, url: URL): Promise<Response> {
    if (request.method === 'PUT') {
      const body = await request.json() as Partial<FallbackUserSnapshot>;
      const id = Number(body?.id);
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const lower = username.toLowerCase();
      if (
        !Number.isSafeInteger(id) || id <= 0 || !lower ||
        typeof body.passwordHash !== 'string' || !body.passwordHash ||
        typeof body.passwordSalt !== 'string' || !body.passwordSalt
      ) {
        return fail('无效操作', 400);
      }
      const prevLower = await this.ctx.storage.get<string>(`fallback_uid:${id}`);
      if (prevLower && prevLower !== lower) {
        await this.ctx.storage.delete([`fallback_user:${prevLower}`]);
      }
      const snapshot: FallbackUserSnapshot = {
        id,
        username,
        displayName: typeof body.displayName === 'string' ? body.displayName : username,
        passwordHash: body.passwordHash,
        passwordSalt: body.passwordSalt,
        fallbackEnabled: true,
        updatedAt: typeof body.updatedAt === 'number' && body.updatedAt > 0 ? body.updatedAt : Date.now(),
      };
      await this.ctx.storage.put(`fallback_user:${lower}`, snapshot);
      await this.ctx.storage.put(`fallback_uid:${id}`, lower);
      return Response.json({ ok: true });
    }
    if (request.method === 'GET') {
      let lower = (url.searchParams.get('username') ?? '').trim().toLowerCase();
      if (!lower) {
        const uid = Number(url.searchParams.get('userId'));
        if (!Number.isSafeInteger(uid) || uid <= 0) return fail('无效操作', 400);
        lower = (await this.ctx.storage.get<string>(`fallback_uid:${uid}`)) ?? '';
      }
      if (!lower) return fail('未找到用户镜像', 404);
      const snapshot = await this.ctx.storage.get<FallbackUserSnapshot>(`fallback_user:${lower}`);
      if (!snapshot) return fail('未找到用户镜像', 404);
      return Response.json(snapshot);
    }
    if (request.method === 'DELETE') {
      const uidParam = url.searchParams.get('userId');
      const usernameParam = (url.searchParams.get('username') ?? '').trim().toLowerCase();
      const sessionsOnly = url.searchParams.get('sessionsOnly') === '1';
      let userId = uidParam ? Number(uidParam) : NaN;
      let lower = usernameParam;

      if (Number.isSafeInteger(userId) && userId > 0) {
        const mapped = await this.ctx.storage.get<string>(`fallback_uid:${userId}`);
        if (mapped) lower = mapped;
      } else if (lower) {
        const snap = await this.ctx.storage.get<FallbackUserSnapshot>(`fallback_user:${lower}`);
        if (snap) userId = snap.id;
      } else {
        return fail('无效操作', 400);
      }

      if (!sessionsOnly) {
        const mirrorKeys: string[] = [];
        if (lower) mirrorKeys.push(`fallback_user:${lower}`);
        if (Number.isSafeInteger(userId) && userId > 0) mirrorKeys.push(`fallback_uid:${userId}`);
        if (mirrorKeys.length) await this.ctx.storage.delete(mirrorKeys);
      }

      let purgedSessions = 0;
      let purgedDevices = 0;
      if (Number.isSafeInteger(userId) && userId > 0) {
        const [sessEntries, devEntries] = await Promise.all([
          this.ctx.storage.list<StoredFallbackSession>({ prefix: 'admin_session:' }),
          this.ctx.storage.list<StoredFallbackSession>({ prefix: 'admin_device:' }),
        ]);
        const sessKeys = [...sessEntries.entries()].filter(([, v]) => v.user?.id === userId).map(([k]) => k);
        const devKeys = [...devEntries.entries()].filter(([, v]) => v.user?.id === userId).map(([k]) => k);
        if (sessKeys.length) {
          await this.ctx.storage.delete(sessKeys);
          purgedSessions = sessKeys.length;
        }
        if (devKeys.length) {
          await this.ctx.storage.delete(devKeys);
          purgedDevices = devKeys.length;
        }
      }
      return Response.json({ ok: true, purgedSessions, purgedDevices });
    }
    return fail('无效操作', 400);
  }

  // 分块节点存档备用：单块 <= 100 KiB、每槽最多 6 块，支持 CAS 与删除墓碑。
  private async checkpointFallback(request: Request, url: URL): Promise<Response> {
    if (request.method === 'GET') {
      const userId = Number(url.searchParams.get('userId'));
      if (!Number.isSafeInteger(userId) || userId <= 0) return fail('无效操作', 400);
      const slotParam = url.searchParams.get('slot');
      if (!slotParam) {
        const entries = await this.ctx.storage.list<CheckpointFallbackMeta>({
          prefix: `cp_fb_meta:${userId}:`,
        });
        return Response.json({ items: [...entries.values()] });
      }
      if (!/^[123]$/.test(slotParam)) return fail('无效操作', 400);
      const slot = Number(slotParam) as CheckpointSlot;
      const meta = await this.ctx.storage.get<CheckpointFallbackMeta>(`cp_fb_meta:${userId}:${slot}`);
      if (!meta) return fail('节点不存在', 404);
      if (meta.op === 'delete') return Response.json({ meta, snapshotJson: null });
      const parts: string[] = [];
      for (let i = 0; i < meta.chunks; i++) {
        const chunk = await this.ctx.storage.get<string>(`cp_fb_chunk:${userId}:${slot}:${i}`);
        if (typeof chunk !== 'string') return fail('节点分块缺失', 404);
        parts.push(chunk);
      }
      return Response.json({ meta, snapshotJson: parts.join('') });
    }

    if (request.method === 'POST') {
      const body = await request.json() as {
        userId: number;
        slot: CheckpointSlot;
        op: 'put' | 'delete';
        expected: number;
        snapshot?: QuizCheckpoint;
        summary?: CheckpointSummary;
      };
      const userId = Number(body?.userId);
      const slot = Number(body?.slot) as CheckpointSlot;
      const expected = Number(body?.expected);
      if (
        !Number.isSafeInteger(userId) || userId <= 0 ||
        (slot !== 1 && slot !== 2 && slot !== 3) ||
        !Number.isSafeInteger(expected) || expected < 0 ||
        (body.op !== 'put' && body.op !== 'delete')
      ) {
        return fail('无效操作', 400);
      }
      const metaKey = `cp_fb_meta:${userId}:${slot}`;
      const existing = await this.ctx.storage.get<CheckpointFallbackMeta>(metaKey);
      const now = Date.now();

      if (body.op === 'put') {
        if (!body.snapshot || !body.summary) return fail('无效操作', 400);
        if (existing) {
          if (existing.op === 'put' && expected !== existing.savedAt) return fail('stale', 409);
          if (existing.op === 'delete' && expected !== 0) return fail('stale', 409);
        }
        const minSavedAt = Math.max(
          expected > 0 ? expected + 1 : 0,
          existing ? existing.savedAt + 1 : 0,
        );
        const effectiveSavedAt = Math.max(body.snapshot.savedAt, minSavedAt);
        const storedSnapshot: QuizCheckpoint =
          effectiveSavedAt !== body.snapshot.savedAt
            ? { ...body.snapshot, savedAt: effectiveSavedAt }
            : body.snapshot;
        const storedSummary: CheckpointSummary = { ...body.summary, savedAt: effectiveSavedAt };
        const snapshotJson = JSON.stringify(storedSnapshot);
        if (utf8Encoder.encode(snapshotJson).byteLength > CHECKPOINT_BYTES) {
          return fail('节点过大', 413);
        }
        const chunks = splitUtf8Chunks(snapshotJson);
        if (chunks.length > CP_MAX_CHUNKS) {
          return fail('节点过大', 413);
        }
        for (let i = 0; i < chunks.length; i++) {
          await this.ctx.storage.put(`cp_fb_chunk:${userId}:${slot}:${i}`, chunks[i]);
        }
        if (existing && existing.chunks > chunks.length) {
          const extra: string[] = [];
          for (let i = chunks.length; i < existing.chunks; i++) {
            extra.push(`cp_fb_chunk:${userId}:${slot}:${i}`);
          }
          if (extra.length) await this.ctx.storage.delete(extra);
        }
        const meta: CheckpointFallbackMeta = {
          userId,
          slot,
          op: 'put',
          savedAt: effectiveSavedAt,
          expected,
          summary: storedSummary,
          chunks: chunks.length,
          rev: (existing?.rev ?? 0) + 1,
          updatedAt: now,
        };
        await this.ctx.storage.put(metaKey, meta);
        return Response.json({ meta, summary: storedSummary });
      }

      // op === 'delete'
      if (expected <= 0) return fail('无效操作', 400);
      if (existing) {
        if (existing.op === 'delete') return fail('stale', 409);
        if (existing.op === 'put' && existing.savedAt !== expected) return fail('stale', 409);
      }
      if (existing && existing.chunks > 0) {
        const oldChunks: string[] = [];
        for (let i = 0; i < existing.chunks; i++) oldChunks.push(`cp_fb_chunk:${userId}:${slot}:${i}`);
        await this.ctx.storage.delete(oldChunks);
      }
      const tombstone: CheckpointFallbackMeta = {
        userId,
        slot,
        op: 'delete',
        savedAt: expected,
        expected,
        chunks: 0,
        rev: (existing?.rev ?? 0) + 1,
        updatedAt: now,
      };
      await this.ctx.storage.put(metaKey, tombstone);
      return Response.json({ ok: true, meta: tombstone });
    }

    if (request.method === 'DELETE') {
      const userId = Number(url.searchParams.get('userId'));
      const slotParam = url.searchParams.get('slot') ?? '';
      if (!Number.isSafeInteger(userId) || userId <= 0 || !/^[123]$/.test(slotParam)) {
        return fail('无效操作', 400);
      }
      const slot = Number(slotParam);
      const metaKey = `cp_fb_meta:${userId}:${slot}`;
      const expectedRevRaw = url.searchParams.get('expectedRev');
      const existing = await this.ctx.storage.get<CheckpointFallbackMeta>(metaKey);
      if (expectedRevRaw !== null && existing && existing.rev !== Number(expectedRevRaw)) {
        return Response.json({ ok: true, skipped: true });
      }
      const chunkMap = await this.ctx.storage.list({ prefix: `cp_fb_chunk:${userId}:${slot}:` });
      const keys = [metaKey, ...chunkMap.keys()];
      await this.ctx.storage.delete(keys);
      return Response.json({ ok: true });
    }
    return fail('无效操作', 400);
  }

  // 重置用户学习进度时同步清理该用户在 DO 内的备用题态与节点，不触碰登录镜像与会话。
  private async fallbackUserData(request: Request, url: URL): Promise<Response> {
    if (request.method !== 'DELETE') return fail('无效操作', 400);
    const userId = Number(url.searchParams.get('userId'));
    if (!Number.isSafeInteger(userId) || userId <= 0) return fail('无效操作', 400);
    const [metas, chunks] = await Promise.all([
      this.ctx.storage.list({ prefix: `cp_fb_meta:${userId}:` }),
      this.ctx.storage.list({ prefix: `cp_fb_chunk:${userId}:` }),
    ]);
    const keys = [`admin_fallback:${userId}`, ...metas.keys(), ...chunks.keys()];
    await this.ctx.storage.delete(keys);
    return Response.json({ ok: true });
  }

  // 只读巡检接口：汇总备用通道积压、活跃会话与自动排空状态，绝不写 storage。
  private async fallbackStatus(request: Request): Promise<Response> {
    if (request.method !== 'GET') return fail('无效操作', 400);
    const now = Date.now();
    const [syncs, checkpoints, sessions, devices, mirrors, activeDrain, lastDrainStatus] = await Promise.all([
      this.ctx.storage.list<AdminFallbackState>({ prefix: 'admin_fallback:' }),
      this.ctx.storage.list<CheckpointFallbackMeta>({ prefix: 'cp_fb_meta:' }),
      this.ctx.storage.list<StoredFallbackSession>({ prefix: 'admin_session:' }),
      this.ctx.storage.list<StoredFallbackSession>({ prefix: 'admin_device:' }),
      this.ctx.storage.list<string>({ prefix: 'fallback_uid:' }),
      this.ctx.storage.get<DrainState>('drain'),
      this.ctx.storage.get<AutoDrainStatus>('drain_status'),
    ]);
    let pendingSyncUsers = 0;
    let pendingSyncChanges = 0;
    for (const v of syncs.values()) {
      if (v.changes.length > 0 || v.settings) {
        pendingSyncUsers++;
        pendingSyncChanges += v.changes.length;
      }
    }
    let activeSessions = 0;
    for (const v of sessions.values()) {
      if (v.expiresAt > now) activeSessions++;
    }
    let activeDevices = 0;
    for (const v of devices.values()) {
      if (v.expiresAt > now) activeDevices++;
    }
    const drain: AutoDrainStatus = activeDrain
      ? {
          pending: activeDrain.pending,
          nextAlarmAt: activeDrain.nextAlarmAt,
          backoffStep: activeDrain.backoffStep,
          lastAttemptAt: activeDrain.lastAttemptAt,
          lastSuccessAt: activeDrain.lastSuccessAt,
          lastError: activeDrain.lastError,
          lastSummary: activeDrain.lastSummary,
        }
      : lastDrainStatus ?? { ...DEFAULT_DRAIN_STATUS };

    const snapshot: FallbackStatusSnapshot = {
      pendingSyncUsers,
      pendingSyncChanges,
      pendingCheckpoints: checkpoints.size,
      activeSessions,
      activeDevices,
      mirrorUsers: mirrors.size,
      drain,
    };
    return Response.json(snapshot);
  }

  private async drainArm(request: Request): Promise<Response> {
    if (request.method !== 'POST') return fail('无效操作', 400);
    const now = Date.now();
    const existing = await this.ctx.storage.get<DrainState>('drain');
    if (existing?.pending && existing.nextAlarmAt !== null && existing.nextAlarmAt > now) {
      return Response.json({ ok: true, scheduled: false });
    }
    const lastStatus = await this.ctx.storage.get<AutoDrainStatus>('drain_status');
    const nextAlarmAt = now + DRAIN_ARM_DELAY_MS;
    const next: DrainState = {
      pending: true,
      nextAlarmAt,
      backoffStep: existing?.backoffStep ?? 0,
      kvCursor: existing?.kvCursor ?? null,
      lastAttemptAt: existing?.lastAttemptAt ?? lastStatus?.lastAttemptAt ?? null,
      lastSuccessAt: existing?.lastSuccessAt ?? lastStatus?.lastSuccessAt ?? null,
      lastError: existing?.lastError ?? lastStatus?.lastError ?? null,
      lastSummary: existing?.lastSummary ?? lastStatus?.lastSummary ?? null,
    };
    await this.ctx.storage.put('drain', next);
    await this.ctx.storage.setAlarm(nextAlarmAt);
    return Response.json({ ok: true, scheduled: true });
  }

  private async drainKick(request: Request, url?: URL): Promise<Response> {
    if (request.method !== 'POST') return fail('无效操作', 400);
    const isAuto = url?.searchParams.get('auto') === '1';
    const [syncs, checkpoints, existing, lastStatus] = await Promise.all([
      this.ctx.storage.list<AdminFallbackState>({ prefix: 'admin_fallback:', limit: 1 }),
      this.ctx.storage.list<CheckpointFallbackMeta>({ prefix: 'cp_fb_meta:', limit: 1 }),
      this.ctx.storage.get<DrainState>('drain'),
      this.ctx.storage.get<AutoDrainStatus & { skippedOnly?: boolean }>('drain_status'),
    ]);
    let hasKvStash = false;
    if (syncs.size === 0 && checkpoints.size === 0 && this.env.OPS_KV) {
      const page = await this.env.OPS_KV.list({ prefix: 'backup_stash:', limit: 1 }).catch(() => null);
      hasKvStash = Boolean(page && page.keys.length > 0);
      if (isAuto && hasKvStash && lastStatus?.skippedOnly && lastStatus.lastAttemptAt && !existing?.pending) {
        const lastStash = await this.env.OPS_KV
          .get<{ at?: number }>('backup_last_stash_v1', 'json')
          .catch(() => null);
        if (!lastStash?.at || lastStash.at <= lastStatus.lastAttemptAt) {
          return Response.json({ ok: true, scheduled: false });
        }
      }
    }
    // 没有任何待排空数据且未武装时，直接返回，不写任何 DO key、不设 alarm（保证全量备份测试存储干净）。
    if (syncs.size === 0 && checkpoints.size === 0 && !hasKvStash && !existing?.pending) {
      return Response.json({ ok: true, scheduled: false });
    }
    const now = Date.now();
    const next: DrainState = {
      pending: true,
      nextAlarmAt: now,
      backoffStep: 0,
      kvCursor: null,
      lastAttemptAt: existing?.lastAttemptAt ?? lastStatus?.lastAttemptAt ?? null,
      lastSuccessAt: existing?.lastSuccessAt ?? lastStatus?.lastSuccessAt ?? null,
      lastError: null,
      lastSummary: existing?.lastSummary ?? lastStatus?.lastSummary ?? null,
    };
    await this.ctx.storage.put('drain', next);
    await this.ctx.storage.setAlarm(now);
    return Response.json({ ok: true, scheduled: true });
  }

  // 同一事件内不插入其他 await，让 DO 同时持久化进度和下一次唤醒。
  private async save(state: State, delay = 0) {
    const storage = this.ctx.storage;
    const write = storage.put('state', state);
    if (state.job || state.clearTemp || state.garbage.length) await storage.setAlarm(Date.now() + delay);
    await write;
  }

  async alarm(info?: { retryCount: number }) {
    const existingState = await this.ctx.storage.get<State>('state');
    if (existingState && (existingState.job || existingState.clearTemp || existingState.garbage.length)) {
      const state = existingState;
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
      return;
    }

    const drain = await this.ctx.storage.get<DrainState>('drain');
    if (drain?.pending) {
      await this.runDrainTick(drain);
      return;
    }

    if (existingState) {
      await this.cleanup(existingState);
    }
  }

  /**
   * 小批幂等自动排空（admin-fallback-v1）：
   * - Phase A: DO 同步备用（单轮 <= 5 用户 / <= 500 变更），LWW 合并，绝不覆盖更新的 D1 行/设置。
   * - Phase B: DO 节点备用（单轮 <= 3 槽位），按 saved_at 条件写/条件删。
   * - Phase C: 普通用户 KV 暂存（单轮 <= 5 条），持久化 kvCursor 跳过永久性冲突，遇瞬时故障退避。
   */
  private async runDrainTick(drain: DrainState): Promise<void> {
    const now = Date.now();
    const budget = await getD1BudgetState(this.env, { fresh: true });
    if (budget.degrade.effectiveMode !== 'normal' || budget.level >= 2) {
      const delay = budget.degrade.effectiveMode === 'local_only' || budget.level >= 3 ? 15 * 60_000 : 10 * 60_000;
      const next: DrainState = {
        ...drain,
        pending: true,
        nextAlarmAt: now + delay,
        lastAttemptAt: now,
        lastError: budget.degrade.effectiveMode === 'local_only' ? '本地保命档，延迟排空' : 'D1 额度紧张，延迟排空',
      };
      await this.ctx.storage.put('drain', next);
      await this.ctx.storage.put('drain_status', toPublicDrainStatus(next));
      await this.ctx.storage.setAlarm(next.nextAlarmAt!);
      return;
    }

    const summary: AutoDrainSummary = {
      syncedUsers: 0,
      syncedChanges: 0,
      syncedCheckpoints: 0,
      kvReplayed: 0,
      kvObsolete: 0,
      kvSkipped: 0,
    };
    let hitTransientError = false;
    let transientErrorMsg: string | null = null;
    let moreWork = false;
    let nextKvCursor = drain.kvCursor;

    const db = drizzle(this.env.DB);

    // Phase A — DO Sync Fallback (`admin_fallback:*`)
    const syncEntries = await this.ctx.storage.list<AdminFallbackState>({
      prefix: 'admin_fallback:',
      limit: DRAIN_MAX_SYNC_USERS + 1,
    });
    if (syncEntries.size > DRAIN_MAX_SYNC_USERS) moreWork = true;

    let processedUsers = 0;
    let processedChanges = 0;
    for (const [key, stored] of syncEntries.entries()) {
      if (processedUsers >= DRAIN_MAX_SYNC_USERS) {
        moreWork = true;
        break;
      }
      const userId = Number(key.slice('admin_fallback:'.length));
      const drainedRev = stored.rev ?? 0;
      if (!Number.isSafeInteger(userId) || userId <= 0 || (!stored.changes.length && !stored.settings)) {
        const cur = await this.ctx.storage.get<AdminFallbackState>(key);
        if (cur && (cur.rev ?? 0) === drainedRev) await this.ctx.storage.delete([key]);
        continue;
      }
      if (processedUsers > 0 && processedChanges + stored.changes.length > DRAIN_MAX_SYNC_CHANGES) {
        moreWork = true;
        break;
      }
      try {
        const syncRow = await db
          .select({ resetGeneration: userSync.resetGeneration })
          .from(userSync)
          .where(eq(userSync.userId, userId))
          .get();

        if (syncRow && syncRow.resetGeneration > stored.resetGeneration) {
          // D1 已清空到更新代次，旧备用数据作废。
          const cur = await this.ctx.storage.get<AdminFallbackState>(key);
          if (cur && (cur.rev ?? 0) === drainedRev) await this.ctx.storage.delete([key]);
          else if (cur) moreWork = true;
          processedUsers++;
          continue;
        }
        if (syncRow && syncRow.resetGeneration < stored.resetGeneration) {
          // D1 代次低于备用数据（异常回滚场景），暂跳过不误删。
          continue;
        }

        const remainingBudget = Math.max(1, DRAIN_MAX_SYNC_CHANGES - processedChanges);
        if (stored.changes.length <= remainingBudget) {
          await applySyncWrites(db, userId, {
            since: 0,
            resetGeneration: stored.resetGeneration,
            changes: stored.changes.map((c) => ({ ...c })),
            ...(stored.settings ? { settings: { ...stored.settings } } : {}),
          }, this.env);
          const cur = await this.ctx.storage.get<AdminFallbackState>(key);
          if (cur && (cur.rev ?? 0) === drainedRev) {
            await this.ctx.storage.delete([key]);
          } else if (cur) {
            moreWork = true;
          }
          summary.syncedUsers++;
          summary.syncedChanges += stored.changes.length;
          processedUsers++;
          processedChanges += stored.changes.length;
        } else {
          // 单用户变更超过 500 条时分片回写，不阻塞也绝不丢剩余或并发新写入。
          const batchChanges = stored.changes.slice(0, remainingBudget);
          await applySyncWrites(db, userId, {
            since: 0,
            resetGeneration: stored.resetGeneration,
            changes: batchChanges.map((c) => ({ ...c })),
          }, this.env);
          const drainedMap = new Map(
            batchChanges.map((c) => [JSON.stringify([c.examId, c.qid]), c.updatedAt])
          );
          const cur = await this.ctx.storage.get<AdminFallbackState>(key);
          if (cur && cur.resetGeneration === stored.resetGeneration) {
            const left = cur.changes.filter((c) => {
              const drainedAt = drainedMap.get(JSON.stringify([c.examId, c.qid]));
              return drainedAt === undefined || c.updatedAt > drainedAt;
            });
            if (left.length === 0 && !cur.settings) {
              await this.ctx.storage.delete([key]);
            } else {
              await this.ctx.storage.put(key, {
                ...cur,
                changes: left,
                rev: (cur.rev ?? 0) + 1,
              });
            }
          }
          summary.syncedUsers++;
          summary.syncedChanges += batchChanges.length;
          processedUsers++;
          processedChanges += batchChanges.length;
          moreWork = true;
          break;
        }
      } catch (err) {
        hitTransientError = true;
        transientErrorMsg = 'D1 同步备用回写失败';
        logWorkerError('backup-replay', err);
        break;
      }
    }

    // Phase B — DO Checkpoint Fallback (`cp_fb_meta:*`)
    if (!hitTransientError) {
      const cpEntries = await this.ctx.storage.list<CheckpointFallbackMeta>({
        prefix: 'cp_fb_meta:',
        limit: DRAIN_MAX_CHECKPOINTS + 1,
      });
      if (cpEntries.size > DRAIN_MAX_CHECKPOINTS) moreWork = true;

      let processedCp = 0;
      if (cpEntries.size > 0) {
        try {
          await ensureCheckpointsTableForDrain(this.env.DB);
        } catch (err) {
          hitTransientError = true;
          transientErrorMsg = 'D1 节点表初始化失败';
          logWorkerError('backup-replay', err);
        }
      }
      if (!hitTransientError) {
        for (const [metaKey, meta] of cpEntries.entries()) {
          if (processedCp >= DRAIN_MAX_CHECKPOINTS) {
            moreWork = true;
            break;
          }
          try {
            if (meta.op === 'put') {
              const parts: string[] = [];
              let missingChunk = false;
              for (let i = 0; i < meta.chunks; i++) {
                const chunk = await this.ctx.storage.get<string>(`cp_fb_chunk:${meta.userId}:${meta.slot}:${i}`);
                if (typeof chunk !== 'string') {
                  missingChunk = true;
                  break;
                }
                parts.push(chunk);
              }
              if (missingChunk || !meta.summary) {
                const cur = await this.ctx.storage.get<CheckpointFallbackMeta>(metaKey);
                if (cur && cur.rev === meta.rev) {
                  const chunkMap = await this.ctx.storage.list({
                    prefix: `cp_fb_chunk:${meta.userId}:${meta.slot}:`,
                  });
                  await this.ctx.storage.delete([metaKey, ...chunkMap.keys()]);
                }
                continue;
              }
              const snapshotJson = parts.join('');
              const summaryJson = JSON.stringify(meta.summary);
              await this.env.DB.prepare(
                `INSERT INTO quiz_checkpoints (user_id, slot, saved_at, summary_json, snapshot_json)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(user_id, slot) DO UPDATE SET
                   saved_at = excluded.saved_at,
                   summary_json = excluded.summary_json,
                   snapshot_json = excluded.snapshot_json
                 WHERE excluded.saved_at > quiz_checkpoints.saved_at`
              )
                .bind(meta.userId, meta.slot, meta.savedAt, summaryJson, snapshotJson)
                .run();

              const cur = await this.ctx.storage.get<CheckpointFallbackMeta>(metaKey);
              if (cur && cur.rev === meta.rev) {
                const chunkKeys = Array.from(
                  { length: meta.chunks },
                  (_, i) => `cp_fb_chunk:${meta.userId}:${meta.slot}:${i}`
                );
                await this.ctx.storage.delete([metaKey, ...chunkKeys]);
              } else if (cur) {
                moreWork = true;
              }
              summary.syncedCheckpoints++;
              processedCp++;
            } else {
              // Tombstone delete: never removes a newer checkpoint written directly to D1.
              await this.env.DB.prepare(
                'DELETE FROM quiz_checkpoints WHERE user_id = ? AND slot = ? AND saved_at <= ?'
              )
                .bind(meta.userId, meta.slot, meta.savedAt)
                .run();
              const cur = await this.ctx.storage.get<CheckpointFallbackMeta>(metaKey);
              if (cur && cur.rev === meta.rev) {
                await this.ctx.storage.delete([metaKey]);
              } else if (cur) {
                moreWork = true;
              }
              summary.syncedCheckpoints++;
              processedCp++;
            }
          } catch (err) {
            hitTransientError = true;
            transientErrorMsg = 'D1 节点备用回写失败';
            logWorkerError('backup-replay', err);
            break;
          }
        }
      }
    }

    // Phase C — Normal-User KV Staging (`OPS_KV` `backup_stash:*`)
    if (!hitTransientError && this.env.OPS_KV) {
      try {
        const page = await this.env.OPS_KV.list({
          prefix: 'backup_stash:',
          limit: DRAIN_MAX_KV_ENTRIES,
          cursor: nextKvCursor ?? undefined,
        });
        for (const { name } of page.keys) {
          try {
            const outcome = await restoreStashedEntry(db, this.env.OPS_KV, name, this.env);
            if (outcome === 'succeeded') summary.kvReplayed++;
            else if (outcome === 'obsolete') summary.kvObsolete++;
          } catch (err) {
            if (err instanceof StashPermanentError) {
              // 损坏或设置基版冲突条目保留在 KV 供人工核查，推进游标避免饿死后续正常条目。
              summary.kvSkipped++;
              logWorkerError('backup-replay', err);
            } else {
              hitTransientError = true;
              transientErrorMsg = 'D1 暂存回写失败';
              logWorkerError('backup-replay', err);
              break;
            }
          }
        }
        if (!hitTransientError) {
          if (!page.list_complete && page.cursor) {
            nextKvCursor = page.cursor;
            moreWork = true;
          } else {
            nextKvCursor = null;
          }
        }
      } catch (err) {
        hitTransientError = true;
        transientErrorMsg = 'KV 暂存列表读取失败';
        logWorkerError('backup-replay', err);
      }
    }

    if (hitTransientError) {
      const step = Math.min(drain.backoffStep, DRAIN_BACKOFF_MS.length - 1);
      const delay = DRAIN_BACKOFF_MS[step];
      const next: DrainState = {
        pending: true,
        nextAlarmAt: now + delay,
        backoffStep: Math.min(drain.backoffStep + 1, DRAIN_BACKOFF_MS.length - 1),
        kvCursor: nextKvCursor,
        lastAttemptAt: now,
        lastSuccessAt: drain.lastSuccessAt,
        lastError: transientErrorMsg,
        lastSummary: summary,
      };
      await this.ctx.storage.put('drain', next);
      await this.ctx.storage.put('drain_status', toPublicDrainStatus(next));
      await this.ctx.storage.setAlarm(next.nextAlarmAt!);
      return;
    }

    if (moreWork) {
      const next: DrainState = {
        pending: true,
        nextAlarmAt: now + DRAIN_NEXT_BATCH_DELAY_MS,
        backoffStep: 0,
        kvCursor: nextKvCursor,
        lastAttemptAt: now,
        lastSuccessAt: now,
        lastError: null,
        lastSummary: summary,
      };
      await this.ctx.storage.put('drain', next);
      await this.ctx.storage.put('drain_status', toPublicDrainStatus(next));
      await this.ctx.storage.setAlarm(next.nextAlarmAt!);
      return;
    }

    // 全部排空（或仅剩永久跳过的冲突条目）：停下 alarm 避免空转，待每小时 cron 兜底复查。
    const skippedOnly =
      summary.kvSkipped > 0 &&
      summary.kvReplayed === 0 &&
      summary.kvObsolete === 0 &&
      summary.syncedUsers === 0 &&
      summary.syncedCheckpoints === 0;
    const finished: AutoDrainStatus & { skippedOnly?: boolean } = {
      pending: false,
      nextAlarmAt: null,
      backoffStep: 0,
      lastAttemptAt: now,
      lastSuccessAt: now,
      lastError: null,
      lastSummary: summary,
      ...(skippedOnly ? { skippedOnly: true } : {}),
    };
    await this.ctx.storage.put('drain_status', finished);
    await this.ctx.storage.delete(['drain']);
  }

  /**
   * Zero-D1-write operational metrics aggregator (`ops-metrics-v1` singleton).
   * Stores daily D1 meta estimates, device visit/account tracking (6h visit dedup),
   * bank load latencies, and batched API route health stats inside DO storage.
   */
  private async handleMetrics(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (path === '/metrics/d1-est') {
      if (request.method === 'GET') {
        const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
        const stored = await this.ctx.storage.get<{
          date: string;
          rowsRead: number;
          rowsWritten: number;
          readQueries: number;
          writeQueries: number;
          updatedAt: number;
        }>(`d1_est:${date}`);
        return Response.json(
          stored ?? { date, rowsRead: 0, rowsWritten: 0, readQueries: 0, writeQueries: 0, updatedAt: 0 }
        );
      }
      if (request.method === 'POST') {
        const body = (await request.json().catch(() => null)) as {
          date?: string;
          rowsRead?: number;
          rowsWritten?: number;
          readQueries?: number;
          writeQueries?: number;
        } | null;
        if (!body || typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
          return fail('无效日期', 400);
        }
        const key = `d1_est:${body.date}`;
        const cur = (await this.ctx.storage.get<{
          date: string;
          rowsRead: number;
          rowsWritten: number;
          readQueries: number;
          writeQueries: number;
          updatedAt: number;
        }>(key)) ?? {
          date: body.date,
          rowsRead: 0,
          rowsWritten: 0,
          readQueries: 0,
          writeQueries: 0,
          updatedAt: 0,
        };
        const safeNum = (v: unknown) =>
          typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
        const next = {
          date: body.date,
          rowsRead: cur.rowsRead + safeNum(body.rowsRead),
          rowsWritten: cur.rowsWritten + safeNum(body.rowsWritten),
          readQueries: cur.readQueries + safeNum(body.readQueries),
          writeQueries: cur.writeQueries + safeNum(body.writeQueries),
          updatedAt: Date.now(),
        };
        await this.ctx.storage.put(key, next);
        return Response.json({ ok: true });
      }
      return fail('无效操作', 405);
    }

    if (path === '/metrics/device' && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as {
        type?: 'visit' | 'auth';
        clientId?: string;
        authUserId?: number | null;
        ip?: string;
        uaSummary?: string;
        now?: number;
      } | null;
      if (!body || !body.clientId || (body.type !== 'visit' && body.type !== 'auth')) {
        return fail('无效设备指标', 400);
      }
      const key = `dev:${body.clientId}`;
      const now = typeof body.now === 'number' && Number.isFinite(body.now) ? body.now : Date.now();
      const ip = typeof body.ip === 'string' ? body.ip.trim().slice(0, 64) : '';
      const uaSummary = typeof body.uaSummary === 'string' ? body.uaSummary.trim().slice(0, 64) : '';
      const uid =
        typeof body.authUserId === 'number' && Number.isInteger(body.authUserId) && body.authUserId > 0
          ? body.authUserId
          : null;
      const existing = await this.ctx.storage.get<StoredDeviceMetric>(key);
      const isNewUser = uid !== null && (!existing || !existing.userIds.includes(uid));
      const isNewIp = Boolean(ip) && (!existing || !existing.ips.includes(ip));
      const userChanged = uid !== null && existing?.lastUserId !== uid;
      const ipChanged = Boolean(ip) && existing?.lastIp !== ip;
      const SIX_HOURS_MS = 6 * 3_600_000;

      // Dedup repeat visits from the same user & IP within 6h to save DO writes.
      if (
        existing &&
        body.type === 'visit' &&
        !isNewUser &&
        !isNewIp &&
        !userChanged &&
        !ipChanged &&
        now - existing.lastSeenAt < SIX_HOURS_MS
      ) {
        return Response.json({ ok: true, deduped: true });
      }

      const userIds = existing ? [...existing.userIds] : [];
      if (uid !== null && !userIds.includes(uid)) {
        if (userIds.length >= 20) userIds.shift();
        userIds.push(uid);
      }
      const ips = existing ? [...existing.ips] : [];
      if (ip) {
        const idx = ips.indexOf(ip);
        if (idx >= 0) ips.splice(idx, 1);
        ips.unshift(ip);
        if (ips.length > 10) ips.length = 10;
      }

      const next: StoredDeviceMetric = {
        clientId: body.clientId,
        lastUserId: uid ?? existing?.lastUserId ?? null,
        userIds,
        lastIp: ip || existing?.lastIp || '',
        ips,
        uaSummary: uaSummary || existing?.uaSummary || '',
        firstSeenAt: existing?.firstSeenAt ?? now,
        lastSeenAt: existing ? Math.max(existing.lastSeenAt, now) : now,
        visitCount: (existing?.visitCount ?? 0) + (body.type === 'visit' ? 1 : existing ? 0 : 1),
      };
      await this.ctx.storage.put(key, next);
      return Response.json({ ok: true });
    }

    if (path === '/metrics/bank-load' && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as {
        day?: string;
        bankId?: string;
        loadSource?: BankLoadSource;
        waitMs?: number;
        preloadHit?: boolean;
      } | null;
      if (
        !body ||
        typeof body.day !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(body.day) ||
        typeof body.bankId !== 'string' ||
        !body.bankId ||
        (body.loadSource !== 'memory' &&
          body.loadSource !== 'idb' &&
          body.loadSource !== 'static' &&
          body.loadSource !== 'api')
      ) {
        return fail('无效加载指标', 400);
      }
      const waitMs =
        typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) && body.waitMs >= 0
          ? Math.min(120_000, Math.round(body.waitMs))
          : 0;
      const key = `bl:${body.day}:${body.bankId}:${body.loadSource}`;
      const existing = await this.ctx.storage.get<StoredBankLoadMetric>(key);
      const next: StoredBankLoadMetric = existing
        ? {
            ...existing,
            loadCount: existing.loadCount + 1,
            totalWaitMs: existing.totalWaitMs + waitMs,
            maxWaitMs: Math.max(existing.maxWaitMs, waitMs),
            preloadHitCount: existing.preloadHitCount + (body.preloadHit ? 1 : 0),
          }
        : {
            day: body.day,
            bankId: body.bankId,
            loadSource: body.loadSource,
            loadCount: 1,
            totalWaitMs: waitMs,
            maxWaitMs: waitMs,
            preloadHitCount: body.preloadHit ? 1 : 0,
          };
      await this.ctx.storage.put(key, next);
      return Response.json({ ok: true });
    }

    if (path === '/metrics/api-batch' && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as {
        items?: Array<{
          day?: string;
          route?: string;
          requests?: number;
          errors4xx?: number;
          errors5xx?: number;
          totalDurationMs?: number;
        }>;
      } | null;
      const items = Array.isArray(body?.items) ? body.items : [];
      if (!items.length) return Response.json({ ok: true });

      const keysToRead: string[] = [];
      const validItems: StoredApiMetric[] = [];
      for (const item of items.slice(0, 64)) {
        if (
          !item ||
          typeof item.day !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(item.day) ||
          typeof item.route !== 'string' ||
          !item.route ||
          item.route.length > 32
        ) {
          continue;
        }
        const safeInt = (v: unknown) =>
          typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
        const reqs = safeInt(item.requests);
        if (reqs === 0) continue;
        validItems.push({
          day: item.day,
          route: item.route,
          requests: reqs,
          errors4xx: safeInt(item.errors4xx),
          errors5xx: safeInt(item.errors5xx),
          totalDurationMs: safeInt(item.totalDurationMs),
        });
        keysToRead.push(`api:${item.day}:${item.route}`);
      }
      if (!validItems.length) return Response.json({ ok: true });

      for (let i = 0; i < validItems.length; i++) {
        const key = keysToRead[i];
        const inc = validItems[i];
        const prev = await this.ctx.storage.get<StoredApiMetric>(key);
        const merged: StoredApiMetric = prev
          ? {
              day: inc.day,
              route: inc.route,
              requests: prev.requests + inc.requests,
              errors4xx: prev.errors4xx + inc.errors4xx,
              errors5xx: prev.errors5xx + inc.errors5xx,
              totalDurationMs: prev.totalDurationMs + inc.totalDurationMs,
            }
          : inc;
        await this.ctx.storage.put(key, merged);
      }
      return Response.json({ ok: true });
    }

    if (path === '/metrics/snapshot' && request.method === 'GET') {
      const sinceDay = url.searchParams.get('sinceDay') || '0000-01-01';
      const [devMap, blMap, apiMap] = await Promise.all([
        this.ctx.storage.list<StoredDeviceMetric>({ prefix: 'dev:' }),
        this.ctx.storage.list<StoredBankLoadMetric>({ prefix: 'bl:' }),
        this.ctx.storage.list<StoredApiMetric>({ prefix: 'api:' }),
      ]);
      const devices = [...devMap.values()];
      const bankLoads = [...blMap.values()].filter((m) => m.day >= sinceDay);
      const apiAgg = new Map<string, { requests: number; errors4xx: number; errors5xx: number; totalDurationMs: number }>();
      for (const m of apiMap.values()) {
        if (m.day < sinceDay) continue;
        const cur = apiAgg.get(m.route) ?? { requests: 0, errors4xx: 0, errors5xx: 0, totalDurationMs: 0 };
        cur.requests += m.requests;
        cur.errors4xx += m.errors4xx;
        cur.errors5xx += m.errors5xx;
        cur.totalDurationMs += m.totalDurationMs;
        apiAgg.set(m.route, cur);
      }
      const apiMetrics: AdminApiRouteMetric[] = [...apiAgg.entries()]
        .map(([route, s]) => ({
          route,
          requests: s.requests,
          errors4xx: s.errors4xx,
          errors5xx: s.errors5xx,
          avgDurationMs: s.requests > 0 ? Math.round(s.totalDurationMs / s.requests) : 0,
        }))
        .sort((a, b) => b.requests - a.requests);

      return Response.json({ devices, bankLoads, apiMetrics });
    }

    return fail('未知指标接口', 404);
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

function toPublicDrainStatus(drain: DrainState): AutoDrainStatus {
  return {
    pending: drain.pending,
    nextAlarmAt: drain.nextAlarmAt,
    backoffStep: drain.backoffStep,
    lastAttemptAt: drain.lastAttemptAt,
    lastSuccessAt: drain.lastSuccessAt,
    lastError: drain.lastError,
    lastSummary: drain.lastSummary,
  };
}
