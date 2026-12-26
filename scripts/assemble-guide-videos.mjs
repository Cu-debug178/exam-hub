import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

// 保留可由 GitHub 文本通道提交的源文件。摘要针对按序拼接、整体解码后的原始 MP4。
const videos = [
  { name: 'guide-intro', parts: 37, bytes: 2624230, sha256: '10e3201afd25d509fd4c7bea485364bd307fd6ff4b0dbb9b6cbc7dff76e54762' },
  { name: 'guide-pk', parts: 24, bytes: 1690402, sha256: 'b6670a5cdb96120ec9f7151cff8adec22500d57e0b7cd87d863662250ee678be' },
  { name: 'guide-feedback', parts: 24, bytes: 1707583, sha256: 'a84d13ecf5c157df0c7bb069208a4036b9505b31772f648b89e6a5712d22a7be' },
];

export function assembleGuideVideos(root = new URL('../', import.meta.url)) {
  const source = new URL('public/videos/parts/', root);
  const remaining = new Set(readdirSync(source));
  const files = videos.map(({ name, parts, bytes, sha256 }) => {
    const text = Array.from({ length: parts }, (_, i) => {
      const part = name + '.' + String(i).padStart(2, '0') + '.txt';
      if (!remaining.delete(part)) throw new Error('指南视频缺少分片 ' + part);
      return readFileSync(new URL(part, source), 'utf8');
    }).join('').replace(/\s+/g, '');
    // Buffer.from 会忽略非法字符，回编码比较才能拒绝非规范 Base64。
    const data = Buffer.from(text, 'base64');
    if (data.toString('base64') !== text || data.length !== bytes ||
        createHash('sha256').update(data).digest('hex') !== sha256) {
      throw new Error(name + ' 视频分片内容、顺序或长度不符');
    }
    return { name, data };
  });
  if (remaining.size) throw new Error('指南视频存在多余分片 ' + [...remaining].join(', '));

  // 校验全部通过后写到 public 之外，让 Vite 只发布带内容哈希的 MP4。
  const target = new URL('assets-src/videos/generated/', root);
  mkdirSync(target, { recursive: true });
  for (const { name, data } of files) writeFileSync(new URL(name + '.mp4', target), data);
  console.log('[guide-videos] OK · ' + files.length + ' MP4 · ' + files.reduce((n, f) => n + f.data.length, 0) + ' B');
}
