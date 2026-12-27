import type { FullBackupFile } from '../../shared/types';
import { backupTables } from './backup-tables';

export interface ExportCursor {
  file: FullBackupFile;
  keep: number;
  table: number;
  row: number | null;
  guard?: { users: number; newest: number | null; resets: number; checkpoints: number };
}

// 多页读取无法持有跨请求事务。题态先于 user_sync 读取，确保恢复时版本上界足够大。
// 账号或清空代次发生变化时拒绝发布，避免孤儿行、旧进度复活或新建的节点表被漏掉。
function guard(db: D1Database) {
  return db.prepare(`SELECT count(*) AS users, max(id) AS newest,
    (SELECT total(reset_generation) FROM user_sync) AS resets,
    EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='quiz_checkpoints') AS checkpoints
    FROM users`).first<NonNullable<ExportCursor['guard']>>();
}

/** 每次 alarm 限制 D1 请求次数与暂存字节，返回连续的 JSON 片段。只有最后一批闭合文件。 */
export async function exportBatch(db: D1Database, job: ExportCursor) {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  function append(text: string) {
    const chunk = encoder.encode(text);
    bytes += chunk.byteLength;
    chunks.push(chunk);
  }
  if (!job.guard) {
    const initial = await guard(db);
    if (!initial) throw new Error('读取数据库状态失败');
    job.guard = initial;
    const { id, at } = job.file;
    append(JSON.stringify({ kind: 'full', version: 1, id, at, keep: job.keep }).slice(0, -1) + ',"tables":{');
  }
  for (let page = 0; page < 20 && bytes < 4 * 1024 * 1024 && job.table < backupTables.length; page++) {
    const { name, columns, limit } = backupTables[job.table];
    const first = job.row === null;
    if (first) append((job.table ? ',' : '') + JSON.stringify(name) + ':[');
    // 0017 之前无节点的部署可能尚未首次建表。其余缺表或缺列必须报错。
    if (name !== 'quiz_checkpoints' || job.guard.checkpoints) {
      const fields = columns.map(c => `t."${c}"`).join(',');
      const query = db.prepare(`SELECT t.rowid AS __row, ${fields} FROM "${name}" t
        ${first ? '' : 'WHERE t.rowid > ?'} ORDER BY t.rowid LIMIT ${limit}`);
      const { results } = await (first ? query : query.bind(job.row)).all<{ __row: number }>();
      if (results.length) {
        job.row = results[results.length - 1].__row;
        if (!Number.isSafeInteger(job.row)) throw new Error('无效的 rowid');
        if (!first) append(',');
        append(JSON.stringify(results.map(({ __row, ...row }) => row)).slice(1, -1));
        if (results.length === limit) continue;
      }
    }
    append(']');
    job.table++;
    job.row = null;
  }
  if (job.table === backupTables.length) {
    const current = await guard(db);
    if (!current || current.users !== job.guard.users || current.newest !== job.guard.newest ||
        current.resets !== job.guard.resets || current.checkpoints !== job.guard.checkpoints) {
      throw new Error('账号或进度代次变化');
    }
    append('}}');
  }
  job.file.bytes += bytes;
  const buffer = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer;
}
