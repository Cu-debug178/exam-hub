import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { db, migrate, sqlite } from './worker-sqlite.mjs';

// 复用 Node 24 的源码加载钩子及内存 SQLite，测试不依赖构建目录和外部服务。
const { default: worker } = await import('../src/worker/index.ts');
const { checkForBankUpdates, readLocalBank, runBankUpdates, verifyRemoteManifest } = await import('../src/client/lib/app-bank-updates.ts');
const { MANIFEST_PUBLIC_KEYS } = await import('../src/client/lib/manifest-keys.ts');
const { canonicalManifestPayload, decodeBase64Url, deriveManifestKeyId } = await import('../src/shared/manifest-signature.ts');
const { studyProgressPercent, computeBankTypeStats, loadCatalog, loadExamBankWithMeta, invalidateBankCache, invalidateUpdatedBank } =
  await import('../src/client/lib/banks.ts');
const { isCorrectChoice } = await import('../src/shared/judge.ts');
const hash = (text) => createHash('sha256').update(text).digest('hex');
const payload = (id, title = '题库', subjectId = 'coa') => ({
  id, subjectId, title, questions: [{ id: 'q', type: 'judge', correctAnswer: '正确' }],
});
const entry = (id, text, source = 'static') => ({
  id, file: source === 'override' ? '/api/banks/' + id : '/banks/' + id + '.json', source,
  sha256: hash(text), bytes: Buffer.byteLength(text), questionCount: JSON.parse(text).questions.length,
  version: hash(text).slice(0, 12),
});
const manifest = (...entries) => ({ schema: 1, generatedAt: '2026-01-01T00:00:00.000Z',
  catalogVersion: 'test', banks: Object.fromEntries(entries.map((e) => [e.id, e])) });
const subject = (id, ...ids) => ({ id, banks: ids.map((id) => ({ id, file: '/banks/' + id + '.json', questionCount: 1 })) });
const catalog = { version: 2, subjects: [subject('coa', 'raw', 'edited', 'hidden'), subject('locked', 'key'), subject('other', 'other')] };
const raw = JSON.stringify(payload('raw'), null, 2) + '\r\n';
const assets = new Map([
  ['/banks/catalog.json', JSON.stringify(catalog)], ['/banks/raw.json', raw],
  ['/banks/key.json', JSON.stringify(payload('key', '密钥', 'locked'))],
  ['/banks/edited.json', JSON.stringify(payload('edited', '静态'))],
]);
const env = { DB: db, ASSETS: { async fetch(request) {
  const value = assets.get(new URL(request.url).pathname);
  return value ? new Response(value, { headers: { 'Content-Type': 'application/json' } }) : new Response(null, { status: 404 });
} } };
const request = (path = '/banks-manifest', headers = {}, bindings = env) => worker.request('/api' + path, { headers }, bindings);

async function signingFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  const keyId = await deriveManifestKeyId(decodeBase64Url(x, 32));
  return {
    keyring: { [keyId]: x },
    bindings: { ...env, MANIFEST_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url') },
    signManifest(m) {
      return { ...m, signature: { alg: 'Ed25519', keyId,
        value: sign(null, canonicalManifestPayload(m), privateKey).toString('base64url') } };
    },
  };
}

migrate();
after(() => sqlite.close());
const edited = payload('edited', '修改');
edited.questions.push({ id: 'removed', type: 'short', topic: '隐藏' });
sqlite.prepare('INSERT INTO admin_banks (bank_id, subject_id, title, bank_json, updated_at) VALUES (?,?,?,?,?)')
  .run('edited', 'coa', edited.title, JSON.stringify(edited), 1);
sqlite.prepare('INSERT INTO admin_config VALUES (?,?,?)').run('global', JSON.stringify({
  hiddenBanks: ['hidden'], hiddenSubjects: ['other'], hiddenTopics: { edited: ['隐藏'] },
}), 2);
sqlite.prepare('INSERT INTO subject_keys VALUES (?,?,?,?)').run('locked', 'test', 'test', 3);
const activations = { 'X-Subject-Activations': 'locked:' + hash('eh-subject-activation:locked:test:3') };

test('书架首题和末题区分未开始、进行中和已完成', () => {
  assert.equal(studyProgressPercent(1, 489), 0.2);
  assert.equal(studyProgressPercent(488, 489), 99.8);
  assert.equal(studyProgressPercent(0, 489), 0);
  assert.equal(studyProgressPercent(1, 3), 33);
  assert.equal(studyProgressPercent(500, 489), 100);
  assert.equal(studyProgressPercent(2, 0), 0);
});

