/**
 * Word (.docx) 导出适配器（独立 chunk 懒加载，绝不进入首屏包）。
 *
 * 关键工程约束：
 * - 所有正文/标题/代码样式与 Run 必须显式声明 `font: { ascii, hAnsi, eastAsia, cs }`，
 *   防止 Windows Word / macOS Word / WPS 中英文混排回退成默认宋体或等线错乱。
 * - LaTeX 公式通过 `latex-to-docx` 转换为 Word 原生可编辑 OMML（`Math`）对象；异常语法平滑降级为纯文本。
 * - 支持内嵌本地/同源配图（自动读取原始尺寸并限宽 520px，WebP/SVG 在浏览器内透明转码为 PNG）、
 *   真实 Word 表格（GFM 表）、等宽代码块与 `eh-widget` 可读摘要。
 */

import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type FileChild,
  type IFontAttributesProperties,
  type ParagraphChild,
} from 'docx';
import { latexToWordMath } from 'latex-to-docx';
import { parseInlineSegments, parseRichBlocks } from '../../text-blocks';
import { isSubjectiveType } from '../../question-types';
import { describeWidgetAsText, fetchExportImageBytes, splitMathSegments } from '../text-utils';
import type { ExportFontSize, ExportIR, ExportQuestionItem } from '../types';

const BODY_FONT: IFontAttributesProperties = {
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  eastAsia: '宋体',
  cs: 'Calibri',
};

const HEADING_FONT: IFontAttributesProperties = {
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  eastAsia: '黑体',
  cs: 'Calibri',
};

const CODE_FONT: IFontAttributesProperties = {
  ascii: 'Consolas',
  hAnsi: 'Consolas',
  eastAsia: '等线',
  cs: 'Consolas',
};

function getHalfPointSizes(density: ExportFontSize): {
  title: number;
  h2: number;
  body: number;
  small: number;
  code: number;
} {
  if (density === 'compact') {
    return { title: 30, h2: 23, body: 19, small: 17, code: 17 };
  }
  if (density === 'large') {
    return { title: 36, h2: 27, body: 23, small: 19, code: 19 };
  }
  return { title: 32, h2: 25, body: 21, small: 18, code: 18 };
}

interface LoadedDocxImage {
  type: 'png' | 'jpg' | 'gif' | 'bmp';
  data: Uint8Array;
  width: number;
  height: number;
}

const MAX_IMG_WIDTH_PX = 500;
const MAX_IMG_HEIGHT_PX = 340;

function detectImageType(bytes: Uint8Array): 'png' | 'jpg' | 'gif' | 'bmp' | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  return null;
}

function clampImageDimensions(w: number, h: number): { width: number; height: number } {
  if (!w || !h) return { width: 360, height: 220 };
  const scale = Math.min(1, MAX_IMG_WIDTH_PX / w, MAX_IMG_HEIGHT_PX / h);
  return {
    width: Math.max(40, Math.round(w * scale)),
    height: Math.max(30, Math.round(h * scale)),
  };
}

