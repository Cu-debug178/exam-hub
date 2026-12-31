-- 0025: Local/Shared banks, crowdsourced 4-tier inline edits, site copy overrides, and governance usage.
-- Strictly idempotent CREATE TABLE/INDEX statements (no ALTER TABLE) so fresh SQLite and prod D1 match cleanly.

CREATE TABLE IF NOT EXISTS shared_banks (
  id TEXT PRIMARY KEY,
  shared_title TEXT NOT NULL,
  subject_id TEXT NOT NULL DEFAULT '',
  placement TEXT NOT NULL DEFAULT 'home',
  contributor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contributor_name TEXT NOT NULL,
  bank_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  review_note TEXT NOT NULL DEFAULT '',
  ai_confidence REAL,
  reviewed_by TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shared_banks_status_subject
  ON shared_banks (status, subject_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_shared_banks_contributor
  ON shared_banks (contributor_user_id, created_at);

CREATE TABLE IF NOT EXISTS content_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  field TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  submitter_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  submitter_name TEXT NOT NULL,
  submitter_role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  moderation_decision TEXT NOT NULL DEFAULT '',
  moderation_reason TEXT NOT NULL DEFAULT '',
  ai_confidence REAL,
  base_version TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL DEFAULT '',
  is_private_subject INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  reverted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_content_edits_status_created
  ON content_edits (status, created_at);
CREATE INDEX IF NOT EXISTS idx_content_edits_target
  ON content_edits (target_type, target_key);
CREATE INDEX IF NOT EXISTS idx_content_edits_submitter
  ON content_edits (submitter_user_id, created_at);

CREATE TABLE IF NOT EXISTS site_copy_overrides (
  copy_key TEXT PRIMARY KEY,
  default_text TEXT NOT NULL,
  override_text TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_daily_usage (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, kind)
);

CREATE TABLE IF NOT EXISTS user_edit_overrides (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  trust_mode TEXT NOT NULL DEFAULT 'default',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
