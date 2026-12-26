import type { DisplayNameStatus } from '../../shared/types';

const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

// Asia/Shanghai (UTC+8)，按自然日切换，和客户端时区、上次改名的时刻无关。
export function renameDayStart(now: number): number {
  return Math.floor((now + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

export function renameQuota(changedAt: number | null, now: number): Pick<DisplayNameStatus, 'remaining' | 'resetInMs'> {
  const start = renameDayStart(now);
  return {
    remaining: changedAt === null || changedAt < start ? 1 : 0,
    resetInMs: start + DAY_MS - now,
  };
}
