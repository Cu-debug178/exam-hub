import { sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { passwordResetCodes } from '../db/schema';

/** 重置码有效期：24 小时 */
export const RESET_CODE_TTL_MS = 24 * 60 * 60 * 1000;
/** 同一账号在有效期内允许的最大错误尝试次数，超过后该重置码作废 */
export const RESET_CODE_MAX_ATTEMPTS = 5;

// 去掉易混淆字符（0/O、1/I/L），便于口头或聊天转述
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 10;

let tableReady: Promise<void> | null = null;

/**
 * 与其他后台表一致，运行时幂等建表，线上无需手动执行迁移也能使用；
 * drizzle/migrations/0007_password_reset_codes.sql 保留同一结构作为正式迁移记录。
 */
export function ensurePasswordResetTable(db: DrizzleD1Database): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      await db.run(sql`CREATE TABLE IF NOT EXISTS password_reset_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT 'admin'
      )`);
      await db.run(
        sql`CREATE INDEX IF NOT EXISTS idx_password_reset_codes_user
          ON password_reset_codes (user_id, expires_at)`
      );
    })().catch((err) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

export function generateResetCode(): string {
  const out: string[] = [];
  const limit = 256 - (256 % CODE_ALPHABET.length);
  while (out.length < CODE_LENGTH) {
    const buf = new Uint8Array(CODE_LENGTH);
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b >= limit) continue;
      out.push(CODE_ALPHABET[b % CODE_ALPHABET.length]);
      if (out.length === CODE_LENGTH) break;
    }
  }
  const raw = out.join('');
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

/** 用户输入容错：忽略大小写、空格和连字符 */
export function normalizeResetCode(input: string): string {
  return input.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

export function formatResetCode(normalized: string): string {
  return normalized.length === CODE_LENGTH
    ? `${normalized.slice(0, 5)}-${normalized.slice(5)}`
    : normalized;
}

/**
 * 重置码本身有约 49 bit 随机熵，使用 SHA-256 摘要存储即可；
 * 绑定 user_id，保证同一个码不能跨账号使用。数据库中不保存明文重置码。
 */
export async function hashResetCode(userId: number, normalizedCode: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`exam-hub-reset:${userId}:${normalizedCode}`)
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export { passwordResetCodes };