/** 读取图片原始宽高；若为 WebP/SVG 等 Word 不直接支持的光栅格式则用 Canvas 转码为 PNG */
async function fetchImageForDocx(src: string): Promise<LoadedDocxImage | null> {
  try {
    // 有界抓取（超时/大小上限）：外链慢图或大文件跳过该图，不挂死整份导出。
    const rawBytes = await fetchExportImageBytes(src);
    if (!rawBytes) return null;
    const blob = new Blob([rawBytes.buffer as ArrayBuffer]);
    const nativeType = detectImageType(rawBytes);

    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob);
        const dims = clampImageDimensions(bitmap.width, bitmap.height);
        if (nativeType) {
          bitmap.close();
          return { type: nativeType, data: rawBytes, ...dims };
        }
        // 非 PNG/JPG/GIF/BMP（如 WebP/SVG）转码成 PNG 以便 Word 兼容打开
        if (typeof document !== 'undefined') {
          // 转码画布按展示上限缩放：原图可为数千像素，整幅画布会吃数百 MB 内存；
          // Word 里展示宽高本就钳在 dims，超采样到 2 倍足够清晰。
          const canvas = document.createElement('canvas');
          canvas.width = Math.min(bitmap.width, dims.width * 2);
          canvas.height = Math.min(bitmap.height, dims.height * 2);
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            bitmap.close();
            const pngBlob = await new Promise<Blob | null>((resolve) =>
              canvas.toBlob((b) => resolve(b), 'image/png')
            );
            if (pngBlob) {
              const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
              return { type: 'png', data: pngBytes, ...dims };
            }
          }
        }
        bitmap.close();
      } catch {
        // createImageBitmap 失败时继续降级
      }
    }

    if (nativeType) {
      return { type: nativeType, data: rawBytes, width: 380, height: 240 };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 将包含行内代码、加粗与 LaTeX 公式的单行文本转换为 Word ParagraphChild[]（TextRun + 原生 OMML Math）。
 */
function buildInlineChildren(
  raw: string,
  size: number,
  opts: { bold?: boolean; color?: string; italics?: boolean; font?: IFontAttributesProperties } = {}
): ParagraphChild[] {
  const font = opts.font ?? BODY_FONT;
  const out: ParagraphChild[] = [];
  const mathParts = splitMathSegments(raw);

  for (const part of mathParts) {
    if (part.kind === 'inline-math' || part.kind === 'display-math') {
      try {
        const eqs = latexToWordMath(part.tex);
        if (eqs.length > 0) {
          out.push(...eqs);
          continue;
        }
      } catch {
        // LaTeX 解析异常时降级为等宽文本，绝不阻断整份文档导出
      }
      out.push(
        new TextRun({
          text: part.tex,
          font: CODE_FONT,
          size,
          color: opts.color,
        })
      );
      continue;
    }

    const segs = parseInlineSegments(part.text);
    for (const seg of segs) {
      if (seg.kind === 'inlineCode') {
        out.push(
          new TextRun({
            text: seg.code,
            font: CODE_FONT,
            size: Math.max(16, size - 1),
            shading: { type: ShadingType.CLEAR, fill: 'F2F2F5' },
            color: opts.color ?? '1D1D1F',
          })
        );
      } else if (seg.kind === 'bold') {
        out.push(
          new TextRun({
            text: seg.text,
            font,
            size,
            bold: true,
            italics: opts.italics,
            color: opts.color,
          })
        );
      } else if (seg.text) {
        out.push(
          new TextRun({
            text: seg.text,
            font,
            size,
            bold: opts.bold,
            italics: opts.italics,
            color: opts.color,
          })
        );
      }
    }
  }

  return out;
}

/** 将富文本块（段落、表格、代码块、图片、eh-widget）转为 Word FileChild[] */
async function buildRichDocxBlocks(
  raw: string,
  widgets: Record<string, unknown> | undefined,
  sizes: ReturnType<typeof getHalfPointSizes>,
  imageCache: Map<string, LoadedDocxImage | null>,
  opts: {
    prefixChildren?: ParagraphChild[];
    indentLeft?: number;
    color?: string;
    fontSize?: number;
  } = {}
): Promise<FileChild[]> {
  const blocks = parseRichBlocks(raw, widgets);
  const children: FileChild[] = [];
  const bodySize = opts.fontSize ?? sizes.body;
  let pendingPrefix = opts.prefixChildren;

  for (const b of blocks) {
    if (b.kind === 'code') {
      if (pendingPrefix && pendingPrefix.length > 0) {
        children.push(
          new Paragraph({
            children: pendingPrefix,
            indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
            spacing: { after: 60 },
          })
        );
        pendingPrefix = undefined;
      }
      const codeLines = b.code.split('\n');
      const codeRuns: TextRun[] = [];
      if (b.lang) {
        codeRuns.push(
          new TextRun({
            text: `[${b.lang}]`,
            font: CODE_FONT,
            size: Math.max(15, sizes.code - 2),
            color: '666666',
          }),
          new TextRun({ text: '', break: 1, font: CODE_FONT })
        );
      }
      codeLines.forEach((line, idx) => {
        codeRuns.push(
          new TextRun({
            text: line || ' ',
            font: CODE_FONT,
            size: sizes.code,
            color: '1D1D1F',
            ...(idx > 0 ? { break: 1 } : {}),
          })
        );
      });
      children.push(
        new Paragraph({
          children: codeRuns,
          indent: { left: (opts.indentLeft ?? 0) + 160, right: 160 },
          shading: { type: ShadingType.CLEAR, fill: 'F6F6F8' },
          border: {
            top: { style: BorderStyle.SINGLE, size: 4, color: 'D1D1D6' },
            bottom: { style: BorderStyle.SINGLE, size: 4, color: 'D1D1D6' },
            left: { style: BorderStyle.SINGLE, size: 12, color: '8E8E93' },
            right: { style: BorderStyle.SINGLE, size: 4, color: 'D1D1D6' },
          },
          spacing: { before: 80, after: 100, line: 280 },
        })
      );
    } else if (b.kind === 'image') {
      if (pendingPrefix && pendingPrefix.length > 0) {
        children.push(
          new Paragraph({
            children: pendingPrefix,
            indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
            spacing: { after: 60 },
          })
        );
        pendingPrefix = undefined;
      }
      if (!imageCache.has(b.src)) {
        imageCache.set(b.src, await fetchImageForDocx(b.src));
      }
      const loaded = imageCache.get(b.src);
      if (loaded) {
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new ImageRun({
                type: loaded.type,
                data: loaded.data,
                transformation: { width: loaded.width, height: loaded.height },
              }),
            ],
            spacing: { before: 80, after: b.alt ? 40 : 100 },
          })
        );
        if (b.alt) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new TextRun({
                  text: b.alt,
                  font: BODY_FONT,
                  size: sizes.small,
                  color: '5E5E62',
                }),
              ],
              spacing: { after: 100 },
            })
          );
        }
      } else {
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: `[配图：${b.alt || b.src}]`,
                font: BODY_FONT,
                size: sizes.small,
                italics: true,
                color: '5E5E62',
              }),
            ],
            indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
            spacing: { before: 60, after: 80 },
          })
        );
      }
    } else if (b.kind === 'table') {
      if (pendingPrefix && pendingPrefix.length > 0) {
        children.push(
          new Paragraph({
            children: pendingPrefix,
            indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
            spacing: { after: 60 },
          })
        );
        pendingPrefix = undefined;
      }
      const headerRow = new TableRow({
        tableHeader: true,
        children: b.header.map(
          (cell, ci) =>
            new TableCell({
              shading: { type: ShadingType.CLEAR, fill: 'EFEFF4' },
              margins: { top: 60, bottom: 60, left: 100, right: 100 },
              children: [
                new Paragraph({
                  alignment:
                    b.aligns[ci] === 'center'
                      ? AlignmentType.CENTER
                      : b.aligns[ci] === 'right'
                        ? AlignmentType.RIGHT
                        : AlignmentType.LEFT,
                  children: buildInlineChildren(cell, sizes.small, { bold: true }),
                }),
              ],
            })
        ),
      });
      const bodyRows = b.rows.map(
        (row) =>
          new TableRow({
            children: row.map(
              (cell, ci) =>
                new TableCell({
                  margins: { top: 55, bottom: 55, left: 100, right: 100 },
                  children: [
                    new Paragraph({
                      alignment:
                        b.aligns[ci] === 'center'
                          ? AlignmentType.CENTER
                          : b.aligns[ci] === 'right'
                            ? AlignmentType.RIGHT
                            : AlignmentType.LEFT,
                      children: buildInlineChildren(cell, sizes.small),
                    }),
                  ],
                })
            ),
          })
      );
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [headerRow, ...bodyRows],
        })
      );
      children.push(new Paragraph({ spacing: { after: 60 } }));
    } else if (b.kind === 'widget') {
      if (pendingPrefix && pendingPrefix.length > 0) {
        children.push(
          new Paragraph({
            children: pendingPrefix,
            indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
            spacing: { after: 60 },
          })
        );
        pendingPrefix = undefined;
      }
      const descLines = describeWidgetAsText(b.spec, b.error).split('\n');
      const runs: TextRun[] = descLines.map(
        (line, idx) =>
          new TextRun({
            text: line,
            font: BODY_FONT,
            size: sizes.small,
            color: '2C2C2E',
            ...(idx > 0 ? { break: 1 } : {}),
          })
      );
      children.push(
        new Paragraph({
          children: runs,
          indent: { left: (opts.indentLeft ?? 0) + 140, right: 140 },
          shading: { type: ShadingType.CLEAR, fill: 'F8F8FA' },
          border: {
            left: { style: BorderStyle.SINGLE, size: 10, color: '0071E3' },
            top: { style: BorderStyle.SINGLE, size: 4, color: 'E5E5EA' },
            bottom: { style: BorderStyle.SINGLE, size: 4, color: 'E5E5EA' },
            right: { style: BorderStyle.SINGLE, size: 4, color: 'E5E5EA' },
          },
          spacing: { before: 80, after: 100, line: 300 },
        })
      );
    } else {
      const lines = b.text.split('\n');
      lines.forEach((line, idx) => {
        const trimmed = line;
        if (!trimmed && lines.length > 1) return;
        const pChildren: ParagraphChild[] = [];
        if (idx === 0 && pendingPrefix && pendingPrefix.length > 0) {
          pChildren.push(...pendingPrefix);
          pendingPrefix = undefined;
        }
        pChildren.push(
          ...buildInlineChildren(trimmed, bodySize, { color: opts.color })
        );
        children.push(
          new Paragraph({
            children: pChildren,
            indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
            spacing: { after: 70, line: 320 },
          })
        );
      });
    }
  }

  if (pendingPrefix && pendingPrefix.length > 0) {
    children.push(
      new Paragraph({
        children: pendingPrefix,
        indent: opts.indentLeft ? { left: opts.indentLeft } : undefined,
        spacing: { after: 70 },
      })
    );
  }

  return children;
}

