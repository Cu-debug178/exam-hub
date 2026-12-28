-- 「我的班级」真实选择记录：一人一个班级（user_id 主键），换班即覆盖，
-- 号池人数 = 按 pool_id 计数的真实已选人数，不再写死假数。
CREATE TABLE IF NOT EXISTS pool_members (
  user_id INTEGER PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pool_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pool_members_pool ON pool_members(pool_id);
