import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AdminGlobalConfig, AdminVisibilityTarget } from '../../shared/types';
import { normalizeHiddenQuestions, normalizePartialKeySubjects } from '../../shared/visibility';
import { requireAdminAuth, requireAdminPermission } from '../lib/admin-auth';
import {
  AdminStoreError,
  isPlainObject,
  loadAdminBankIndex,
  loadAdminConfigWithMetaFromD1,
  saveAdminConfigToD1,
} from '../lib/bank-store';
import { PRIVATE_BANK_IDS, PRIVATE_BANKS, PRIVATE_SUBJECT_IDS } from '../lib/private-banks';
import { listSubjectKeys } from '../lib/subject-keys';
import type { WorkerAppEnv, WorkerBindings } from '../types';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_TARGETS = new Set<AdminVisibilityTarget>(['subject', 'bank', 'topic', 'question']);
const MAX_BULK_TOGGLE_QIDS = 500;
const MAX_CAS_RETRIES = 3;

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isStringArrayMap(v: unknown): v is Record<string, string[]> {
  return isPlainObject(v) && Object.values(v).every(isStringArray);
}

function cleanStringList(list: readonly string[]): string[] {
  return Array.from(new Set(list.map((s) => s.trim()).filter(Boolean)));
}

function cleanStringListMap(map: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(map)) {
    const cleanKey = k.trim();
    if (!cleanKey) continue;
    const items = cleanStringList(list);
    if (items.length > 0) out[cleanKey] = items;
  }
  return out;
}

function symmetricDiff(a: readonly string[], b: readonly string[]): string[] {
  const setA = new Set(a);
  const setB = new Set(b);
  const diff: string[] = [];
  for (const x of setA) if (!setB.has(x)) diff.push(x);
  for (const x of setB) if (!setA.has(x)) diff.push(x);
  return diff;
}

function changedMapKeys(
  prev: Record<string, string[]> | undefined,
  next: Record<string, string[]> | undefined
): string[] {
  const left = prev ?? {};
  const right = next ?? {};
  const allKeys = new Set([...Object.keys(left), ...Object.keys(right)]);
  const changed: string[] = [];
  for (const key of allKeys) {
    if (symmetricDiff(left[key] ?? [], right[key] ?? []).length > 0) {
      changed.push(key);
    }
  }
  return changed;
}

async function loadSubAdminProtectionScope(request: Request, env: WorkerBindings) {
  const [subjectKeys, bankIndex] = await Promise.all([
    listSubjectKeys(env),
    loadAdminBankIndex(request, env),
  ]);
  const protectedSubjects = new Set<string>([
    ...PRIVATE_SUBJECT_IDS,
    ...subjectKeys.map((r) => r.subjectId),
  ]);
  const bankSubjectMap = new Map<string, string>();
  for (const [bankId, bank] of PRIVATE_BANKS) {
    bankSubjectMap.set(bankId, bank.subjectId);
  }
  for (const [bankId, source] of bankIndex.banks) {
    bankSubjectMap.set(bankId, source.subjectId);
  }
  return { protectedSubjects, bankSubjectMap };
}

function isProtectedBank(
  bankId: string,
  protectedSubjects: ReadonlySet<string>,
  bankSubjectMap: ReadonlyMap<string, string>,
  hintSubjectId?: string
): boolean {
  if (PRIVATE_BANK_IDS.has(bankId)) return true;
  const resolvedSubject = bankSubjectMap.get(bankId) ?? hintSubjectId;
  return Boolean(resolvedSubject && protectedSubjects.has(resolvedSubject));
}

/**
 * Shared sub-admin visibility guard used by both `PUT /api/admin/visibility`
 * and `PUT /api/admin/config`. Normalizes all inputs before diffing so padded
 * whitespace (e.g. `' coa-exam '`, `' * '`) cannot slip past before sanitize.
 * Returns an error message when the mutation must be rejected with 403, or null.
 */
