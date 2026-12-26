-- 只有手动保存的三个节点进入 D1。列表仅读摘要，复原时再取指定槽的正文。
CREATE TABLE IF NOT EXISTS quiz_checkpoints (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL CHECK (slot IN (1, 2, 3)),
  saved_at INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (length(CAST(snapshot_json AS BLOB)) <= 524288),
  PRIMARY KEY (user_id, slot)
);
