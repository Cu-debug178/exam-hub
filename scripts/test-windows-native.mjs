// Windows 本机 WebView2 回归，先 npm run app:build。每轮用全新的配置目录。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { once } from 'node:events';

assert.equal(process.platform, 'win32');
mkdirSync(resolve('src-tauri/target'), { recursive: true });
const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
for (const capability of config.app.security.capabilities) {
  const acl = JSON.parse(readFileSync('src-tauri/capabilities/' + capability + '.json', 'utf8'));
  if (acl.platforms && !acl.platforms.includes('windows')) continue;
  assert.deepEqual(acl.windows, ['main']);
  assert.equal(acl.webviews, undefined);
  if (capability === 'windows-study') assert.deepEqual(acl.permissions, ['allow-open-study-window']);
}
const dir = mkdtempSync(resolve('src-tauri/target/study-qa-'));
const saved = join(dir, '.window-state.json');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };
const server = createServer((req, res) => {
  const path = req.url;
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ipc: http://ipc.localhost");
  res.setHeader('Content-Type', types[extname(path)] ?? 'text/html');
  if (path === '/' || path === '/index.html') {
    res.end('<!doctype html><title>Window fixture</title>');
  } else if (path === '/windows-review.html') {
    res.end(readFileSync('dist-app/windows-review.html'));
  } else if (/^\/(assets|banks|images)\/[\w.-]+$/.test(path) && !path.includes('..')) {
    try { res.end(readFileSync(join('dist-app', path))); } catch { res.writeHead(404).end(); }
  } else res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  for (const phase of ['resize', 'maximize', 'restore', 'detached', 'small', 'embedded']) {
    if (phase === 'small') {
      const state = JSON.parse(readFileSync(saved));
      Object.assign(state.main, { width: 180, height: 240 });
      writeFileSync(saved, JSON.stringify(state));
    }
    if (phase === 'detached') {
      const state = JSON.parse(readFileSync(saved));
      Object.assign(state.main, { x: 28000, y: -18000, width: 6200, height: 3600, visible: false });
      writeFileSync(saved, JSON.stringify(state));
    }
    const child = spawn('cargo', ['test', '--offline', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
      ...(phase === 'embedded' ? ['--features', 'tauri/custom-protocol'] : []),
      '--test', 'windows_study', 'webview2', '--', '--ignored', '--nocapture'], {
      stdio: 'inherit', windowsHide: true, env: {
        ...process.env, STUDY_TEST_PHASE: phase, STUDY_TEST_DIR: dir, STUDY_TEST_PORT: String(server.address().port),
      },
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, phase);
    const state = JSON.parse(readFileSync(saved));
    assert.deepEqual(Object.keys(state), ['main']);
    assert.equal(state.main.maximized, phase === 'maximize');
    console.log(phase, state.main);
  }
} finally {
  server.close();
}
console.log('WebView2 验收通过', dir);