export async function validateSubAdminVisibilityMutation(
  request: Request,
  env: WorkerBindings,
  prev: AdminGlobalConfig,
  next: AdminGlobalConfig
): Promise<string | null> {
  const prevPartial = cleanStringList(prev.partialKeySubjects ?? []);
  const nextPartial = cleanStringList(next.partialKeySubjects ?? []);
  if (symmetricDiff(prevPartial, nextPartial).length > 0) {
    return '仅超级管理员可修改科目密钥保护范围';
  }

  const prevHiddenSubjects = cleanStringList(prev.hiddenSubjects);
  const nextHiddenSubjects = cleanStringList(next.hiddenSubjects);
  const prevHiddenBanks = cleanStringList(prev.hiddenBanks);
  const nextHiddenBanks = cleanStringList(next.hiddenBanks);
  const prevHiddenTopics = cleanStringListMap(prev.hiddenTopics);
  const nextHiddenTopics = cleanStringListMap(next.hiddenTopics);
  const prevHiddenQuestions = cleanStringListMap(prev.hiddenQuestions ?? {});
  const nextHiddenQuestions = cleanStringListMap(next.hiddenQuestions ?? {});

  const { protectedSubjects, bankSubjectMap } = await loadSubAdminProtectionScope(request, env);

  for (const subjectId of symmetricDiff(prevHiddenSubjects, nextHiddenSubjects)) {
    if (protectedSubjects.has(subjectId)) {
      return '子管理员无权修改私有或密钥保护科目的可见性';
    }
  }
  for (const bankId of symmetricDiff(prevHiddenBanks, nextHiddenBanks)) {
    if (isProtectedBank(bankId, protectedSubjects, bankSubjectMap)) {
      return '子管理员无权修改私有或密钥保护科目的题库可见性';
    }
  }
  for (const bankId of changedMapKeys(prevHiddenTopics, nextHiddenTopics)) {
    if (bankId === '*' || isProtectedBank(bankId, protectedSubjects, bankSubjectMap)) {
      return '子管理员无权修改全局或受保护科目的章节可见性';
    }
  }
  for (const bankId of changedMapKeys(prevHiddenQuestions, nextHiddenQuestions)) {
    if (bankId === '*' || isProtectedBank(bankId, protectedSubjects, bankSubjectMap)) {
      return '子管理员无权修改私有或密钥保护科目的单题可见性';
    }
  }
  return null;
}

/**
 * Admin Visibility routes (Module 3B), mounted under `/api/admin`:
 * - `PUT /visibility`: update visibility rules (`hiddenSubjects`, `hiddenBanks`,
 *   `hiddenTopics`, `hiddenQuestions`, `partialKeySubjects`) with `baseVersion` CAS
 * - `POST /visibility/toggle`: atomic single/bulk toggle for `subject | bank | topic | question`
 *
 * Note: attach auth/permission middleware per-route (never `.use('*')`) so mounting
 * at `/` inside `admin.ts` cannot interfere with sibling admin routes.
 */
