import type { BankManifest, BankManifestEntry } from '../../shared/types';
export type { BankManifest, BankManifestEntry } from '../../shared/types';

function sameHash(actual: string | undefined, expected: string): boolean {
  return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase();
}

export function planBankUpdates(
  local: Record<string, string>,
  remote: BankManifest,
  opts: { allowRemove?: boolean } = {}
): { download: BankManifestEntry[]; unchanged: string[]; remove: string[] } {
  const download: BankManifestEntry[] = [];
  const unchanged: string[] = [];

  // 目录和题库可独立更新，短版本号也可能相同，因此只比较各文件的完整摘要。
  for (const [id, entry] of Object.entries(remote.banks)) {
    if (sameHash(local[id], entry.sha256)) unchanged.push(id);
    else download.push(entry);
  }

  // 远端隐藏或误删题库时仍要保留离线副本，清理必须由调用方显式开启。
  const remove = opts.allowRemove
    ? Object.keys(local).filter((id) => !Object.hasOwn(remote.banks, id))
    : [];
  return { download, unchanged, remove };
}

export async function verifyBankPayload(
  entry: BankManifestEntry,
  text: string,
  sha256Hex: (s: string) => Promise<string>
): Promise<boolean> {
  // 中文题干的 UTF-8 字节数和 JS 字符串长度不同，先排除截断再调用宿主的哈希实现。
  if (new TextEncoder().encode(text).byteLength !== entry.bytes) return false;
  if (!sameHash(await sha256Hex(text), entry.sha256)) return false;
  try {
    const questions = JSON.parse(text)?.questions;
    return Array.isArray(questions) && questions.length === entry.questionCount;
  } catch {
    return false;
  }
}

/**
 * bundled 是发版时的随包摘要，downloaded 只传经清单校验并已落盘的副本摘要。
 * 离线或两者都不匹配远端时，哈希无法判断新旧，默认保留用户已下载的更新。
 * App 升级后，调用方仅在随包清单的 generatedAt 晚于该库下载记录时间时
 * 将 bundledIsNewerThanDownloaded 设为 true。更新计划由 planBankUpdates 单独处理。
 */
export function pickBankSource(
  local: {
    bundled?: string;
    downloaded?: string;
    bundledIsNewerThanDownloaded?: boolean;
  } | null | undefined,
  remoteEntry: BankManifestEntry | null | undefined
): 'bundled' | 'downloaded' | 'remote' {
  if (!local?.downloaded) return local?.bundled ? 'bundled' : 'remote';
  if (!local.bundled) return 'downloaded';

  if (remoteEntry) {
    if (sameHash(local.downloaded, remoteEntry.sha256)) return 'downloaded';
    if (sameHash(local.bundled, remoteEntry.sha256)) return 'bundled';
  }
  return local.bundledIsNewerThanDownloaded ? 'bundled' : 'downloaded';
}
