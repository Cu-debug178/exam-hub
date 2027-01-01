import { eq } from 'drizzle-orm';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import {
  BACKUP_PROVIDER_LIMIT, type AdminBackupStatus, type BackupConfig, type BackupProvider,
  type BackupProviderResult, type BackupReplayResult, type IncrementalSyncRequest,
} from '../../shared/types';
import { isPlainObject, type ValidationResult } from '../../shared/validation';
import { userSettings, userSync } from '../db/schema';
import { parseSyncRequest } from '../sync/request';
import { settingsAnchorFallbackWrite } from '../sync/settings';
import { applySyncWrites } from '../sync/write';
import type { WorkerBindings } from '../types';
import { armAutoDrain } from './auto-drain';
import { isLocalOnlyMode } from './d1-budget';
import { logWorkerError } from './error-log';

export class StashPermanentError extends Error {}

const CONFIG_KEY = 'backup_config_v1';
const PREFIX = 'backup_stash:';
const LAST_STASH = 'backup_last_stash_v1';
const LAST_REPLAY = 'backup_last_replay_v1';
const REPLAY_BATCH = 10;
const LAST_STASH_THROTTLE_MS = 60_000;
const lastStashMetaByKv = new WeakMap<KVNamespace, number>();

export function validateBackupConfig(raw: unknown): ValidationResult<BackupConfig> {
  if (!isPlainObject(raw) || !Array.isArray(raw.providers) || raw.providers.length > BACKUP_PROVIDER_LIMIT) {
    return { ok: false, error: `最多可配置 ${BACKUP_PROVIDER_LIMIT} 个云端备份方式` };
  }
  const providers: BackupProvider[] = [];
  for (const item of raw.providers) {
    if (!isPlainObject(item) || (item.type !== 'kv' && item.type !== 'http') || typeof item.enabled !== 'boolean') {
      return { ok: false, error: '备份类型或启用状态无效' };
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > 40 || providers.some(p => p.name === name)) {
      return { ok: false, error: '名称需为 1 至 40 个字符且不能重复' };
    }
    const enabled = item.enabled;
    if (item.type === 'kv') {
      if (providers.some(p => p.type === 'kv')) return { ok: false, error: 'OPS_KV 只能添加一次' };
      providers.push({ type: 'kv', name, enabled });
      continue;
    }
    // 只允许将专用于备份的 secret 交给可配置的外部地址，避免转发管理员或 AI 密钥。
    if (typeof item.secretEnv !== 'string' || !/^BACKUP_[A-Za-z0-9_]{1,120}$/.test(item.secretEnv)) {
      return { ok: false, error: '请填写以 BACKUP_ 开头的密钥变量名，仅限字母、数字和下划线' };
    }
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    let parsed: URL | undefined;
    try { parsed = new URL(url); } catch { /* 统一返回固定错误，不回显输入 */ }
    if (!parsed || parsed.protocol !== 'https:' || !/^https:\/\//i.test(url) || url.length > 2048 ||
        parsed.username || parsed.password || /[?#\s\\]/.test(url)) {
      return { ok: false, error: '接收地址须为 HTTPS，不能包含凭据、查询参数或片段' };
    }
    // 始终重建白名单字段，配置和探针结果不保留任何额外的密钥或请求头。
    providers.push({ type: 'http', name, enabled, url, secretEnv: item.secretEnv });
  }
  const full = raw.full;
  if (full === undefined) return { ok: true, value: { providers } };
  if (!isPlainObject(full)) return { ok: false, error: '全量备份配置无效' };
  const { intervalHours, keep, targets } = full;
  if (typeof intervalHours !== 'number' || !Number.isSafeInteger(intervalHours) || intervalHours < 0 || intervalHours > 8760 ||
      typeof keep !== 'number' || !Number.isSafeInteger(keep) || keep < 1 || keep > 30) {
    return { ok: false, error: '间隔需为 0 至 8760 小时，保留份数需为 1 至 30 的整数' };
  }
  if (!Array.isArray(targets) || targets.length > providers.length || new Set(targets).size !== targets.length ||
      targets.some(name => !providers.some(p => p.enabled && p.name === name)) || (intervalHours && !targets.length)) {
    return { ok: false, error: '全量备份只能选择已启用且不重复的目标，定时任务至少需要一项' };
  }
  return { ok: true, value: { providers, full: { intervalHours, keep, targets } } };
}

export async function loadBackupConfig(kv: KVNamespace): Promise<BackupConfig> {
  const stored = await kv.get(CONFIG_KEY, 'json');
  if (stored === null) return { providers: [{ type: 'kv', name: 'Cloudflare KV', enabled: true }] };
  const config = validateBackupConfig(stored);
  if (!config.ok) throw new Error('备份配置无效');
  return config.value;
}

export function saveBackupConfig(kv: KVNamespace, config: BackupConfig) {
  return kv.put(CONFIG_KEY, JSON.stringify(config));
}

// 两类结果分键写入，避免暂存和搬回并发时互相覆盖。统计写入失败不能改变操作结果。
async function saveMeta(kv: KVNamespace, key: string, result: unknown) {
  try { await kv.put(key, JSON.stringify(result)); }
  catch (err) { logWorkerError('backup-meta', err); }
}

export async function getBackupStatus(kv?: KVNamespace): Promise<AdminBackupStatus> {
  if (!kv) return {
    config: { providers: [] }, kvBound: false, pendingCount: 0, oldestAt: null, lastStash: null, lastReplay: null,
  };
  const [config, lastStash, lastReplay] = await Promise.all([
    loadBackupConfig(kv), kv.get<AdminBackupStatus['lastStash']>(LAST_STASH, 'json'),
    kv.get<BackupReplayResult>(LAST_REPLAY, 'json'),
  ]);
  // 键按用户分组，第一页的第一条不一定最早。统计只翻键名，不读取答题内容。
  let pendingCount = 0;
  let oldestAt: number | null = null;
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: PREFIX, cursor });
    pendingCount += page.keys.length;
    for (const { name } of page.keys) {
      const at = Number(name.split(':')[2]);
      if (Number.isSafeInteger(at) && at > 0 && (oldestAt === null || at < oldestAt)) oldestAt = at;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return { config, kvBound: true, pendingCount, oldestAt, lastStash, lastReplay };
}

