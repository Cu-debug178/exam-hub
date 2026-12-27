import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/d1';
import { registerWorkerImports } from './sync-sqlite.mjs';

// 两个全新内存库，仅读取仓库迁移。候选库在建库时略过一个索引，不接收外部路径或库名。
registerWorkerImports();
const { questionPage } = await import('../src/worker/sync/questions.ts');
const scripts = readdirSync('drizzle/migrations').filter(f => f.endsWith('.sql')).sort()
  .map(file => readFileSync('drizzle/migrations/' + file, 'utf8'));
const candidate = /CREATE INDEX IF NOT EXISTS idx_qstates_user_exam_updated\s+ON question_states [^;]+;/gi;
const query = body => questionPage(drizzle({}), 1, body).toSQL();
const plans = {
  版本增量: query({ sinceVersion: 42, resetGeneration: 0 }),
  时间增量: query({ since: 42 }),
  题态点查: { sql: 'SELECT * FROM question_states WHERE user_id=? AND exam_id=? AND qid=?', params: [1, 'b1', 'q1'] },
  用户清空: { sql: 'DELETE FROM question_states WHERE user_id=?', params: [1] },
  后台分库: { sql: `SELECT exam_id, COUNT(*), SUM(result='correct'), SUM(is_mistake=1), SUM(is_mastered=1),
    MAX(updated_at) AS last_updated FROM question_states WHERE user_id=? GROUP BY exam_id ORDER BY last_updated DESC`, params: [1] },
};
for (const omit of [false, true]) {
  const db = new DatabaseSync(':memory:');
  try {
    for (const sql of scripts) db.exec(omit ? sql.replace(candidate, '') : sql);
    db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100)
      INSERT INTO users SELECT x, 'test'||x, 'test', 'user', '', '', '' FROM n;
      INSERT INTO user_sync (user_id, version) SELECT id, 200 FROM users;
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<200)
      INSERT INTO question_states (user_id, exam_id, qid, updated_at, version)
      SELECT id, 'b'||(x%5), 'q'||x, x, x FROM users CROSS JOIN n;
      ANALYZE;`);
    const indexes = db.prepare("PRAGMA index_list('question_states')").all();
    assert.equal(indexes.some(i => i.name === 'idx_qstates_user_exam_updated'), !omit);
    console.log(omit ? '候选库' : '原库', indexes.map(i => i.name).join(', '));
    for (const [title, { sql, params }] of Object.entries(plans)) {
      const explain = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(r => r.detail).join(' / ');
      console.log(title, explain);
      assert.match(explain, /SEARCH .*question_states/);
      if (title === '版本增量') assert.match(explain, /idx_qstates_user_version/);
      if (title === '时间增量') assert.match(explain, /idx_qstates_user_updated/);
    }
  } finally { db.close(); }
}
