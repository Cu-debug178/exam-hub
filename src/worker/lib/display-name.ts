import { and, eq, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import schema from '../../../drizzle/migrations/0013_user_renames.sql';
import { sanitizeNickname } from '../../shared/nickname';
import type { DisplayNameStatus } from '../../shared/types';
import { userRenames, users } from '../db/schema';
import { renameDayStart, renameQuota } from './rename-quota';

const ready = new WeakSet<D1Database>();

// 旧库可以先部署 Worker，正式迁移与运行时建表用同一份幂等 DDL。
async function ensureRenameTable(db: D1Database) {
  if (ready.has(db)) return;
  await db.prepare(schema).run();
  ready.add(db);
}

export async function readDisplayName(db: D1Database, userId: number): Promise<DisplayNameStatus> {
  await ensureRenameTable(db);
  const row = await drizzle(db)
    .select({ displayName: users.displayName, changedAt: userRenames.changedAt })
    .from(users)
    .leftJoin(userRenames, eq(users.id, userRenames.userId))
    .where(eq(users.id, userId)).get();
  if (!row) throw new Error('账号不存在');
  return { userId, displayName: sanitizeNickname(row.displayName), ...renameQuota(row.changedAt, Date.now()) };
}

export async function changeDisplayName(
  d1: D1Database, userId: number, displayName: string
): Promise<DisplayNameStatus | null> {
  await ensureRenameTable(d1);
  const db = drizzle(d1);
  const now = Date.now();
  // D1 batch 在一个事务内执行。只有抢到当日额度的请求能更新名字，即使两个请求的毫秒时间戳相同。
  const [, updated] = await db.batch([
    db.insert(userRenames).values({ userId, changedAt: now }).onConflictDoUpdate({
      target: userRenames.userId,
      set: { changedAt: now },
      setWhere: lt(userRenames.changedAt, renameDayStart(now)),
    }),
    db.update(users).set({ displayName })
      .where(and(eq(users.id, userId), sql`changes() = 1`))
      .returning({ id: users.id }),
  ]);
  return updated.length ? { userId, displayName, ...renameQuota(now, now) } : null;
}