/** 密钥只在出站时读取。绝不跟随重定向或转发对端正文。 */
export async function postBackup(env: WorkerBindings, provider: BackupProvider & { type: 'http' },
  body: string | ReadableStream<Uint8Array>, timeoutMs: number): Promise<BackupProviderResult> {
  const { name } = provider;
  const secret: unknown = Reflect.get(env, provider.secretEnv);
  if (typeof secret !== 'string' || !secret.trim()) return { name, ok: false, error: '未配置服务端密钥' };
  try {
    const response = await fetch(provider.url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret.trim() }, body,
    });
    void response.body?.cancel().catch(() => {});
    return { name, ok: response.ok, status: response.status };
  } catch (err) {
    logWorkerError('backup-provider', err);
    return { name, ok: false, error: '请求失败或超时' };
  }
}

/** 未传暂存键时只发无用户数据的探针。 */
async function deliver(env: WorkerBindings, provider: BackupProvider, json: string, key?: string): Promise<BackupProviderResult> {
  if (provider.type === 'http') return postBackup(env, provider, json, 4000);
  const { name } = provider;
  try {
    const kv = env.OPS_KV!;
    if (key) await kv.put(key, json);
    else {
      const probeKey = 'backup_probe:' + crypto.randomUUID();
      await kv.put(probeKey, json, { expirationTtl: 300 });
      await kv.delete(probeKey);
    }
    return { name, ok: true };
  } catch (err) {
    logWorkerError('backup-provider', err);
    return { name, ok: false, error: 'KV 操作失败' };
  }
}

export function testBackupProvider(env: WorkerBindings, provider: BackupProvider) {
  return deliver(env, provider, JSON.stringify({ kind: 'probe', version: 1, at: Date.now() }));
}

export async function stashFailedSync(env: WorkerBindings, userId: number, body: IncrementalSyncRequest) {
  const kv = env.OPS_KV;
  if (!kv || isLocalOnlyMode() || (!body.changes.length && !body.settings)) return;
  const at = Date.now();
  const providers = (await loadBackupConfig(kv)).providers.filter(p => p.enabled);
  if (!providers.length) return;
  const id = crypto.randomUUID();
  const key = `${PREFIX}${userId}:${at}:${id}`;
  const json = JSON.stringify({
    kind: 'sync', version: 1, id, at, userId, resetGeneration: body.resetGeneration ?? 0,
    changes: body.changes, settingsBase: body.settingsBase,
    // 老协议允许省略时间。固定为收到请求时的时间，避免搬回时覆盖之后的新设置。
    settings: body.settings && { ...body.settings, updatedAt: body.settings.updatedAt ?? at },
  });
  const results = await Promise.all(providers.map(provider => deliver(env, provider, json, key)));
  let kvStashed = false;
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (!result.ok) logWorkerError('backup-stash', undefined, undefined, result.status);
    else if (providers[i].type === 'kv') kvStashed = true;
  }
  const lastMeta = lastStashMetaByKv.get(kv) ?? 0;
  if (at - lastMeta >= LAST_STASH_THROTTLE_MS) {
    lastStashMetaByKv.set(kv, at);
    await saveMeta(kv, LAST_STASH, { at, results });
  }
  if (kvStashed) {
    await armAutoDrain(env).catch(() => {});
  }
}

