/**
 * Anki 原生牌组（.apkg）导出适配器（独立 chunk 懒加载 + 自托管 WASM，绝不进入首屏包）。
 *
 * 关键工程约束：
 * - 通过 `sql.js/dist/sql-wasm.wasm?url` 自托管与当前 `sql.js` 版本严格匹配的 SQLite WASM，
 *   避免 `anki-apkg-export` 内置旧版 wasm 与实际安装的 `sql.js` JS 胶水不兼容，同时零外部 CDN 依赖（国内直连无阻）。
 * - 同时支持 Basic 与 Cloze 两种卡片模型，使用 `noteId = eh-<bankId>-<qid>` 固定 GUID 防重。
 * - 自动抓取并打包题干/解析中的本地图片到 `.apkg` 媒体库，并重写 `<img src="...">` 为纯文件名，实现完全离线复习。
 */

import AnkiExport from 'anki-apkg-export';
import sqlWasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import type { AnkiBuildResult, ExportIR } from '../types';
import { buildAnkiExport } from './anki-tsv';

const ANKI_CARD_CSS = `
.card {
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 16px;
  line-height: 1.65;
  text-align: left;
  color: #1d1d1f;
  background-color: #ffffff;
  padding: 14px 16px;
}
.nightMode .card {
  color: #f5f5f7;
  background-color: #1c1c1e;
}
.eh-q-badge {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: #e8f2fc;
  color: #0062c4;
  margin-bottom: 10px;
}
.nightMode .eh-q-badge {
  background: rgba(77, 163, 255, 0.2);
  color: #4da3ff;
}
.eh-opts {
  margin: 10px 0 4px;
  padding: 0;
  list-style: none;
}
.eh-opts li {
  margin: 6px 0;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.08);
}
.eh-ans-key {
  font-size: 17px;
  margin-bottom: 10px;
  color: #1b7333;
}
.nightMode .eh-ans-key {
  color: #30d158;
}
.eh-ans-points ul {
  margin: 6px 0;
  padding-left: 20px;
}
.eh-analysis {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid rgba(128, 128, 128, 0.22);
}
.eh-meta {
  margin-top: 10px;
  font-size: 12px;
  color: #6e6e73;
}
.eh-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  padding: 10px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.1);
  overflow-x: auto;
  white-space: pre-wrap;
}
.eh-tbl {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 14px;
}
.eh-tbl th, .eh-tbl td {
  border: 1px solid rgba(128, 128, 128, 0.35);
  padding: 5px 8px;
}
.eh-img img {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
  margin: 8px 0;
}
.eh-widget-note {
  margin: 8px 0;
  padding: 8px 10px;
  border-left: 3px solid #0071e3;
  background: rgba(128, 128, 128, 0.08);
  font-size: 13px;
}
.cloze {
  font-weight: 700;
  color: #0071e3;
}
.nightMode .cloze {
  color: #4da3ff;
}
`;

function makeSafeMediaFilename(src: string, index: number): string {
  const cleanPath = src.split('?')[0].split('#')[0];
  const extMatch = cleanPath.match(/\.([a-zA-Z0-9]{2,5})$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : 'png';
  const base = cleanPath
    .split('/')
    .pop()
    ?.replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 32);
  return `eh_${index}_${base || 'img'}.${ext}`;
}

function rewriteImageSrcs(html: string, mediaMap: Map<string, string>): string {
  if (mediaMap.size === 0 || !html.includes('<img')) return html;
  let out = html;
  for (const [origSrc, mediaFilename] of mediaMap.entries()) {
    const escapedOrig = origSrc
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;');
    out = out.replaceAll(`src="${escapedOrig}"`, `src="${mediaFilename}"`);
    out = out.replaceAll(`src="${origSrc}"`, `src="${mediaFilename}"`);
  }
  return out;
}

/**
 * 将 ExportIR 打包为 Anki 原生 `.apkg` Blob。
 * 自动处理 Basic / Cloze 混合卡片与本地图片内嵌，并在结束后释放 SQLite WASM 内存。
 */
export async function buildAnkiApkgBlob(
  ir: ExportIR,
  prebuilt?: AnkiBuildResult
): Promise<Blob> {
  const ankiData = prebuilt ?? buildAnkiExport(ir);
  const deckName = ir.meta.subjectName
    ? `${ir.meta.subjectName}::${ir.meta.title}`
    : ir.meta.title;

  const exporter = await AnkiExport.create(deckName, {
    kind: 'basic',
    css: ANKI_CARD_CSS,
    // 自托管 WASM 路径，避免 sql.js 默认拼接外部路径或失败
    locateFile: () => sqlWasmUrl,
  });

  try {
    // 1. 拉取并打包所有去重后的图片资源
    const uniqueSrcs = new Set<string>();
    for (const row of ankiData.rows) {
      for (const src of row.imageSrcs) uniqueSrcs.add(src);
    }

    const mediaMap = new Map<string, string>();
    if (typeof fetch === 'function') {
      const uniqueList = Array.from(uniqueSrcs);
      await Promise.all(
        uniqueList.map(async (src, idx) => {
          try {
            const res = await fetch(src);
            if (!res.ok) return;
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.byteLength === 0) return;
            const filename = makeSafeMediaFilename(src, idx + 1);
            mediaMap.set(src, filename);
            exporter.addMedia(filename, bytes);
          } catch {
            // 单张外链图片失败不影响整个牌组打包
          }
        })
      );
    }

    // 2. 按牌型写入全部卡片（`noteId` 绑定 GUID 防止二次导入重复）
    const hasValidCloze = ankiData.rows.some(
      (r) => r.noteType === 'Cloze' && /\{\{c[1-9]\d*::/.test(r.front)
    );
    const clozeModelId = hasValidCloze
      ? exporter.addModel({
          name: `${deckName} — Cloze`,
          type: 'cloze',
          fields: ['Text', 'Extra'],
          css: ANKI_CARD_CSS,
          templates: [
            {
              name: 'Cloze',
              questionFormat: '{{cloze:Text}}',
              answerFormat: '{{cloze:Text}}<hr id="answer">{{Extra}}',
            },
          ],
        })
      : null;

    for (const row of ankiData.rows) {
      const front = rewriteImageSrcs(row.front, mediaMap).trim();
      if (!front) continue;
      const back = rewriteImageSrcs(row.back, mediaMap);
      const tagList = row.tags ? row.tags.split(/\s+/).filter(Boolean) : [];

      if (row.noteType === 'Cloze' && clozeModelId !== null && /\{\{c[1-9]\d*::/.test(front)) {
        exporter.addCloze(front, back, {
          noteId: row.guid,
          tags: tagList,
          modelId: clozeModelId,
        });
      } else {
        exporter.addCard(front, back, {
          noteId: row.guid,
          tags: tagList,
        });
      }
    }

    return await exporter.save({ type: 'blob' });
  } finally {
    exporter.close();
  }
}
