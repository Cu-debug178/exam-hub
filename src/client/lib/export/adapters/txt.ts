import { parseRichBlocks } from '../../text-blocks';
import { isSubjectiveType } from '../../../stores/quiz.svelte';
import { describeWidgetAsText, stripInlineMarkdown } from '../text-utils';
import type { ExportIR, ExportQuestionItem } from '../types';

function renderRichPlainText(raw: string, widgets?: Record<string, unknown>): string {
  if (!raw?.trim()) return '';
  const blocks = parseRichBlocks(raw, widgets);
  const parts: string[] = [];

  for (const b of blocks) {
    if (b.kind === 'code') {
      const header = b.lang ? `[代码 · ${b.lang}]` : '[代码]';
      parts.push(`${header}\n${b.code}`);
    } else if (b.kind === 'image') {
      parts.push(`[配图：${b.alt || b.src}]`);
    } else if (b.kind === 'table') {
      const rows = [b.header, ...b.rows];
      parts.push(
        rows
          .map((row) => '| ' + row.map((c) => stripInlineMarkdown(c)).join(' | ') + ' |')
          .join('\n')
      );
    } else if (b.kind === 'widget') {
      parts.push(describeWidgetAsText(b.spec, b.error));
    } else {
      parts.push(stripInlineMarkdown(b.text));
    }
  }
  return parts.join('\n').trim();
}

function formatAnswerLinesTxt(item: ExportQuestionItem, ir: ExportIR): string[] {
  const lines: string[] = [];
  const { includeAnalysis, includeMeta, includeUserRecord, answerFormat } = ir.options;
  const isSubj = isSubjectiveType(item.type);

  if (includeUserRecord && item.userRecord) {
    const u = item.userRecord;
    const tag =
      u.isCorrect === true ? '正确' : u.isCorrect === false ? '有误' : u.answered ? '已作答' : '未作答';
    const score =
      u.earnedScore !== undefined && u.maxScore !== undefined
        ? `（${u.earnedScore}/${u.maxScore}分）`
        : '';
    lines.push(`  【你的作答】${u.userAnswerText} [${tag}]${score}`);
  }

  if (!isSubj) {
    const remap = item.isAnswerRemapped ? `（原选项 ${item.originalAnswerText}）` : '';
    lines.push(`  【标准答案】${item.answerText}${remap}`);
    if (includeAnalysis && item.analysis) {
      lines.push(`  【解析】${renderRichPlainText(item.analysis, item.widgets)}`);
    }
  } else {
    if (answerFormat === 'points' && item.points.length > 0) {
      lines.push('  【分点要点】');
      item.points.forEach((pt, idx) => {
        lines.push(`    ${idx + 1}) ${renderRichPlainText(pt, item.widgets)}`);
      });
    } else if (answerFormat === 'brief' && item.brief) {
      lines.push(`  【核心速记】${renderRichPlainText(item.brief, item.widgets)}`);
    } else {
      const body = item.detail || item.answerText || item.points.join('\n');
      if (body) {
        lines.push(`  【参考答案】${renderRichPlainText(body, item.widgets)}`);
      }
    }
    if (includeAnalysis && answerFormat !== 'detail' && item.analysis && item.analysis !== item.brief) {
      const clean = renderRichPlainText(item.analysis, item.widgets);
      if (clean) lines.push(`  【解析】${clean}`);
    }
  }

  if (includeMeta) {
    const metas = [
      item.examTag ? `考点:${item.examTag}` : '',
      item.topic ? `章节:${item.topic}` : '',
      item.tags.length > 0 ? `标签:${item.tags.join('/')}` : '',
      item.source ? `来源:${item.source}` : '',
    ].filter(Boolean);
    if (metas.length > 0) {
      lines.push(`  【信息】${metas.join(' | ')}`);
    }
  }

  return lines;
}

/** 将统一 ExportIR 序列化为干净易读的纯文本（适合微信/QQ 转发或电纸书阅读） */
export function serializePlainText(ir: ExportIR): string {
  const lines: string[] = [];
  const { meta, options, sections } = ir;
  const rule = '════════════════════════════════════════════════';
  const subRule = '────────────────────────────────────────────────';

  lines.push(rule);
  lines.push(meta.title);
  const sub = [
    meta.subtitle,
    `共 ${meta.totalQuestions} 题`,
    meta.totalScore ? `满分 ${meta.totalScore} 分` : '',
    meta.durationMinutes ? `限时 ${meta.durationMinutes} 分钟` : '',
    meta.shuffled || meta.shuffledOptions ? `种子 ${meta.seed}` : '',
    meta.dateStamp,
  ]
    .filter(Boolean)
    .join(' · ');
  lines.push(sub);

  if (options.includeUserRecord && meta.userScoreSummary?.submitted) {
    const s = meta.userScoreSummary;
    lines.push(
      `模考成绩：${s.totalScore}/${s.totalMax} 分（客观题 ${s.objectiveScore} 分，主观题自评 ${s.subjectiveScore} 分）`
    );
  }
  if (options.showHeaderInfoLine) {
    lines.push('姓名：__________  学号：______________  班级：__________  得分：______');
  }
  lines.push(rule);
  lines.push('');

  for (const sec of sections) {
    const secInfo = sec.totalScore
      ? `（共 ${sec.items.length} 题，共 ${sec.totalScore} 分）`
      : `（共 ${sec.items.length} 题）`;
    lines.push(`${sec.title}${secInfo}`);
    lines.push(subRule);

    for (const item of sec.items) {
      const score = item.score !== undefined ? `（${item.score}分）` : '';
      const stemText = renderRichPlainText(item.stem, item.widgets);
      lines.push(`${item.index}. [${item.typeLabel}]${score} ${stemText}`);

      if (item.displayOptions.length > 0) {
        for (const opt of item.displayOptions) {
          lines.push(`   ${opt.displayKey}. ${stripInlineMarkdown(opt.text)}`);
        }
      } else if (item.type === 'blank' && options.answerPlacement !== 'inline') {
        const blanks = Array.from(
          { length: Math.max(1, item.blankCount) },
          (_, i) => `(${i + 1}) ____________`
        ).join('  ');
        lines.push(`   答：${blanks}`);
      } else if (isSubjectiveType(item.type) && options.answerPlacement !== 'inline') {
        lines.push('   答：');
        lines.push('');
      }

      if (options.answerPlacement === 'inline') {
        lines.push(...formatAnswerLinesTxt(item, ir));
      }
      lines.push('');
    }
  }

  if (options.answerPlacement === 'end' && ir.flatItems.length > 0) {
    lines.push(rule);
    lines.push('参考答案与解析');
    lines.push(rule);
    lines.push('');

    for (const sec of sections) {
      lines.push(`【${sec.title}】`);
      for (const item of sec.items) {
        lines.push(`${item.index}.`);
        lines.push(...formatAnswerLinesTxt(item, ir));
      }
      lines.push('');
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
