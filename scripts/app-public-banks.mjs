import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'public/banks');
const read = path => JSON.parse(readFileSync(path, 'utf8'));

// Vite 和清单共用白名单。目录外的历史文件、激活库和 Worker 私有数据均不能随包。
export function appBankEntries(catalog = read(join(source, 'catalog.json'))) {
  const privateSubjects = read(join(root, 'src/worker/private-banks/catalog.json')).subjects;
  const blocked = new Set(privateSubjects.flatMap(s => s.banks.map(b => b.id)));
  const entries = new Map();
  for (const subject of catalog.subjects) {
    if (privateSubjects.some(s => s.id === subject.id)) throw new Error('私有科目不能随包发布');
    for (const entry of subject.banks) {
      const { id, file, questionCount } = entry;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || /^(?:catalog|local-manifest)$/i.test(id) ||
          file !== '/banks/' + id + '.json' || blocked.has(id) || entry.requiresActivation ||
          (entry.loadMode && entry.loadMode !== 'static') || !Number.isSafeInteger(questionCount) || questionCount < 0 ||
          entries.has(id.toLowerCase())) throw new Error('非法、重复或受限的随包题库 ' + id);
      entries.set(id.toLowerCase(), { id, file: id + '.json', questionCount });
    }
  }
  if (!entries.size) throw new Error('随包题库不能为空');
  return [...entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function fileNames() {
  return ['catalog.json', ...appBankEntries().map(entry => entry.file)].sort();
}

export function copyAppBanks(outDir) {
  const dest = resolve(outDir, 'banks');
  mkdirSync(dest, { recursive: true });
  for (const file of fileNames()) {
    const path = join(source, file);
    if (!lstatSync(path).isFile()) throw new Error('随包题库须为普通文件 ' + file);
    copyFileSync(path, join(dest, file));
  }
}

export function verifyAppBanks(outDir) {
  const dest = resolve(outDir, 'banks');
  const expected = fileNames();
  const actual = readdirSync(dest).sort();
  if (expected.length !== actual.length || expected.some((f, i) => f !== actual[i])) {
    throw new Error('App 题库目录存在缺失或未登记的文件，请重新构建');
  }
  for (const file of expected) {
    const path = join(dest, file);
    if (!lstatSync(path).isFile() || !readFileSync(path).equals(readFileSync(join(source, file)))) {
      throw new Error('随包题库与源文件字节不符 ' + file);
    }
  }
}
