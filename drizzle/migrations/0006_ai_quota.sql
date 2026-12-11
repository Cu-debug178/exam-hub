-- AI 功能：每用户额度覆盖 + 全局默认额度（管理员后台可调）
CREATE TABLE IF NOT EXISTS ai_quota (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  daily_ask INTEGER,
  daily_grade INTEGER,
  daily_explain INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
