import type { ExamBank, Question, QuestionType, StudyMode } from '../../shared/types';
import { normalizeQuestionType } from '../stores/quiz.svelte';

export interface CatalogBankEntry {
  id: string;
  title: string;
  file: string;
  questionCount: number;
  typeCounts?: Partial<Record<QuestionType, number>>;
  hasExamBlueprint?: boolean;
  color?: string;
}

export interface CatalogSubject {
  id: string;
  name: string;
  shortName: string;
  description: string;
  banks: CatalogBankEntry[];
}

export interface BankCatalog {
  version: number;
  subjects: CatalogSubject[];
}

export const AUTHORITATIVE_MOCK_ID = 'llm-mock-01';

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  single: '单选',
  multi: '多选',
  judge: '判断',
  blank: '填空',
  short: '简答',
  application: '应用',
};

export const QUESTION_TYPE_FULL_LABELS: Record<QuestionType, string> = {
  single: '单选题',
  multi: '多选题',
  judge: '判断题',
  blank: '填空题',
  short: '简答题',
  application: '应用题',
};

export const STUDY_MODE_LABELS: Record<StudyMode, string> = {
  practice: '刷题',
  recite: '背题',
  wrong: '错题',
  mock: '期末模拟卷',
};

const BOOK_COLOR_ROTATION = [
  'sage',
  'ochre',
  'slate',
  'teal',
  'olive',
  'walnut',
  'plum',
  'terracotta',
] as const;

export function pickBookColor(index: number, explicit?: string): string {
  if (explicit) return explicit;
  return BOOK_COLOR_ROTATION[index % BOOK_COLOR_ROTATION.length];
}

/**
 * Ranks banks so the 41-question authoritative mock exam (`llm-mock-01`) always sits #1
 * ahead of larger banks whenever present in `catalog.json`.
 */
export function sortCatalogBanks(banks: readonly CatalogBankEntry[]): CatalogBankEntry[] {
  return [...banks].sort((a, b) => {
    if (a.id === AUTHORITATIVE_MOCK_ID && b.id !== AUTHORITATIVE_MOCK_ID) return -1;
    if (b.id === AUTHORITATIVE_MOCK_ID && a.id !== AUTHORITATIVE_MOCK_ID) return 1;
    return 0;
  });
}

let cachedCatalog: BankCatalog | null = null;
const cachedBanks = new Map<string, ExamBank>();

export async function loadCatalog(signal?: AbortSignal): Promise<BankCatalog> {
  if (cachedCatalog) return cachedCatalog;
  const res = await fetch('/banks/catalog.json', {
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    throw new Error(`加载题库目录失败 (HTTP ${res.status})`);
  }
  const raw = (await res.json()) as BankCatalog;
  const subjects = (raw.subjects ?? []).map((subj) => ({
    ...subj,
    banks: sortCatalogBanks(subj.banks ?? []),
  }));
  cachedCatalog = { version: raw.version ?? 2, subjects };
  return cachedCatalog;
}

export async function loadExamBankByFile(
  fileUrl: string,
  signal?: AbortSignal
): Promise<ExamBank> {
  const res = await fetch(fileUrl, {
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    throw new Error(`加载题库失败 (HTTP ${res.status})`);
  }
  const bank = (await res.json()) as ExamBank;
  cachedBanks.set(bank.id, bank);
  return bank;
}

export async function loadExamBankById(
  examId: string,
  signal?: AbortSignal
): Promise<ExamBank> {
  const cached = cachedBanks.get(examId);
  if (cached) return cached;

  const catalog = await loadCatalog(signal);
  for (const subj of catalog.subjects) {
    const match = subj.banks.find((b) => b.id === examId);
    if (match) {
      return loadExamBankByFile(match.file, signal);
    }
  }

  return loadExamBankByFile(`/banks/${encodeURIComponent(examId)}.json`, signal);
}

export function resolveBankTitleFromCatalog(
  examId: string | null,
  catalog: BankCatalog | null
): string {
  if (!examId) return '';
  if (catalog) {
    for (const subj of catalog.subjects) {
      const found = subj.banks.find((b) => b.id === examId);
      if (found) return found.title;
    }
  }
  return examId;
}

export function formatCorrectAnswerText(question: Question): string {
  const qType = normalizeQuestionType(question.type);
  const raw = question.correctAnswer;

  if (qType === 'judge') {
    const token = (Array.isArray(raw) ? raw[0] : raw) ?? '';
    const norm = String(token).trim().toUpperCase();
    if (norm === 'T' || norm === 'TRUE' || norm === '对' || norm === '正确') return '正确';
    if (norm === 'F' || norm === 'FALSE' || norm === '错' || norm === '错误') return '错误';
    return String(token);
  }

  if (qType === 'multi') {
    const list = Array.isArray(raw) ? raw : [String(raw ?? '')];
    return list
      .map((k) => String(k).trim().toUpperCase())
      .filter(Boolean)
      .join('、');
  }

  if (qType === 'blank') {
    const list = Array.isArray(raw) ? raw : [String(raw ?? '')];
    return list.map((s) => String(s)).join('；');
  }

  if (Array.isArray(raw)) {
    return raw.join('、');
  }
  return String(raw ?? '');
}
