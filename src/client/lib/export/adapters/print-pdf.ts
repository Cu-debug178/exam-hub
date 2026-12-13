import { escapeHtml } from '../text-utils';

/**
 * 隐藏 iframe 独立打印样式表（0KB 外部依赖，保留原生中文矢量文本层）：
 * - 显式声明 `@page { size: A4 portrait; margin: 14mm 14mm 16mm 14mm; }`
 * - Safari 暗坑防御：在 `@media print` 下把外层布局容器强制重置为 `display: block`，
 *   避免 flex/grid 祖先导致 `break-inside: avoid` 失效或整页截断
 * - 所有题干、选项、代码、表格、CFG 静态 SVG 均使用纯黑高对比墨色排版
 */
const PRINT_IFRAME_STYLES = `
@page {
  size: A4 portrait;
  margin: 14mm 14mm 16mm 14mm;
}
*, *::before, *::after {
  box-sizing: border-box;
}
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #111111;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Songti SC", sans-serif;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.exp-print-sheet-break {
  page-break-before: always;
  break-before: page;
}
.exp-paper {
  display: block !important;
  width: 100%;
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #111111;
  font-size: 10.5pt;
  line-height: 1.6;
}
.exp-paper.is-compact { font-size: 9.5pt; line-height: 1.52; }
.exp-paper.is-large { font-size: 11.5pt; line-height: 1.68; }

.exp-paper-header {
  display: block;
  text-align: center;
  padding-bottom: 10pt;
  margin-bottom: 12pt;
  border-bottom: 1.5pt solid #111111;
}
.exp-paper-title {
  margin: 0 0 4pt;
  font-size: 16pt;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: #000000;
}
.exp-paper-sub {
  margin: 0;
  font-size: 9.5pt;
  color: #444444;
}
.exp-paper-info-line {
  display: flex;
  justify-content: space-between;
  gap: 10pt;
  margin-top: 10pt;
  padding-top: 8pt;
  border-top: 0.6pt dashed #888888;
  font-size: 9.5pt;
  color: #222222;
}
.exp-paper-score-strip {
  margin-top: 8pt;
  padding: 6pt 10pt;
  border: 0.8pt solid #333333;
  border-radius: 3pt;
  font-size: 9.5pt;
  text-align: left;
  background: #f7f7f7;
}
.exp-section {
  display: block !important;
  margin-top: 12pt;
}
.exp-sec-title {
  margin: 0 0 8pt;
  padding: 3pt 0 4pt;
  font-size: 12pt;
  font-weight: 700;
  color: #000000;
  border-bottom: 0.8pt solid #cccccc;
  page-break-after: avoid;
  break-after: avoid;
}
.exp-sec-meta {
  font-size: 9pt;
  font-weight: 400;
  color: #555555;
  margin-left: 4pt;
}
.exp-q-list {
  display: block !important;
}
.exp-q-card {
  display: block !important;
  margin-bottom: 10pt;
  padding-bottom: 6pt;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-q-head {
  display: block;
  margin-bottom: 3pt;
}
.exp-q-num {
  font-weight: 700;
  margin-right: 4pt;
}
.exp-q-badge {
  display: inline-block;
  font-size: 8.5pt;
  padding: 0.5pt 4pt;
  border: 0.6pt solid #555555;
  border-radius: 2pt;
  margin-right: 4pt;
  color: #222222;
}
.exp-q-score {
  font-size: 9pt;
  color: #444444;
  margin-right: 4pt;
}
.exp-q-stem {
  display: block;
  margin: 2pt 0 5pt;
  word-break: break-word;
}
.exp-prose {
  white-space: pre-wrap;
  margin: 2pt 0;
}
.exp-inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.92em;
  background: #f2f2f2;
  padding: 0.5pt 3pt;
  border-radius: 2pt;
}
.exp-code-wrap {
  margin: 5pt 0;
  padding: 6pt 8pt;
  border: 0.6pt solid #cccccc;
  border-radius: 3pt;
  background: #fafafa;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-code-lang {
  display: block;
  font-size: 8pt;
  color: #666666;
  margin-bottom: 2pt;
}
.exp-code-block {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 8.8pt;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}
.exp-table-wrap {
  margin: 6pt 0;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 9pt;
}
.exp-table th, .exp-table td {
  border: 0.6pt solid #666666;
  padding: 3.5pt 5pt;
  vertical-align: top;
}
.exp-table th {
  background: #f0f0f0;
  font-weight: 700;
}
.exp-figure {
  margin: 6pt 0;
  text-align: center;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-figure img {
  max-width: 100%;
  max-height: 85mm;
  height: auto;
  display: inline-block;
}
.exp-figcaption {
  font-size: 8.5pt;
  color: #555555;
  margin-top: 2pt;
}
.exp-opts {
  display: block !important;
  margin: 4pt 0 4pt 14pt;
  padding: 0;
  list-style: none;
}
.exp-opts.is-two-col {
  display: block !important;
}
.exp-opt-row {
  margin-bottom: 2.5pt;
}
.exp-opt-key {
  font-weight: 700;
  margin-right: 4pt;
}
.exp-blank-space {
  margin: 5pt 0 2pt 14pt;
  font-size: 9.5pt;
  color: #333333;
}
.exp-essay-space {
  margin: 6pt 0 4pt 14pt;
  min-height: 36mm;
  border-bottom: 0.5pt dotted #bbbbbb;
}
.exp-essay-space.is-application {
  min-height: 52mm;
}
.exp-ans-inline {
  margin-top: 6pt;
  padding: 6pt 8pt;
  border-left: 2pt solid #222222;
  background: #f8f8f8;
  font-size: 9.5pt;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-ans-key-line {
  font-weight: 700;
  margin-bottom: 3pt;
}
.exp-ans-orig {
  font-weight: 400;
  font-size: 8.5pt;
  color: #555555;
  margin-left: 4pt;
}
.exp-user-rec {
  margin-bottom: 4pt;
  padding: 3pt 6pt;
  border: 0.6pt solid #888888;
  border-radius: 2pt;
  font-size: 9pt;
  background: #ffffff;
}
.exp-user-rec.is-wrong {
  border-color: #b91c1c;
  color: #991b1b;
}
.exp-user-rec.is-ok {
  border-color: #166534;
  color: #166534;
}
.exp-points-ul {
  margin: 3pt 0 3pt 14pt;
  padding: 0;
}
.exp-points-ul li {
  margin-bottom: 2pt;
}
.exp-meta-line {
  margin-top: 4pt;
  font-size: 8.5pt;
  color: #555555;
}
.exp-answer-sheet-break {
  page-break-before: always;
  break-before: page;
  margin-top: 0;
}
.exp-answer-end-item {
  display: block;
  margin-bottom: 7pt;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-static-widget {
  margin: 6pt 0;
  padding: 6pt 8pt;
  border: 0.6pt solid #aaaaaa;
  border-radius: 3pt;
  background: #ffffff;
  page-break-inside: avoid;
  break-inside: avoid;
}
.exp-static-widget-title {
  font-size: 9pt;
  font-weight: 700;
  margin-bottom: 4pt;
}
.exp-static-widget svg {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 0 auto;
}
.exp-paper-footer {
  margin-top: 14pt;
  padding-top: 6pt;
  border-top: 0.6pt solid #cccccc;
  font-size: 8.5pt;
  color: #666666;
  display: flex;
  justify-content: space-between;
}
@media print {
  .exp-paper,
  .exp-section,
  .exp-q-list,
  .exp-q-card,
  .exp-opts,
  .exp-answer-end-item {
    display: block !important;
  }
}
`;