export const adminVisibilityRoutes = new Hono<WorkerAppEnv>()
  .put(
    '/visibility',
    requireAdminAuth,
    requireAdminPermission('bank:hide'),
    bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: '请求体不是有效 JSON' }, 400);
      }
      if (
        !isPlainObject(body) ||
        !isStringArray(body.hiddenSubjects) ||
        !isStringArray(body.hiddenBanks) ||
        !isStringArrayMap(body.hiddenTopics) ||
        (body.hiddenQuestions !== undefined && !isStringArrayMap(body.hiddenQuestions)) ||
        (body.partialKeySubjects !== undefined && !isStringArray(body.partialKeySubjects))
      ) {
        return c.json({ error: '可见性配置缺少必填字段或字段类型错误' }, 400);
      }
      if (
        body.baseVersion !== undefined &&
        (typeof body.baseVersion !== 'number' || !Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0)
      ) {
        return c.json({ error: 'baseVersion 无效' }, 400);
      }

      const current = await loadAdminConfigWithMetaFromD1(c.env, true);
      if (current.readFailed) throw new AdminStoreError('admin_read_failed');

      const nextHiddenSubjects = cleanStringList(body.hiddenSubjects);
      const nextHiddenBanks = cleanStringList(body.hiddenBanks);
      const nextHiddenTopics = cleanStringListMap(body.hiddenTopics);
      const nextHiddenQuestions =
        body.hiddenQuestions !== undefined
          ? normalizeHiddenQuestions(body.hiddenQuestions)
          : current.config.hiddenQuestions ?? {};
      const nextPartialKeySubjects =
        body.partialKeySubjects !== undefined
          ? normalizePartialKeySubjects(body.partialKeySubjects)
          : current.config.partialKeySubjects ?? [];

      const nextConfig: AdminGlobalConfig = {
        ...current.config,
        hiddenSubjects: nextHiddenSubjects,
        hiddenBanks: nextHiddenBanks,
        hiddenTopics: nextHiddenTopics,
        hiddenQuestions: nextHiddenQuestions,
        partialKeySubjects: nextPartialKeySubjects,
      };

      const principal = c.get('adminPrincipal');
      if (principal.role !== 'super_admin') {
        // 子管理员禁止调整密钥保护范围或修改私有/密钥保护科目的可见性。
        const denied = await validateSubAdminVisibilityMutation(
          c.req.raw,
          c.env,
          current.config,
          nextConfig
        );
        if (denied) {
          return c.json({ error: denied }, 403);
        }
      }
      const effectiveBaseVersion = body.baseVersion !== undefined ? body.baseVersion : current.updatedAt;
      const saved = await saveAdminConfigToD1(c.env, nextConfig, effectiveBaseVersion);
      return c.json({ ok: true, config: saved.config, configVersion: saved.configVersion }, 200);
    }
  )
  .post(
    '/visibility/toggle',
    requireAdminAuth,
    requireAdminPermission('bank:hide'),
    bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: '请求体不是有效 JSON' }, 400);
      }
      if (!isPlainObject(body) || typeof body.target !== 'string' || typeof body.hidden !== 'boolean') {
        return c.json({ error: '请求缺少有效的 target 或 hidden 参数' }, 400);
      }
      if (!VALID_TARGETS.has(body.target as AdminVisibilityTarget)) {
        return c.json({ error: 'target 仅支持 subject / bank / topic / question' }, 400);
      }
      const target = body.target as AdminVisibilityTarget;
      const hidden = body.hidden;

      const subjectId = typeof body.subjectId === 'string' ? body.subjectId.trim() : '';
      const bankId = typeof body.bankId === 'string' ? body.bankId.trim() : '';
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const qidList: string[] = [];
      if (typeof body.qid === 'string' && body.qid.trim()) {
        qidList.push(body.qid.trim());
      }
      if (body.qids !== undefined) {
        if (!isStringArray(body.qids)) {
          return c.json({ error: 'qids 必须是字符串数组' }, 400);
        }
        for (const item of body.qids) {
          const clean = item.trim();
          if (clean) qidList.push(clean);
        }
      }
      const qids = Array.from(new Set(qidList));

      if (target === 'subject' && !SAFE_ID_RE.test(subjectId)) {
        return c.json({ error: '请提供有效的 subjectId' }, 400);
      }
      if (target === 'bank' && !SAFE_ID_RE.test(bankId)) {
        return c.json({ error: '请提供有效的 bankId' }, 400);
      }
      if (target === 'topic' && ((!SAFE_ID_RE.test(bankId) && bankId !== '*') || !topic)) {
        return c.json({ error: '请提供有效的 bankId 与 topic' }, 400);
      }
      if (target === 'question') {
        if (!SAFE_ID_RE.test(bankId)) {
          return c.json({ error: '请提供有效的 bankId' }, 400);
        }
        if (qids.length === 0 || qids.length > MAX_BULK_TOGGLE_QIDS) {
          return c.json({ error: `请提供 1–${MAX_BULK_TOGGLE_QIDS} 个有效题目 ID` }, 400);
        }
      }

      const principal = c.get('adminPrincipal');
      if (principal.role !== 'super_admin') {
        const { protectedSubjects, bankSubjectMap } = await loadSubAdminProtectionScope(c.req.raw, c.env);
        if (target === 'subject') {
          if (protectedSubjects.has(subjectId)) {
            return c.json({ error: '子管理员无权修改私有或密钥保护科目的可见性' }, 403);
          }
        } else if (bankId === '*' || isProtectedBank(bankId, protectedSubjects, bankSubjectMap, subjectId || undefined)) {
          return c.json({ error: '子管理员无权修改全局、私有或密钥保护科目的可见性' }, 403);
        }
      }

      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const current = await loadAdminConfigWithMetaFromD1(c.env, true);
        if (current.readFailed) throw new AdminStoreError('admin_read_failed');
        const next: AdminGlobalConfig = structuredClone(current.config);
        next.hiddenQuestions = { ...(next.hiddenQuestions ?? {}) };

        if (target === 'subject') {
          const set = new Set(next.hiddenSubjects);
          if (hidden) set.add(subjectId);
          else set.delete(subjectId);
          next.hiddenSubjects = [...set];
        } else if (target === 'bank') {
          const set = new Set(next.hiddenBanks);
          if (hidden) set.add(bankId);
          else set.delete(bankId);
          next.hiddenBanks = [...set];
        } else if (target === 'topic') {
          const set = new Set(next.hiddenTopics[bankId] ?? []);
          if (hidden) set.add(topic);
          else set.delete(topic);
          if (set.size > 0) next.hiddenTopics[bankId] = [...set];
          else delete next.hiddenTopics[bankId];
        } else if (target === 'question') {
          const set = new Set(next.hiddenQuestions[bankId] ?? []);
          for (const qid of qids) {
            if (hidden) set.add(qid);
            else set.delete(qid);
          }
          if (set.size > 0) next.hiddenQuestions[bankId] = [...set];
          else delete next.hiddenQuestions[bankId];
        }

        try {
          const saved = await saveAdminConfigToD1(c.env, next, current.updatedAt);
          return c.json({ ok: true, config: saved.config, configVersion: saved.configVersion }, 200);
        } catch (err) {
          if (err instanceof AdminStoreError && err.code === 'config_version_conflict' && attempt < MAX_CAS_RETRIES - 1) {
            continue;
          }
          throw err;
        }
      }

      throw new AdminStoreError('config_version_conflict');
    }
  );
