-- 管理员功能开关（PK 总开关 / 大厅 / 音效 / 背景乐，之后新功能在此登记）
CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
