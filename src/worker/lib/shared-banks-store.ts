import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { validFenluPayload } from '../../shared/fenlu';
import { correctOptionKeys, normalizeJudgeQuestion } from '../../shared/judge';
import { normalizeOptionKey } from '../../shared/option-mapping';
import {
  STANDARD_QUESTION_TYPES,
  type ExamBank,
  type FilterQuestionType,
  type Question,
  type QuestionType,
  type SharedBankItem,
  type SharedBankPlacement,
  type SharedBankStatus,
  type SharedBankSummary,
} from '../../shared/types';
import { sharedBanks } from '../db/schema';
import type { WorkerBindings } from '../types';
import { randomHex } from './crypto';
import { getD1BudgetState } from './d1-budget';
import { ensureGovernanceTables } from './governance';
import { sanitizeUntrustedQuestion } from './moderation';

export const SHARED_MAX_BYTES = 800 * 1024;
export const SHARED_MAX_QUESTIONS = 1000;
const VALID_PLACEMENTS = new Set<SharedBankPlacement>(['home', 'subject', 'lowWeight']);
const SAFE_SUBJECT_RE = /^[a-zA-Z0-9_-]{0,64}$/;
export const SHARED_BANK_ID_RE = /^sh_[a-f0-9]{12}$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function cleanStr(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

export function validateSharedQuestion(raw: unknown, index: number): { ok: true; q: Question } | { ok: false; error: string } {
  if (!isObj(raw)) return { ok: false, error: `第 ${index + 1} 题格式必须是 JSON 对象` };
  if (['__proto__', 'constructor', 'prototype'].some((k) => Object.hasOwn(raw, k))) {
    return { ok: false, error: `第 ${index + 1} 题包含保留字段` };
  }
  const type = raw.type as QuestionType;
  if (!STANDARD_QUESTION_TYPES.includes(type)) {
    return { ok: false, error: `第 ${index + 1} 题题型不支持：${String(raw.type)}` };
  }
  const stem = cleanStr(raw.stem, 20000);
  if (!stem) return { ok: false, error: `第 ${index + 1} 题题干为空` };
  const id = cleanStr(raw.id, 128) || `q-${index + 1}`;
  const topic = cleanStr(raw.topic, 128);
  const examTag = cleanStr(raw.examTag, 64) || undefined;
  const source = cleanStr(raw.source, 128) || undefined;
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 12)
    : undefined;

  const formatsRaw = isObj(raw.answerFormats) ? raw.answerFormats : {};
  const points = Array.isArray(formatsRaw.points)
    ? formatsRaw.points.filter((p): p is string => typeof p === 'string').map((p) => p.trim().slice(0, 4000)).filter(Boolean).slice(0, 50)
    : [];
  const answerFormats = {
    points,
    brief: cleanStr(formatsRaw.brief, 4000),
    detail: cleanStr(formatsRaw.detail, 12000),
  };

  let correctAnswer: string | string[];
  if (Array.isArray(raw.correctAnswer)) {
    const arr = raw.correctAnswer.map((a) => (typeof a === 'string' ? a.trim().slice(0, 4000) : '')).filter(Boolean);
    if (!arr.length || arr.length > 64) {
      return { ok: false, error: `第 ${index + 1} 题答案数组长度无效` };
    }
    correctAnswer = arr;
  } else {
    correctAnswer = typeof raw.correctAnswer === 'string' ? raw.correctAnswer.trim().slice(0, 12000) : '';
  }

  let q: Question = {
    id,
    type,
    topic,
    ...(examTag ? { examTag } : {}),
    ...(source ? { source } : {}),
    ...(tags?.length ? { tags } : {}),
    stem,
    correctAnswer,
    answerFormats,
  };

  if (type === 'fenlu') {
    if (!validFenluPayload('local', q, { allowAnySubject: true })) {
      return { ok: false, error: `第 ${index + 1} 题分录格式无效（需代码块内 ______1______ 连续编号及同长单行答案数组）` };
    }
    return { ok: true, q: sanitizeUntrustedQuestion(q) };
  }

  const optionsRaw = Array.isArray(raw.options) ? raw.options : [];
  if (type === 'short' || type === 'application' || type === 'blank') {
    if (type === 'blank') {
      const blanks = Array.isArray(correctAnswer) ? correctAnswer : [correctAnswer];
      if (!blanks.length || blanks.some((b) => !b.trim())) {
        return { ok: false, error: `第 ${index + 1} 题填空答案不能为空` };
      }
    } else if (!correctAnswer && !answerFormats.brief && !answerFormats.detail && !answerFormats.points.length) {
      return { ok: false, error: `第 ${index + 1} 题缺少参考答案` };
    }
    return { ok: true, q: sanitizeUntrustedQuestion(q) };
  }

  if (optionsRaw.length > 12) return { ok: false, error: `第 ${index + 1} 题选项超过 12 个` };
  if (type === 'judge' ? ![0, 2].includes(optionsRaw.length) : optionsRaw.length < 2) {
    return { ok: false, error: `第 ${index + 1} 题选项数量不正确` };
  }
  const seenKeys = new Set<string>();
  const options: { key: string; text: string }[] = [];
  for (const item of optionsRaw) {
    if (!isObj(item)) return { ok: false, error: `第 ${index + 1} 题选项格式错误` };
    const key = normalizeOptionKey(cleanStr(item.key, 8));
    const text = cleanStr(item.text, 4000);
    if (!key || !text || seenKeys.has(key)) return { ok: false, error: `第 ${index + 1} 题选项编号重复或内容为空` };
    seenKeys.add(key);
    options.push({ key, text });
  }
  q.options = options;

  if (type === 'judge') {
    q = normalizeJudgeQuestion(q);
    if (!['T', 'F'].includes(String(q.correctAnswer))) {
      return { ok: false, error: `第 ${index + 1} 题判断答案无法识别` };
    }
    return { ok: true, q: sanitizeUntrustedQuestion(q) };
  }

  const keys = correctOptionKeys(q);
  if ((type === 'single' ? keys.length !== 1 : keys.length < 2) || !keys.every((k) => seenKeys.has(k))) {
    return { ok: false, error: `第 ${index + 1} 题选项答案数量或编号不匹配` };
  }
  q.correctAnswer = type === 'single' ? keys[0] : keys;
  return { ok: true, q: sanitizeUntrustedQuestion(q) };
}

