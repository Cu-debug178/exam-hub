// npm run build && node scripts/test-perf.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { assembleGuideVideos } from './assemble-guide-videos.mjs';

const dist = 'dist/client';
const source = 'public/videos/parts';

test('首页静态依赖排除指南、PK 与导出，竞速房间不带擂台绘制器', async () => {
  // 检查编译器的真实模块归属和静态依赖边，不能靠搜索 minify 之后的变量名判断。
  const { output } = await build({
    cacheDir: process.env.EXAM_HUB_VITE_CACHE ?? '.tmp-local/vite-perf',
    configLoader: 'native', logLevel: 'error', build: { write: false },
  });
  const chunks = output.filter(item => item.type === 'chunk');
  const entry = chunks.find(item => item.isEntry);
  const room = chunks.find(item => item.facadeModuleId?.endsWith('/PkRoom.svelte'));
  const arena = chunks.find(item => item.facadeModuleId?.endsWith('/PkArena.svelte'));
  assert.ok(entry && room && arena);
  assert.ok(room.dynamicImports.includes(arena.fileName));
  function staticModules(start) {
    const files = new Set([start.fileName]);
    const modules = [];
    for (const file of files) {
      const chunk = chunks.find(item => item.fileName === file);
      modules.push(...chunk.moduleIds);
      for (const dep of chunk.imports) files.add(dep);
    }
    return modules.join('\n');
  }
  const heavy = /\/(?:Guide|GuideModal|PkRoom|PkLobby|PkEntryModal|PkArena|ExportModal)\.svelte|\/pk-stickman\.ts/;
  assert.doesNotMatch(staticModules(entry), heavy);
  assert.doesNotMatch(staticModules(room), /\/PkArena\.svelte|\/pk-stickman\.ts/);
  assert.match(staticModules(arena), /\/pk-stickman\.ts/);
  const bytes = readFileSync(dist + '/' + entry.fileName);
  console.log(entry.fileName, bytes.length, 'B, gzip -9', gzipSync(bytes, { level: 9 }).length, 'B');
});

test('发布目录只交付哈希 MP4 与原封面，逐字节比对旧页面的整体解码结果', () => {
  const assets = readdirSync(dist + '/assets');
  const media = assets.filter(name => name.endsWith('.mp4'));
  const parts = readdirSync(source).sort();
  const guide = readFileSync(dist + '/assets/' + assets.find(name => /^Guide-.*\.js$/.test(name)), 'utf8');
  assert.equal(parts.length, 85);
  assert.deepEqual(readdirSync(dist + '/videos').sort(), ['guide-feedback.jpg', 'guide-intro.jpg', 'guide-pk.jpg']);
  assert.equal(readdirSync(dist, { recursive: true }).filter(file => file.endsWith('.mp4')).length, 3);
  for (const name of ['guide-intro', 'guide-pk', 'guide-feedback']) {
    const files = parts.filter(part => part.startsWith(name + '.'));
    const text = files.map(file => readFileSync(source + '/' + file, 'utf8')).join('').replace(/\s+/g, '');
    const original = Buffer.from(atob(text), 'latin1');
    const file = media.find(file => file.startsWith(name + '-'));
    assert.ok(file && guide.includes('/assets/' + file));
    const mp4 = readFileSync(dist + '/assets/' + file);
    assert.ok(original.equals(mp4), name);
    console.log(file, mp4.length, 'B, SHA-256', createHash('sha256').update(mp4).digest('hex'));
  }
});

test('缺片、次序错误和多余分片均在输出前报错', () => {
  const temp = mkdtempSync(resolve(tmpdir(), 'guide-test-'));
  try {
    const parts = temp + '/' + source + '/';
    mkdirSync(parts, { recursive: true });
    const assemble = () => assembleGuideVideos(pathToFileURL(temp + '/'));
    const first = 'guide-intro.00.txt';
    const second = 'guide-intro.01.txt';
    const link = (src, dest = src) => copyFileSync(resolve(source, src), parts + dest);
    for (const name of readdirSync(source)) if (name !== first && name !== second) link(name);
    assert.throws(assemble, /缺少分片/);
    link(second, first);
    link(first, second);
    assert.throws(assemble, /内容、顺序或长度不符/);
    rmSync(parts + first);
    rmSync(parts + second);
    link(first);
    link(second);
    link(first, 'guide-intro.99.txt');
    assert.throws(assemble, /多余分片/);
    assert.equal(existsSync(temp + '/assets-src/videos/generated'), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
