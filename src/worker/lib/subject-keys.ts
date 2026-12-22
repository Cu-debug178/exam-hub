import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { subjectKeys } from '../db/schema';
import type { WorkerBindings } from '../types';
import { hashPassword, verifyPassword } from './crypto';

/**
 * 科目「密钥隐藏」：管理员给科目设密钥后，/api/catalog 默认不下发该科目；
 * 用户在设置里输入密钥，服务端校验（PBKDF2 哈希比对，明文不落库、不下发）
 * 通过后发一个激活凭证，客户端存 localStorage，之后目录/题库请求带
 * `X-Subject-Activations: subjectId:token,...` 头，服务端据此放行。
 * 凭证由当前密钥哈希派生：管理员换密钥（新盐新哈希）或清除后旧凭证自动失效。
 */

export const ACTIVATIONS_HEADER = 'x-subject-activations';
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface SubjectKeyRecord {
  subjectId: string;
  keySalt: string;
  keyHash: string;
  updatedAt: number;
}

const ensuredDbs = new WeakSet<object>();

export async function ensureSubjectKeysTable(env: WorkerBindings): Promise<void> {
  if (!env.DB || ensuredDbs.has(env.DB)) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS subject_keys (
      subject_id TEXT PRIMARY KEY,
      key_salt TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();
  ensuredDbs.add(env.DB);
}

export async function listSubjectKeys(env: WorkerBindings): Promise<SubjectKeyRecord[]> {
  if (!env.DB) return [];
  try {
    await ensureSubjectKeysTable(env);
    const db = drizzle(env.DB);
    return await db.select().from(subjectKeys).all();
  } catch (err) {
    console.error('listSubjectKeys failed', err);
    return [];
  }
}

export function normalizeSubjectKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

export function isValidSubjectKey(key: string): boolean {
  return key.length >= 4 && key.length <= 64;
}

/** 设置/更换密钥。同一密钥不许给两个科目用，否则激活时无法判断解锁哪科。 */
export async function setSubjectKey(
  env: WorkerBindings,
  subjectId: string,
  key: string
): Promise<{ ok: true; updatedAt: number } | { ok: false; error: string }> {
  if (!SAFE_ID_RE.test(subjectId)) return { ok: false, error: '科目 id 不合法' };
  if (!isValidSubjectKey(key)) return { ok: false, error: '密钥需为 4–64 位' };
  const existing = await listSubjectKeys(env);
  for (const rec of existing) {
    if (rec.subjectId === subjectId) continue;
    if (await verifyPassword(key, rec.keySalt, rec.keyHash)) {
      return { ok: false, error: '这个密钥已用于其他科目，请换一个' };
    }
  }
  await ensureSubjectKeysTable(env);
  const { saltHex, hashHex } = await hashPassword(key);
  const updatedAt = Date.now();
  const db = drizzle(env.DB);
  const values = { subjectId, keySalt: saltHex, keyHash: hashHex, updatedAt };
  await db
    .insert(subjectKeys)
    .values(values)
    .onConflictDoUpdate({
      target: subjectKeys.subjectId,
      set: { keySalt: saltHex, keyHash: hashHex, updatedAt },
    });
  return { ok: true, updatedAt };
}

// 自动生成密钥：去掉易混字符（0/O/1/l/I），12 位方便同学手输；
// 明文只在生成响应里回管理员一次，库里仍只存哈希，丢了只能重新生成。
const GENERATED_KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateSubjectKeyPlaintext(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => GENERATED_KEY_ALPHABET[b % GENERATED_KEY_ALPHABET.length]).join('');
}

/** 生成并设置新密钥（更换时旧密钥与旧激活凭证一并失效）。 */
export async function generateSubjectKey(
  env: WorkerBindings,
  subjectId: string
): Promise<{ ok: true; key: string; updatedAt: number } | { ok: false; error: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = generateSubjectKeyPlaintext();
    const result = await setSubjectKey(env, subjectId, key);
    if (result.ok) return { ok: true, key, updatedAt: result.updatedAt };
    if (!result.error.includes('其他科目')) return result;
  }
  return { ok: false, error: '生成密钥失败，请重试' };
}

export async function clearSubjectKey(env: WorkerBindings, subjectId: string): Promise<void> {
  await ensureSubjectKeysTable(env);
  const db = drizzle(env.DB);
  await db.delete(subjectKeys).where(eq(subjectKeys.subjectId, subjectId));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 激活凭证：由当前密钥哈希派生，换/清密钥后旧凭证自然失效。 */
export async function activationTokenFor(rec: SubjectKeyRecord): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`eh-subject-activation:${rec.subjectId}:${rec.keyHash}:${rec.updatedAt}`)
  );
  return toHex(new Uint8Array(digest));
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

/** 解析客户端激活头，返回已解锁科目 id 集合（凭证与当前密钥哈希比对）。 */
export async function resolveUnlockedSubjects(
  request: Request,
  env: WorkerBindings,
  records?: SubjectKeyRecord[]
): Promise<Set<string>> {
  const unlocked = new Set<string>();
  const header = request.headers.get(ACTIVATIONS_HEADER) ?? '';
  if (!header) return unlocked;
  const presented = new Map<string, string>();
  for (const part of header.split(',')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const id = part.slice(0, idx).trim();
    const token = part.slice(idx + 1).trim();
    if (SAFE_ID_RE.test(id) && token) presented.set(id, token);
  }
  if (presented.size === 0) return unlocked;
  const recs = records ?? (await listSubjectKeys(env));
  for (const rec of recs) {
    const token = presented.get(rec.subjectId);
    if (!token) continue;
    if (await timingSafeStringEqual(token, await activationTokenFor(rec))) {
      unlocked.add(rec.subjectId);
    }
  }
  return unlocked;
}

// 激活接口防爆破：单 isolate 内按 IP 记失败次数（best-effort，PBKDF2 本身已很慢）。
const failWindows = new Map<string, { count: number; resetAt: number }>();
const FAIL_LIMIT = 20;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

export function activationRateLimited(request: Request): boolean {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const now = Date.now();
  const entry = failWindows.get(ip);
  if (!entry || entry.resetAt <= now) return false;
  return entry.count >= FAIL_LIMIT;
}

export function recordActivationFailure(request: Request): void {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const now = Date.now();
  const entry = failWindows.get(ip);
  if (!entry || entry.resetAt <= now) {
    failWindows.set(ip, { count: 1, resetAt: now + FAIL_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

/** 用密钥激活：遍历已设密钥科目逐个校验（科目数很少），命中返回凭证。 */
export async function activateSubjectByKey(
  env: WorkerBindings,
  key: string
): Promise<{ subjectId: string; token: string } | null> {
  if (!isValidSubjectKey(key)) return null;
  const recs = await listSubjectKeys(env);
  for (const rec of recs) {
    if (await verifyPassword(key, rec.keySalt, rec.keyHash)) {
      return { subjectId: rec.subjectId, token: await activationTokenFor(rec) };
    }
  }
  return null;
}
