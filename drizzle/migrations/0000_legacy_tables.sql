-- Exam Hub v1 遗留基础表幂等初始化脚本（全部使用 CREATE TABLE IF NOT EXISTS）
-- 目的：
--   1. 本地全新 D1 环境执行 `npm run db:migrate:local` 时自动补齐 users / sessions / user_progress，
--      保证 0001_v2_migration.sql 的外键引用及本地完整联调开箱即用。
--   2. 线上已有同名表时，SQLite 将 CREATE TABLE IF NOT EXISTS 视为空操作，绝不 DROP 或改动任何线上列结构与数据。

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_progress (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, exam_id)
);
