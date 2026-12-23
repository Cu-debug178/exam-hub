-- 与运行时 ensureFeedbackTable 保持一致，已有反馈的生产库可安全补记迁移。
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nickname TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  context_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  ai_type TEXT,
  follow_up_json TEXT,
  admin_reply TEXT NOT NULL DEFAULT '',
  match_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_user_created ON feedback (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_status_type ON feedback (status, type);
CREATE INDEX IF NOT EXISTS idx_feedback_match ON feedback (match_key);
