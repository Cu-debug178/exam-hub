-- 科目密钥二期：随机激活凭证、限次/一次性密钥、持久化限流。
-- 全部只存摘要（PBKDF2 盐+哈希 / SHA-256），明文密钥与凭证不落库。
-- subject_key_meta.revoked_at：该时刻之前的旧凭证全部作废（换密钥时选「全部失效」会推进它）。
CREATE TABLE IF NOT EXISTS subject_key_meta (
  subject_id TEXT PRIMARY KEY,
  revoked_at INTEGER NOT NULL DEFAULT 0,
  key_weak INTEGER NOT NULL DEFAULT 1,
  legacy_retired INTEGER NOT NULL DEFAULT 0
);

-- 升级前签发的凭证由「密钥哈希+更新时间」确定；换密钥选「保留已激活的人」时把旧组合登记在这里，
-- 旧设备无需重新激活。仅保留升级前的那一组。
CREATE TABLE IF NOT EXISTS subject_key_legacy (
  subject_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subject_id, key_hash)
);

-- 激活凭证：成功激活后签发的随机 token，只存 SHA-256；可逐条或整体吊销。
CREATE TABLE IF NOT EXISTS subject_activations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'key',
  limited_key_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_subject_activations_subject ON subject_activations (subject_id, created_at);

-- 限次密钥（max_uses = 1 即一次性密钥）：用完 / 过期 / 被吊销后不能再激活。
CREATE TABLE IF NOT EXISTS subject_limited_keys (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  key_salt TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  use_count INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_subject_limited_keys_subject ON subject_limited_keys (subject_id, created_at);

CREATE TABLE IF NOT EXISTS activation_rate_limits (
  scope TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0
);
