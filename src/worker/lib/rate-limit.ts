// 进程内固定窗口限流：单个 isolate 内的最佳努力刹车，零 D1/KV 写入。
// Cloudflare 多 isolate 下总量上限约为 limit × isolate 数，不能替代边缘
// Rate Limiting 规则；它的作用是让单连接脚本刷量立刻撞墙，而不是精确配额。
// 键里必须带足够区分度（IP+用户/房间），校园 NAT 下同 IP 多人靠第二维区分。

interface Window {
  start: number;
  windowMs: number;
  count: number;
}

const windows = new Map<string, Window>();
const MAX_KEYS = 10_000;

/** 返回 0 表示放行；>0 为建议 Retry-After 秒数。 */
export function rateLimit(key: string, limit: number, windowMs: number, now = Date.now()): number {
  const start = Math.floor(now / windowMs) * windowMs;
  let entry = windows.get(key);
  if (!entry || entry.start !== start || entry.windowMs !== windowMs) {
    if (windows.size >= MAX_KEYS) {
      // 键被刷爆时先清真正过期的窗口；仍满则拒绝新键，避免内存无界增长。
      // 不同窗口长度的 start 对齐不同，不能用 start 不等判过期，
      // 否则长窗口（如 5 分钟）条目会被短窗口请求误删、限流被重置。
      for (const [k, v] of windows) if (v.start + v.windowMs <= now) windows.delete(k);
      if (windows.size >= MAX_KEYS && !windows.has(key)) {
        return Math.max(1, Math.ceil((start + windowMs - now) / 1000));
      }
    }
    entry = { start, windowMs, count: 0 };
    windows.set(key, entry);
  }
  if (entry.count >= limit) {
    return Math.max(1, Math.ceil((start + windowMs - now) / 1000));
  }
  entry.count += 1;
  return 0;
}

export function clientIp(request: Request): string {
  return (request.headers.get('cf-connecting-ip') || 'unknown').replace(/^::ffff:(?=\d+\.)/i, '');
}

/** 多维限流：任一维度超限即返回其 Retry-After；先查的维度会先计数。 */
export function rateLimitAll(
  checks: readonly (readonly [key: string, limit: number, windowMs: number])[],
): number {
  for (const [key, limit, windowMs] of checks) {
    const retry = rateLimit(key, limit, windowMs);
    if (retry) return retry;
  }
  return 0;
}

/**
 * IP 维度限流：生产流量经 Cloudflare 必带 cf-connecting-ip；
 * 缺失（本地 dev/离线测试）时跳过，避免所有请求挤进同一个 unknown 桶误伤。
 */
export function ipRateLimit(
  request: Request,
  checks: readonly (readonly [suffix: string, limit: number, windowMs: number])[],
): number {
  const ip = clientIp(request);
  if (ip === 'unknown') return 0;
  return rateLimitAll(checks.map(([suffix, limit, windowMs]) => [`${suffix}:${ip}`, limit, windowMs] as const));
}