test('壳内读取目录、清单和覆盖版可以带激活头，其他来源不放行', async () => {
  for (const path of ['/catalog', '/banks-manifest', '/banks/edited']) {
    const preflight = origin => worker.request('/api' + path, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'x-subject-activations, if-none-match',
    } }, env);
    for (const origin of ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost']) {
      const res = await preflight(origin);
      assert.equal(res.status, 204);
      assert.match(res.headers.get('access-control-allow-headers'), /x-subject-activations/i);
      assert.match(res.headers.get('access-control-allow-headers'), /if-none-match/i);
      const actual = await request(path, { Origin: origin });
      assert.equal(actual.status, 200);
      if (path === '/banks-manifest') assert.equal(actual.headers.get('Access-Control-Expose-Headers'), 'ETag');
      for (const response of [res, actual]) {
        assert.equal(response.headers.get('access-control-allow-origin'), origin);
        assert.equal(response.headers.has('access-control-allow-credentials'), false);
      }
    }
    const other = 'https://other.example';
    for (const response of [await preflight(other), await request(path, { Origin: other })]) {
      assert.equal(response.headers.has('access-control-allow-origin'), false);
    }
  }
});

test('Worker 只下发可见库，静态原始 UTF-8、覆盖版过滤与 c.json 响应逐字节一致', async t => {
  sqlite.exec('PRAGMA query_only=ON');
  t.after(() => sqlite.exec('PRAGMA query_only=OFF'));
  const res = await request();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-cache');
  const data = await res.json();
  assert.equal(Object.hasOwn(data, 'signature'), false);
  assert.equal(data.schema, 1);
  assert.ok(Date.parse(data.generatedAt));
  const body = await (await request('/banks/edited')).text();
  assert.equal(JSON.parse(body).questions.length, 1);
  assert.equal(JSON.parse(body).questions[0].correctAnswer, 'T');
  assert.deepEqual(data.banks, manifest(entry('raw', raw), entry('edited', body, 'override')).banks);
  assert.equal(data.catalogVersion, hash('edited:' + hash(body) + '\nraw:' + hash(raw)).slice(0, 12));
  const etag = res.headers.get('etag');
  assert.ok(etag);
  const cached = await request(undefined, { 'If-None-Match': etag });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');
  const active = await request(undefined, { ...activations, 'If-None-Match': etag, Origin: 'http://tauri.localhost' });
  assert.equal(active.status, 200);
  assert.equal(active.headers.get('access-control-allow-origin'), 'http://tauri.localhost');
  assert.equal(active.headers.get('Cache-Control'), 'private, no-store');
  assert.match(active.headers.get('Vary'), /X-Subject-Activations/i);
  const keyBody = await (await request('/banks/key', activations)).text();
  assert.deepEqual((await active.json()).banks.key, entry('key', keyBody, 'override'));
  assert.equal(sqlite.prepare('SELECT count(*) n FROM subject_activations').get().n, 0);
});

test('Worker 签名随授权范围变化，配置签名与轮换密钥都令旧 ETag 失效', async () => {
  const first = await signingFixture();
  const second = await signingFixture();
  const unsigned = await request();
  const validator = (res) => ({ 'If-None-Match': res.headers.get('etag') });
  const signed = await request(undefined, validator(unsigned), first.bindings);
  assert.equal(signed.status, 200);
  const data = await signed.json();
  assert.equal(await verifyRemoteManifest(data, first.keyring), true);
  assert.equal(await verifyRemoteManifest(data, second.keyring), false);
  assert.equal(await verifyRemoteManifest(await unsigned.json(), {}), true);
  assert.equal(await verifyRemoteManifest(manifest(), first.keyring), false);
  assert.equal((await request(undefined, validator(signed), first.bindings)).status, 304);
  const active = await request(undefined, { ...validator(signed), ...activations }, first.bindings);
  assert.equal(active.status, 200);
  assert.equal(active.headers.get('cache-control'), 'private, no-store');
  const activeData = await active.json();
  assert.ok(activeData.banks.key);
  assert.equal(await verifyRemoteManifest(activeData, first.keyring), true);
  const rotated = await request(undefined, validator(signed), second.bindings);
  assert.equal(rotated.status, 200);
  assert.equal(await verifyRemoteManifest(await rotated.json(), second.keyring), true);
  for (const invalid of ['', 'bad!', 'AA']) {
    const bad = await request(undefined, validator(rotated), { ...env, MANIFEST_SIGNING_KEY: invalid });
    assert.equal(bad.status, 503);
    assert.equal(bad.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(await bad.json()), ['error']);
  }
});