async function waitForImagesAndFonts(doc: Document): Promise<void> {
  try {
    const fontSet = (doc as Document & { fonts?: FontFaceSet }).fonts;
    if (fontSet?.ready) {
      await Promise.race([fontSet.ready, new Promise((r) => setTimeout(r, 2500))]);
    }
  } catch {
    // 忽略字体就绪检测异常
  }

  const imgs = Array.from(doc.querySelectorAll('img'));
  if (imgs.length === 0) return;

  await Promise.all(
    imgs.map(
      (img) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 4000);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const decodeSafe = () => {
            if (typeof img.decode === 'function') {
              img.decode().then(done, done);
            } else {
              done();
            }
          };
          if (img.complete) {
            decodeSafe();
          } else {
            img.addEventListener('load', decodeSafe, { once: true });
            img.addEventListener('error', done, { once: true });
          }
        })
    )
  );
}

/**
 * 通过隐藏 `<iframe>` 调用浏览器原生 `@media print` 导出矢量 PDF / 打印：
 * - 严禁对 iframe 使用 `display: none`（Safari/Chrome 会跳过排版与媒体加载）
 * - 打印前等待 `fonts.ready` 与全部 `img.decode()`
 * - 与预览页共享同一份 `ExportPaperView` DOM，确保所见即所得
 */
export async function printPaperElements(
  paperEls: HTMLElement[],
  documentTitle: string
): Promise<void> {
  if (typeof document === 'undefined' || paperEls.length === 0) return;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.title = documentTitle;
  // 隐藏 iframe 必须保留实体盒模型（width:210mm; visibility:hidden），不可 display:none
  iframe.style.cssText =
    'width:210mm;height:1px;position:fixed;left:-9999px;top:0;visibility:hidden;border:0;pointer-events:none;';

  document.body.appendChild(iframe);

  const cleanup = () => {
    try {
      iframe.remove();
    } catch {
      // ignore
    }
  };

  try {
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc || !win) {
      cleanup();
      throw new Error('无法初始化打印上下文');
    }

    const baseHref = typeof window !== 'undefined' ? window.location.href : '/';
    const bodyHtml = paperEls
      .map((el, idx) =>
        idx === 0
          ? el.outerHTML
          : `<div class="exp-print-sheet-break">${el.outerHTML}</div>`
      )
      .join('\n');

    doc.open();
    doc.write(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <base href="${escapeHtml(baseHref)}" />
  <title>${escapeHtml(documentTitle)}</title>
  <style>${PRINT_IFRAME_STYLES}</style>
</head>
<body>
${bodyHtml}
</body>
</html>`);
    doc.close();

    await waitForImagesAndFonts(doc);

    // 给予一帧让浏览器完成矢量 SVG 与表格布局计算
    await new Promise((r) => setTimeout(r, 80));

    let cleaned = false;
    const safeCleanup = () => {
      if (cleaned) return;
      cleaned = true;
      cleanup();
    };
    win.addEventListener('afterprint', safeCleanup, { once: true });
    // 兜底：部分浏览器取消打印不触发 afterprint，90 秒后释放 iframe
    setTimeout(safeCleanup, 90_000);

    win.focus();
    win.print();
  } catch (err) {
    cleanup();
    throw err;
  }
}
