import type { StudyLabel, StudyLabelChange, StudyLabelLink, StudyLabelsSnapshot } from './types';
import { isPlainObject, MAX_ID_LENGTH } from './validation';

export const STUDY_LABEL_NAME_LIMIT = 24;

export function normalizeStudyLabelName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 160) return null;
  const name = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (!name || [...name].length > STUDY_LABEL_NAME_LIMIT || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(name)) return null;
  return name;
}

export async function makeStudyLabel(name: string): Promise<StudyLabel> {
  // 同一个名字在离线设备上生成相同的键，合并时无需重写链接。地址栏无需包含原名。
  const bytes = new TextEncoder().encode(name.toLowerCase());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const id = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
  return { id, name };
}

export function isStudyLabelId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isQuestionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && Boolean(value.trim()) && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export function readStudyLabelChange(value: unknown): StudyLabelChange | null {
  if (!isPlainObject(value) || !isQuestionId(value.bankId) || !isQuestionId(value.qid) || !isStudyLabelId(value.labelId)) return null;
  const { bankId, qid, labelId } = value;
  if (value.kind === 'create') {
    const name = normalizeStudyLabelName(value.name);
    return name ? { kind: 'create', name, labelId, bankId, qid } : null;
  }
  if (value.kind === 'link' && typeof value.selected === 'boolean') {
    return { kind: 'link', labelId, bankId, qid, selected: value.selected };
  }
  return null;
}

export function studyLabelLinkKey({ labelId, bankId, qid }: StudyLabelLink): string {
  return JSON.stringify([labelId, bankId, qid]);
}

export function applyStudyLabelChanges(snapshot: StudyLabelsSnapshot, changes: readonly StudyLabelChange[]): StudyLabelsSnapshot {
  if (!changes.length) return snapshot;
  const labels = new Map(snapshot.labels.map((label) => [label.id, label]));
  const links = new Map(snapshot.links.map((link) => [studyLabelLinkKey(link), link]));
  for (const change of changes) {
    const { labelId } = change;
    if (change.kind === 'create') {
      if (!labels.has(labelId)) labels.set(labelId, { id: labelId, name: change.name });
    } else {
      if (!labels.has(labelId)) continue;
    }
    const link = { labelId, bankId: change.bankId, qid: change.qid };
    const key = studyLabelLinkKey(link);
    if (change.kind === 'link' && !change.selected) links.delete(key);
    else links.set(key, link);
  }
  return { labels: [...labels.values()], links: [...links.values()] };
}
