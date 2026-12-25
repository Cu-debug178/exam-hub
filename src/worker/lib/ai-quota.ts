import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { aiQuota, aiSettings, aiUsage } from '../db/schema';
import type { WorkerBindings } from '../types';
import { budgetCacheTtlMs } from './d1-budget';

/**
 * AI daily quotas. Effective limit per user = per-user override (ai_quota,
 * NULL falls through) ?? global default (ai_settings) ?? built-in fallback.
 * Admins tune both layers from the admin panel; usage lives in ai_usage.
 *
 * Built-in defaults are sized for the WorkBuddy credit balance: a grading
 * costs roughly 0.05–0.3 credits, so these caps keep a whole class
 * comfortably inside the daily check-in replenishment while feeling
 * unlimited for normal study.
 */

export type AiKind = 'ask' | 'grade' | 'explain';

export interface AiLimits {
  ask: number;
  grade: number;
  explain: number;
}

export const AI_BUILTIN_DEFAULTS: AiLimits = { ask: 50, grade: 200, explain: 100 };

const SETTING_KEYS: Record<AiKind, string> = {
  ask: 'quota_ask_default',
  grade: 'quota_grade_default',
  explain: 'quota_explain_default',
};

// 管理员改配置后其它 isolate 最多延迟 60s（按 D1 额度等级动态拉长）生效；本 isolate 写操作主动失效。
let aiDefaultsCache: { at: number; value: AiLimits } | null = null;

export function todayUtc8(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

function clampLimit(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100_000, Math.max(0, Math.floor(n)));
}

export async function getAiDefaults(env: WorkerBindings): Promise<AiLimits> {
  if (aiDefaultsCache && Date.now() - aiDefaultsCache.at < budgetCacheTtlMs(60_000)) {
    return { ...aiDefaultsCache.value };
  }
  const db = drizzle(env.DB);
  const rows = await db.select().from(aiSettings).all();
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const result: AiLimits = {
    ask: clampLimit(byKey.get(SETTING_KEYS.ask), AI_BUILTIN_DEFAULTS.ask),
    grade: clampLimit(byKey.get(SETTING_KEYS.grade), AI_BUILTIN_DEFAULTS.grade),
    explain: clampLimit(byKey.get(SETTING_KEYS.explain), AI_BUILTIN_DEFAULTS.explain),
  };
  aiDefaultsCache = { at: Date.now(), value: { ...result } };
  return result;
}

export async function setAiDefaults(env: WorkerBindings, limits: AiLimits): Promise<void> {
  const db = drizzle(env.DB);
  for (const kind of ['ask', 'grade', 'explain'] as AiKind[]) {
    await db
      .insert(aiSettings)
      .values({ key: SETTING_KEYS[kind], value: String(clampLimit(limits[kind], 0)) })
      .onConflictDoUpdate({
        target: aiSettings.key,
        set: { value: String(clampLimit(limits[kind], 0)) },
      });
  }
  aiDefaultsCache = null;
}

export async function getAiLimits(env: WorkerBindings, userId: number): Promise<AiLimits> {
  const db = drizzle(env.DB);
  const [defaults, override] = await Promise.all([
    getAiDefaults(env),
    db.select().from(aiQuota).where(eq(aiQuota.userId, userId)).get(),
  ]);
  return {
    ask: override?.dailyAsk ?? defaults.ask,
    grade: override?.dailyGrade ?? defaults.grade,
    explain: override?.dailyExplain ?? defaults.explain,
  };
}

export async function getAiUsageToday(
  env: WorkerBindings,
  userId: number
): Promise<AiLimits> {
  const db = drizzle(env.DB);
  const rows = await db
    .select()
    .from(aiUsage)
    .where(and(eq(aiUsage.userId, userId), eq(aiUsage.day, todayUtc8())))
    .all();
  const used: AiLimits = { ask: 0, grade: 0, explain: 0 };
  for (const row of rows) {
    if (row.kind === 'ask' || row.kind === 'grade' || row.kind === 'explain') {
      used[row.kind] = row.count;
    }
  }
  return used;
}

/** Check-and-increment one unit of quota. Returns false when exhausted. */
export async function consumeAiQuota(
  env: WorkerBindings,
  userId: number,
  kind: AiKind
): Promise<boolean> {
  const [limits, used] = await Promise.all([
    getAiLimits(env, userId),
    getAiUsageToday(env, userId),
  ]);
  if (used[kind] >= limits[kind]) return false;
  const db = drizzle(env.DB);
  await db
    .insert(aiUsage)
    .values({ userId, day: todayUtc8(), kind, count: 1 })
    .onConflictDoUpdate({
      target: [aiUsage.userId, aiUsage.day, aiUsage.kind],
      set: { count: sql`${aiUsage.count} + 1` },
    });
  return true;
}
