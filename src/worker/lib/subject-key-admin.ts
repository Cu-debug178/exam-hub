import { randomKeyPart, parseLimitedKey } from '../../shared/key-format';
import {
  isSecretScopeId,
  secretScopeIdForSubject,
  type ActivationView,
  type LimitedKeyView,
  type SubjectKeyOverview,
} from '../../shared/types';
import type { WorkerBindings } from '../types';
import { fetchStaticCatalog, loadAdminConfigFromD1 } from './bank-store';
import { hashPassword, verifyPassword } from './crypto';
import { withKeyStore } from './key-store';
import { limitedStatus, listSubjectKeys } from './subject-keys';

const SAFE_SCOPE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

async function loadBaseSubjectsAndBankMap(request: Request, env: WorkerBindings) {
  const [catalog, extraBanks, config] = await Promise.all([
    fetchStaticCatalog(request, env),
    env.DB.prepare('SELECT bank_id, subject_id FROM admin_banks ORDER BY subject_id').all<{
      bank_id: string;
      subject_id: string;
    }>(),
    loadAdminConfigFromD1(env),
  ]);
  const baseNames = new Map<string, string>();
  const bankToSubject = new Map<string, string>();
  for (const s of catalog.subjects) {
    baseNames.set(s.id, config.subjectNames?.[s.id] || s.name);
    for (const b of s.banks) bankToSubject.set(b.id, s.id);
  }
  for (const { bank_id: bankId, subject_id: subjectId } of extraBanks.results) {
    if (!baseNames.has(subjectId)) {
      baseNames.set(subjectId, config.subjectNames?.[subjectId] || subjectId.toUpperCase());
    }
    if (!bankToSubject.has(bankId)) {
      bankToSubject.set(bankId, subjectId);
    }
  }
  return { baseNames, bankToSubject, config };
}

/** 所有允许设置/管理密钥的作用域：含每个有效科目及其对应的 `secret_<subjectId>`（支持提前设钥）。 */
export async function keySubjects(request: Request, env: WorkerBindings) {
  const { baseNames } = await loadBaseSubjectsAndBankMap(request, env);
  const names = new Map<string, string>();
  for (const [id, name] of baseNames) {
    names.set(id, name);
    if (!isSecretScopeId(id)) {
      const secretScope = secretScopeIdForSubject(id);
      if (SAFE_SCOPE_ID_RE.test(secretScope)) {
        names.set(secretScope, `${name} · 单独隐藏内容`);
      }
    }
  }
  return names;
}

export async function getSubjectKeyAdminOverview(request: Request, env: WorkerBindings): Promise<SubjectKeyOverview[]> {
  const [{ baseNames, bankToSubject, config }, records] = await Promise.all([
    loadBaseSubjectsAndBankMap(request, env),
    listSubjectKeys(env),
  ]);
  const [issued, limited] = await env.DB.batch([
    env.DB.prepare(`SELECT id, subject_id, origin, created_at createdAt, limited_key_id limitedKeyId
      FROM subject_activations ORDER BY id DESC`),
    env.DB.prepare(`SELECT id, subject_id, label, max_uses maxUses, use_count useCount, expires_at expiresAt,
      created_at createdAt, last_used_at lastUsedAt, revoked_at revokedAt FROM subject_limited_keys ORDER BY created_at DESC`),
  ]);
  const devices = issued.results as (ActivationView & { subject_id: string })[];
  const rows = limited.results as (Omit<LimitedKeyView, 'status'> & { subject_id: string })[];

  // (a) 已配置任意单独隐藏（整库/题型书/单题）的科目集合
  const subjectsWithSecretRules = new Set<string>();
  for (const bankId of config.keyHiddenBanks ?? []) {
    const subjId = bankToSubject.get(bankId);
    if (subjId) subjectsWithSecretRules.add(subjId);
  }
  for (const [bankId, books] of Object.entries(config.keyHiddenBooks ?? {})) {
    if (books.length > 0) {
      const subjId = bankToSubject.get(bankId);
      if (subjId) subjectsWithSecretRules.add(subjId);
    }
  }
  for (const [bankId, qids] of Object.entries(config.keyHiddenQuestions ?? {})) {
    if (qids.length > 0) {
      const subjId = bankToSubject.get(bankId);
      if (subjId) subjectsWithSecretRules.add(subjId);
    }
  }

  // (b) 已有固定密钥 / 有效激活 / 限次密钥记录的作用域集合
  const scopesWithKeyState = new Set<string>();
  for (const r of records) scopesWithKeyState.add(r.subjectId);
  for (const d of devices) scopesWithKeyState.add(d.subject_id);
  for (const l of rows) scopesWithKeyState.add(l.subject_id);

  const buildOverview = (subjectId: string, name: string): SubjectKeyOverview => {
    const key = records.find((r) => r.subjectId === subjectId);
    const activations = devices.filter((r) => r.subject_id === subjectId).map(({ subject_id: _, ...r }) => r);
    return {
      subjectId, name, hasKey: !!key, keyWeak: !!key?.keyWeak, keyUpdatedAt: key?.updatedAt ?? null,
      revokedAt: key?.revokedAt ?? 0, legacyRetired: !!key?.legacyRetired,
      activationCount: activations.length, activations,
      limitedKeys: rows.filter((r) => r.subject_id === subjectId)
        .map(({ subject_id: _, ...r }) => ({ ...r, status: limitedStatus(r) })),
    };
  };

  const out: SubjectKeyOverview[] = [];
  for (const [subjectId, name] of baseNames) {
    out.push(buildOverview(subjectId, name));
    if (!isSecretScopeId(subjectId)) {
      const secretScope = secretScopeIdForSubject(subjectId);
      if (
        SAFE_SCOPE_ID_RE.test(secretScope) &&
        (subjectsWithSecretRules.has(subjectId) || scopesWithKeyState.has(secretScope))
      ) {
        out.push(buildOverview(secretScope, `${name} · 单独隐藏内容`));
      }
    }
  }
  return out;
}

