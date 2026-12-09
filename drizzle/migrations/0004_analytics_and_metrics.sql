-- Exam Hub v2 阶段 5：访客设备统计（含未登录与 IP 多账号关联）及题库加载性能聚合表

CREATE TABLE IF NOT EXISTS visitor_devices (
  client_id TEXT PRIMARY KEY,
  last_user_id INTEGER,
  user_ids_json TEXT NOT NULL DEFAULT '[]',
  last_ip TEXT NOT NULL DEFAULT '',
  ips_json TEXT NOT NULL DEFAULT '[]',
  ua_summary TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  visit_count INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_visitor_devices_last_seen
  ON visitor_devices (last_seen_at);

CREATE INDEX IF NOT EXISTS idx_visitor_devices_last_ip
  ON visitor_devices (last_ip);

CREATE TABLE IF NOT EXISTS bank_load_metrics (
  day TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  load_source TEXT NOT NULL,
  load_count INTEGER NOT NULL DEFAULT 0,
  total_wait_ms INTEGER NOT NULL DEFAULT 0,
  max_wait_ms INTEGER NOT NULL DEFAULT 0,
  preload_hit_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bank_id, load_source)
);

CREATE INDEX IF NOT EXISTS idx_bank_load_metrics_day
  ON bank_load_metrics (day);
