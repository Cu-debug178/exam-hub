-- 1) 1:1 RBAC & Fallback Privilege Grants (zero-cost LEFT JOIN on PK; only populated for sub-admins & privilege users)
CREATE TABLE IF NOT EXISTS user_access_grants (
  user_id INTEGER PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  fallback_enabled INTEGER NOT NULL DEFAULT 0 CHECK (fallback_enabled IN (0, 1)),
  fallback_granted_at INTEGER,
  fallback_code_id TEXT,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_user_access_grants_fallback ON user_access_grants (fallback_enabled);

-- 2) Unified Invite & One-Time Privilege Codes (PBKDF2 salt+hash only; plaintext never stored)
CREATE TABLE IF NOT EXISTS access_codes (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'privilege')),
  code_salt TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  expires_at INTEGER,
  revoked_at INTEGER,
  note TEXT NOT NULL DEFAULT '',
  created_by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_access_codes_kind_created ON access_codes (kind, created_at DESC);

-- 3) Redemption Audit Log (ip_hash = SHA-256 only, never plaintext IP)
CREATE TABLE IF NOT EXISTS access_code_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id TEXT NOT NULL REFERENCES access_codes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'privilege')),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_access_code_redemptions_code ON access_code_redemptions (code_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_code_redemptions_user ON access_code_redemptions (user_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_code_redemptions_kind_time ON access_code_redemptions (kind, redeemed_at DESC);

-- 4) Promote designated super_admin idempotently
UPDATE users SET role = 'super_admin' WHERE lower(username) = 'zhoushoutong' AND role = 'admin';