test('Worker 对缺文件、降级目录和覆盖正文缺失整轮返回 503，禁止静态冒充', async () => {
  async function unavailable() {
    const res = await request();
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(await res.json()), ['error']);
  }
  for (const path of ['/banks/raw.json', '/banks/catalog.json']) {
    const valid = assets.get(path);
    assets.delete(path);
    try { await unavailable(); } finally { assets.set(path, valid); }
  }
  // 目录摘要仍在缓存，正文却已不存在，同 ID 静态资源也不能代替覆盖版。
  sqlite.exec("DELETE FROM admin_banks WHERE bank_id='edited'");
  await unavailable();
});

const recordPath = 'banks/local-manifest.json';
const floorPath = 'banks/signed-manifest.floor.json';
const record = (id, text) => ({ ...entry(id, text), downloadedAt: '2026-01-10T00:00:00.000Z' });
function disk() {
  const files = new Map();
  const ops = [];
  const fs = {
    async exists(path) { return files.has(path); },
    async read(path) { return files.get(path) ?? null; },
    async write(path, text) { ops.push(['write', path]); files.set(path, text); },
    async rename(from, to) {
      ops.push(['rename', from, to]);
      assert.ok(files.has(from));
      files.set(to, files.get(from));
      files.delete(from);
    },
    async remove(path) { ops.push(['remove', path]); files.delete(path); },
  };
  return { files, ops, fs };
}

test('远端验签失败时不读取随包清单、不访问磁盘、不下载题库', async () => {
  const { files, ops } = disk();
  files.set(recordPath, JSON.stringify(manifest(record('raw', raw))));
  files.set('banks/raw.json', raw);
  const before = new Map(files);
  const remote = manifest(entry('raw', JSON.stringify(payload('raw', '新版'))));
  const blocked = [];
  const track = name => async () => { blocked.push(name); throw new Error(name); };
  const result = await runBankUpdates({
    remote: async () => remote,
    verifyManifest: async (m) => { assert.equal(m, remote); return false; },
    bundled: track('bundled'), files: track('files'), download: track('download'), invalidate: track('invalidate'),
  });
  assert.deepEqual(result, { checked: 0, updated: [], unchanged: 0, failed: [], manifestRejected: 'signature' });
  assert.deepEqual(blocked, []);
  assert.deepEqual(ops, []);
  assert.deepEqual(files, before);
});

test('已验签清单的持久时间下限允许重试，拒绝旧版和同时间的异内容', async () => {
  const { files, fs, ops } = disk();
  const first = await signingFixture();
  const second = await signingFixture();
  const keyring = { ...first.keyring, ...second.keyring };
  const old = JSON.stringify(payload('raw', '旧版'));
  const next = JSON.stringify(payload('raw', '新版'));
  files.set(recordPath, JSON.stringify(manifest(record('raw', old))));
  files.set('banks/raw.json', old);
  let body = old;
  const run = (remote) => runBankUpdates({ remote: async () => remote, keyring,
    files: async () => fs, bundled: async () => null, download: async () => body, invalidate: async () => {},
  });
  const nextManifest = { ...manifest(entry('raw', next)), generatedAt: '2026-01-02T00:00:00.000Z' };
  assert.equal((await run(first.signManifest(nextManifest))).failed.length, 1, '正文下载失败');
  assert.equal(files.get('banks/raw.json'), old);
  assert.equal(JSON.parse(files.get(floorPath)).issuedAt, Date.parse(nextManifest.generatedAt));
  const before = new Map(files);
  const count = ops.length;
  assert.equal((await run(second.signManifest(manifest(entry('raw', old))))).manifestRejected, 'rollback');
  assert.equal((await run(first.signManifest({ ...nextManifest, banks: { raw: entry('raw', old) } }))).manifestRejected, 'rollback');
  assert.deepEqual(files, before);
  assert.equal(ops.length, count);
  body = next;
  assert.deepEqual((await run(second.signManifest(nextManifest))).updated, ['raw'], '轮换密钥不影响相同载荷重试');
  assert.equal(files.get('banks/raw.json'), next);
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === floorPath) throw new Error('disk full');
    return rename(from, to);
  };
  const signedLater = second.signManifest({ ...manifest(entry('raw', old)), generatedAt: '2026-01-03T00:00:00.000Z' });
  body = old;
  assert.equal((await run(signedLater)).manifestRejected, 'storage');
  assert.equal(files.get('banks/raw.json'), next);
  assert.equal(files.has(floorPath + '.tmp'), false);
  fs.rename = rename;
  files.set(floorPath, '{损坏');
  assert.equal((await run(signedLater)).manifestRejected, 'storage');
  assert.equal(files.get('banks/raw.json'), next);
});

