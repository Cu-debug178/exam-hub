-- SQLite 不支持 ADD COLUMN IF NOT EXISTS。由 D1 migrations 在同一事务内重建，保留主键、外键、两个旧索引和所有题态。
-- 保留 rowid，首次按 rowid 顺序从 1 编号，兼容 rowid 为零或负数的行。
-- 重跑时子查询中已有的 version 在前，SQLite 将后一个同名列改名，外层仍取原版号。
CREATE TABLE IF NOT EXISTS question_states_0015 (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam_id TEXT NOT NULL,
  qid TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT 'other',
  is_mistake INTEGER NOT NULL DEFAULT 0,
  is_mastered INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, exam_id, qid)
);
INSERT INTO question_states_0015 (rowid, user_id, exam_id, qid, result, is_mistake, is_mastered, updated_at, version)
  SELECT source_rowid, user_id, exam_id, qid, result, is_mistake, is_mastered, updated_at, version
  FROM (SELECT rowid AS source_rowid, *, ROW_NUMBER() OVER (ORDER BY rowid) AS version FROM question_states);
DROP TABLE question_states;
ALTER TABLE question_states_0015 RENAME TO question_states;
CREATE INDEX IF NOT EXISTS idx_qstates_user_exam_updated ON question_states (user_id, exam_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_qstates_user_updated ON question_states (user_id, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_qstates_user_version ON question_states (user_id, version);

-- 行存在即表示已完成或跳过 v1 导入。永不因清空、重跑迁移而倒退计数或重开导入。
CREATE TABLE IF NOT EXISTS user_sync (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 0,
  reset_generation INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO user_sync (user_id, version)
  SELECT user_id, MAX(version) FROM question_states GROUP BY user_id
  ON CONFLICT(user_id) DO UPDATE SET version = excluded.version
    WHERE excluded.version > user_sync.version;

-- 迁移完成到新版 Worker 生效之间，旧二进制还可能用七列写入。仅这两条兼容路径补号。
-- 新 Worker 在 batch 内显式赋予不同的正版本，不触发以下额外写入。
CREATE TRIGGER IF NOT EXISTS qstates_compat_insert AFTER INSERT ON question_states
WHEN NEW.version = 0
BEGIN
  SELECT RAISE(ABORT, 'sync reset') WHERE EXISTS (
    SELECT 1 FROM user_sync WHERE user_id = NEW.user_id AND reset_generation > 0
  );
  INSERT INTO user_sync(user_id, version) VALUES(NEW.user_id, 1)
    ON CONFLICT(user_id) DO UPDATE SET version = user_sync.version + 1;
  UPDATE question_states SET version = (SELECT version FROM user_sync WHERE user_id = NEW.user_id)
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER IF NOT EXISTS qstates_compat_update AFTER UPDATE OF updated_at ON question_states
WHEN NEW.version = OLD.version AND NEW.updated_at > OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'sync reset') WHERE EXISTS (
    SELECT 1 FROM user_sync WHERE user_id = NEW.user_id AND reset_generation > 0
  );
  UPDATE user_sync SET version = version + 1 WHERE user_id = NEW.user_id;
  UPDATE question_states SET version = (SELECT version FROM user_sync WHERE user_id = NEW.user_id)
    WHERE rowid = NEW.rowid;
END;
