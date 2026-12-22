-- 科目密钥隐藏：只存 PBKDF2 盐+哈希，明文不落库
CREATE TABLE IF NOT EXISTS subject_keys (
  subject_id TEXT PRIMARY KEY,
  key_salt TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
