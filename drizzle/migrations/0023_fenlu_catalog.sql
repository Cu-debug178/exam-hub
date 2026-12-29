-- 保留 0016 的写时明细摘要。仅重建视图与触发器，题库正文和历史均不变。
-- 旧版 JavaWeb 覆盖用首两个连续占位符和编号答案或数组识别。
-- 对题目是否可内联作答，客户端仍逐空校验；新版写入执行完整验证。
DROP TRIGGER IF EXISTS admin_bank_catalog_insert;
DROP TRIGGER IF EXISTS admin_bank_catalog_update;
DROP VIEW IF EXISTS admin_bank_catalog_source;

CREATE VIEW admin_bank_catalog_source AS
SELECT b.bank_id, json_object(
  'subjectId', b.subject_id, 'title', coalesce(json_extract(b.bank_json, '$.title'), b.title),
  'version', b.version, 'updatedAt', b.updated_at, 'updatedBy', b.updated_by,
  'questionCount', json_array_length(b.bank_json, '$.questions'),
  'hasExamBlueprint', json(CASE WHEN json_array_length(b.bank_json, '$.examBlueprint.sections') > 0 THEN 'true' ELSE 'false' END),
  'widgetKeys', json((SELECT json_group_array(key) FROM json_each(b.bank_json, '$.widgets') WHERE type <> 'null')),
  'topicCounts', json((SELECT json_group_array(json_array(topic, kind, n)) FROM (
    SELECT trim(coalesce(q.value ->> '$.topic', '')) AS topic,
           CASE WHEN b.subject_id = 'javaee' AND EXISTS (
                       SELECT 1 FROM json_each(q.value, '$.tags') AS tag WHERE tag.value = 'AI补充'
                     ) THEN 'ai-supplement'
                WHEN b.subject_id = 'javaee' AND (q.value ->> '$.type' = 'fenlu' OR (
                       q.value ->> '$.type' = 'application'
                       AND instr(q.value ->> '$.stem', '______1______') > 0
                       AND instr(q.value ->> '$.stem', '______2______') > instr(q.value ->> '$.stem', '______1______')
                       AND CASE json_type(q.value, '$.correctAnswer')
                         WHEN 'text' THEN ltrim(q.value ->> '$.correctAnswer', char(9, 10, 13, 32, 12288)) GLOB '(1)*'
                                      OR ltrim(q.value ->> '$.correctAnswer', char(9, 10, 13, 32, 12288)) GLOB '（1）*'
                         WHEN 'array' THEN json_array_length(q.value, '$.correctAnswer') >= 2
                         ELSE 0 END
                     )) THEN 'fenlu'
                WHEN q.value ->> '$.type' = 'fenlu' THEN 'application'
                WHEN q.value ->> '$.type' = 'blank' AND instr(q.value ->> '$.stem', '【连线匹配】') > 0 THEN 'matching'
                WHEN q.value ->> '$.type' IN ('single','multi','judge','blank','short','application') THEN q.value ->> '$.type'
                ELSE 'short' END AS kind,
           count(*) AS n
    FROM json_each(b.bank_json, '$.questions') AS q
    GROUP BY topic, kind ORDER BY min(q.key)
  )))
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

INSERT INTO admin_bank_catalog SELECT * FROM admin_bank_catalog_source AS b
WHERE 1 ON CONFLICT(bank_id) DO UPDATE SET summary_json = excluded.summary_json;
