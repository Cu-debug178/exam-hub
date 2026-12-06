import type {
  AdminGlobalConfig,
  ExamBank,
  ExamBlueprint,
  Question,
  QuestionType,
} from '../../shared/types';
import { invalidateBankCache } from './banks';

export interface AdminMeResponse {
  authenticated: boolean;
  authMode: 'secret' | 'user' | null;
  label: string | null;
  admin: { id: number; username: string; displayName: string; role: string } | null;
  secretConfigured: boolean;
}

export interface AdminOverviewStats {
  totalSubjects: number;
  totalBanks: number;
  totalQuestions: number;
  overriddenBanks: number;
  totalUsers: number;
  totalProgressRows: number;
  totalQuestionStates: number;
  totalMistakeMarks: number;
  totalMasteredMarks: number;
  activeSessions: number;
}

export interface AdminTopMistakeItem {
  bankId: string;
  bankTitle: string;
  qid: string;
  type: QuestionType;
  topic: string;
  stem: string;
  mistakeCount: number;
  totalAttempts: number;
  lastUpdatedAt: number | null;
}

export interface AdminUserRow {
  id: number;
  username: string;
  displayName: string;
  role: string;
  createdAt: string;
  syncedExams: number;
  questionStates: number;
  mistakeCount: number;
  masteredCount: number;
  lastSyncAt: number | null;
}

export interface AdminOverviewResponse {
  authMode: 'secret' | 'user';
  stats: AdminOverviewStats;
  topMistakes: AdminTopMistakeItem[];
  users: AdminUserRow[];
}

export interface AdminCatalogBankItem {
  id: string;
  subjectId: string;
  title: string;
  file: string;
  questionCount: number;
  typeCounts?: Partial<Record<QuestionType, number>>;
  hasExamBlueprint?: boolean;
  hidden: boolean;
  isOverridden: boolean;
  overrideVersion: number | null;
  overrideUpdatedAt: number | null;
  overrideUpdatedBy: string | null;
  hasStaticFallback: boolean;
  historyCount: number;
  topics: string[];
  hiddenTopics: string[];
}

export interface AdminCatalogSubjectItem {
  id: string;
  name: string;
  shortName: string;
  description: string;
  hidden: boolean;
  banks: AdminCatalogBankItem[];
}

export interface AdminCatalogResponse {
  subjects: AdminCatalogSubjectItem[];
  config: AdminGlobalConfig;
}

export interface AdminBankHistoryItem {
  id: number;
  bankId: string;
  version: number;
  questionCount: number;
  summary: string;
  createdAt: number;
}

export interface AdminBankDetailResponse {
  bank: ExamBank;
  isOverridden: boolean;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  hasStaticFallback: boolean;
  history: AdminBankHistoryItem[];
}

export interface AdminQuestionSearchItem {
  bankId: string;
  bankTitle: string;
  subjectId: string;
  question: Question;
}

export interface AdminQuestionSearchResponse {
  total: number;
  items: AdminQuestionSearchItem[];
  facets: {
    topics: string[];
    tags: string[];
  };
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `请求失败 (HTTP ${res.status})`;
    throw new Error(errMsg);
  }

  return data as T;
}

export function fetchAdminMe(): Promise<AdminMeResponse> {
  return requestJson<AdminMeResponse>('/api/admin/me');
}

export function loginAdmin(secret: string): Promise<{ ok: boolean; authenticated: boolean }> {
  return requestJson('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ secret }),
  });
}

export function logoutAdmin(): Promise<{ ok: boolean }> {
  return requestJson('/api/admin/logout', { method: 'POST' });
}

export function fetchAdminOverview(): Promise<AdminOverviewResponse> {
  return requestJson<AdminOverviewResponse>('/api/admin/overview');
}

export function fetchAdminCatalog(): Promise<AdminCatalogResponse> {
  return requestJson<AdminCatalogResponse>('/api/admin/catalog');
}

export async function saveAdminConfig(config: AdminGlobalConfig): Promise<{ ok: boolean; config: AdminGlobalConfig }> {
  const res = await requestJson<{ ok: boolean; config: AdminGlobalConfig }>('/api/admin/config', {
    method: 'PUT',
    body: JSON.stringify(config),
  });
  invalidateBankCache();
  return res;
}

