import { questionFilterTags, type CatalogBankEntry, type ExamBank, type ExamBlueprint, type QuestionStateRecord } from '../../shared/types';
import { localStudyKey } from './local-study-owner';
import { matchesBlueprintSection } from './mock-sources';

export const DAILY_REVIEW_LIMIT = 10;
export const dailyReviewKey = (ownerId: number) => localStudyKey('exam_hub_daily_review_v1', ownerId);
export const dailyReviewPreferenceKey = (ownerId: number) => localStudyKey('exam_hub_daily_review_enabled', ownerId);

export interface ReviewEvent {
  bankId: string;
  qid: string;
  day: string;
  dueDay: string | null;
  result: 'correct' | 'other';
  grading: 'objective' | 'self';
}

export type ReviewLedger = ReadonlyMap<string, ReviewEvent>;
export type ReviewKind = 'due' | 'mistake';
export interface ReviewItem {
  qid: string;
  kind: ReviewKind;
}

export function reviewEventKey(bankId: string, qid: string): string {
  return JSON.stringify([bankId, qid]);
}

function dayString(year: number, month: number, day: number): string {
  return String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

export function reviewDay(now = Date.now()): string {
  const date = new Date(now);
  return dayString(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function utcCalendarDate(day: string): Date {
  return new Date(day + 'T00:00:00Z');
}

function utcCalendarDay(date: Date): string {
  return dayString(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

export function nextReviewDay(day: string): string {
  // 加一天按日历翻页，跨夏令时也不受当天小时数影响。
  const date = utcCalendarDate(day);
  date.setUTCDate(date.getUTCDate() + 1);
  return utcCalendarDay(date);
}

function validDay(day: unknown): day is string {
  return typeof day === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day) && utcCalendarDay(utcCalendarDate(day)) === day;
}

export function parseReviewLedger(raw: string | null): ReviewLedger {
  const ledger = new Map<string, ReviewEvent>();
  if (!raw) return ledger;
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data)) return ledger;
  for (const event of data) {
    if (event && typeof event.bankId === 'string' && event.bankId && typeof event.qid === 'string' && event.qid &&
        validDay(event.day) && (event.dueDay === null || validDay(event.dueDay) && event.dueDay === nextReviewDay(event.day)) &&
        (event.result === 'correct' || event.result === 'other') && (event.grading === 'objective' || event.grading === 'self')) {
      const { bankId, qid, day, dueDay, result, grading } = event;
      ledger.set(reviewEventKey(bankId, qid), { bankId, qid, day, dueDay, result, grading });
    }
  }
  return ledger;
}

export function reviewBankAllowed(entry: CatalogBankEntry, authoritativeMockId: string): boolean {
  return !entry.lowWeight && !entry.requiresActivation && entry.id !== authoritativeMockId;
}

export function reviewKind(event: ReviewEvent | undefined, isMistake: boolean, day: string): ReviewKind | null {
  if (event) {
    if (event.day >= day) return null;
    if (event.dueDay) return event.dueDay <= day ? 'due' : null;
  }
  return isMistake ? 'mistake' : null;
}

export function makeReviewEvent(bankId: string, qid: string, day: string, kind: ReviewKind,
  result: ReviewEvent['result'], grading: ReviewEvent['grading']): ReviewEvent {
  return { bankId, qid, day, dueDay: kind === 'due' && result === 'correct' ? null : nextReviewDay(day), result, grading };
}

export function buildDailyReview(
  banks: readonly ExamBank[],
  stateFor: (bankId: string, qid: string) => Pick<QuestionStateRecord, 'isMistake' | 'isMastered'> | undefined,
  ledger: ReviewLedger,
  day: string,
  blueprint: ExamBlueprint | null,
) {
  const due: Array<ReviewItem & { bankId: string; dueDay: string }> = [];
  const mistakes: Array<ReviewItem & { bankId: string }> = [];
  const weak = new Map<string, number>();
  const sections = (blueprint?.sections ?? []).map((section) => ({ section, mistakes: 0 }));
  let mistakeCount = 0;
  let completedToday = 0;
  for (const bank of banks) {
    for (const q of bank.questions) {
      const state = stateFor(bank.id, q.id);
      const isMistake = Boolean(state?.isMistake && !state.isMastered);
      const event = ledger.get(reviewEventKey(bank.id, q.id));
      if (event?.day === day) completedToday++;
      const kind = reviewKind(event, isMistake, day);
      const item = { bankId: bank.id, qid: q.id };
      if (kind === 'due') due.push({ ...item, kind, dueDay: event!.dueDay! });
      if (kind === 'mistake') mistakes.push({ ...item, kind });
      if (!isMistake) continue;
      mistakeCount++;
      const tags = questionFilterTags(q);
      if (!tags.length) tags.push(q.topic.trim() || '未标注知识点');
      for (const tag of tags) weak.set(tag, (weak.get(tag) ?? 0) + 1);
      for (const row of sections) {
        if (matchesBlueprintSection(q, row.section)) row.mistakes++;
      }
    }
  }
  due.sort((a, b) => a.dueDay.localeCompare(b.dueDay));
  // 复测按最早到期优先。其余错题沿用科目和题库顺序，不把蓝图分值或同步时间当成学习证据。
  const groups = new Map<string, ReviewItem[]>();
  for (const { bankId, kind, qid } of [...due, ...mistakes].slice(0, DAILY_REVIEW_LIMIT)) {
    const group = groups.get(bankId) ?? [];
    group.push({ qid, kind });
    groups.set(bankId, group);
  }
  const weakTopics = [...weak].sort((a, b) => b[1] - a[1]);
  return { groups, dueCount: due.length, mistakeCount, recommendedMistakes: mistakes.length, completedToday, weakTopics, sections };
}
