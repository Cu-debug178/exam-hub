import { parseLimitedKey } from '../../shared/key-format';
import type { LimitedKeyView, SubjectActivation } from '../../shared/types';
import type { WorkerBindings } from '../types';
import { randomHex, verifyPassword } from './crypto';
import { claimSlot, sha256, withKeyStore } from './key-store';

export const ACTIVATIONS_HEADER = 'x-subject-activations';

export interface SubjectKeyRecord {
  subjectId: string;
  keySalt: string;
  keyHash: string;
  updatedAt: number;
  revokedAt: number;
  keyWeak: number;
  legacyRetired: number;
  original: number;
}

// 不跨请求缓存授权决策：换钥、撤销、清除在不同 Worker 实例也应立即生效。
export function listSubjectKeys(env: WorkerBindings) {
  return withKeyStore(env, async (db) => (await db.prepare(
    `SELECT k.subject_id subjectId, k.key_salt keySalt, k.key_hash keyHash, k.updated_at updatedAt,
      COALESCE(m.revoked_at, 0) revokedAt, COALESCE(m.key_weak, 1) keyWeak,
      COALESCE(m.legacy_retired, 0) legacyRetired, m.subject_id IS NULL original
     FROM subject_keys k LEFT JOIN subject_key_meta m USING(subject_id)`
  ).all<SubjectKeyRecord>()).results);
}

export function limitedStatus(key: Pick<LimitedKeyView, 'revokedAt' | 'expiresAt' | 'useCount' | 'maxUses'>): LimitedKeyView['status'] {
  if (key.revokedAt !== null) return 'revoked';
  if (key.expiresAt !== null && key.expiresAt <= Date.now()) return 'expired';
  return key.useCount >= key.maxUses ? 'exhausted' : 'active';
}

type Proof = { origin: 'key' | 'legacy-upgrade'; hash: string } | { origin: 'limited'; id: string };

/** 签发和限次扣减同一事务。只有本次随机摘要成功入库才扣次数，任一 SQL 失败均回滚。 */
async function issue(db: D1Database, request: Request, subjectId: string, proof: Proof) {
  const refund = await claimSlot(db, request, 'issue', subjectId);
  let issued = false;
  try {
    const token = randomHex(32);
    const hash = await sha256(token);
    const now = Date.now();
    const id = proof.origin === 'limited' ? proof.id : null;
    // 校验到入库之间可能发生换钥，按数据库当前状态再次约束插入。
    const condition = proof.origin === 'limited'
      ? `EXISTS (SELECT 1 FROM subject_limited_keys WHERE id = ? AND subject_id = k.subject_id
          AND revoked_at IS NULL AND use_count < max_uses AND (expires_at IS NULL OR expires_at > ?))`
      : proof.origin === 'key' ? 'k.key_hash = ?'
      : `COALESCE(m.legacy_retired, 0) = 0 AND ((m.subject_id IS NULL AND k.key_hash = ?)
          OR EXISTS (SELECT 1 FROM subject_key_legacy l WHERE l.subject_id = k.subject_id
            AND l.key_hash = ? AND l.updated_at > m.revoked_at))`;
    const args = proof.origin === 'limited' ? [proof.id, now] : proof.origin === 'key' ? [proof.hash] : [proof.hash, proof.hash];
    const insert = db.prepare(
      `INSERT INTO subject_activations (subject_id, token_hash, created_at, origin, limited_key_id)
       SELECT k.subject_id, ?, MAX(?, COALESCE(m.revoked_at, 0) + 1), ?, ?
       FROM subject_keys k LEFT JOIN subject_key_meta m USING(subject_id)
       WHERE k.subject_id = ? AND (` + condition + ') RETURNING id'
    ).bind(hash, now, proof.origin, id, subjectId, ...args);
    const statements = [insert];
    if (id) statements.push(db.prepare(
      `UPDATE subject_limited_keys SET use_count = use_count + 1, last_used_at = ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM subject_activations WHERE token_hash = ?)`
    ).bind(now, id, hash));
    const [result] = await db.batch<{ id: number }>(statements);
    const activationId = result.results[0]?.id;
    issued = !!activationId;
    return issued ? { subjectId, token, activationId } : null;
  } finally {
    if (!issued) await refund();
  }
}

interface Lookup extends LimitedKeyView {
  subjectId: string;
  keyHash: string;
  keySalt: string;
}

function limitedLookup(db: D1Database, id: string) {
  return db.prepare(`SELECT subject_id subjectId, key_salt keySalt, key_hash keyHash,
    max_uses maxUses, use_count useCount, expires_at expiresAt, revoked_at revokedAt
    FROM subject_limited_keys WHERE id = ?`).bind(id).first<Lookup>();
}