export function fetchAdminBankDetail(bankId: string): Promise<AdminBankDetailResponse> {
  return requestJson<AdminBankDetailResponse>(`/api/admin/banks/${encodeURIComponent(bankId)}`);
}

export async function uploadAdminBank(
  bankId: string,
  bank: ExamBank,
  summary = '后台上传覆盖题库'
): Promise<{ ok: boolean; bank: ExamBank; version: number; history: AdminBankHistoryItem[] }> {
  const res = await requestJson<{
    ok: boolean;
    bank: ExamBank;
    version: number;
    history: AdminBankHistoryItem[];
  }>(`/api/admin/banks/${encodeURIComponent(bankId)}`, {
    method: 'PUT',
    body: JSON.stringify({ bank, summary }),
  });
  invalidateBankCache(bankId);
  return res;
}

export async function rollbackAdminBank(
  bankId: string,
  historyId: number
): Promise<{ ok: boolean; bank: ExamBank; version: number; history: AdminBankHistoryItem[] }> {
  const res = await requestJson<{
    ok: boolean;
    bank: ExamBank;
    version: number;
    history: AdminBankHistoryItem[];
  }>(`/api/admin/banks/${encodeURIComponent(bankId)}/rollback`, {
    method: 'POST',
    body: JSON.stringify({ historyId }),
  });
  invalidateBankCache(bankId);
  return res;
}

export async function restoreStaticAdminBank(
  bankId: string
): Promise<{ ok: boolean; restoredStatic: boolean }> {
  const res = await requestJson<{ ok: boolean; restoredStatic: boolean }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/override`,
    { method: 'DELETE' }
  );
  invalidateBankCache(bankId);
  return res;
}

export function searchAdminQuestions(params: {
  bankId?: string;
  topic?: string;
  type?: string;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
}): Promise<AdminQuestionSearchResponse> {
  const qs = new URLSearchParams();
  if (params.bankId) qs.set('bankId', params.bankId);
  if (params.topic) qs.set('topic', params.topic);
  if (params.type) qs.set('type', params.type);
  if (params.tag) qs.set('tag', params.tag);
  if (params.q) qs.set('q', params.q);
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestJson<AdminQuestionSearchResponse>(`/api/admin/questions${suffix}`);
}

export async function createAdminQuestion(
  bankId: string,
  question: Question
): Promise<{ ok: boolean; question: Question; version: number }> {
  const res = await requestJson<{ ok: boolean; question: Question; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions`,
    {
      method: 'POST',
      body: JSON.stringify(question),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function updateAdminQuestion(
  bankId: string,
  originalQid: string,
  question: Question
): Promise<{ ok: boolean; question: Question; version: number }> {
  const res = await requestJson<{ ok: boolean; question: Question; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions/${encodeURIComponent(originalQid)}`,
    {
      method: 'PUT',
      body: JSON.stringify(question),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function deleteAdminQuestion(
  bankId: string,
  qid: string
): Promise<{ ok: boolean; deletedQid: string; version: number }> {
  const res = await requestJson<{ ok: boolean; deletedQid: string; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions/${encodeURIComponent(qid)}`,
    { method: 'DELETE' }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function saveAdminBlueprint(
  bankId: string,
  examBlueprint: ExamBlueprint | null
): Promise<{ ok: boolean; examBlueprint: ExamBlueprint | null; version: number }> {
  const res = await requestJson<{ ok: boolean; examBlueprint: ExamBlueprint | null; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/blueprint`,
    {
      method: 'PUT',
      body: JSON.stringify({ examBlueprint }),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export function fetchAdminUsers(): Promise<{ users: AdminUserRow[] }> {
  return requestJson<{ users: AdminUserRow[] }>('/api/admin/users');
}

export function resetAdminUserProgress(
  userId: number
): Promise<{ ok: boolean; userId: number; username: string; clearedStates: number }> {
  return requestJson(`/api/admin/users/${encodeURIComponent(String(userId))}/reset`, {
    method: 'POST',
  });
}
