-- Exam Hub v2 阶段 4：管理员通知与公告表（支持横幅/弹窗、排期、定向科目与重推版本）

CREATE TABLE IF NOT EXISTS admin_announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'banner',
  level TEXT NOT NULL DEFAULT 'info',
  target_scope TEXT NOT NULL DEFAULT 'all',
  status TEXT NOT NULL DEFAULT 'published',
  pinned INTEGER NOT NULL DEFAULT 0,
  dismissible INTEGER NOT NULL DEFAULT 1,
  action_label TEXT,
  action_url TEXT,
  starts_at INTEGER,
  expires_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'admin'
);

CREATE INDEX IF NOT EXISTS idx_admin_announcements_status_pinned
  ON admin_announcements (status, pinned, updated_at);