test('增量只下载变更库，失败清 tmp 不替换，后续库仍按先正文再清单的顺序原子更新', async () => {
  const { files, ops, fs } = disk();
  const updated = JSON.stringify(payload('edited', '新版'));
  const broken = JSON.stringify(payload('bad', '新版'));
  const old = JSON.stringify(payload('bad', '旧版'));
  const local = manifest(record('bad', old), record('hidden', old));
  files.set(recordPath, JSON.stringify(local));
  files.set('banks/bad.json', old);
  const downloaded = [];
  const result = await runBankUpdates({
    remote: async () => manifest(entry('raw', raw), entry('bad', broken), entry('edited', updated, 'override')),
    bundled: async () => manifest({ ...entry('raw', raw), source: undefined }),
    files: async () => fs,
    async download(e) { downloaded.push(e.id); return e.id === 'bad' ? old : updated; },
    async invalidate(id) { ops.push(['invalidate', id]); },
  });
  assert.deepEqual(downloaded, ['bad', 'edited']);
  assert.equal(result.checked, 3);
  assert.equal(result.unchanged, 1);
  assert.deepEqual(result.updated, ['edited']);
  assert.deepEqual(result.failed.map((e) => e.id), ['bad']);
  assert.deepEqual(ops.filter((op) => op[0] !== 'remove'), [
    ['write', 'banks/edited.json.tmp'], ['rename', 'banks/edited.json.tmp', 'banks/edited.json'],
    ['write', recordPath + '.tmp'], ['rename', recordPath + '.tmp', recordPath], ['invalidate', 'edited'],
  ]);
  assert.ok(ops.some(([op, path]) => op === 'remove' && path === 'banks/bad.json.tmp'));
  assert.equal(files.get('banks/bad.json'), old);
  const records = JSON.parse(files.get(recordPath)).banks;
  assert.deepEqual(records.hidden, local.banks.hidden);
  assert.deepEqual(records.bad, local.banks.bad);
  assert.equal(records.edited.source, 'override');
  assert.ok(Date.parse(records.edited.downloadedAt));
});

test('清单提交失败回滚正文，离线不动文件，远端回到随包版时不重复下载', async () => {
  const { files, fs } = disk();
  const old = JSON.stringify(payload('raw', '旧版'));
  files.set('banks/raw.json', old);
  files.set(recordPath, JSON.stringify(manifest(record('raw', old))));
  const before = new Map(files);
  const deps = {
    remote: async () => manifest(entry('raw', raw)), bundled: async () => null,
    files: async () => fs, download: async () => raw, invalidate: async () => {},
  };
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === recordPath) throw new Error('disk full');
    await rename(from, to);
  };
  assert.equal((await runBankUpdates(deps)).failed[0].id, 'raw');
  assert.deepEqual(files, before);
  assert.equal((await runBankUpdates({ ...deps, remote: async () => { throw new Error('offline'); } })).offline, true);
  assert.deepEqual(files, before);
  fs.rename = rename;
  const reverted = await runBankUpdates({ ...deps, bundled: deps.remote, download: assert.fail });
  assert.equal(reverted.unchanged, 1);
  assert.equal(JSON.parse(files.get(recordPath)).banks.raw.preferBundled, true);
  assert.equal(files.get('banks/raw.json'), old);
});

test('替换或清单写入失败仅用 bak 改名恢复，不重读旧正文，成功清理备份', async () => {
  const path = 'banks/raw.json';
  const old = JSON.stringify(payload('raw', '旧版'));
  for (const failure of ['install', 'manifest', null]) {
    const { files, fs, ops } = disk();
    files.set(path, old);
    files.set(recordPath, JSON.stringify(manifest(record('raw', old))));
    const before = new Map(files);
    const { write, rename, read } = fs;
    const reads = [];
    fs.read = async name => { reads.push(name); return read(name); };
    fs.write = async (name, text) => {
      if (failure === 'manifest' && files.has(path + '.bak')) throw new Error('disk full');
      return write(name, text);
    };
    fs.rename = async (from, to) => {
      if (failure === 'install' && from === path + '.tmp') throw new Error('rename failed');
      return rename(from, to);
    };
    const result = await runBankUpdates({
      remote: async () => manifest(entry('raw', raw)), bundled: async () => null,
      files: async () => fs, download: async () => raw, invalidate: async () => {},
    });
    assert.deepEqual(reads, [recordPath]);
    assert.equal(files.has(path + '.bak'), false);
    assert.equal(ops.filter(([op, name]) => op === 'write' && name === path + '.tmp').length, 1);
    if (failure) {
      assert.equal(result.failed.length, 1);
      assert.deepEqual(files, before);
      assert.ok(ops.some(([op, from, to]) => op === 'rename' && from === path + '.bak' && to === path));
    } else {
      assert.deepEqual(result.updated, ['raw']);
      assert.equal(files.get(path), raw);
    }
  }
});

