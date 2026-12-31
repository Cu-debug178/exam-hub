import { logWorkerError } from './error-log';
import initial from '../../../drizzle/migrations/0009_subject_keys.sql';
import upgrade from '../../../drizzle/migrations/0011_subject_key_v2.sql';
import type { WorkerBindings } from '../types';

export class SubjectKeyStoreUnavailableError extends Error {}
export class KeyRateLimitError extends Error {
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super('尝试次数过多，请稍后再试');
    this.retryAfter = retryAfter;
  }
}

// 直接复用幂等迁移，兼容代码先于 D1 迁移部署的旧实例。两份文件仅含简单 DDL。
const ddl = [initial, upgrade].flatMap((sql) =>
  sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)
);
let initialized = false;

export async function withKeyStore<T>(env: WorkerBindings, run: (db: D1Database) => Promise<T>): Promise<T> {
  try {
    if (!initialized) {
      await env.DB.batch(ddl.map((sql) => env.DB.prepare(sql)));
      initialized = true;
    }
    return await run(env.DB);
  } catch (err) {
    if (err instanceof KeyRateLimitError || err instanceof SubjectKeyStoreUnavailableError) throw err;
    // 不记录带绑定值的 D1 错误。状态未知时不能将锁定科目当作公开科目。
    logWorkerError('subject-key-store', err);
    throw new SubjectKeyStoreUnavailableError();
  }
}

export async function sha256(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const minute = 60_000;
const day = 1440 * minute;
let lastSweep = 0;

function networkPrefix(ip: string): string {
  const normalized = ip.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  if (normalized.includes('.')) return normalized.replace(/\.\d+$/, '.0');
  if (!normalized.includes(':')) return 'unknown';
  const [start, end] = normalized.split('::');
  const left = start ? start.split(':') : [];
  const right = end ? end.split(':') : [];
  return [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    .slice(0, 4).map((v) => Number.parseInt(v, 16).toString(16)).join(':');
}

export type RateLimitSlotKind = 'admin' | 'activate' | 'issue' | 'invite_redeem' | 'privilege_redeem';

/** PBKDF2 前原子预占，成功后退还失败额度。条件更新本身拒绝超额请求。 */
export async function claimSlot(db: D1Database, request: Request, kind: RateLimitSlotKind, subject = '') {
  const now = Date.now();
  const ip = (request.headers.get('cf-connecting-ip') || 'unknown').replace(/^::ffff:(?=\d+\.)/i, '');
  // 保留原有每 IPv4 地址的 20 次限制，IPv6 聚合到 /64，签发上限按网段统计。
  const prefix = kind === 'issue' || ip.includes(':') ? networkPrefix(ip) : ip;
  // privilege_redeem 支持按 userId 独立维度（subject = 'user:<id>'），防止换 IP 绕过单账号限流。
  const isUserScoped = kind === 'privilege_redeem' && subject.startsWith('user:');
  const scope = isUserScoped
    ? `${kind}:${subject}`
    : `${kind}:${await sha256(prefix)}:${subject}`;
  const [duration, limit] =
    kind === 'admin' || kind === 'invite_redeem' || kind === 'privilege_redeem'
      ? [15 * minute, 10]
      : kind === 'issue'
        ? [day, 2000]
        : [10 * minute, 20];
  const start = Math.floor(now / duration) * duration;
  const retry = new KeyRateLimitError(Math.ceil((start + duration - now) / 1000));
  if (now - lastSweep > 60 * minute) {
    lastSweep = now;
    await db.prepare('DELETE FROM activation_rate_limits WHERE window_start < ?').bind(now - 2 * day).run();
  }
  const result = await db.prepare(
    `INSERT INTO activation_rate_limits (scope, window_start, fail_count) VALUES (?, ?, 1)
     ON CONFLICT(scope) DO UPDATE SET
       fail_count = CASE WHEN window_start = excluded.window_start THEN fail_count + 1 ELSE 1 END,
       window_start = excluded.window_start
     WHERE window_start < excluded.window_start OR (window_start = excluded.window_start AND fail_count < ?)
     RETURNING fail_count`
  ).bind(scope, start, limit).first();
  // 其他实例也可能退还额度，不能在单个 isolate 中缓存封禁直至窗口结束。
  if (!result) throw retry;
  return async () => {
    // 签发完成后退还额度失败不应让用户丢失已兑换的一次性密钥。
    await db.prepare(`UPDATE activation_rate_limits SET fail_count = MAX(0, fail_count - 1)
      WHERE scope = ? AND window_start = ?`).bind(scope, start).run()
      .catch(() => console.warn('密钥限流计数更新失败'));
  };
}
