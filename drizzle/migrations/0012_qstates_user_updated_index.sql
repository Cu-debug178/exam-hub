-- 增量同步查询 (user_id, updated_at > since) 联合索引，减少 D1 行读取
CREATE INDEX IF NOT EXISTS idx_qstates_user_updated ON question_states (user_id, updated_at);