test('续更时先恢复已提交的备份，二次失败也不会把它覆盖成未提交版', async () => {
  const path = 'banks/raw.json';
  const old = JSON.stringify(payload('raw', '已提交'));
  const interrupted = JSON.stringify(payload('raw', '中断更新'));
  for (const phase of ['仅剩备份', '正文已替换', '清单已提交']) {
    const { files, fs } = disk();
    const committed = phase === '清单已提交' ? interrupted : old;
    files.set(recordPath, JSON.stringify(manifest(record('raw', committed))));
    files.set(path + '.bak', old);
    if (phase !== '仅剩备份') files.set(path, interrupted);
    if (phase !== '清单已提交') files.set(recordPath + '.tmp', JSON.stringify(manifest(record('raw', interrupted))));
    const deps = {
      remote: async () => manifest(entry('raw', raw)), bundled: async () => null,
      files: async () => fs, download: async () => raw, invalidate: async () => {},
    };
    // 同一摘要无需下载，哪怕仅剩备份也能继续离线使用。
    const identical = await runBankUpdates({ ...deps,
      remote: async () => manifest(entry('raw', committed)), download: assert.fail });
    assert.equal(identical.unchanged, 1, phase);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === recordPath) throw new Error('disk full');
      return rename(from, to);
    };
    assert.equal((await runBankUpdates(deps)).failed[0].id, 'raw', phase);
    assert.equal(files.get(path), committed);
    assert.equal(JSON.parse(files.get(recordPath)).banks.raw.sha256, hash(committed));
    assert.equal(files.has(path + '.bak'), false);
    assert.equal(files.has(recordPath + '.tmp'), false);
    fs.rename = rename;
    assert.deepEqual((await runBankUpdates(deps)).updated, ['raw']);
    assert.equal(files.get(path), raw);
  }
});

