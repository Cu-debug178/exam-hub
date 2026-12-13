import { parseInlineSegments, parseRichBlocks } from '../../text-blocks';
import { isSubjectiveType } from '../../../stores/quiz.svelte';
import {
  convertLatexForAnki,
  describeWidgetAsText,
  escapeHtml,
  stripInlineMarkdown,
} from '../text-utils';
import type { AnkiBuildResult, AnkiRow, ExportIR, ExportQuestionItem } from '../types';

/** 清理 Anki TSV/SQLite 禁用字符（NUL / 0x1F / 制表符 / 换行） */
function sanitizeAnkiFieldHtml(html: string): string {
  return html
    .replace(/[\u0000\u001f]/g, '')
    .replace(/\t/g, '    ')
    .replace(/\r?\n/g, '<br>');
}

/** 将行内 Markdown（反引号与加粗）与 LaTeX 转为安全 Anki HTML（公式统一为 `\(...\)` / `\[...\]`） */
function renderInlineAnkiHtml(raw: string): string {
  const ankiMath = convertLatexForAnki(raw);
  const segs = parseInlineSegments(ankiMath);
  return segs
    .map((s) => {
      if (s.kind === 'inlineCode') return `<code>${escapeHtml(s.code)}</code>`;
      if (s.kind === 'bold') return `<strong>${escapeHtml(s.text)}</strong>`;
      return escapeHtml(s.text).replace(/\r?\n/g, '<br>');
    })
    .join('');
}

