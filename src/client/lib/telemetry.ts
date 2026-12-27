import type { BankLoadSource, TelemetryBeaconPayload } from '../../shared/types';

/**
 * Lightweight, non-blocking client telemetry helper.
 *
 * - Persists an anonymous UUID v4 `client_id` in `localStorage` so both unauthenticated
 *   visitors and signed-in learners are counted consistently.
 * - Throttles visit heartbeats once per browser session via `sessionStorage`.
 * - Never throws or blocks user interaction when offline or blocked by privacy extensions.
 */

const CLIENT_ID_STORAGE_KEY = 'exam_hub_v2_client_id';
const VISIT_SENT_SESSION_KEY = 'exam_hub_v2_visit_beacon_sent';
const BEACON_ENDPOINT = '/api/telemetry/beacon';
export const BANK_LOAD_SAMPLE_RATE = 0.2;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let memoryClientId: string | null = null;
let memoryVisitSent = false;

function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getOrCreateClientId(): string {
  if (memoryClientId) return memoryClientId;

  if (typeof window !== 'undefined') {
    try {
      const existing = window.localStorage.getItem(CLIENT_ID_STORAGE_KEY)?.trim() ?? '';
      if (UUID_V4_RE.test(existing)) {
        memoryClientId = existing;
        return existing;
      }
      const created = generateUuidV4();
      window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, created);
      memoryClientId = created;
      return created;
    } catch {
      // Fall through to in-memory UUID when storage is blocked.
    }
  }

  memoryClientId = generateUuidV4();
  return memoryClientId;
}

function sendBeaconPayload(payload: TelemetryBeaconPayload): void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  try {
    const body = JSON.stringify(payload);
    // Use `fetch` with `credentials: 'same-origin'` & `keepalive: true` so the HttpOnly
    // `exam_sid` cookie is always sent reliably and errors are swallowed cleanly.
    void fetch(BEACON_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body,
    }).catch(() => {
      // Telemetry is strictly best-effort and must never surface errors.
    });
  } catch {
    // Ignore serialization or transport issues.
  }
}

/**
 * Reports one visit heartbeat per browser session (throttled via `sessionStorage`).
 * Counts both anonymous visitors and already-authenticated learners.
 */
export function reportVisitHeartbeat(): void {
  if (typeof window === 'undefined') return;
  if (memoryVisitSent) return;

  try {
    if (window.sessionStorage.getItem(VISIT_SENT_SESSION_KEY) === '1') {
      memoryVisitSent = true;
      return;
    }
    window.sessionStorage.setItem(VISIT_SENT_SESSION_KEY, '1');
  } catch {
    // Continue with in-memory throttle if sessionStorage is unavailable.
  }

  memoryVisitSent = true;
  sendBeaconPayload({
    type: 'visit',
    clientId: getOrCreateClientId(),
  });
}

/**
 * Associates the current browser `client_id` with the newly signed-in or registered user.
 * The Worker extracts the verified `user_id` directly from the `exam_sid` session cookie.
 */
export function reportAuthLink(): void {
  if (typeof window === 'undefined') return;
  sendBeaconPayload({
    type: 'auth',
    clientId: getOrCreateClientId(),
  });
}

/**
 * Reports an active bank open performance sample (source + wait duration + preload hit).
 */
export function reportBankLoadMetric(params: {
  bankId: string;
  loadSource: BankLoadSource;
  waitMs: number;
  preloadHit: boolean;
}): void {
  if (typeof window === 'undefined') return;
  const cleanId = params.bankId.trim();
  // 各来源采用同一独立采样率，保留比例口径。访问、登录与答题同步不经过此分支。
  if (!cleanId || Math.random() >= BANK_LOAD_SAMPLE_RATE) return;
  const clampedWait = Number.isFinite(params.waitMs)
    ? Math.max(0, Math.min(120_000, Math.round(params.waitMs)))
    : 0;

  sendBeaconPayload({
    type: 'bank_load',
    clientId: getOrCreateClientId(),
    bankId: cleanId,
    loadSource: params.loadSource,
    waitMs: clampedWait,
    preloadHit: Boolean(params.preloadHit),
  });
}
