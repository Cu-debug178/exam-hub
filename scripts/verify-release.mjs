import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const tests = readdirSync(join(root, 'scripts')).filter(name => /^test-.*\.mjs$/.test(name)).sort();
const browserTests = new Set(['test-sync-indexeddb.mjs', 'test-mock-ui.mjs', 'test-daily-review-ui.mjs']);
if (!tests.length) throw new Error('未找到 scripts/test-*.mjs');

const tmp = join(root, '.tmp-local');
mkdirSync(tmp, { recursive: true });
const work = mkdtempSync(join(tmp, 'verify-release-'));
const env = {
  ...process.env,
  EXAM_HUB_OFFLINE: process.env.EXAM_HUB_OFFLINE === '0' ? '0' : '1',
  EXAM_HUB_CHECK_HASHES: '1',
  EXAM_HUB_VITE_CACHE: join(work, 'vite'),
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_LOG_PATH: join(work, 'wrangler.log'),
  XDG_CONFIG_HOME: join(work, 'config'),
  npm_config_logs_dir: join(work, 'npm-logs'),
  TMPDIR: work,
  TEMP: work,
  TMP: work,
};
const results = [];

function run(label, command, args) {
  console.log('\n=== ' + label + ' ===');
  const { error, status, signal } = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (error) console.error(error.message);
  // 77 只用于浏览器组的依赖预检，其他命令返回任何非零状态都算失败。
  const skipped = browserTests.has(label) && !error && status === 77;
  results.push({ label, skipped, failed: !skipped && (!!error || status !== 0), reason: error?.code ?? signal ?? status });
}

function npmRun(name, ...args) {
  const npm = process.env.npm_execpath;
  run(name, npm ? process.execPath : 'npm', [...(npm ? [npm] : []), 'run', name, ...args]);
}

try {
  console.log('Worker 测试环境为 ' + (env.EXAM_HUB_OFFLINE === '1' ? 'Node SQLite（无监听）' : 'Wrangler 本地 D1'));
  npmRun('check');
  // Worker 测试依赖本次产出的 dist/client 和 _headers，先构建再逐组启动独立进程。
  npmRun('build');
  // Windows 和 Android 测试从当前 App 资源验证离线入口和平台差异。
  npmRun('app:build');
  npmRun('app:manifest', '--', '--check');
  npmRun('app:version');
  for (const name of tests) run(name, process.execPath, [join('scripts', name)]);
  npmRun('verify:worker', '--', '--outdir', join(work, 'worker'));
} finally {
  rmSync(work, { recursive: true, force: true });
}

const failures = results.filter(result => result.failed);
const skips = results.filter(result => result.skipped);
const passed = results.length - failures.length - skips.length;
console.log(`\n发布验收共 ${results.length} 项（含 ${tests.length} 组测试），通过 ${passed} 项，跳过 ${skips.length} 项，失败 ${failures.length} 项`);
for (const { label, failed, skipped, reason } of results) {
  console.log((skipped ? 'SKIP（缺少 Playwright 或 Firefox）' : failed ? '✗ ' + reason : '✓') + '  ' + label);
}
if (skips.length) console.warn('浏览器回归未执行。设置 EXAM_HUB_REQUIRE_BROWSER=1 可强制要求完整验收。');
if (failures.length) process.exitCode = 1;
