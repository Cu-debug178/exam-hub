import { canonicalManifestPayload, isBankManifest, verifyManifestSignature } from '../../shared/manifest-signature';
import type { BankManifest, BankManifestEntry, CatalogBankEntry, ExamBank } from '../../shared/types';
import { pickBankSource, planBankUpdates, verifyBankPayload } from './app-banks';
import { invalidateUpdatedBank } from './banks';
import { MANIFEST_PUBLIC_KEYS } from './manifest-keys';
import { apiFetch, bundledJson, fetchPublicAsset, isAppShell } from './platform-adapter';

const LOCAL_MANIFEST = 'banks/local-manifest.json';
const SIGNED_MANIFEST_FLOOR = 'banks/signed-manifest.floor.json';
const bankPath = (id: string) => 'banks/' + id + '.json';
const validId = (id: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(id) && id.toLowerCase() !== 'local-manifest';

type LocalEntry = BankManifestEntry & { downloadedAt: string; preferBundled?: boolean; confirmedForBundle?: string };
type LocalBanks = Record<string, LocalEntry>;

interface BankFiles {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

interface UpdateResult {
  checked: number;
  updated: string[];
  unchanged: number;
  failed: { id: string; error: string }[];
  offline?: boolean;
  manifestRejected?: 'signature' | 'rollback' | 'storage';
}

const emptyResult = (): UpdateResult => ({ checked: 0, updated: [], unchanged: 0, failed: [] });

async function appFiles(): Promise<BankFiles> {
  if (import.meta.env?.WEB_ONLY) throw new Error('仅 App 可访问本地题库');
  const fs = await import('@tauri-apps/plugin-fs');
  const baseDir = fs.BaseDirectory.AppData;
  let ready = false;
  return {
    exists: (path) => fs.exists(path, { baseDir }),
    read: (path) => fs.readTextFile(path, { baseDir }).catch(() => null),
    async write(path, text) {
      if (!ready) {
        await fs.mkdir('banks', { baseDir, recursive: true });
        ready = true;
      }
      await fs.writeTextFile(path, text, { baseDir });
    },
    rename: (from, to) => fs.rename(from, to, { oldPathBaseDir: baseDir, newPathBaseDir: baseDir }),
    remove: (path) => fs.remove(path, { baseDir }),
  };
}

async function localBanks(files: BankFiles): Promise<LocalBanks> {
  const banks: LocalBanks = Object.create(null);
  const text = await files.read(LOCAL_MANIFEST);
  if (!text) return banks;
  try {
    const data = JSON.parse(text);
    if (data?.schema === 1 && data.banks && typeof data.banks === 'object' && !Array.isArray(data.banks)) {
      // 单条记录损坏时只丢弃该库，不能让孤立的正文绕过摘要校验。
      Object.assign(banks, Object.fromEntries(Object.entries<LocalEntry>(data.banks).filter(([id, record]) =>
        validId(id) && record?.id === id && typeof record.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(record.sha256) &&
        Number.isSafeInteger(record.bytes) && record.bytes > 0 && Number.isSafeInteger(record.questionCount) &&
        record.questionCount >= 0 && typeof record.downloadedAt === 'string' && Number.isFinite(Date.parse(record.downloadedAt))
      )));
    }
  } catch { /* 清单损坏按无下载记录处理，靠随包版与重新下载自愈，不永久离线。 */ }
  return banks;
}

function localSources(bundled: BankManifest | null, id: string, record?: LocalEntry) {
  return {
    bundled: bundled?.banks?.[id]?.sha256,
    downloaded: record?.sha256,
    // 仅在随包清单时间有效且晚于下载时才切换。在线检查仍优先匹配远端摘要。
    bundledIsNewerThanDownloaded: !!bundled && !!record && Date.parse(bundled.generatedAt) > Date.parse(record.downloadedAt),
  };
}

async function sha256Hex(text: string): Promise<string> {
  return bytesSha256(new TextEncoder().encode(text));
}

async function bytesSha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function matchingBankText(files: BankFiles, path: string, record: LocalEntry): Promise<string | null> {
  const text = await files.read(path).catch(() => null);
  if (!text || !await verifyBankPayload(record, text, sha256Hex).catch(() => false)) return null;
  return text;
}

async function readCommittedBank(files: BankFiles, record: LocalEntry): Promise<string | null> {
  const path = bankPath(record.id);
  // 清单是提交点。读者不移动任何文件，以免干扰正在替换正文的更新器。
  return await matchingBankText(files, path, record) ?? await matchingBankText(files, path + '.bak', record);
}

async function prepareBackup(files: BankFiles, path: string, record: LocalEntry | undefined): Promise<void> {
  const backup = path + '.bak';
  if (!await files.exists(backup)) return;
  // 若先前进程在清单提交前退出，唯一的已提交正文可能仍在 .bak。
  // 必须先恢复它，再开始新事务，否则接下来的改名会用未提交正文覆盖它。
  if (record && !await matchingBankText(files, path, record) && await matchingBankText(files, backup, record)) {
    await files.rename(backup, path);
  } else {
    await files.remove(backup);
  }
}

// 离线目录只接收公开清单。个性化目录与密钥题库仅由在线读库路径获取。
let publicManifest: { etag: string; text: string } | undefined;

async function fetchText(
  read: (init: RequestInit) => Promise<Response>,
  { isPublicManifest = false, timeoutMs = 30_000 } = {},
) {
  const cached = isPublicManifest ? publicManifest : undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // 静态资源有一年 immutable 缓存，不能用旧响应校验新清单。
    const res = await read({
      headers: cached ? { 'If-None-Match': cached.etag } : undefined,
      signal: controller.signal, cache: 'no-store',
    });
    // 304 只说明远端没变，仍需走本地摘要校验和缺失文件补下载。
    if (res.status === 304 && cached) return cached.text;
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (isPublicManifest) {
      const etag = res.headers.get('ETag');
      publicManifest = etag && !res.headers.get('Cache-Control')?.includes('no-store') ? { etag, text } : undefined;
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyRemoteManifest(manifest: BankManifest, keyring = MANIFEST_PUBLIC_KEYS): Promise<boolean> {
  return Object.keys(keyring).length === 0 || await verifyManifestSignature(manifest, keyring) === 'valid';
}

async function readBundledManifest(signal?: AbortSignal): Promise<BankManifest | null> {
  const manifest = await bundledJson<BankManifest>('banks-manifest.json', signal).catch(() => null);
  // 随包资源已由安装包保护。若另有签名，就不使用验签失败的清单来决定版本。
  if (manifest?.signature !== undefined && !await verifyRemoteManifest(manifest)) return null;
  return manifest;
}

/** 只有目录授权的公开库可以读取本地文件。目录之外的随包文件不提供按 ID 打开的入口。 */
export async function readLocalBank(entry: CatalogBankEntry, signal?: AbortSignal): Promise<ExamBank | null> {
  if (!isAppShell() || entry.requiresActivation || !validId(entry.id)) return null;
  // API 的 contentVersion 来自覆盖时间和隐藏专题配置，不能以同 ID 的随包版代替。
  // 离线目录走 static，仍能使用已校验的公开更新。
  if (entry.loadMode === 'api') return null;
  const expected = entry.contentVersion?.toLowerCase();
  const matchesVersion = (sha?: string) => !expected || !/^[a-f0-9]{8,64}$/.test(expected) ||
    !!sha?.toLowerCase().startsWith(expected);
  const valid = (bank: ExamBank | null) => bank?.id === entry.id && Array.isArray(bank.questions);
  const bundled = await readBundledManifest(signal);
  try {
    const files = await appFiles();
    const record = (await localBanks(files))[entry.id];
    if (record && !record.preferBundled && matchesVersion(record.sha256)) {
      // 升级后远端可能仍指定旧下载版（如后台覆盖库）。确认只对这一次随包构建有效。
      const confirmed = record.confirmedForBundle && record.confirmedForBundle === bundled?.generatedAt;
      const source = pickBankSource(localSources(bundled, entry.id, record),
        confirmed || !matchesVersion(bundled?.banks?.[entry.id]?.sha256) ? record : null);
      if (source === 'downloaded') {
        const text = await readCommittedBank(files, record);
        if (text) {
          const bank = JSON.parse(text);
          if (valid(bank)) return bank;
        }
      }
    }
  } catch {
    // 首次启动目录可能还不存在，磁盘损坏也不影响随包资源。
  }
  if (!matchesVersion(bundled?.banks?.[entry.id]?.sha256)) return null;
  try {
    const bank = await bundledJson<ExamBank>(bankPath(entry.id), signal);
    if (valid(bank)) return bank;
  } catch {
    // 缺失或损坏时由原有读库流程继续处理。
  }
  return null;
}

async function replaceFile(files: BankFiles, path: string, text: string) {
  await files.write(path + '.tmp', text);
  await files.rename(path + '.tmp', path);
}

async function acceptSignedManifest(files: BankFiles, manifest: BankManifest): Promise<'rollback' | 'storage' | undefined> {
  const path = SIGNED_MANIFEST_FLOOR;
  try {
    const issuedAt = Date.parse(manifest.generatedAt);
    const sha256 = await bytesSha256(canonicalManifestPayload(manifest));
    if (await files.exists(path)) {
      const prior = JSON.parse(await files.read(path) ?? 'null');
      if (prior?.schema !== 1 || !Number.isSafeInteger(prior.issuedAt) ||
          typeof prior.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(prior.sha256)) return 'storage';
      if (issuedAt < prior.issuedAt) return 'rollback';
      if (issuedAt === prior.issuedAt) return sha256 === prior.sha256 ? undefined : 'rollback';
    }
    // 先保存验签后的时间下限。即使随后下载中断，也只能以同一清单或更新的清单重试。
    await replaceFile(files, path, JSON.stringify({ schema: 1, issuedAt, sha256 }));
  } catch {
    await files.remove(path + '.tmp').catch(() => {});
    return 'storage';
  }
}

async function saveRecord(files: BankFiles, local: LocalBanks, record: LocalEntry) {
  const banks = { ...local, [record.id]: record };
  await replaceFile(files, LOCAL_MANIFEST, JSON.stringify({ schema: 1, banks }));
  local[record.id] = record;
}

/** 每库单独提交，下载、文件系统和失效通知可由离线测试注入。 */
export async function runBankUpdates(deps: {
  remote(): Promise<BankManifest>;
  bundled(): Promise<BankManifest | null>;
  files(): Promise<BankFiles>;
  download(entry: BankManifestEntry): Promise<string>;
  invalidate(id: string): Promise<void>;
  verifyManifest?(manifest: BankManifest): Promise<boolean>;
  keyring?: Readonly<Record<string, string>>;
}): Promise<UpdateResult> {
  const result = emptyResult();
  let remote: BankManifest, bundled: BankManifest | null, local: LocalBanks, files: BankFiles;
  try {
    remote = await deps.remote();
    if (!isBankManifest(remote)) throw new Error('题库清单无效');
    const keyring = deps.keyring ?? MANIFEST_PUBLIC_KEYS;
    if (!await (deps.verifyManifest ?? ((manifest) => verifyRemoteManifest(manifest, keyring)))(remote)) {
      return { ...result, manifestRejected: 'signature' };
    }
    files = await deps.files();
    if (Object.keys(keyring).length) {
      const manifestRejected = await acceptSignedManifest(files, remote);
      if (manifestRejected) return { ...result, manifestRejected };
    }
    bundled = await deps.bundled().catch(() => null);
    local = await localBanks(files);
  } catch {
    return { ...result, offline: true };
  }

  const hashes: Record<string, string> = Object.create(null);
  const useBundled = new Set<string>();
  for (const [id, entry] of Object.entries(remote.banks)) {
    result.checked++;
    const packaged = bundled?.banks?.[id];
    const record = local[id];
    let selected = pickBankSource(localSources(bundled, id, record), entry);
    if (selected === 'downloaded') {
      // 已确定要下载新版本时，无需把旧正文读入内存。
      if (record.sha256.toLowerCase() !== entry.sha256.toLowerCase()) continue;
      // 清单存在但文件被清理或损坏时，下次检查应重新下载。
      if (await readCommittedBank(files, record)) hashes[id] = record.sha256;
      else selected = pickBankSource({ bundled: packaged?.sha256 }, entry);
    }
    if (selected === 'bundled' && packaged) {
      hashes[id] = packaged.sha256;
      useBundled.add(id);
    }
  }

  const plan = planBankUpdates(hashes, remote);
  for (const id of plan.unchanged) {
    const record = local[id];
    // 远端恢复为随包版时保留下载文件，但不能再让旧下载版遮住随包版。
    const preferBundled = useBundled.has(id);
    const sources = localSources(bundled, id, record);
    const confirmedForBundle = !preferBundled && sources.bundled && sources.bundledIsNewerThanDownloaded
      && sources.bundled !== sources.downloaded ? bundled?.generatedAt : undefined;
    if (record && (!!record.preferBundled !== preferBundled || record.confirmedForBundle !== confirmedForBundle)) {
      try {
        await saveRecord(files, local, { ...record, preferBundled, confirmedForBundle });
        await deps.invalidate(id);
      } catch (err) {
        await files.remove(LOCAL_MANIFEST + '.tmp').catch(() => {});
        result.failed.push({ id, error: String(err) });
        continue;
      }
    }
    result.unchanged++;
  }

  for (const entry of plan.download) {
    const { id } = entry;
    const path = bankPath(id);
    try {
      const text = await deps.download(entry);
      if (!await verifyBankPayload(entry, text, sha256Hex) || JSON.parse(text).id !== id) {
        throw new Error('题库校验失败');
      }
      // 临时文件写完后再挪走旧版。磁盘满时回滚只需改名，不再额外写一份旧正文。
      const backup = path + '.bak';
      await prepareBackup(files, path, local[id]);
      await files.write(path + '.tmp', text);
      const previous = await files.exists(path);
      if (previous) await files.rename(path, backup);
      try {
        await files.rename(path + '.tmp', path);
        const { file, source = 'static', sha256, bytes, questionCount, version } = entry;
        // 只保存签名覆盖的远端字段，避免额外字段覆盖本地选版标记。
        await saveRecord(files, local, {
          id, file, source, sha256, bytes, questionCount, version, downloadedAt: new Date().toISOString(),
        });
      } catch (err) {
        if (previous) await files.rename(backup, path);
        else await files.remove(path).catch(() => {});
        throw err;
      }
      if (previous) await files.remove(backup).catch(() => {});
      await deps.invalidate(id);
      result.updated.push(id);
    } catch (err) {
      await files.remove(path + '.tmp').catch(() => {});
      await files.remove(LOCAL_MANIFEST + '.tmp').catch(() => {});
      result.failed.push({ id, error: String(err) });
    }
  }
  return result;
}

let checking: Promise<UpdateResult> | null = null;

export function checkForBankUpdates(opts: { manual?: boolean } = {}): Promise<UpdateResult> {
  if (!isAppShell()) return Promise.resolve(emptyResult());
  if (checking) return checking;
  checking = runBankUpdates({
    remote: async () => JSON.parse(await fetchText(init => apiFetch('/api/banks-manifest', init), {
      isPublicManifest: true, timeoutMs: opts.manual ? 10_000 : 3000,
    })),
    bundled: readBundledManifest,
    files: appFiles,
    download: (entry) => entry.source === 'override'
      ? fetchText(init => apiFetch('/api/banks/' + entry.id, init))
      : fetchText(init => fetchPublicAsset(entry.file, init)),
    invalidate: invalidateUpdatedBank,
  }).then((result) => {
    // 避免后续 304 继续复用本轮拒绝的公开清单。
    if (result.manifestRejected) publicManifest = undefined;
    return result;
  }).catch(() => ({ ...emptyResult(), offline: true })).finally(() => { checking = null; });
  return checking;
}
