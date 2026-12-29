import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { makeStudyLabel, readStudyLabelChange } from '../../shared/study-labels';
import { studyLabelLinks, studyLabels } from '../db/schema';
import { requireAuth } from '../lib/auth';
import type { WorkerAppEnv } from '../types';

export const studyLabelRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth, async (c, next) => {
    if (c.req.header('X-Study-Label-User') !== String(c.get('authUser').id)) {
      return c.json({ error: '账号已变更，请刷新页面' }, 403);
    }
    await next();
  })
  .get('/', async (c) => {
    const db = drizzle(c.env.DB);
    const userId = c.get('authUser').id;
    // 一次 D1 batch 读取同一个快照，避免名称和题目归属来自不同提交。
    const [labels, links] = await db.batch([
      db.select({ id: studyLabels.id, name: studyLabels.name }).from(studyLabels).where(eq(studyLabels.userId, userId)),
      db.select({ labelId: studyLabelLinks.labelId, bankId: studyLabelLinks.bankId, qid: studyLabelLinks.qid })
        .from(studyLabelLinks).where(eq(studyLabelLinks.userId, userId)),
    ]);
    return c.json({ labels, links });
  })
  .post('/', bodyLimit({ maxSize: 24 * 1024, onError: (c) => c.json({ error: '标签变更过多' }, 413) }), async (c) => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!Array.isArray(input) || input.length === 0 || input.length > 20) {
      return c.json({ error: '标签变更格式无效' }, 400);
    }
    const db = c.env.DB;
    const userId = c.get('authUser').id;
    const statements: D1PreparedStatement[] = [];
    for (const raw of input) {
      const change = readStudyLabelChange(raw);
      if (!change) return c.json({ error: '标签或题目格式无效' }, 400);
      const { labelId, bankId, qid } = change;
      if (change.kind === 'create') {
        if ((await makeStudyLabel(change.name)).id !== labelId) return c.json({ error: '标签编号无效' }, 400);
        statements.push(db.prepare('INSERT INTO study_labels (user_id, id, name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
          .bind(userId, labelId, change.name));
      }
      if (change.kind === 'link' && !change.selected) {
        statements.push(db.prepare('DELETE FROM study_label_links WHERE user_id = ? AND label_id = ? AND bank_id = ? AND qid = ?')
          .bind(userId, labelId, bankId, qid));
      } else {
        // 任意设备可重复提交本次操作。引用依赖同账号的标签，不能借用别人创建的记录。
        statements.push(db.prepare(
          'INSERT INTO study_label_links (user_id, label_id, bank_id, qid) SELECT user_id, id, ?, ? FROM study_labels WHERE user_id = ? AND id = ? ON CONFLICT DO NOTHING'
        ).bind(bankId, qid, userId, labelId));
      }
    }
    await db.batch(statements);
    return c.json({ ok: true });
  });