export function validateSharedBankPayload(input: {
  sharedTitle: unknown;
  subjectId?: unknown;
  placement?: unknown;
  questions: unknown;
}):
  | { ok: true; sharedTitle: string; subjectId: string; placement: SharedBankPlacement; questions: Question[]; byteSize: number }
  | { ok: false; error: string } {
  const sharedTitle = cleanStr(input.sharedTitle, 40);
  if (sharedTitle.length < 2) {
    return { ok: false, error: '共享书名长度需在 2–40 个字符之间' };
  }
  const subjectId = typeof input.subjectId === 'string' ? input.subjectId.trim() : '';
  if (!SAFE_SUBJECT_RE.test(subjectId)) {
    return { ok: false, error: '目标科目 ID 格式无效' };
  }
  const rawPlacement = typeof input.placement === 'string' ? input.placement : 'home';
  const placement: SharedBankPlacement = VALID_PLACEMENTS.has(rawPlacement as SharedBankPlacement)
    ? (rawPlacement as SharedBankPlacement)
    : 'home';

  if (!Array.isArray(input.questions) || input.questions.length === 0) {
    return { ok: false, error: '题库至少需要包含 1 道题目' };
  }
  if (input.questions.length > SHARED_MAX_QUESTIONS) {
    return { ok: false, error: `共享题库单本最多支持 ${SHARED_MAX_QUESTIONS} 题（本地私密库仍支持 3,000 题）` };
  }

  const ids = new Set<string>();
  const questions: Question[] = [];
  for (let i = 0; i < input.questions.length; i++) {
    const res = validateSharedQuestion(input.questions[i], i);
    if (!res.ok) return res;
    if (ids.has(res.q.id)) {
      res.q.id = `${res.q.id}-${i + 1}`;
    }
    ids.add(res.q.id);
    questions.push(res.q);
  }

  const serialized = JSON.stringify({ questions });
  const byteSize = new TextEncoder().encode(serialized).byteLength;
  if (byteSize > SHARED_MAX_BYTES) {
    return { ok: false, error: `共享题库体积超过 800 KiB 上限（当前 ${(byteSize / 1024).toFixed(0)} KiB），请精简或仅保存至本地` };
  }

  return { ok: true, sharedTitle, subjectId, placement, questions, byteSize };
}

