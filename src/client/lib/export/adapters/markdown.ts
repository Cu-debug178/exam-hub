import { parseRichBlocks } from '../../text-blocks';
import { isSubjectiveType } from '../../question-types';
import {
  describeWidgetAsMarkdown,
  normalizeLatexForMarkdown,
} from '../text-utils';
import type { ExportIR, ExportQuestionItem } from '../types';

// 表格单元格：竖线会撑破列数、换行会截断整行，导出前转义（GFM 表格内代码段同样需要 \|）。
function escapeTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function renderRichMarkdown(raw: string, widgets?: Record<string, unknown>): string {
  if (!raw?.trim()) return '';
  const blocks = parseRichBlocks(raw, widgets);
  const parts: string[] = [];

  for (const b of blocks) {
    if (b.kind === 'code') {
      // 代码里含 ``` 时三反引号围栏会被提前闭合：围栏长度取最长反引号串 +1（至少 3）。
      const longestRun = Math.max(0, ...(b.code.match(/`+/g) ?? []).map((run) => run.length));
      const fence = '`'.repeat(Math.max(3, longestRun + 1));
      const lang = (b.lang || '').split(/\s+/)[0].replace(/`/g, '');
      parts.push(`${fence}${lang}\n${b.code}\n${fence}`);
    } else if (b.kind === 'image') {
      const alt = (b.alt || '配图').replace(/([\[\]])/g, '\\$1');
      // src 含空格/括号时用尖括号包裹，否则链接目标会被截断；含 <> 或换行则保持原样。
      const src = /[\s()]/.test(b.src) && !/[<>\n]/.test(b.src) ? `<${b.src}>` : b.src;
      parts.push(`![${alt}](${src})`);
    } else if (b.kind === 'table') {
      const header = `| ${b.header.map(escapeTableCell).join(' | ')} |`;
      const sep = `| ${b.aligns
        .map((a) => (a === 'center' ? ':---:' : a === 'right' ? '---:' : '---'))
        .join(' | ')} |`;
      const body = b.rows.map((r) => `| ${r.map(escapeTableCell).join(' | ')} |`).join('\n');
      parts.push([header, sep, body].filter(Boolean).join('\n'));
    } else if (b.kind === 'widget') {
      parts.push(describeWidgetAsMarkdown(b.spec, b.error));
    } else {
      parts.push(normalizeLatexForMarkdown(b.text));
    }
  }
  return parts.join('\n\n').trim();
}

function formatSubjectiveAnswerMd(item: ExportQuestionItem, format: 'points' | 'brief' | 'detail'): string[] {
  const lines: string[] = [];
  if (format === 'points' && item.points.length > 0) {
    lines.push('**分点要点：**');
    for (const pt of item.points) {
      lines.push(`- ${renderRichMarkdown(pt, item.widgets)}`);
    }
  } else if (format === 'brief' && item.brief) {
    lines.push(`**核心速记：** ${renderRichMarkdown(item.brief, item.widgets)}`);
  } else {
    const body = item.detail || item.answerText || item.points.join('\n');
    if (body) {
      lines.push(`**参考答案：**\n\n${renderRichMarkdown(body, item.widgets)}`);
    }
  }
  return lines;
}

function formatAnswerBlockMd(item: ExportQuestionItem, ir: ExportIR): string[] {
  const lines: string[] = [];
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
    const scorePart =
      u.earnedScore !== undefined && u.maxScore !== undefined
        ? `（得分 ${u.earnedScore}/${u.maxScore}）`
        : '';
    lines.push(`- **你的作答：** ${u.userAnswerText} · ${status}${scorePart}`);
  }

  if (!isSubj) {
    const remapNote = item.isAnswerRemapped ? `（原选项 ${item.originalAnswerText}）` : '';
    lines.push(`- **标准答案：** \`${item.answerText}\`${remapNote}`);
    if (includeAnalysis && item.analysis) {
      lines.push(`- **解析：** ${renderRichMarkdown(item.analysis, item.widgets)}`);
    }
  } else {
    lines.push(...formatSubjectiveAnswerMd(item, answerFormat));
    if (includeAnalysis && answerFormat !== 'detail' && item.analysis && item.analysis !== item.brief) {
      const rendered = renderRichMarkdown(item.analysis, item.widgets);
      if (rendered) {
        lines.push(`\n**补充解析：**\n\n${rendered}`);
      }
    }
  }

  if (includeMeta) {
    const metas: string[] = [];
    if (item.examTag) metas.push(`考点：${item.examTag}`);
    if (item.topic) metas.push(`章节：${item.topic}`);
    if (item.tags.length > 0) metas.push(`标签：${item.tags.join(' / ')}`);
    if (item.source) metas.push(`来源：${item.source}`);
    if (metas.length > 0) {
      lines.push(`- *${metas.join(' · ')}*`);
    }
  }

  return lines;
}

/** 将统一 ExportIR 序列化为结构清晰、可直接用于 Typora / Obsidian / Notion 的 Markdown 文档 */
export function serializeMarkdown(ir: ExportIR): string {
  const lines: string[] = [];
  const { meta, options, sections } = ir;

  lines.push(`# ${meta.title}`);
  lines.push('');

  const metaItems: string[] = [
    meta.subtitle,
    `共 ${meta.totalQuestions} 题`,
    meta.totalScore ? `满分 ${meta.totalScore} 分` : '',
    meta.durationMinutes ? `限时 ${meta.durationMinutes} 分钟` : '',
    meta.shuffled || meta.shuffledOptions ? `随机种子 \`${meta.seed}\`` : '',
    `导出日期 ${meta.dateStamp}`,
  ].filter(Boolean);
  lines.push(`> ${metaItems.join(' · ')}`);

  if (options.includeUserRecord && meta.userScoreSummary) {
    const s = meta.userScoreSummary;
    if (s.submitted) {
      lines.push(
        `> **模考成绩：** ${s.totalScore} / ${s.totalMax} 分（客观题 ${s.objectiveScore} 分 · 主观题自评 ${s.subjectiveScore} 分）`
      );
    } else {
      lines.push(`> **作答进度：** 已答 ${s.answeredCount} / ${meta.totalQuestions} 题`);
    }
  }

  if (options.showHeaderInfoLine) {
    lines.push('');
    lines.push('姓名：__________　　学号：______________　　班级：__________　　得分：______');
  }

  lines.push('');
  lines.push('---');
  lines.push('');

  for (const sec of sections) {
    const secMeta = sec.totalScore
      ? `（共 ${sec.items.length} 题，每题 ${sec.scorePerQuestion ?? ''} 分，共 ${sec.totalScore} 分）`
      : `（共 ${sec.items.length} 题）`;
    lines.push(`## ${sec.title} ${secMeta}`);
    lines.push('');

    for (const item of sec.items) {
      const scoreTag = item.score !== undefined ? `（${item.score} 分）` : '';
      const headBadges: string[] = [`[${item.typeLabel}]`];
      if (options.includeMeta && item.examTag) headBadges.push(`\`${item.examTag}\``);
      if (options.includeUserRecord && item.userRecord?.isMistake) headBadges.push('`错题`');

      const stemMd = renderRichMarkdown(item.stem, item.widgets);
      lines.push(`### ${item.index}. ${headBadges.join(' ')}${scoreTag}`);
      lines.push('');
      lines.push(stemMd);
      lines.push('');

      if (item.displayOptions.length > 0) {
        for (const opt of item.displayOptions) {
          lines.push(`- **${opt.displayKey}.** ${normalizeLatexForMarkdown(opt.text)}`);
        }
        lines.push('');
      } else if (item.type === 'blank' && options.answerPlacement !== 'inline') {
        const blanksLine = Array.from(
          { length: Math.max(1, item.blankCount) },
          (_, i) => `(${i + 1}) ____________`
        ).join('　');
        lines.push(`答：${blanksLine}`);
        lines.push('');
      } else if (isSubjectiveType(item.type) && options.answerPlacement !== 'inline') {
        lines.push('答：');
        lines.push('');
        lines.push('<br><br>');
        lines.push('');
      }

      if (options.answerPlacement === 'inline') {
        const ansLines = formatAnswerBlockMd(item, ir);
        if (ansLines.length > 0) {
          lines.push(...ansLines.map((l) => (l ? `> ${l}` : '>')));
          lines.push('');
        }
      }
    }
  }

  if (options.answerPlacement === 'end' && ir.flatItems.length > 0) {
    lines.push('---');
    lines.push('');
    lines.push('## 参考答案与解析');
    lines.push('');

    for (const sec of sections) {
      lines.push(`### ${sec.title}`);
      lines.push('');
      for (const item of sec.items) {
        lines.push(`**${item.index}.**`);
        lines.push(...formatAnswerBlockMd(item, ir));
        lines.push('');
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