/** 将富文本块转为 Anki HTML，并收集图片路径供 .apkg 打包本地媒体 */
function renderRichAnkiHtml(
  raw: string,
  widgets: Record<string, unknown> | undefined,
  imageSink: Set<string>
): string {
  if (!raw?.trim()) return '';
  const blocks = parseRichBlocks(raw, widgets);
  const parts: string[] = [];

  for (const b of blocks) {
    if (b.kind === 'code') {
      parts.push(`<pre class="eh-code"><code>${escapeHtml(b.code)}</code></pre>`);
    } else if (b.kind === 'image') {
      imageSink.add(b.src);
      const alt = escapeHtml(b.alt || '配图');
      parts.push(`<div class="eh-img"><img src="${escapeHtml(b.src)}" alt="${alt}"></div>`);
    } else if (b.kind === 'table') {
      const ths = b.header.map((c) => `<th>${renderInlineAnkiHtml(c)}</th>`).join('');
      const trs = b.rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInlineAnkiHtml(c)}</td>`).join('')}</tr>`)
        .join('');
      parts.push(`<table class="eh-tbl"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
    } else if (b.kind === 'widget') {
      const desc = describeWidgetAsText(b.spec, b.error);
      parts.push(`<div class="eh-widget-note">${escapeHtml(desc).replace(/\n/g, '<br>')}</div>`);
    } else {
      parts.push(`<div>${renderInlineAnkiHtml(b.text)}</div>`);
    }
  }
  return parts.join('');
}

/** 转义 Cloze 答案内部的 `{{` / `}}` / `::`，避免破坏 Anki Cloze 解析 */
function escapeClozeContent(raw: string): string {
  return renderInlineAnkiHtml(raw)
    .replace(/\{\{/g, '{ {')
    .replace(/\}\}/g, '} }')
    .replace(/::/g, '：');
}

/**
 * 将填空题转为 Anki Cloze 挖空卡：
 * 仅在纯文本块内依次将下划线或空括号替换为 `{{c1::答案1}}`、`{{c2::答案2}}`，
 * 避免破坏代码块、表格或图片 URL，且严格单次 HTML 转义不重复转义；
 * 若题干缺少显式空位占位符（如连线字母匹配题），则在题干后追加规范挖空行，保证每空均可复习。
 */
function buildBlankClozeFront(
  item: ExportQuestionItem,
  imageSink: Set<string>
): { frontHtml: string; frontPreview: string } {
  const blanks = item.expectedBlanks.map((b) => b.trim()).filter(Boolean);
  let replacedCount = 0;

  const PLACEHOLDER_RE = /_{2,}|（\s*）|\(\s*\)|【\s*】/g;
  const blocks = parseRichBlocks(item.stem, item.widgets);
  const htmlParts: string[] = [];
  const previewParts: string[] = [];

  for (const b of blocks) {
    if (b.kind === 'code') {
      htmlParts.push(`<pre class="eh-code"><code>${escapeHtml(b.code)}</code></pre>`);
      previewParts.push('[代码]');
    } else if (b.kind === 'image') {
      imageSink.add(b.src);
      const alt = escapeHtml(b.alt || '配图');
      htmlParts.push(`<div class="eh-img"><img src="${escapeHtml(b.src)}" alt="${alt}"></div>`);
      previewParts.push(`[图:${b.alt || '配图'}]`);
    } else if (b.kind === 'table') {
      const ths = b.header.map((c) => `<th>${renderInlineAnkiHtml(c)}</th>`).join('');
      const trs = b.rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInlineAnkiHtml(c)}</td>`).join('')}</tr>`)
        .join('');
      htmlParts.push(`<table class="eh-tbl"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      previewParts.push('[表格]');
    } else if (b.kind === 'widget') {
      const desc = describeWidgetAsText(b.spec, b.error);
      htmlParts.push(`<div class="eh-widget-note">${escapeHtml(desc).replace(/\n/g, '<br>')}</div>`);
      previewParts.push('[图解]');
    } else {
      // 仅对纯文本块植入不含特殊字符的索引占位符，规避二次转义
      const tokenized = b.text.replace(PLACEHOLDER_RE, (m) => {
        if (replacedCount >= blanks.length) return m;
        replacedCount += 1;
        return `EHCLOZESLOT${replacedCount}END`;
      });
      const rendered = renderInlineAnkiHtml(tokenized).replace(
        /EHCLOZESLOT(\d+)END/g,
        (_m, numStr) => {
          const idx = Number(numStr);
          const ans = blanks[idx - 1] ?? '';
          return `{{c${idx}::${escapeClozeContent(ans)}}}`;
        }
      );
      htmlParts.push(`<div>${rendered}</div>`);

      const previewLine = stripInlineMarkdown(tokenized).replace(
        /EHCLOZESLOT(\d+)END/g,
        (_m, numStr) => {
          const idx = Number(numStr);
          return `{{c${idx}::${blanks[idx - 1] ?? ''}}}`;
        }
      );
      previewParts.push(previewLine);
    }
  }

  let html = htmlParts.join('');

  // 追加未被占位符吸收的剩余空位
  if (replacedCount < blanks.length) {
    const extras: string[] = [];
    for (let i = replacedCount; i < blanks.length; i++) {
      const idx = i + 1;
      extras.push(`第 ${idx} 空：{{c${idx}::${escapeClozeContent(blanks[i])}}}`);
    }
    html += `<div class="eh-cloze-extra">${extras.join('<br>')}</div>`;
  }

  const previewBlanks = blanks.map((b, i) => `{{c${i + 1}::${b}}}`).join(' / ');
  const joinedPreview = previewParts.join(' ').replace(/\s+/g, ' ').trim();
  const frontPreview =
    replacedCount > 0
      ? joinedPreview
      : `${joinedPreview || stripInlineMarkdown(item.stem).replace(/\s+/g, ' ').trim()} [${previewBlanks}]`;

  return { frontHtml: html, frontPreview };
}