async function restoreEntry(db: DrizzleD1Database, key: string, raw: unknown, env?: WorkerBindings) {
  const parsed = parseSyncRequest(raw);
  if (!parsed.ok || !isPlainObject(raw) || raw.version !== 1 || raw.kind !== 'sync' ||
      !parsed.value.userId || parsed.value.resetGeneration === undefined || !Array.isArray(raw.changes) ||
      (!parsed.value.changes.length && !parsed.value.settings) ||
      (parsed.value.settings && parsed.value.settings.updatedAt === undefined) ||
      typeof raw.id !== 'string' || !Number.isSafeInteger(raw.at) || key !== `${PREFIX}${parsed.value.userId}:${raw.at}:${raw.id}`) {
    throw new StashPermanentError('暂存记录无效');
  }
  const { userId, resetGeneration, settings } = parsed.value;
  const applied = await applySyncWrites(db, userId, parsed.value, env);
  const row = await db.select({ generation: userSync.resetGeneration, updatedAt: userSettings.updatedAt })
    .from(userSync).leftJoin(userSettings, eq(userSettings.userId, userSync.userId))
    .where(eq(userSync.userId, userId)).get();
  if (!row || row.generation < resetGeneration) throw new StashPermanentError('代次不匹配');
  if (row.generation > resetGeneration) return 'obsolete' as const;
  // 已经由客户端或另一份副本写入的记录可安全清理。
  // 基版冲突且传入时间更新时：仅含续做锚点的旧暂存按 LWW 安全补写锚点并清理（不覆盖主题/筛选/答案格式偏好）；
  // 含偏好字段且基版冲突时标记 obsolete 清理（changes 已合并），彻底避免历史 160 条 KV 死循环积压。
  if (settings && !applied && (row.updatedAt ?? -1) < settings.updatedAt!) {
    const hasPreferenceField =
      settings.theme !== undefined ||
      settings.answerFormat !== undefined ||
      settings.filter !== undefined;
    if (!hasPreferenceField) {
      await settingsAnchorFallbackWrite(db, userId, resetGeneration, settings);
      return 'succeeded' as const;
    }
    return 'obsolete' as const;
  }
  return 'succeeded' as const;
}

/**
 * 单条 KV 暂存搬回（供手工 replay 与 DO 自动排空共用）。
 * 并发已被其他通道删掉（`kv.get === null`）时静默返回 `'missing'`，不计入失败。
 * 区分永久性冲突/损坏（`StashPermanentError`）与瞬时 D1/KV 故障。
 */
export async function restoreStashedEntry(
  db: DrizzleD1Database,
  kv: KVNamespace,
  name: string,
  env?: WorkerBindings,
): Promise<'succeeded' | 'obsolete' | 'missing'> {
  const rawText = await kv.get(name);
  if (rawText === null) return 'missing';
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw new StashPermanentError('暂存记录无效');
  }
  const effectiveEnv = env ?? ({ OPS_KV: kv } as WorkerBindings);
  const outcome = await restoreEntry(db, name, raw, effectiveEnv);
  await kv.delete(name);
  return outcome;
}

/** 禁用或移除 KV 只停止新暂存，已存的记录仍可搬回。按页限制单次 Worker 的 D1 和 KV 操作量。 */
export async function replayBackups(kv: KVNamespace, database: D1Database, cursor?: string, env?: WorkerBindings) {
  const db = drizzle(database);
  const page = await kv.list({ prefix: PREFIX, limit: REPLAY_BATCH, cursor });
  const result: BackupReplayResult = { at: Date.now(), succeeded: 0, failed: 0, obsolete: 0 };
  const effectiveEnv = env ?? ({ OPS_KV: kv } as WorkerBindings);
  for (const { name } of page.keys) {
    try {
      const outcome = await restoreStashedEntry(db, kv, name, effectiveEnv);
      if (outcome !== 'missing') result[outcome]++;
    } catch (err) {
      result.failed++;
      logWorkerError('backup-replay', err);
    }
  }
  await saveMeta(kv, LAST_REPLAY, result);
  return { ...result, cursor: page.list_complete ? null : page.cursor };
}