export function computeSharedTypeCounts(questions: readonly Question[]): Partial<Record<FilterQuestionType, number>> {
  const counts: Partial<Record<FilterQuestionType, number>> = {};
  for (const q of questions) {
    let key: FilterQuestionType = q.type;
    if (q.type === 'blank' && q.stem.includes('【连线匹配】')) key = 'matching';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export function buildSharedSummary(row: {
  id: string;
  sharedTitle: string;
  subjectId: string;
  placement: SharedBankPlacement;
  contributorUserId: number;
  contributorName: string;
  questions: readonly Question[];
  status: SharedBankStatus;
  reviewNote: string;
  aiConfidence: number | null;
  reviewedBy: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}): SharedBankSummary {
  return {
    id: row.id,
    sharedTitle: row.sharedTitle,
    subjectId: row.subjectId,
    placement: row.placement,
    contributorUserId: row.contributorUserId,
    contributorName: row.contributorName,
    questionCount: row.questions.length,
    typeCounts: computeSharedTypeCounts(row.questions),
    status: row.status,
    reviewNote: row.reviewNote,
    aiConfidence: row.aiConfidence,
    reviewedBy: row.reviewedBy,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function newSharedBankId(): string {
  return `sh_${randomHex(6)}`;
}

export function buildSharedExamBank(summary: {
  id: string;
  sharedTitle: string;
  subjectId: string;
  version: number;
}, questions: Question[]): ExamBank {
  return {
    id: summary.id,
    // Prefix with `sh_` so client `questionFilterType` preserves `fenlu` in any shared bank.
    subjectId: summary.subjectId ? summary.subjectId : summary.id,
    title: summary.sharedTitle,
    version: summary.version,
    questions,
  };
}

export async function listPublishedSharedBankSummaries(
  env: WorkerBindings,
  subjectId?: string
): Promise<SharedBankSummary[]> {
  if (!env.DB) return [];
  const budget = await getD1BudgetState(env);
  if (budget.level >= 2) return [];
  try {
    const cond = subjectId
      ? and(eq(sharedBanks.status, 'published'), eq(sharedBanks.subjectId, subjectId))
      : eq(sharedBanks.status, 'published');
    const rows = await drizzle(env.DB)
      .select({
        id: sharedBanks.id,
        sharedTitle: sharedBanks.sharedTitle,
        subjectId: sharedBanks.subjectId,
        placement: sharedBanks.placement,
        contributorUserId: sharedBanks.contributorUserId,
        contributorName: sharedBanks.contributorName,
        summaryJson: sharedBanks.summaryJson,
        status: sharedBanks.status,
        reviewNote: sharedBanks.reviewNote,
        aiConfidence: sharedBanks.aiConfidence,
        reviewedBy: sharedBanks.reviewedBy,
        version: sharedBanks.version,
        createdAt: sharedBanks.createdAt,
        updatedAt: sharedBanks.updatedAt,
      })
      .from(sharedBanks)
      .where(cond)
      .orderBy(desc(sharedBanks.updatedAt))
      .limit(200);
    return rows.map((r) => ({
      ...r.summaryJson,
      id: r.id,
      sharedTitle: r.sharedTitle,
      subjectId: r.subjectId,
      placement: r.placement,
      contributorUserId: r.contributorUserId,
      contributorName: r.contributorName,
      status: r.status,
      reviewNote: r.reviewNote,
      aiConfidence: r.aiConfidence ?? null,
      reviewedBy: r.reviewedBy,
      version: r.version,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  } catch {
    return [];
  }
}

export async function listContributorSharedBankSummaries(
  env: WorkerBindings,
  userId: number
): Promise<SharedBankSummary[]> {
  await ensureGovernanceTables(env.DB);
  const rows = await drizzle(env.DB)
    .select({
      id: sharedBanks.id,
      sharedTitle: sharedBanks.sharedTitle,
      subjectId: sharedBanks.subjectId,
      placement: sharedBanks.placement,
      contributorUserId: sharedBanks.contributorUserId,
      contributorName: sharedBanks.contributorName,
      summaryJson: sharedBanks.summaryJson,
      status: sharedBanks.status,
      reviewNote: sharedBanks.reviewNote,
      aiConfidence: sharedBanks.aiConfidence,
      reviewedBy: sharedBanks.reviewedBy,
      version: sharedBanks.version,
      createdAt: sharedBanks.createdAt,
      updatedAt: sharedBanks.updatedAt,
    })
    .from(sharedBanks)
    .where(eq(sharedBanks.contributorUserId, userId))
    .orderBy(desc(sharedBanks.updatedAt))
    .limit(100);
  return rows.map((r) => ({
    ...r.summaryJson,
    id: r.id,
    sharedTitle: r.sharedTitle,
    subjectId: r.subjectId,
    placement: r.placement,
    contributorUserId: r.contributorUserId,
    contributorName: r.contributorName,
    status: r.status,
    reviewNote: r.reviewNote,
    aiConfidence: r.aiConfidence ?? null,
    reviewedBy: r.reviewedBy,
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

export async function getSharedBankById(
  env: WorkerBindings,
  id: string
): Promise<SharedBankItem | null> {
  if (!env.DB || !SHARED_BANK_ID_RE.test(id)) return null;
  try {
    const row = await drizzle(env.DB)
      .select()
      .from(sharedBanks)
      .where(eq(sharedBanks.id, id))
      .get();
    if (!row) return null;
    const bank = JSON.parse(row.bankJson) as ExamBank;
    return {
      ...row.summaryJson,
      id: row.id,
      sharedTitle: row.sharedTitle,
      subjectId: row.subjectId,
      placement: row.placement,
      contributorUserId: row.contributorUserId,
      contributorName: row.contributorName,
      status: row.status,
      reviewNote: row.reviewNote,
      aiConfidence: row.aiConfidence ?? null,
      reviewedBy: row.reviewedBy,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      bank,
    };
  } catch {
    return null;
  }
}

export async function filterPublishedSharedBankIds(
  db: D1Database,
  ids: readonly string[]
): Promise<Set<string>> {
  const candidate = ids.filter((id) => SHARED_BANK_ID_RE.test(id));
  const allowed = new Set<string>();
  if (!candidate.length) return allowed;
  try {
    const rows = await drizzle(db)
      .select({ id: sharedBanks.id })
      .from(sharedBanks)
      .where(and(inArray(sharedBanks.id, candidate), eq(sharedBanks.status, 'published')));
    for (const r of rows) allowed.add(r.id);
  } catch {
    // Table may not exist before migration.
  }
  return allowed;
}

export async function countUserSharedBanks(env: WorkerBindings, userId: number): Promise<number> {
  await ensureGovernanceTables(env.DB);
  const row = await drizzle(env.DB)
    .get<{ c: number }>(sql`SELECT count(*) AS c FROM shared_banks WHERE contributor_user_id = ${userId}`);
  return Number(row?.c ?? 0);
}
