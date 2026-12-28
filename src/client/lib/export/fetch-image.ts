import { fetchBundledAsset, fetchPublicAsset, isAppShell, isRelativeSitePath } from '../platform-adapter';

async function imageBlob(response: Response): Promise<Blob | null> {
  // 壳内缺文件时可能返回状态码为 200 的入口 HTML，不能把它打包为图片。
  if (!response.ok || response.headers.get('Content-Type')?.startsWith('text/html')) return null;
  const blob = await response.blob();
  return blob.size ? blob : null;
}

export async function fetchExportImage(src: string): Promise<Blob | null> {
  // 仅站内相对路径有随包副本。外链、data: 和 blob: 保留原地址，不附带设备令牌。
  if (isAppShell() && isRelativeSitePath(src)) {
    try {
      const local = await imageBlob(await fetchBundledAsset(src));
      if (local) return local;
    } catch { /* 新增配图可能还没随当前版本分发，继续请求线上资源。 */ }
  }
  return imageBlob(await fetchPublicAsset(src));
}
