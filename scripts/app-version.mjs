import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const tauri = JSON.parse(read('src-tauri/tauri.conf.json'));
const cargo = read('src-tauri/Cargo.toml').split(/\r?\n(?=\[)/)[0];
const cargoPackages = read('src-tauri/Cargo.lock').split(/\r?\n(?=\[\[package\]\])/);
const cargoVersion = block => /^version\s*=\s*"([^"\r\n]+)"/m.exec(block ?? '')?.[1];
assert.equal(tauri.version, '../package.json', 'Tauri 应读取 package.json 版本');
assert.equal(lock.version, pkg.version, 'package-lock.json 版本');
assert.equal(lock.packages?.['']?.version, pkg.version, 'npm 根包锁定版本');
assert.equal(cargoVersion(cargo), pkg.version, 'Cargo.toml 版本');
assert.equal(cargoVersion(cargoPackages.find(p => /^name\s*=\s*"exam-hub"/m.test(p))), pkg.version, 'Cargo.lock 版本');

const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(pkg.version);
assert.ok(parts, 'App 版本必须是三段式版本号');
const [major, minor, patch] = parts.slice(1).map(Number);
const android = tauri.bundle?.android;
assert.ok(!android?.autoIncrementVersionCode, '版本校验需要可复现的 Android versionCode');
assert.ok(android?.versionCode !== undefined || (minor < 1000 && patch < 1000), 'Android 版本号段不能溢出');
const androidVersionCode = android?.versionCode ?? major * 1_000_000 + minor * 1000 + patch;
assert.ok(Number.isSafeInteger(androidVersionCode) && androidVersionCode > 0 && androidVersionCode <= 2_100_000_000,
  'Android versionCode 超出分发范围');

const args = process.argv.slice(2);
if (args.length) {
  assert.ok(args.length === 2 && args[0] === '--previous-android-code' && /^[1-9]\d*$/.test(args[1]),
    '用法：app:version [-- --previous-android-code <上一正式包版本号>]');
  const previous = Number(args[1]);
  assert.ok(Number.isSafeInteger(previous) && androidVersionCode > previous, 'Android versionCode 必须高于上一正式包');
}
console.log(JSON.stringify({ appVersion: pkg.version, androidVersionCode, appId: tauri.identifier }));
