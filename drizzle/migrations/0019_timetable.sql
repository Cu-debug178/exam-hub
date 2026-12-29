CREATE TABLE IF NOT EXISTS timetable_events (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  room TEXT NOT NULL DEFAULT '',
  weekday INTEGER NOT NULL,
  start_period INTEGER NOT NULL,
  end_period INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'COURSE',
  pools_json TEXT NOT NULL DEFAULT '[]',
  color INTEGER NOT NULL DEFAULT 0,
  teacher TEXT NOT NULL DEFAULT '',
  week_start INTEGER NOT NULL DEFAULT 1,
  week_end INTEGER NOT NULL DEFAULT 18,
  parity TEXT NOT NULL DEFAULT 'ALL',
  exam_date TEXT NOT NULL DEFAULT '',
  exam_start TEXT NOT NULL DEFAULT '',
  exam_end TEXT NOT NULL DEFAULT '',
  classes_json TEXT NOT NULL DEFAULT '[]',
  group_id TEXT NOT NULL DEFAULT '',
  created_by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS timetable_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL
);

-- 在批次内检查标记，多个 Worker 同时启动或日后补跑正式迁移都不能重建已删除的种子。
WITH seed(id, title, room, weekday, first_period, last_period, kind, pools, color) AS (VALUES
  ('seed-se-mon', '软件工程综合开发', '西苑10-413机房', 1, 3, 4, 'COURSE', '["2406","2412"]', 0),
  ('seed-se-tue', '软件工程综合开发', '西苑11-103多媒体', 2, 1, 2, 'COURSE', '["2406","2412"]', 0),
  ('seed-se-fri', '软件工程综合开发', '西苑11-103多媒体', 5, 1, 2, 'COURSE', '["2406","2412"]', 0),
  ('seed-sqt-tue', '软件质量保证与测试', '西苑11-203多媒体', 2, 3, 4, 'COURSE', '["2404","2405","2406"]', 1),
  ('seed-sqt-fri', '软件质量保证与测试', '西苑10-518机房', 5, 5, 6, 'COURSE', '["2404","2405","2406"]', 1),
  ('seed-llm-wed', '大模型技术与应用', '西苑11-101多媒体', 3, 3, 4, 'COURSE', '["2404","2405","2406","2412","2415"]', 2),
  ('seed-coa-tue', '计算机组成原理A', '西苑11-103多媒体', 2, 5, 6, 'COURSE', '["2406"]', 3),
  ('seed-mobile-wed', '移动互联网开发技术', '西苑10-217多媒体', 3, 5, 6, 'COURSE', '["2404","2405","2406"]', 4),
  ('seed-exam-coa', '计算机组成原理A', '西苑11-103', 4, 3, 4, 'EXAM', '["2406"]', 3),
  ('seed-exam-sqt', '软件质量保证与测试', '西苑10-518', 6, 5, 6, 'EXAM', '["2404","2405","2406"]', 1)
)
INSERT INTO timetable_events (id, title, room, weekday, start_period, end_period, kind, pools_json, color,
                              week_start, created_by_id, updated_by, updated_at)
SELECT id, title, room, weekday, first_period, last_period, kind, pools, color,
       CASE kind WHEN 'EXAM' THEN 18 ELSE 1 END, NULL, 'seed', unixepoch() * 1000
FROM seed WHERE NOT EXISTS (SELECT 1 FROM timetable_meta WHERE key = 'seeded')
ON CONFLICT(id) DO NOTHING;

INSERT INTO timetable_meta (key, value) VALUES ('seeded', 1) ON CONFLICT(key) DO NOTHING;
