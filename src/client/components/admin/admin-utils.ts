import type { ExamBank, ExamBlueprint, ExamBlueprintSection, FilterQuestionType, Question, QuestionType } from '../../../shared/types';

function normalizeType(raw: string): QuestionType {
  if (raw === 'single' || raw === 'multi' || raw === 'judge' || raw === 'blank' || raw === 'fenlu' || raw === 'short' || raw === 'application') {
    return raw;
  }
  return 'short';
}

export function formatDateTime(raw: string | number | null | undefined): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function formatShortDate(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatRelativeTime(ts: number | null | undefined): string {
  if (!ts) return '从未';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days} 天前`;
  return formatDateTime(ts);
}

export function formatPercent(num: number, den: number): string {
  if (!den || den <= 0) return '0%';
  return `${Math.round((num / den) * 100)}%`;
}

export interface BlueprintSampleSection {
  section: ExamBlueprintSection;
  picked: Question[];
  shortage: number;
}

/**
 * 后台蓝图试算抽卷（纯前端只读预览，不写入已生成的模拟卷列表）。
 * 抽题规则与前台一致：按 type + examTag 过滤，去重不重复抽取，支持 keepOrder。
 */
export function sampleBlueprintPreview(
  blueprint: ExamBlueprint,
  bank: ExamBank
): BlueprintSampleSection[] {
  const usedIds = new Set<string>();
  return blueprint.sections.map((section) => {
    const targetType = normalizeType(section.type);
    const targetTag = (section.examTag ?? '').trim();
    const candidates = bank.questions.filter((q) => {
      if (usedIds.has(q.id)) return false;
      if (normalizeType(q.type) !== targetType) return false;
      if (targetTag && (q.examTag ?? '').trim() !== targetTag) return false;
      return true;
    });

    let picked: Question[];
    if (section.keepOrder) {
      picked = candidates.slice(0, section.count);
    } else {
      const pool = [...candidates];
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = pool[i];
        pool[i] = pool[j];
        pool[j] = tmp;
      }
      picked = pool.slice(0, section.count);
    }

    for (const q of picked) usedIds.add(q.id);
    return {
      section,
      picked,
      shortage: Math.max(0, section.count - picked.length),
    };
  });
}

export const MODE_DISPLAY_LABELS: Record<string, string> = {
  practice: '刷题',
  recite: '背题',
  wrong: '错题',
  mock: '模拟卷',
};

export const TYPE_BAR_CLASS: Record<FilterQuestionType, string> = {
  single: 'is-t-single',
  multi: 'is-t-multi',
  judge: 'is-t-judge',
  blank: 'is-t-blank',
  matching: 'is-t-matching',
  fenlu: 'is-t-fenlu',
  'ai-supplement': 'is-t-application',
  short: 'is-t-short',
  application: 'is-t-application',
};
