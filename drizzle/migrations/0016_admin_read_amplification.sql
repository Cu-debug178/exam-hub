-- 全局近一小时统计不带 user_id，不能按用户联合索引的首列定位。
CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback (created_at);

-- 目录每次冷读只需每库一行。正文只在迁移回填和题库写入时展开，旧 Worker 写入也能同步摘要。
CREATE TABLE IF NOT EXISTS admin_bank_catalog (
  bank_id TEXT PRIMARY KEY REFERENCES admin_banks(bank_id) ON DELETE CASCADE,
  summary_json TEXT NOT NULL
);

-- 仅供回填与触发器使用。章节按首次出现的顺序排列，连线题与构建脚本一样单列。
CREATE VIEW IF NOT EXISTS admin_bank_catalog_source AS
SELECT b.bank_id, json_object(
  'subjectId', b.subject_id, 'title', coalesce(json_extract(b.bank_json, '$.title'), b.title),
  'version', b.version, 'updatedAt', b.updated_at, 'updatedBy', b.updated_by,
  'questionCount', json_array_length(b.bank_json, '$.questions'),
  'hasExamBlueprint', json(CASE WHEN json_array_length(b.bank_json, '$.examBlueprint.sections') > 0 THEN 'true' ELSE 'false' END),
  'widgetKeys', (SELECT json_group_array(key) FROM json_each(b.bank_json, '$.widgets') WHERE type <> 'null'),
  'topicCounts', (SELECT json_group_array(json_array(topic, kind, n)) FROM (
    SELECT trim(coalesce(q.value ->> '$.topic', '')) AS topic,
           CASE WHEN q.value ->> '$.type' = 'blank' AND instr(q.value ->> '$.stem', '【连线匹配】') > 0 THEN 'matching'
                WHEN q.value ->> '$.type' IN ('single','multi','judge','blank','short','application') THEN q.value ->> '$.type'
                ELSE 'short' END AS kind,
           count(*) AS n
    FROM json_each(b.bank_json, '$.questions') AS q
    GROUP BY topic, kind ORDER BY min(q.key)
  ))
) AS summary_json
FROM admin_banks AS b
WHERE CASE WHEN json_valid(b.bank_json) THEN json_type(b.bank_json, '$.questions') = 'array' ELSE 0 END;

CREATE TRIGGER IF NOT EXISTS admin_bank_catalog_insert AFTER INSERT ON admin_banks BEGIN
  INSERT INTO admin_bank_catalog SELECT * FROM admin_bank_catalog_source WHERE bank_id = NEW.bank_id;
END;

CREATE TRIGGER IF NOT EXISTS admin_bank_catalog_update AFTER UPDATE ON admin_banks BEGIN
  INSERT INTO admin_bank_catalog SELECT * FROM admin_bank_catalog_source WHERE bank_id = NEW.bank_id
  ON CONFLICT(bank_id) DO UPDATE SET summary_json = excluded.summary_json;
END;

INSERT INTO admin_bank_catalog SELECT * FROM admin_bank_catalog_source AS b
WHERE NOT EXISTS (SELECT 1 FROM admin_bank_catalog AS c WHERE c.bank_id = b.bank_id);
