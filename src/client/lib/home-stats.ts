import type { CatalogSubject, QuestionStateRecord } from '../../shared/types';

// 按本地日历划分日期。跨夏令时的相邻两天未必相隔 24 小时。
function dayNumber(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

export function homeActivity(
  subjects: readonly CatalogSubject[],
  states: Record<string, QuestionStateRecord>,
  now: Date,
) {
  const today = dayNumber(now);
  const weekday = (now.getDay() + 6) % 7;
  const byBank = new Map<string, string>();
  for (const subject of subjects) {
    for (const bank of subject.banks) byBank.set(bank.id, subject.id);
  }
  const lastActivityAt = new Map<string, number>();
  const counts = new Map<number, number>();
  let correct = 0;
  let latest = 0;
  let recentId: string | undefined;
  // 同步只保留每题的最后状态，重做或修改标记会改变其归属日。
  for (const { examId, updatedAt, result } of Object.values(states)) {
    const id = byBank.get(examId);
    if (!id || !(updatedAt > 0 && updatedAt <= now.getTime())) continue;
    const day = dayNumber(new Date(updatedAt));
    if (!Number.isFinite(day) || day > today) continue;
    counts.set(day, (counts.get(day) ?? 0) + 1);
    if (day === today && result === 'correct') correct++;
    if (updatedAt > (lastActivityAt.get(id) ?? 0)) lastActivityAt.set(id, updatedAt);
    if (updatedAt > latest) {
      latest = updatedAt;
      recentId = id;
    }
  }
  const week = Array.from('一二三四五六日', (label, i) => ({
    label, count: counts.get(today - weekday + i) ?? 0, today: i === weekday,
  }));
  const answered = counts.get(today) ?? 0;
  let streak = 0;
  while (counts.has(today - streak)) streak++;
  return {
    lastActivityAt, recentId, answered, correct, streak, week,
    maximum: Math.max(1, ...week.map(day => day.count)),
    accuracy: answered ? Math.round(100 * correct / answered) : 0,
  };
}