// 更换时用刚写入的新摘要作守卫；并发更新导致比较失败时，后续清理也不能执行。
function revokeStatements(db: D1Database, subject: string, now: number, hash?: string) {
  const guard = hash ? ' AND EXISTS (SELECT 1 FROM subject_keys WHERE subject_id = ? AND key_hash = ?)' : '';
  const args = hash ? [subject, hash] : [];
  return [
    db.prepare('DELETE FROM subject_activations WHERE subject_id = ?' + guard).bind(subject, ...args),
    db.prepare('DELETE FROM subject_key_legacy WHERE subject_id = ?' + guard).bind(subject, ...args),
    db.prepare('UPDATE subject_limited_keys SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL' + guard)
      .bind(now, subject, ...args),
  ];
}

export async function setSubjectKey(
  env: WorkerBindings, subject: string, key: string, keep: boolean | number[], expectedUpdatedAt?: number | null
) {
  if (key.length < 8 || key.length > 64) return { ok: false, error: '密钥需为 8–64 位' } as const;
  if (/^otk/i.test(key) || parseLimitedKey(key)) return { ok: false, error: '固定密钥不能以 OTK 开头' } as const;
  const existing = await listSubjectKeys(env);
  for (const rec of existing) {
    if (rec.subjectId !== subject && await verifyPassword(key, rec.keySalt, rec.keyHash)) {
      return { ok: false, error: '这个密钥已用于其他科目，请换一个' } as const;
    }
  }
  const previous = existing.find((r) => r.subjectId === subject);
  if (expectedUpdatedAt !== undefined && (previous?.updatedAt ?? null) !== expectedUpdatedAt) {
    return { ok: false, error: '密钥已在其他设备更改，请刷新后重试' } as const;
  }
  const { saltHex, hashHex } = await hashPassword(key);
  const now = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
  const db = env.DB;
  // PBKDF2 使用独立随机盐，不能直接加唯一索引。写入时核对去重校验所用的整个快照。
  const snapshot = JSON.stringify(existing.map((r) => r.keyHash).sort());
  // 编号不承载访问权；按科目核验所选记录仍存在，不能恢复已被另一管理员撤销的凭证。
  const selected = Array.isArray(keep) ? JSON.stringify(keep) : null;
  const statements = [db.prepare(
    `INSERT INTO subject_keys (subject_id, key_salt, key_hash, updated_at)
     SELECT ?, ?, ?, ? WHERE (SELECT json_group_array(key_hash) FROM (SELECT key_hash FROM subject_keys ORDER BY key_hash)) = ?
       AND (? IS NULL OR (SELECT COUNT(*) FROM subject_activations WHERE subject_id = ?
         AND id IN (SELECT value FROM json_each(?))) = json_array_length(?))
     ON CONFLICT(subject_id) DO UPDATE SET key_salt = excluded.key_salt, key_hash = excluded.key_hash, updated_at = excluded.updated_at`
  ).bind(subject, saltHex, hashHex, now, snapshot, selected, subject, selected, selected)];
  if (keep === false) statements.push(...revokeStatements(db, subject, now, hashHex));
  if (selected) {
    // 自选保留：旧共享凭证无法区分设备。停止剩余兑换但不作废被选中的独立凭证。
    const guard = ' AND EXISTS (SELECT 1 FROM subject_keys WHERE subject_id = ? AND key_hash = ?)';
    statements.push(
      db.prepare('DELETE FROM subject_activations WHERE subject_id = ? AND id NOT IN (SELECT value FROM json_each(?))' + guard)
        .bind(subject, selected, subject, hashHex),
      db.prepare('DELETE FROM subject_key_legacy WHERE subject_id = ?' + guard).bind(subject, subject, hashHex),
      db.prepare(`UPDATE subject_limited_keys SET expires_at = ? WHERE subject_id = ? AND revoked_at IS NULL
        AND use_count < max_uses AND (expires_at IS NULL OR expires_at > ?)` + guard).bind(now, subject, now, subject, hashHex),
    );
  }
  // 仅 v1 实际签发过共享凭证；以后保留同一条 v1 记录，不将任何 v2 密钥降级。
  if (keep === true && previous?.original) {
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO subject_key_legacy (subject_id, key_hash, updated_at)
       SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM subject_keys WHERE subject_id = ? AND key_hash = ?)
       AND NOT EXISTS (SELECT 1 FROM subject_key_meta WHERE subject_id = ?)`
    ).bind(subject, previous.keyHash, previous.updatedAt, subject, hashHex, subject));
  }
  statements.push(db.prepare(
    `INSERT INTO subject_key_meta (subject_id, revoked_at, key_weak, legacy_retired)
     SELECT ?, ?, 0, NOT EXISTS (SELECT 1 FROM subject_key_legacy WHERE subject_id = ?)
     WHERE EXISTS (SELECT 1 FROM subject_keys WHERE subject_id = ? AND key_hash = ?)
     ON CONFLICT(subject_id) DO UPDATE SET revoked_at = MAX(revoked_at, excluded.revoked_at),
       key_weak = 0, legacy_retired = excluded.legacy_retired`
  ).bind(subject, keep ? 0 : now, subject, subject, hashHex));
  const [result] = await db.batch(statements);
  if (!result.meta.changes) return { ok: false, error: '密钥已在其他设备更改，请刷新后重试' } as const;
  return { ok: true, subjectId: subject, hasKey: true, keyWeak: false, keyUpdatedAt: now, keptActivations: keep !== false } as const;
}

export async function resetSubjectAccess(env: WorkerBindings, subject: string, action: 'clear' | 'revoke' | 'retire') {
  const now = Date.now();
  return withKeyStore(env, async (db) => {
    const statements = action === 'retire'
      ? [db.prepare('DELETE FROM subject_key_legacy WHERE subject_id = ?').bind(subject)]
      : revokeStatements(db, subject, now);
    if (action === 'clear') {
      statements.push(db.prepare('DELETE FROM subject_keys WHERE subject_id = ?').bind(subject),
        db.prepare('DELETE FROM subject_key_meta WHERE subject_id = ?').bind(subject));
    } else {
      statements.push(db.prepare(
        `INSERT INTO subject_key_meta (subject_id, revoked_at, legacy_retired)
         SELECT subject_id, ?, 1 FROM subject_keys WHERE subject_id = ?
         ON CONFLICT(subject_id) DO UPDATE SET revoked_at = MAX(revoked_at, excluded.revoked_at), legacy_retired = 1`
      ).bind(action === 'retire' ? 0 : now, subject));
    }
    await db.batch(statements);
    return now;
  });
}

export async function createLimitedSubjectKey(env: WorkerBindings, subject: string, body: Record<string, unknown>) {
  const { maxUses, expiresInDays: days } = body;
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (typeof maxUses !== 'number' || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
    return { ok: false, error: '次数需为 1–1000 的整数' } as const;
  }
  if (days !== undefined && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365)) {
    return { ok: false, error: '有效期需为 1–365 天' } as const;
  }
  if ((body.label !== undefined && typeof body.label !== 'string') || label.length > 40) {
    return { ok: false, error: '备注最多 40 字' } as const;
  }
  const fixed = (await listSubjectKeys(env)).find((r) => r.subjectId === subject);
  if (!fixed) return { ok: false, error: '请先为该科目设置固定密钥' } as const;
  const secret = randomKeyPart(10);
  const { saltHex, hashHex } = await hashPassword(secret);
  const createdAt = Date.now();
  const expiresAt = days ? createdAt + days * 86400000 : null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = randomKeyPart(5);
    const result = await env.DB.prepare(
      `INSERT INTO subject_limited_keys (id, subject_id, key_salt, key_hash, max_uses, label, expires_at, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM subject_keys k LEFT JOIN subject_key_meta m USING(subject_id)
       WHERE k.subject_id = ? AND k.key_hash = ? AND COALESCE(m.revoked_at, 0) = ? ON CONFLICT(id) DO NOTHING`
    ).bind(id, subject, saltHex, hashHex, maxUses, label, expiresAt, createdAt, subject, fixed.keyHash, fixed.revokedAt).run();
    if (!result.meta.changes) continue;
    const limitedKey: LimitedKeyView = {
      id, label, maxUses, useCount: 0, expiresAt, createdAt, lastUsedAt: null, revokedAt: null, status: 'active',
    };
    return { ok: true, plaintext: 'OTK-' + id + '-' + secret, limitedKey } as const;
  }
  return { ok: false, error: '生成失败，请刷新后重试' } as const;
}

export function revokeLimitedSubjectKey(env: WorkerBindings, subject: string, id: string) {
  return withKeyStore(env, async (db) => {
    const [result] = await db.batch([
      db.prepare(`UPDATE subject_limited_keys SET revoked_at = COALESCE(revoked_at, ?)
        WHERE subject_id = ? AND id = ?`).bind(Date.now(), subject, id),
      db.prepare('DELETE FROM subject_activations WHERE subject_id = ? AND limited_key_id = ?').bind(subject, id),
    ]);
    return !!result.meta.changes;
  });
}
