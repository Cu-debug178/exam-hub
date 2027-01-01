import { sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { userSessionEpochs } from '../db/schema';
import type { WorkerBindings } from '../types';

/**
 * Stateless HMAC-SHA256 session & fallback device tokens (zero D1 writes on login).
 *
 * Formats:
 * - Web cookie (`exam_sid`): `ehs2.<base64url(payload)>.<base64url(mac)>` (30-day TTL)
 * - App fallback bearer:     `ehd2.<base64url(payload)>.<base64url(mac)>` (180-day TTL)
 *
 * Security:
 * - Domain-separated HMAC keys derived from `SESSION_SECRET || ADMIN_SECRET`.
 * - Signature checked with `crypto.subtle.timingSafeEqual`.
 * - Never trusts roles/permissions from the token payload: online requests always resolve
 *   fresh `role`/`permissions`/`fallbackEnabled`/`validAfter` from D1. When D1 reads fail,
 *   super_admin/privilege identities are only granted via the DO mirror, and stateless
 *   tokens fall back strictly to `role: 'user'` (never self-elevating).
 * - Password reset and admin force-logout bump `user_session_epochs.valid_after`,
 *   immediately revoking all stateless tokens issued earlier.
 */

export const STATELESS_SESSION_PREFIX = 'ehs2.';
export const STATELESS_DEVICE_PREFIX = 'ehd2.';

const SESSION_TTL_MS = 30 * 86_400_000;
const DEVICE_TTL_MS = 180 * 86_400_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface StatelessTokenPayload {
  v: 2;
  uid: number;
  u: string;
  d: string;
  iat: number;
  exp: number;
}

export function getSessionSecret(env?: WorkerBindings): string {
  if (!env) return '';
  return env.SESSION_SECRET?.trim() || env.ADMIN_SECRET?.trim() || '';
}

export function isStatelessSessionToken(token: string): boolean {
  return token.startsWith(STATELESS_SESSION_PREFIX);
}

export function isStatelessDeviceToken(token: string): boolean {
  return token.startsWith(STATELESS_DEVICE_PREFIX);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  try {
    const binary = atob(padded + '='.repeat(padLen));
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importDomainKey(secret: string, domain: string): Promise<CryptoKey> {
  const derived = await crypto.subtle.digest('SHA-256', encoder.encode(`${domain}:${secret}`));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function signWithDomain(secret: string, domain: string, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await importDomainKey(secret, domain);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(sig);
}

async function signToken(
  prefix: string,
  domain: string,
  secret: string,
  user: { id: number; username: string; displayName: string },
  ttlMs: number,
  now = Date.now()
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = now + ttlMs;
  const payload: StatelessTokenPayload = {
    v: 2,
    uid: user.id,
    u: user.username.slice(0, 48),
    d: user.displayName.slice(0, 48),
    iat: now,
    exp: expiresAt,
  };
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = await signWithDomain(secret, domain, `${prefix}${encodedPayload}`);
  return { token: `${prefix}${encodedPayload}.${toBase64Url(sig)}`, expiresAt };
}

async function verifyToken(
  prefix: string,
  domain: string,
  secret: string,
  token: string,
  now = Date.now()
): Promise<StatelessTokenPayload | null> {
  if (!secret || !token.startsWith(prefix)) return null;
  const rest = token.slice(prefix.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot !== rest.lastIndexOf('.')) return null;
  const encodedPayload = rest.slice(0, dot);
  const encodedSig = rest.slice(dot + 1);
  if (!encodedPayload || !encodedSig) return null;

  const sigBytes = fromBase64Url(encodedSig);
  if (!sigBytes || sigBytes.byteLength !== 32) return null;

  const expectedSig = await signWithDomain(secret, domain, `${prefix}${encodedPayload}`);
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', sigBytes),
    crypto.subtle.digest('SHA-256', expectedSig),
  ]);
  if (!crypto.subtle.timingSafeEqual(da, db)) return null;

  const payloadBytes = fromBase64Url(encodedPayload);
  if (!payloadBytes) return null;

  try {
    const parsed = JSON.parse(decoder.decode(payloadBytes)) as Partial<StatelessTokenPayload>;
    if (
      parsed.v !== 2 ||
      typeof parsed.uid !== 'number' ||
      !Number.isSafeInteger(parsed.uid) ||
      parsed.uid <= 0 ||
      typeof parsed.u !== 'string' ||
      !parsed.u ||
      typeof parsed.d !== 'string' ||
      typeof parsed.iat !== 'number' ||
      !Number.isSafeInteger(parsed.iat) ||
      typeof parsed.exp !== 'number' ||
      !Number.isSafeInteger(parsed.exp) ||
      parsed.exp <= now
    ) {
      return null;
    }
    return parsed as StatelessTokenPayload;
  } catch {
    return null;
  }
}

export function signStatelessSessionToken(
  secret: string,
  user: { id: number; username: string; displayName: string },
  now = Date.now()
): Promise<{ token: string; expiresAt: number }> {
  return signToken(STATELESS_SESSION_PREFIX, 'exam-hub:session:v2', secret, user, SESSION_TTL_MS, now);
}

export function verifyStatelessSessionToken(
  secret: string,
  token: string,
  now = Date.now()
): Promise<StatelessTokenPayload | null> {
  return verifyToken(STATELESS_SESSION_PREFIX, 'exam-hub:session:v2', secret, token, now);
}

export function signStatelessDeviceToken(
  secret: string,
  user: { id: number; username: string; displayName: string },
  now = Date.now()
): Promise<{ token: string; expiresAt: number }> {
  return signToken(STATELESS_DEVICE_PREFIX, 'exam-hub:device:v2', secret, user, DEVICE_TTL_MS, now);
}

export function verifyStatelessDeviceToken(
  secret: string,
  token: string,
  now = Date.now()
): Promise<StatelessTokenPayload | null> {
  return verifyToken(STATELESS_DEVICE_PREFIX, 'exam-hub:device:v2', secret, token, now);
}

/**
 * Advances `user_session_epochs.valid_after` so every stateless Web/device token
 * minted before `cutoff` is immediately rejected on online verification.
 * Pass `condition` (e.g. `exists(...)`) inside batch transactions to only bump when a claim succeeded.
 */
export function bumpUserSessionEpochStatement(
  db: DrizzleD1Database,
  userId: number,
  now = Date.now(),
  condition?: ReturnType<typeof sql>
) {
  const cutoff = now + 1;
  if (condition) {
    return db
      .insert(userSessionEpochs)
      .select(
        sql`SELECT ${userId}, ${cutoff} WHERE ${condition}`
      )
      .onConflictDoUpdate({
        target: userSessionEpochs.userId,
        set: { validAfter: sql`MAX(${userSessionEpochs.validAfter}, ${cutoff})` },
      });
  }
  return db
    .insert(userSessionEpochs)
    .values({ userId, validAfter: cutoff })
    .onConflictDoUpdate({
      target: userSessionEpochs.userId,
      set: { validAfter: sql`MAX(${userSessionEpochs.validAfter}, ${cutoff})` },
    });
}