async function buildAnswerDocxBlocks(
  item: ExportQuestionItem,
  ir: ExportIR,
  sizes: ReturnType<typeof getHalfPointSizes>,
  imageCache: Map<string, LoadedDocxImage | null>,
  indentLeft: number,
  showIndexPrefix: boolean
): Promise<FileChild[]> {
  const out: FileChild[] = [];
  const { includeAnalysis, includeMeta, includeUserRecord, answerFormat } = ir.options;
  const isSubj = isSubjectiveType(item.type);

  if (includeUserRecord && item.userRecord) {
    const u = item.userRecord;
    const status =
      u.isCorrect === true
        ? '正确'
        : u.isCorrect === false
          ? '有误'
          : u.answered
            ? '已作答'
            : '未作答';
    const scoreStr =
      u.earnedScore !== undefined && u.maxScore !== undefined
        ? `（得分 ${u.earnedScore}/${u.maxScore} 分）`
        : '';
    const color =
      u.isCorrect === true ? '1B7333' : u.isCorrect === false ? 'C22525' : '424245';
    out.push(
      new Paragraph({
        indent: { left: indentLeft },
        spacing: { before: 40, after: 60 },
        children: [
          new TextRun({
            text: `${showIndexPrefix ? `${item.index}. ` : ''}【你的作答】${u.userAnswerText} · ${status}${scoreStr}`,
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color,
          }),
        ],
      })
    );
  }

  if (!isSubj) {
    const remap = item.isAnswerRemapped ? `（原选项 ${item.originalAnswerText}）` : '';
    const prefix = showIndexPrefix && !(includeUserRecord && item.userRecord) ? `${item.index}. ` : '';
    out.push(
      new Paragraph({
        indent: { left: indentLeft },
        spacing: { before: 40, after: 60 },
        children: [
          new TextRun({
            text: `${prefix}【标准答案】`,
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color: '1D1D1F',
          }),
          new TextRun({
            text: `${item.answerText}${remap}`,
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color: '0062C4',
          }),
        ],
      })
    );

    if (includeAnalysis && item.analysis) {
      const blocks = await buildRichDocxBlocks(item.analysis, item.widgets, sizes, imageCache, {
        prefixChildren: [
          new TextRun({
            text: '【解析】',
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color: '424245',
          }),
        ],
        indentLeft,
        fontSize: sizes.small,
        color: '424245',
      });
      out.push(...blocks);
    }
  } else {
    const idxPrefix = showIndexPrefix && !(includeUserRecord && item.userRecord) ? `${item.index}. ` : '';
    if (answerFormat === 'points' && item.points.length > 0) {
      out.push(
        new Paragraph({
          indent: { left: indentLeft },
          spacing: { before: 40, after: 40 },
          children: [
            new TextRun({
              text: `${idxPrefix}【分点要点】`,
              font: BODY_FONT,
              size: sizes.small,
              bold: true,
              color: '1D1D1F',
            }),
          ],
        })
      );
      for (let i = 0; i < item.points.length; i++) {
        const ptBlocks = await buildRichDocxBlocks(item.points[i], item.widgets, sizes, imageCache, {
          prefixChildren: [
            new TextRun({
              text: `${i + 1}. `,
              font: BODY_FONT,
              size: sizes.small,
              bold: true,
              color: '424245',
            }),
          ],
          indentLeft: indentLeft + 180,
          fontSize: sizes.small,
          color: '2C2C2E',
        });
        out.push(...ptBlocks);
      }
    } else if (answerFormat === 'brief' && item.brief) {
      const briefBlocks = await buildRichDocxBlocks(item.brief, item.widgets, sizes, imageCache, {
        prefixChildren: [
          new TextRun({
            text: `${idxPrefix}【核心速记】`,
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color: '1D1D1F',
          }),
        ],
        indentLeft,
        fontSize: sizes.small,
        color: '2C2C2E',
      });
      out.push(...briefBlocks);
    } else {
      const body = item.detail || item.answerText || item.points.join('\n');
      if (body) {
        const detailBlocks = await buildRichDocxBlocks(body, item.widgets, sizes, imageCache, {
          prefixChildren: [
            new TextRun({
              text: `${idxPrefix}【参考答案】`,
              font: BODY_FONT,
              size: sizes.small,
              bold: true,
              color: '1D1D1F',
            }),
          ],
          indentLeft,
          fontSize: sizes.small,
          color: '2C2C2E',
        });
        out.push(...detailBlocks);
      }
    }

    if (includeAnalysis && answerFormat !== 'detail' && item.analysis && item.analysis !== item.brief) {
      const extraBlocks = await buildRichDocxBlocks(item.analysis, item.widgets, sizes, imageCache, {
        prefixChildren: [
          new TextRun({
            text: '【补充解析】',
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color: '424245',
          }),
        ],
        indentLeft,
        fontSize: sizes.small,
        color: '424245',
      });
      out.push(...extraBlocks);
    }
  }

  if (includeMeta) {
    const metas = [
      item.examTag ? `考点：${item.examTag}` : '',
      item.topic ? `章节：${item.topic}` : '',
      item.tags.length > 0 ? `标签：${item.tags.join(' / ')}` : '',
      item.source ? `来源：${item.source}` : '',
    ].filter(Boolean);
    if (metas.length > 0) {
      out.push(
        new Paragraph({
          indent: { left: indentLeft },
          spacing: { after: 80 },
          children: [
            new TextRun({
              text: metas.join(' · '),
              font: BODY_FONT,
              size: Math.max(15, sizes.small - 2),
              color: '6E6E73',
            }),
          ],
        })
      );
    }
  }

  return out;
}

