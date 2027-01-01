const BEIJING_TZ_OFFSET_MS = 8 * 3_600_000;

/**
 * Formats a UTC epoch millisecond timestamp into Beijing time (`UTC+8`) `YYYY-MM-DD`.
 */
export function formatBeijingDay(ts: number): string {
  const d = new Date(ts + BEIJING_TZ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
