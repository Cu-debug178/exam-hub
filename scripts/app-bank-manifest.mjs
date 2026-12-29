#!/usr/bin/env node
import { appBankEntries, verifyAppBanks } from './app-public-banks.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const banksDir = path.join(root, 'public', 'banks');
const defaultOutput = path.join(root, 'dist-app', 'banks-manifest.json');

function readJson(file) {
  const raw = fs.readFileSync(file);
  try {
    return { raw, data: JSON.parse(raw.toString('utf8')) };
  } catch (err) {
    throw new Error(`JSON 解析失败（${file}）${err.message}`);
  }
}

// src/shared/bank-hashes.generated.ts 只取前 8 位作构建期缓存键。
// App 分发必须用原始文件的完整 SHA-256 校验，前 12 位仅作版本号。
function sha256(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

function scanBanks() {
  const catalog = readJson(path.join(banksDir, 'catalog.json'));
  const entries = appBankEntries(catalog.data).map(({ id, file, questionCount }) => {
    const { raw, data } = readJson(path.join(banksDir, file));
    if (data?.id !== id) {
      throw new Error(`${file} 的 data.id（${JSON.stringify(data?.id)}）与文件名 ID（${id}）不一致`);
    }
    if (!Array.isArray(data.questions)) throw new Error(`${file} 缺少 questions 数组`);
    if (data.questions.length !== questionCount) throw new Error(file + ' 题数与目录不符');
    const hash = sha256(raw);
    return [id, {
      id,
      file: '/banks/' + file,
      sha256: hash,
      bytes: raw.length,
      questionCount: data.questions.length,
      version: hash.slice(0, 12),
    }];
  });
  return {
    schema: 1,
    catalogVersion: sha256(catalog.raw).slice(0, 12),
    banks: Object.fromEntries(entries),
  };
}

function checkManifest(output, expected) {
  // 生成时间只校验格式，重新扫描相同文件时无需重写时间戳。
  const { generatedAt, ...actual } = readJson(output).data;
  if (!Number.isFinite(Date.parse(generatedAt)) || new Date(generatedAt).toISOString() !== generatedAt) {
    throw new Error('清单的 generatedAt 必须是 UTC ISO 时间');
  }
  if (!isDeepStrictEqual(actual, expected)) {
    const ids = new Set([...Object.keys(expected.banks), ...Object.keys(actual.banks ?? {})]);
    const changed = [...ids].filter((id) => !isDeepStrictEqual(actual.banks?.[id], expected.banks[id]));
    throw new Error('清单与文件不一致，请核对 ' + (changed.join(', ') || 'schema、catalogVersion 或清单结构'));
  }
}

function main() {
  const { values } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' } } });
  const output = path.resolve(values.out ?? defaultOutput);
  const manifest = scanBanks();
  if (output === defaultOutput) verifyAppBanks(path.dirname(output));
  if (values.check) {
    checkManifest(output, manifest);
  } else {
    if (path.dirname(output) === banksDir) throw new Error('请将清单输出到 public/banks 之外');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const data = { ...manifest, generatedAt: new Date().toISOString() };
    fs.writeFileSync(output, JSON.stringify(data, null, 2) + '\n');
  }

  const rows = Object.values(manifest.banks);
  const questions = rows.reduce((sum, bank) => sum + bank.questionCount, 0);
  const bytes = rows.reduce((sum, bank) => sum + bank.bytes, 0);
  console.table(manifest.banks, ['version', 'questionCount', 'bytes']);
  console.log(`catalogVersion=${manifest.catalogVersion} · ${rows.length} 个题库 · ${questions} 题 · ${bytes} B`);
  console.log(`[app:manifest] ${values.check ? '校验通过' : '已生成'} ${output}`);
}

try {
  main();
} catch (err) {
  console.error('[app:manifest]', err.message);
  process.exitCode = 1;
}