/** 将统一 ExportIR 生成为 Word `.docx` Blob（含原生 OMML 公式、规范中英字体、真实表格与配图） */
export async function buildDocxBlob(ir: ExportIR): Promise<Blob> {
  const { meta, options, sections } = ir;
  const sizes = getHalfPointSizes(options.fontSize);
  const imageCache = new Map<string, LoadedDocxImage | null>();
  const bodyChildren: FileChild[] = [];

  // 1. 试卷标题与元信息抬头
  bodyChildren.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 80 },
      children: [
        new TextRun({
          text: meta.title,
          font: HEADING_FONT,
          size: sizes.title,
          bold: true,
          color: '111111',
        }),
      ],
    })
  );

  const subParts = [
    meta.subtitle,
    `共 ${meta.totalQuestions} 题`,
    meta.totalScore ? `满分 ${meta.totalScore} 分` : '',
    meta.durationMinutes ? `限时 ${meta.durationMinutes} 分钟` : '',
    meta.shuffled || meta.shuffledOptions ? `种子 ${meta.seed}` : '',
    meta.dateStamp,
  ].filter(Boolean);

  bodyChildren.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 140 },
      border: {
        bottom: { style: BorderStyle.SINGLE, size: 10, color: '1D1D1F', space: 8 },
      },
      children: [
        new TextRun({
          text: subParts.join(' · '),
          font: BODY_FONT,
          size: sizes.small,
          color: '5E5E62',
        }),
      ],
    })
  );

  if (options.showHeaderInfoLine) {
    bodyChildren.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 100, after: 160 },
        children: [
          new TextRun({
            text: '姓名：______________    学号：________________    班级：____________    得分：________',
            font: BODY_FONT,
            size: sizes.small,
            color: '2C2C2E',
          }),
        ],
      })
    );
  }

  if (options.includeUserRecord && meta.userScoreSummary) {
    const s = meta.userScoreSummary;
    const text = s.submitted
      ? `模考成绩：${s.totalScore} / ${s.totalMax} 分（客观题 ${s.objectiveScore} 分 · 主观题自评 ${s.subjectiveScore} 分）`
      : `当前作答进度：已答 ${s.answeredCount} / ${meta.totalQuestions} 题`;
    bodyChildren.push(
      new Paragraph({
        shading: { type: ShadingType.CLEAR, fill: 'F2F2F7' },
        border: {
          top: { style: BorderStyle.SINGLE, size: 4, color: 'C7C7CC' },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: 'C7C7CC' },
          left: { style: BorderStyle.SINGLE, size: 12, color: '0071E3' },
          right: { style: BorderStyle.SINGLE, size: 4, color: 'C7C7CC' },
        },
        indent: { left: 120, right: 120 },
        spacing: { before: 80, after: 160 },
        children: [
          new TextRun({
            text,
            font: BODY_FONT,
            size: sizes.small,
            bold: true,
            color: '1D1D1F',
          }),
        ],
      })
    );
  }

  // 2. 各大题与试题正文
  for (const sec of sections) {
    const secMeta = sec.totalScore
      ? `（共 ${sec.items.length} 题，每题 ${sec.scorePerQuestion ?? ''} 分，共 ${sec.totalScore} 分）`
      : `（共 ${sec.items.length} 题）`;

    bodyChildren.push(
      new Paragraph({
        keepNext: true,
        spacing: { before: 220, after: 120 },
        border: {
          bottom: { style: BorderStyle.SINGLE, size: 4, color: 'D1D1D6', space: 4 },
        },
        children: [
          new TextRun({
            text: sec.title,
            font: HEADING_FONT,
            size: sizes.h2,
            bold: true,
            color: '111111',
          }),
          new TextRun({
            text: ` ${secMeta}`,
            font: BODY_FONT,
            size: sizes.small,
            color: '5E5E62',
          }),
        ],
      })
    );

    for (const item of sec.items) {
      const scoreLabel = item.score !== undefined ? `（${item.score} 分）` : '';
      const prefixRuns: ParagraphChild[] = [
        new TextRun({
          text: `${item.index}. `,
          font: HEADING_FONT,
          size: sizes.body,
          bold: true,
          color: '111111',
        }),
        new TextRun({
          text: `[${item.typeLabel}]${scoreLabel} `,
          font: BODY_FONT,
          size: sizes.small,
          color: '5E5E62',
        }),
      ];

      const stemBlocks = await buildRichDocxBlocks(item.stem, item.widgets, sizes, imageCache, {
        prefixChildren: prefixRuns,
      });
      bodyChildren.push(...stemBlocks);

      if (item.displayOptions.length > 0) {
        for (const opt of item.displayOptions) {
          bodyChildren.push(
            new Paragraph({
              indent: { left: 360 },
              spacing: { after: 50, line: 300 },
              children: [
                new TextRun({
                  text: `${opt.displayKey}. `,
                  font: BODY_FONT,
                  size: sizes.body,
                  bold: true,
                  color: '1D1D1F',
                }),
                ...buildInlineChildren(opt.text, sizes.body),
              ],
            })
          );
        }
      } else if (item.type === 'blank' && options.answerPlacement !== 'inline') {
        const blanksText = Array.from(
          { length: Math.max(1, item.blankCount) },
          (_, i) => `(${i + 1}) ________________`
        ).join('   ');
        bodyChildren.push(
          new Paragraph({
            indent: { left: 360 },
            spacing: { before: 40, after: 100 },
            children: [
              new TextRun({
                text: `答：${blanksText}`,
                font: BODY_FONT,
                size: sizes.body,
                color: '3A3A3C',
              }),
            ],
          })
        );
      } else if (isSubjectiveType(item.type) && options.answerPlacement !== 'inline') {
        const blankLines = item.type === 'application' ? 6 : 4;
        bodyChildren.push(
          new Paragraph({
            indent: { left: 360 },
            spacing: { before: 40, after: blankLines * 220 },
            children: [
              new TextRun({
                text: '答：',
                font: BODY_FONT,
                size: sizes.body,
                color: '3A3A3C',
              }),
            ],
          })
        );
      }

      if (options.answerPlacement === 'inline') {
        const ansBlocks = await buildAnswerDocxBlocks(item, ir, sizes, imageCache, 320, false);
        bodyChildren.push(...ansBlocks);
      }

      // 题间轻量留白
      bodyChildren.push(new Paragraph({ spacing: { after: 80 } }));
    }
  }

  // 3. 答案后置卷：新起一页集中输出参考答案与解析
  if (options.answerPlacement === 'end' && ir.flatItems.length > 0) {
    bodyChildren.push(new Paragraph({ children: [new PageBreak()] }));
    bodyChildren.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 160 },
        border: {
          bottom: { style: BorderStyle.SINGLE, size: 8, color: '1D1D1F', space: 6 },
        },
        children: [
          new TextRun({
            text: `${meta.title} · 参考答案与解析`,
            font: HEADING_FONT,
            size: sizes.h2 + 2,
            bold: true,
            color: '111111',
          }),
        ],
      })
    );

    for (const sec of sections) {
      bodyChildren.push(
        new Paragraph({
          keepNext: true,
          spacing: { before: 180, after: 100 },
          children: [
            new TextRun({
              text: sec.title,
              font: HEADING_FONT,
              size: sizes.h2 - 1,
              bold: true,
              color: '111111',
            }),
          ],
        })
      );
      for (const item of sec.items) {
        const ansBlocks = await buildAnswerDocxBlocks(item, ir, sizes, imageCache, 180, true);
        bodyChildren.push(...ansBlocks);
      }
    }
  }

  const doc = new Document({
    title: meta.title,
    creator: 'Exam Hub',
    description: meta.subtitle,
    styles: {
      default: {
        document: {
          run: {
            font: BODY_FONT,
            size: sizes.body,
            color: '1D1D1F',
          },
          paragraph: {
            spacing: { line: 320 },
          },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            // A4 尺寸（210mm × 297mm = 11906 × 16838 twips），上下左右留白 20mm
            size: { width: 11906, height: 16838 },
            margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 },
          },
        },
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: `${meta.title}  ·  ${meta.dateStamp}`,
                    font: BODY_FONT,
                    size: 16,
                    color: '8E8E93',
                  }),
                ],
              }),
            ],
          }),
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [
                  new TextRun({ text: '第 ', font: BODY_FONT, size: 16, color: '8E8E93' }),
                  new TextRun({ children: [PageNumber.CURRENT], font: BODY_FONT, size: 16, color: '8E8E93' }),
                  new TextRun({ text: ' 页 / 共 ', font: BODY_FONT, size: 16, color: '8E8E93' }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], font: BODY_FONT, size: 16, color: '8E8E93' }),
                  new TextRun({ text: ' 页', font: BODY_FONT, size: 16, color: '8E8E93' }),
                ],
              }),
            ],
          }),
        },
        children: bodyChildren,
      },
    ],
  });

  return Packer.toBlob(doc);
}
