// Node 24 离线转换。仅生成新文件，无数据库连接、覆盖写或在线恢复入口。
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { backupTables } from '../src/worker/lib/backup-tables.ts';

export function writeImportSql(backup, emit) {
  const { tables } = backup;
  const optionalGroups = [
    ['study_labels', 'study_label_links'],
    ['user_access_grants', 'access_codes', 'access_code_redemptions'],
    ['shared_banks', 'content_edits', 'site_copy_overrides', 'user_edit_overrides'],
    ['user_exam_states', 'user_session_epochs'],
  ];
  const omitted = new Set();
  if (tables) {
    for (const group of optionalGroups) {
      if (group.every(name => !Object.hasOwn(tables, name))) {
        for (const name of group) omitted.add(name);
      }
    }
  }
  const sourceTables = backupTables.filter(t => !omitted.has(t.name));
  if (backup.kind !== 'full' || backup.version !== 1 || !tables ||
      Object.keys(tables).length !== sourceTables.length ||
      !sourceTables.every(t => Object.hasOwn(tables, t.name) && Array.isArray(tables[t.name]))) {
    throw new Error('全量备份格式或表清单无效');
  }
  const versions = new Map(tables.user_sync.map(row => [row.user_id, row.version]));
  const hasBucketTable = !omitted.has('user_exam_states');
  for (const row of tables.question_states) {
    if (row.version <= 0 || (!hasBucketTable && row.version > (versions.get(row.user_id) ?? 0))) {
      throw new Error('同步版本不一致');
    }
  }
  if (hasBucketTable) {
    for (const row of tables.user_exam_states) {
      if (!Number.isSafeInteger(row.version) || row.version < 0 || (row.done_count > 0 && row.version <= 0)) {
        throw new Error('分桶同步版本无效');
      }
    }
  }
  // 只从代码白名单生成标识符。十六进制文本避开 SQL 分隔符、换行和 NUL，留足 100 KB 语句上限。
  let staging = false;
  // 新库跑完迁移已种入种子课表，先清空再导入备份行，避免同 id 冲突且不复活源库已删种子。
  emit('DELETE FROM "timetable_events";');
  emit('DELETE FROM "timetable_meta";');
  for (const { name, columns } of sourceTables) {
    for (const row of tables[name]) {
      if (!row || Object.keys(row).length !== columns.length || !columns.every(k => Object.hasOwn(row, k))) {
        throw new Error('列不匹配 ' + name);
      }
      let split = false;
      const values = columns.map((column, i) => {
        const value = row[column];
        if (value === null) return 'NULL';
        if (Number.isSafeInteger(value)) return String(value);
        if (typeof value !== 'string') throw new Error('不支持的字段类型 ' + name);
        const data = Buffer.from(value);
        if (data.length <= 2048) return `CAST(X'${data.toString('hex')}' AS TEXT)`;
        // 大题库不能拆成多次更新目标行，否则会破坏约束且重复触发目录重算。
        if (!staging) emit('CREATE TABLE _eh_import_chunks (col INTEGER, seq INTEGER PRIMARY KEY, data BLOB);');
        staging = split = true;
        for (let start = 0; start < data.length; start += 32768) {
          const hex = data.subarray(start, start + 32768).toString('hex');
          emit(`INSERT INTO _eh_import_chunks (col, data) VALUES (${i}, X'${hex}');`);
        }
        return `(SELECT group_concat(data, '') FROM (SELECT data FROM _eh_import_chunks WHERE col=${i} ORDER BY seq))`;
      });
      const fields = columns.map(c => `"${c}"`).join(',');
      emit(`INSERT INTO "${name}" (${fields}) VALUES (${values.join(',')});`);
      if (split) emit('DELETE FROM _eh_import_chunks;');
    }
  }
  if (staging) emit('DROP TABLE _eh_import_chunks;');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , input, output] = process.argv;
  if (!input || !output) throw new Error('用法 node scripts/full-backup-to-sql.mjs 输入.json 新文件.sql');
  const fd = openSync(output, 'wx', 0o600);
  try {
    const backup = JSON.parse(readFileSync(input, 'utf8'));
    writeImportSql(backup, sql => writeFileSync(fd, sql + '\n'));
  } catch {
    unlinkSync(output);
    // JSON 解析异常可能包含用户原文。
    throw new Error('转换失败，请检查文件完整性、表结构和同步版本');
  } finally {
    closeSync(fd);
  }
}
