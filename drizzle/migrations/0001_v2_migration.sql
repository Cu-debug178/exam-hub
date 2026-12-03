-- Exam Hub v2 增量迁移脚本（保留原有 users / sessions / user_progress，不破坏线上数据）

CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  answer_format TEXT NOT NULL DEFAULT 'points',
  theme TEXT NOT NULL DEFAULT 'light',
  last_exam_id TEXT,
  last_mode TEXT,
  last_qid TEXT,
  filter_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS question_states (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam_id TEXT NOT NULL,
  qid TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT 'other',
  is_mistake INTEGER NOT NULL DEFAULT 0,
  is_mastered INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, exam_id, qid)
);

CREATE INDEX IF NOT EXISTS idx_qstates_user_exam_updated
  ON question_states (user_id, exam_id, updated_at);
