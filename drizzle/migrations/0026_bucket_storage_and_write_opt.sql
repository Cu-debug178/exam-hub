-- 0026: 按「用户×题库」分桶打包题态 + 预聚合计数 + 无状态会话吊销纪元 + 清理冗余索引
-- 1) 零二级索引主底座：仅保留复合主键 (user_id, exam_id)，每次桶写入仅计 1 行写。
-- 2) 原 question_states 表保留只读不删，支持管理员手动回滚（绝不按额度自动切换）。
CREATE TABLE IF NOT EXISTS user_exam_states (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam_id TEXT NOT NULL,
  states_json TEXT NOT NULL DEFAULT '{}',
  done_count INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  mistake_count INTEGER NOT NULL DEFAULT 0,
  mastered_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, exam_id)
);

-- 一次性幂等回填：紧凑元组 [r, m, d, updatedAt, version]
INSERT OR IGNORE INTO user_exam_states (
  user_id, exam_id, states_json, done_count, correct_count, mistake_count, mastered_count, updated_at, version
)
SELECT
  user_id,
  exam_id,
  '{' || group_concat(
    json_quote(qid) || ':[' ||
    CASE WHEN result = 'correct' THEN 1 ELSE 0 END || ',' ||
    CASE WHEN is_mistake != 0 THEN 1 ELSE 0 END || ',' ||
    CASE WHEN is_mastered != 0 THEN 1 ELSE 0 END || ',' ||
    updated_at || ',' || version || ']',
    ','
  ) || '}' AS states_json,
  COUNT(*) AS done_count,
  SUM(CASE WHEN result = 'correct' THEN 1 ELSE 0 END) AS correct_count,
  SUM(CASE WHEN is_mistake != 0 THEN 1 ELSE 0 END) AS mistake_count,
  SUM(CASE WHEN is_mastered != 0 THEN 1 ELSE 0 END) AS mastered_count,
  MAX(updated_at) AS updated_at,
  MAX(version) AS version
FROM question_states
GROUP BY user_id, exam_id;

-- 无状态 HMAC 会话吊销纪元：仅在重置密码或后台强制下线时写 1 行，普通登录 0 写入。
CREATE TABLE IF NOT EXISTS user_session_epochs (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  valid_after INTEGER NOT NULL DEFAULT 0
);

-- 清理确认 100% 冗余或无查询使用的旧二级索引（保留 idx_sessions_user_expires 与 question_states 全部索引）。
DROP INDEX IF EXISTS idx_sessions_user;
DROP INDEX IF EXISTS idx_visitor_devices_last_seen;
DROP INDEX IF EXISTS idx_visitor_devices_last_ip;
DROP INDEX IF EXISTS idx_bank_load_metrics_day;