const deadKeys = {
  expired: { status: 410, code: 'key_expired', error: '这个密钥已过期' },
  revoked: { status: 410, code: 'key_revoked', error: '这个密钥已作废' },
  exhausted: { status: 409, code: 'key_exhausted', error: '这个密钥已被使用' },
} as const;

export function activateSubjectByKey(env: WorkerBindings, request: Request, key: string) {
  return withKeyStore(env, async (db) => {
    const refund = await claimSlot(db, request, 'activate');
    let missed = false;
    try {
      const parsed = parseLimitedKey(key);
      const limited = parsed && await limitedLookup(db, parsed.id);
      if (limited && parsed && await verifyPassword(parsed.secret, limited.keySalt, limited.keyHash)) {
        const status = limitedStatus(limited);
        if (status !== 'active') return deadKeys[status];
        const activation = await issue(db, request, limited.subjectId, { origin: 'limited', id: parsed.id });
        if (activation) return activation;
        const fresh = await limitedLookup(db, parsed.id);
        const reason = fresh && limitedStatus(fresh);
        return reason && reason !== 'active' ? deadKeys[reason] : deadKeys.revoked;
      }
      // 仍支持升级前 4–7 位的固定密钥；新建固定密钥禁止与 OTK 格式冲突。
      for (const rec of await listSubjectKeys(env)) {
        if (parsed && !rec.original) continue;
        if (await verifyPassword(key, rec.keySalt, rec.keyHash)) {
          const activation = await issue(db, request, rec.subjectId, { origin: 'key', hash: rec.keyHash });
          if (activation) return activation;
          break;
        }
      }
      missed = true;
      return { status: 401, error: '密钥不正确' } as const;
    } finally {
      if (!missed) await refund();
    }
  });
}

interface OldKey { subjectId: string; keyHash: string; updatedAt: number }

/** 旧版共享凭证只兼容升级前实际存在的 key；新密钥不会再派生共享凭证。 */
export async function resolveSubjectActivations(
  request: Request, env: WorkerBindings, records: SubjectKeyRecord[], renew = false
) {
  const unlocked = new Set<string>();
  const activationIds = new Map<string, number>();
  const renewed: SubjectActivation[] = [];
  const keys = new Map(records.map((r) => [r.subjectId, r]));
  const presented = new Map<string, string>();
  for (const part of request.headers.get(ACTIVATIONS_HEADER)?.split(',', 32) ?? []) {
    const match = /^([a-zA-Z0-9_-]{1,64}):([0-9a-f]{64})$/.exec(part.trim());
    if (match && keys.has(match[1])) presented.set(match[1], match[2]);
  }
  if (!presented.size) return { unlocked, renewed, activationIds };
  return withKeyStore(env, async (db) => {
    const hashes = await Promise.all([...presented.values()].map(sha256));
    const rows = await db.prepare(`SELECT id, subject_id, token_hash, created_at FROM subject_activations
      WHERE token_hash IN (` + hashes.map(() => '?').join(',') + ')').bind(...hashes)
      .all<{ id: number; subject_id: string; token_hash: string; created_at: number }>();
    const byHash = new Map(rows.results.map((r) => [r.token_hash, r]));
    let legacy: OldKey[] | undefined;
    let index = 0;
    for (const [id, token] of presented) {
      const rec = keys.get(id)!;
      const row = byHash.get(hashes[index++]);
      if (row?.subject_id === id && row.created_at > rec.revokedAt) {
        unlocked.add(id);
        activationIds.set(id, row.id);
        continue;
      }
      if (rec.legacyRetired) continue;
      if (!rec.original) legacy ??= (await db.prepare(
        'SELECT subject_id subjectId, key_hash keyHash, updated_at updatedAt FROM subject_key_legacy'
      ).all<OldKey>()).results;
      for (const old of rec.original ? [rec] : legacy ?? []) {
        if (old.subjectId !== id || old.updatedAt <= rec.revokedAt) continue;
        const expected = await sha256('eh-subject-activation:' + id + ':' + old.keyHash + ':' + old.updatedAt);
        const enc = new TextEncoder();
        if (!crypto.subtle.timingSafeEqual(enc.encode(expected), enc.encode(token))) continue;
        unlocked.add(id);
        if (renew) {
          try {
            const replacement = await issue(db, request, id, { origin: 'legacy-upgrade', hash: old.keyHash });
            if (replacement) {
              renewed.push(replacement);
              activationIds.set(id, replacement.activationId);
            }
          } catch {
            // 限流或写入暂时失败时保留有效旧凭证，下次拉取目录再升级。
          }
        }
        break;
      }
    }
    return { unlocked, renewed, activationIds };
  });
}

export async function resolveUnlockedSubjects(request: Request, env: WorkerBindings, records?: SubjectKeyRecord[]) {
  return (await resolveSubjectActivations(request, env, records ?? await listSubjectKeys(env))).unlocked;
}