test('Web 不检查，App 离线只开放白名单；并发检查合并，下次读新版，当前组不变', async (t) => {
  const { files, fs } = disk();
  const reads = [];
  globalThis.bankDisk = {
    BaseDirectory: { AppData: 14 },
    async readTextFile(path) {
      reads.push(path);
      const text = await fs.read(path);
      if (text == null) throw new Error('not found');
      return text;
    },
    exists: fs.exists, mkdir: async () => {}, writeTextFile: fs.write, rename: fs.rename, remove: fs.remove,
  };
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier !== '@tauri-apps/plugin-fs') return next(specifier, context);
    const mock = 'export const {BaseDirectory,exists,mkdir,writeTextFile,rename,remove}=globalThis.bankDisk;' +
      'export const readTextFile = path => globalThis.bankDisk.readTextFile(path)';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mock) };
  } });
  t.after(() => {
    hooks.deregister();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.bankDisk;
    delete globalThis.localStorage;
    invalidateBankCache();
  });
  const base = 'http://tauri.localhost/sub/';
  const origin = 'https://exam.zhoushoutong.us.ci';
  const calls = [];
  const nextText = JSON.stringify(payload('raw', '下一版'));
  const downloads = new Map([
    [base + 'banks/catalog.json', JSON.stringify(catalog)], [base + 'banks/raw.json', raw],
    [base + 'banks-manifest.json', JSON.stringify(manifest(entry('raw', raw)))],
  ]);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push([String(url), opts.headers]);
    const body = downloads.get(String(url));
    return body ? new Response(body, { headers: { 'Content-Type': 'application/json' } }) : new Response(null, { status: 503 });
  });
  assert.equal((await checkForBankUpdates()).checked, 0);
  assert.equal(calls.length, 0);
  const bearer = 'Bearer test-device-token';
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command) => command === 'secure_token_get' ? 'test-device-token' : null } };
  globalThis.document = { baseURI: base };
  await t.test('缺失、损坏、条目不完整的下载清单均不打开孤立正文', async () => {
    const item = record('raw', nextText);
    files.set('banks/raw.json', nextText);
    for (const invalid of [null, '{', '{}', JSON.stringify(manifest()),
      JSON.stringify(manifest({ ...item, downloadedAt: 'bad' })),
      JSON.stringify({ schema: 1, banks: { raw: { ...item, id: 'other' } } }),
      JSON.stringify(manifest({ ...item, sha256: '' }))]) {
      if (invalid !== null) files.set(recordPath, invalid);
      assert.equal((await readLocalBank({ id: 'raw' })).title, '题库');
    }
    assert.ok(!reads.includes('banks/raw.json'));
    files.set(recordPath, JSON.stringify(manifest(item)));
    files.set('banks/raw.json', nextText.replace('下一版', '已变化'));
    assert.equal((await readLocalBank({ id: 'raw' })).title, '题库');
  });
  await t.test('进程中断后即使没有随包题库，离线也只读清单所提交的摘要', async () => {
    const id = 'download-only';
    const path = 'banks/' + id + '.json';
    const old = JSON.stringify(payload(id, '备份旧版'));
    const newest = JSON.stringify(payload(id, '新版正文'));
    const save = text => files.set(recordPath, JSON.stringify(manifest(record(id, text))));
    save(old);
    files.set(path + '.bak', old);
    files.set(path + '.tmp', newest);
    files.set(recordPath + '.tmp', JSON.stringify(manifest(record(id, newest))));
    assert.equal((await readLocalBank({ id })).title, '备份旧版');
    files.set(path, newest);
    assert.equal((await readLocalBank({ id })).title, '备份旧版');
    save(newest);
    assert.equal((await readLocalBank({ id })).title, '新版正文');
    files.delete(path);
    assert.equal(await readLocalBank({ id }), null, '拒绝旧摘要与未提交的临时文件');
    assert.equal(files.get(path + '.bak'), old, '读取期间不改动备份');
    files.clear();
  });
  await t.test('升级后离线优先较新的随包版，时间相等、较旧或无效时保留已校验的下载版', async () => {
    files.set('banks/raw.json', nextText);
    const local = record('raw', nextText);
    files.set(recordPath, JSON.stringify(manifest(local)));
    const packaged = manifest(entry('raw', raw));
    for (const generatedAt of [undefined, 'bad', '2026-01-01T00:00:00.000Z', local.downloadedAt]) {
      downloads.set(base + 'banks-manifest.json', JSON.stringify({ ...packaged, generatedAt }));
      assert.equal((await readLocalBank({ id: 'raw' })).title, '下一版');
    }
    const upgraded = { ...packaged, generatedAt: '2026-02-01T00:00:00.000Z' };
    downloads.set(base + 'banks-manifest.json', JSON.stringify(upgraded));
    assert.equal((await readLocalBank({ id: 'raw' })).title, '题库');
    // 同一版 App 联网确认下载版仍为权威时应切回，下次升级不能沿用这次确认。
    const invalidated = [];
    const check = () => runBankUpdates({
      remote: async () => manifest(entry('raw', nextText)), bundled: async () => upgraded,
      files: async () => fs, download: assert.fail, invalidate: async id => invalidated.push(id),
    });
    assert.equal((await check()).unchanged, 1);
    assert.equal((await check()).unchanged, 1);
    assert.deepEqual(invalidated, ['raw']);
    assert.equal((await readLocalBank({ id: 'raw' })).title, '下一版');
    downloads.set(base + 'banks-manifest.json', JSON.stringify({ ...packaged, generatedAt: '2026-03-01T00:00:00.000Z' }));
    assert.equal((await readLocalBank({ id: 'raw' })).title, '题库');
    downloads.set(base + 'banks-manifest.json', JSON.stringify(packaged));
    files.clear();
  });
  const offline = await loadCatalog();
  assert.deepEqual(offline.subjects.map((s) => s.id), ['coa']);
  assert.equal((await checkForBankUpdates()).offline, true);
  const current = await loadExamBankWithMeta('raw');
  assert.ok(isCorrectChoice(current.bank.questions[0], ['T']));
  const untouched = computeBankTypeStats(current.bank, () => undefined).judge;
  assert.equal(untouched.total - untouched.answered, 1);
  const wrong = computeBankTypeStats(current.bank, () => ({ result: 'other', isMistake: true })).judge;
  assert.equal(wrong.mistakes, 1);
  assert.equal(wrong.total - wrong.answered, 0);
  assert.equal(current.bank.title, '题库');
  await t.test('同名覆盖库必须按目录走 API，不能把旧随包版标上新版本', async () => {
    const override = { ...subject('coa', 'raw'), banks: [{ id: 'raw', loadMode: 'api', contentVersion: '883' }] };
    downloads.set(origin + '/api/catalog', JSON.stringify({ subjects: [override] }));
    downloads.set(origin + '/api/banks/raw?v=883', nextText);
    await loadCatalog(undefined, { forceRefresh: true });
    const fresh = await loadExamBankWithMeta('raw');
    assert.equal(fresh.loadSource, 'api');
    assert.equal(fresh.bank.title, '下一版');
    assert.equal(await readLocalBank({ id: 'raw', contentVersion: hash(nextText).slice(0, 8) }), null);
    assert.equal((await readLocalBank({ id: 'raw', contentVersion: hash(raw).slice(0, 8) })).title, '题库');
    downloads.delete(origin + '/api/catalog');
    await invalidateUpdatedBank('raw');
    await loadCatalog(undefined, { forceRefresh: true });
  });
  files.set('banks/key.json', JSON.stringify(payload('key')));
  files.set('banks/extra.json', JSON.stringify(payload('extra')));
  await assert.rejects(loadExamBankWithMeta('key'), /激活/);
  await assert.rejects(loadExamBankWithMeta('extra'), /激活/);
  globalThis.localStorage = { getItem: () => JSON.stringify({ dip: 'a'.repeat(64) }) };
  downloads.set(origin + '/api/catalog', JSON.stringify({ subjects: [subject('coa', 'raw'), {
    id: 'dip', banks: [{ id: 'key', requiresActivation: true, loadMode: 'api' }],
  }] }));
  await loadCatalog(undefined, { forceRefresh: true });
  await assert.rejects(loadExamBankWithMeta('key'), /加载题库失败/);
  assert.equal(calls.at(-1)[0], origin + '/api/banks/key');
  assert.equal(new Headers(calls.at(-1)[1]).get('X-Subject-Activations'), 'dip:' + 'a'.repeat(64));
  assert.equal(new Headers(calls.at(-1)[1]).get('Authorization'), bearer);
  assert.ok(!reads.includes('banks/key.json') && !reads.includes('banks/extra.json'));
  downloads.set(origin + '/api/banks-manifest', JSON.stringify(manifest(entry('raw', nextText, 'override'))));
  downloads.set(origin + '/api/banks/raw', nextText);
  const update = checkForBankUpdates();
  assert.equal(update, checkForBankUpdates({ manual: true }));
  assert.deepEqual((await update).updated, ['raw']);
  // 即使在线目录已有激活权限，也不能让离线更新器把私有题库写到共享磁盘。
  for (const [, headers] of calls.slice(-2)) assert.equal(new Headers(headers).has('X-Subject-Activations'), false);
  assert.equal(new Headers(calls.at(-1)[1]).get('Authorization'), bearer);
  assert.equal((await loadExamBankWithMeta('raw')).bank.title, '下一版');
  assert.equal(current.bank.title, '题库');
  const again = await checkForBankUpdates();
  assert.equal(again.unchanged, 1);
  assert.equal(calls.filter(([url]) => url === origin + '/api/banks/raw').length, 1);
  files.set('banks/raw.json', '{');
  assert.equal((await loadExamBankWithMeta('raw', undefined, { forceRefresh: true })).bank.title, '题库');

  // 发起旧版预加载，直到下载完成后才允许它返回，不能把旧对象写回缓存。
  await invalidateUpdatedBank('raw');
  files.set('banks/raw.json', raw);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const read = globalThis.bankDisk.readTextFile;
  globalThis.bankDisk.readTextFile = async (path) => {
    const text = await read(path);
    if (path === 'banks/raw.json') {
      globalThis.bankDisk.readTextFile = read;
      started.resolve();
      await resume.promise;
    }
    return text;
  };
  const preload = loadExamBankWithMeta('raw', undefined, { isPreload: true });
  await started.promise;
  const newest = JSON.stringify(payload('raw', '静态新版'));
  downloads.set(origin + '/api/banks-manifest', JSON.stringify(manifest(entry('raw', newest))));
  downloads.set(origin + '/banks/raw.json', newest);
  const refreshed = await checkForBankUpdates();
  resume.resolve();
  assert.deepEqual(refreshed.updated, ['raw']);
  assert.equal(calls.at(-1)[0], origin + '/banks/raw.json');
  assert.deepEqual([...new Headers(calls.at(-1)[1])], []);
  assert.equal((await preload).bank.title, '题库');
  assert.equal((await loadExamBankWithMeta('raw')).bank.title, '静态新版');
  await t.test('公开清单 304 仍补下载缺失正文，激活科目不改变公开清单范围', async t => {
    delete globalThis.localStorage;
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      if (String(url) !== origin + '/api/banks-manifest') return new Response(downloads.get(String(url)));
      const headers = new Headers(opts.headers);
      assert.equal(headers.get('Authorization'), bearer);
      headers.delete('Authorization');
      requests.push([...headers]);
      if (headers.has('If-None-Match')) return new Response(null, { status: 304 });
      return new Response(downloads.get(String(url)), { headers: { ETag: '"public-v1"' } });
    });
    assert.equal((await checkForBankUpdates()).unchanged, 1);
    files.delete('banks/raw.json');
    assert.deepEqual((await checkForBankUpdates()).updated, ['raw']);
    assert.equal(files.get('banks/raw.json'), newest);
    globalThis.localStorage = { getItem: () => JSON.stringify({ dip: 'a'.repeat(64) }) };
    assert.equal((await checkForBankUpdates()).unchanged, 1);
    assert.deepEqual(requests, [[], [['if-none-match', '"public-v1"']], [['if-none-match', '"public-v1"']]]);
  });

  await t.test('公开清单验签失败清除 ETag，下一次完整拉取并验签', async (t) => {
    delete globalThis.localStorage;
    const { keyring, signManifest } = await signingFixture();
    Object.assign(MANIFEST_PUBLIC_KEYS, keyring);
    t.after(() => { for (const id of Object.keys(keyring)) delete MANIFEST_PUBLIC_KEYS[id]; });
    const signed = signManifest(manifest(entry('raw', newest)));
    const before = new Map(files);
    const validators = [];
    const paths = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      paths.push(String(url));
      if (String(url) !== origin + '/api/banks-manifest') return new Response(downloads.get(String(url)));
      const validator = new Headers(opts.headers).get('If-None-Match');
      validators.push(validator);
      if (validator) return new Response(null, { status: 304 });
      return new Response(JSON.stringify(signed), { headers: { ETag: '"signed-v1"' } });
    });
    // 上一个测试缓存的是未签名公开清单，304 仍须验签且不能保留这个 ETag。
    assert.equal((await checkForBankUpdates()).manifestRejected, 'signature');
    assert.deepEqual(paths, [origin + '/api/banks-manifest']);
    assert.deepEqual(files, before);
    assert.equal((await checkForBankUpdates()).unchanged, 1);
    assert.equal((await checkForBankUpdates()).unchanged, 1);
    assert.deepEqual(validators, ['"public-v1"', null, '"signed-v1"']);
    assert.ok(files.has(floorPath));
    before.set(floorPath, files.get(floorPath));
    assert.deepEqual(files, before);
  });

  await t.test('已签名但被篡改的随包清单不参与选版，未签名随包清单仍可用', async (t) => {
    const { keyring, signManifest } = await signingFixture();
    Object.assign(MANIFEST_PUBLIC_KEYS, keyring);
    t.after(() => { for (const id of Object.keys(keyring)) delete MANIFEST_PUBLIC_KEYS[id]; });
    const bundleUrl = base + 'banks-manifest.json';
    const packaged = { ...manifest(entry('raw', raw)), generatedAt: '2099-01-01T00:00:00.000Z' };
    const signed = signManifest(packaged);
    downloads.set(bundleUrl, JSON.stringify({ ...signed, generatedAt: '2099-02-01T00:00:00.000Z' }));
    assert.equal((await readLocalBank({ id: 'raw' })).title, '静态新版');
    downloads.set(bundleUrl, JSON.stringify(signed));
    assert.equal((await readLocalBank({ id: 'raw' })).title, '题库');
    downloads.set(bundleUrl, JSON.stringify(packaged));
    assert.equal((await readLocalBank({ id: 'raw' })).title, '题库');

    // 远端回到随包摘要，但随包清单验签失败时，仍应下载已验签的远端版本。
    const remote = signManifest({ ...manifest(entry('raw', raw)), generatedAt: '2026-01-03T00:00:00.000Z' });
    // 签名不覆盖额外字段，远端不能借此写入本地选版标记。
    remote.banks.raw.preferBundled = true;
    remote.banks.raw.confirmedForBundle = packaged.generatedAt;
    downloads.set(bundleUrl, JSON.stringify({ ...signed, generatedAt: '2099-02-01T00:00:00.000Z' }));
    downloads.set(origin + '/api/banks-manifest', JSON.stringify(remote));
    downloads.set(origin + '/banks/raw.json', raw);
    assert.deepEqual((await checkForBankUpdates()).updated, ['raw']);
    assert.equal(files.get('banks/raw.json'), raw);
    const downloaded = JSON.parse(files.get(recordPath)).banks.raw;
    assert.equal(Object.hasOwn(downloaded, 'preferBundled'), false);
    assert.equal(Object.hasOwn(downloaded, 'confirmedForBundle'), false);
  });
});