function buildAnkiTags(item: ExportQuestionItem, ir: ExportIR): string {
  const cleanTag = (v: string) =>
    v
      .trim()
      .replace(/\s+/g, '_')
      .replace(/[\\/:*?"<>|#]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

  const tags = new Set<string>();
  const subjectTag = cleanTag(ir.meta.subjectName || ir.meta.bankId);
  if (subjectTag) tags.add(`ExamHub::${subjectTag}`);
  tags.add(`题型::${cleanTag(item.typeLabel)}`);
  if (item.examTag) tags.add(`考点::${cleanTag(item.examTag)}`);
  if (item.topic) tags.add(`章节::${cleanTag(item.topic)}`);
  for (const t of item.tags) {
    const ct = cleanTag(t);
    if (ct) tags.add(ct);
  }
  if (item.userRecord?.isMistake) tags.add('错题本');
  return Array.from(tags).join(' ');
}

function buildBackHtml(
  item: ExportQuestionItem,
  ir: ExportIR,
  isCloze: boolean,
  imageSink: Set<string>
): { backHtml: string; backPreview: string } {
  const blocks: string[] = [];
  const previewParts: string[] = [];
  const isSubj = isSubjectiveType(item.type);

  if (!isCloze) {
    if (!isSubj) {
      const remap = item.isAnswerRemapped ? ` <span class="eh-muted">（原选项 ${escapeHtml(item.originalAnswerText)}）</span>` : '';
      blocks.push(`<div class="eh-ans-key"><strong>答案：</strong>${escapeHtml(item.answerText)}${remap}</div>`);
      previewParts.push(`答案：${item.answerText}`);
    } else {
      const fmt = ir.options.answerFormat;
      if (fmt === 'points' && item.points.length > 0) {
        const lis = item.points
          .map((pt) => `<li>${renderRichAnkiHtml(pt, item.widgets, imageSink)}</li>`)
          .join('');
        blocks.push(`<div class="eh-ans-points"><strong>分点要点：</strong><ul>${lis}</ul></div>`);
        previewParts.push(item.points.map((p) => stripInlineMarkdown(p)).join('；'));
      } else if (fmt === 'brief' && item.brief) {
        blocks.push(`<div class="eh-ans-brief"><strong>核心速记：</strong>${renderRichAnkiHtml(item.brief, item.widgets, imageSink)}</div>`);
        previewParts.push(stripInlineMarkdown(item.brief));
      } else {
        const body = item.detail || item.answerText || item.points.join('\n');
        if (body) {
          blocks.push(`<div class="eh-ans-detail">${renderRichAnkiHtml(body, item.widgets, imageSink)}</div>`);
          previewParts.push(stripInlineMarkdown(body).slice(0, 140));
        }
      }
    }
  }

  if (ir.options.ankiIncludeAnalysis) {
    if (!isSubj && item.analysis) {
      blocks.push(`<div class="eh-analysis"><strong>解析：</strong>${renderRichAnkiHtml(item.analysis, item.widgets, imageSink)}</div>`);
      previewParts.push(stripInlineMarkdown(item.analysis).slice(0, 120));
    } else if (isSubj && ir.options.answerFormat !== 'detail' && item.analysis && item.analysis !== item.brief) {
      blocks.push(`<div class="eh-analysis"><strong>解析：</strong>${renderRichAnkiHtml(item.analysis, item.widgets, imageSink)}</div>`);
    }
  }

  if (ir.options.includeMeta) {
    const metaParts = [
      item.examTag ? `考点：${item.examTag}` : '',
      item.topic ? `章节：${item.topic}` : '',
      item.source ? `来源：${item.source}` : '',
    ].filter(Boolean);
    if (metaParts.length > 0) {
      blocks.push(`<div class="eh-meta">${escapeHtml(metaParts.join(' · '))}</div>`);
    }
  }

  const backHtml = sanitizeAnkiFieldHtml(blocks.join(''));
  const backPreview =
    previewParts.filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim() ||
    (isCloze ? '（Cloze 挖空卡，解析见背面）' : '—');
  return { backHtml, backPreview };
}

/**
 * 构建 Anki 5 列数据结构与标准 Anki 2.1.54+ TSV 文本：
 * - 文件头声明 `#separator:tab`、`#html:true`、`#guid column:1`、`#notetype column:2`、`#tags column:5`
 * - GUID 绑定 `question.id`（含 bankId 命名空间）防止重复导入产生重复卡片
 * - 公式自动转为 Anki 原生 MathJax 定界符 `\(...\)` / `\[...\]`
 * - 填空题支持自动转为 Cloze 挖空卡
 */
export function buildAnkiExport(ir: ExportIR): AnkiBuildResult {
  const rows: AnkiRow[] = [];
  const warnings: string[] = [];
  const allImages = new Set<string>();
  let basicCount = 0;
  let clozeCount = 0;

  for (const item of ir.flatItems) {
    const imgSink = new Set<string>();
    const guid = `eh-${item.ownerBankId}-${item.id}`;
    const useCloze =
      ir.options.ankiClozeForBlank &&
      item.type === 'blank' &&
      item.expectedBlanks.some((b) => b.trim().length > 0);
    const noteType: 'Basic' | 'Cloze' = useCloze ? 'Cloze' : 'Basic';

    let frontHtml = '';
    let frontPreview = '';

    if (useCloze) {
      clozeCount += 1;
      const cloze = buildBlankClozeFront(item, imgSink);
      frontHtml = sanitizeAnkiFieldHtml(
        `<div class="eh-q-badge">${escapeHtml(item.typeLabel)}</div>${cloze.frontHtml}`
      );
      frontPreview = cloze.frontPreview;
    } else {
      basicCount += 1;
      const stemHtml = renderRichAnkiHtml(item.stem, item.widgets, imgSink);
      let optsHtml = '';
      if (item.displayOptions.length > 0) {
        const itemsHtml = item.displayOptions
          .map(
            (o) =>
              `<li><strong>${escapeHtml(o.displayKey)}.</strong> ${renderInlineAnkiHtml(o.text)}</li>`
          )
          .join('');
        optsHtml = `<ol class="eh-opts" style="list-style:none;padding-left:0;">${itemsHtml}</ol>`;
      }
      frontHtml = sanitizeAnkiFieldHtml(
        `<div class="eh-q-badge">${escapeHtml(item.typeLabel)}</div>${stemHtml}${optsHtml}`
      );
      const optSuffix =
        item.displayOptions.length > 0
          ? ' | ' + item.displayOptions.map((o) => `${o.displayKey}.${o.text}`).join(' ')
          : '';
      frontPreview = `${stripInlineMarkdown(item.stem)}${optSuffix}`.replace(/\s+/g, ' ').trim();
    }

    const { backHtml, backPreview } = buildBackHtml(item, ir, useCloze, imgSink);
    const tags = buildAnkiTags(item, ir);

    let warning: string | undefined;
    if (!frontHtml.trim()) {
      warning = '题干为空';
      warnings.push(`第 ${item.index} 题（${item.id}）题干为空`);
    } else if (!useCloze && !backHtml.trim()) {
      warning = '背面答案为空';
      warnings.push(`第 ${item.index} 题（${item.id}）缺少标准答案或解析`);
    } else if (imgSink.size > 0 && ir.options.format === 'anki-tsv') {
      warning = `含 ${imgSink.size} 张图片（TSV 仅保留路径，建议用 .apkg 自动打包图片）`;
    }

    for (const src of imgSink) allImages.add(src);

    rows.push({
      guid,
      noteType,
      front: frontHtml,
      back: backHtml,
      tags,
      frontPreview,
      backPreview,
      imageSrcs: Array.from(imgSink),
      warning,
    });
  }

  if (allImages.size > 0 && ir.options.format === 'anki-tsv') {
    warnings.unshift(
      `共含 ${allImages.size} 张配图：TSV 文本无法内嵌图片文件，如需离线显示配图请切换为「Anki 牌组 (.apkg)」格式。`
    );
  }

  const headerLines = [
    '#separator:tab',
    '#html:true',
    '#guid column:1',
    '#notetype column:2',
    '#tags column:5',
  ];

  // 字段内已清除原始 \t 与 \n，每行严格 5 列 Tab 分隔
  const dataLines = rows.map((r) =>
    [r.guid, r.noteType, r.front, r.back, r.tags].join('\t')
  );

  // 加 UTF-8 BOM 以兼容 Windows 文本编辑器/Excel 预览，Anki 2.1+ 自动识别并忽略 BOM
  const tsv = '\uFEFF' + [...headerLines, ...dataLines].join('\n') + '\n';

  return {
    rows,
    tsv,
    basicCount,
    clozeCount,
    imageCount: allImages.size,
    warnings,
  };
}
