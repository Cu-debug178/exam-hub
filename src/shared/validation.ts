export const MAX_ID_LENGTH = 128;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isMember<T>(allowed: ReadonlySet<T>, value: unknown): value is T {
  return allowed.has(value as T);
}

export function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(Math.floor(value)) || value < 0) return null;
  return Math.floor(value);
}
