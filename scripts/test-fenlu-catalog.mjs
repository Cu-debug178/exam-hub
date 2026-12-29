import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const dir = new URL('../drizzle/migrations/', import.meta.url);
const migration = (name) => readFileSync(new URL(name, dir), 'utf8');
const latest = '0023_fenlu_catalog.sql';
const legacy = { type: 'application', topic: '代码', stem: '______1______ / ______2______', correctAnswer: '（1）a\n(2)b' };
const fresh = { ...legacy, type: 'fenlu', correctAnswer: ['a', 'b'] };
const ai = { ...fresh, tags: ['AI补充'] };
const matching = { type: 'blank', topic: '代码', stem: '【连线匹配】示例' };

test('升级时回填覆盖库摘要并重建新增、更新触发器，分录分类限制在 JavaWeb', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.sql') && entry < latest).sort()) {
      db.exec(migration(name));
    }
    const insert = (subject, questions) => db.prepare(
      'INSERT INTO admin_banks (bank_id, subject_id, title, bank_json, question_count, updated_at) VALUES (?, ?, ?, ?, ?, 1)',
    ).run(subject, subject, subject, JSON.stringify({ questions }), questions.length);
    const summary = (subject) => JSON.parse(db.prepare('SELECT summary_json FROM admin_bank_catalog WHERE bank_id = ?').get(subject).summary_json);
    const counts = (subject) => {
      const { topicCounts } = summary(subject);
      return Object.fromEntries((typeof topicCounts === 'string' ? JSON.parse(topicCounts) : topicCounts)
        .map(([, type, count]) => [type, count]));
    };
    insert('javaee', [legacy, ai, matching]);
    insert('cloud', [legacy, fresh, ai, matching]);
    const body = db.prepare('SELECT bank_json FROM admin_banks WHERE bank_id = ?').get('javaee').bank_json;
    assert.equal(counts('javaee').application, 1);
    db.exec(migration(latest));
    assert.ok(Array.isArray(summary('javaee').topicCounts));
    assert.ok(Array.isArray(summary('javaee').widgetKeys));
    assert.deepEqual(counts('javaee'), { fenlu: 1, 'ai-supplement': 1, matching: 1 });
    assert.deepEqual(counts('cloud'), { application: 3, matching: 1 });
    assert.equal(db.prepare('SELECT bank_json FROM admin_banks WHERE bank_id = ?').get('javaee').bank_json, body);
    db.exec(migration(latest));
    assert.deepEqual(counts('javaee'), { fenlu: 1, 'ai-supplement': 1, matching: 1 });
    db.prepare('UPDATE admin_banks SET bank_json = ?, question_count = 2 WHERE bank_id = ?')
      .run(JSON.stringify({ questions: [fresh, legacy] }), 'javaee');
    assert.deepEqual(counts('javaee'), { fenlu: 2 });
    insert('new-subject', [matching]);
    assert.deepEqual(counts('new-subject'), { matching: 1 });
    db.prepare('DELETE FROM admin_banks WHERE bank_id = ?').run('javaee');
    assert.equal(db.prepare('SELECT 1 FROM admin_bank_catalog WHERE bank_id = ?').get('javaee'), undefined);
  } finally {
    db.close();
  }
});
