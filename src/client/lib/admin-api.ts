import type {
  AdminAiOverview,
  AdminBackupStatus,
  AdminBankBaseVersion,
  SubjectKeyOverview,
  LimitedKeyView,
  AdminFeatureFlagsResponse,
  AdminFeedbackItem,
  AdminFeedbackSummary,
  AdminGlobalConfig,
  AdminTelemetryResponse,
  AiLimits,
  AnnouncementKind,
  AnnouncementLevel,
  AnnouncementRecord,
  AnnouncementStatus,
  BackupConfig,
  BackupProviderResult,
  BackupReplayResult,
  BankLoadMode,
  ExamBank,
  ExamBlueprint,
  FeatureFlagKey,
  FeedbackItem,
  FeedbackPage,
  FeedbackStatus,
  FeedbackType,
  FullBackupStatus,
  Question,
  QuestionType,
} from '../../shared/types';
import { invalidateBankCache } from './banks';
import { requestJson } from './request-json';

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
  activeAnnouncements?: number;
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
  /** 仅 `/api/admin/users` 返回；概览接口中的用户列表不含此字段。 */
  activeSessions?: number;
  lastSyncAt: number | null;
}

export interface AdminActivityDay {
  /** 当日 00:00（UTC+8）对应的毫秒时间戳 */
  dayStart: number;
  records: number;
  users: number;
}

export interface AdminUserExamBreakdown {
  examId: string;
  examTitle: string;
  bankQuestionCount: number | null;
  total: number;
  correct: number;
  mistakes: number;
  mastered: number;
  lastUpdatedAt: number | null;
}

export interface AdminUserDetailResponse {
  user: { id: number; username: string; displayName: string; role: string; createdAt: string };
  activeSessions: number;
  resume: {
    examId: string | null;
    examTitle: string | null;
    mode: string | null;
    qid: string | null;
    updatedAt: number;
  } | null;
  exams: AdminUserExamBreakdown[];
}

export type D1BudgetLevel = 0 | 1 | 2 | 3;

export interface D1BudgetSummary {
  level: D1BudgetLevel;
  rowsRead: number;
  rowsWritten: number;
  readLimit: number;
  writeLimit: number;
  readRatio: number;
  writeRatio: number;
  exhausted: boolean;
  adminReserved: boolean;
  exhaustedThreshold: number;
  date: string;
  updatedAt?: number;
}

export interface AdminD1BudgetResponse {
  d1Budget: D1BudgetSummary;
  kvBound: boolean;
  thresholds: {
    level1: number;
    level2: number;
    exhausted: number;
  };
}

export interface AdminD1BudgetUpdatePayload {
  level?: D1BudgetLevel | null;
  rowsRead?: number;
  rowsWritten?: number;
  readLimit?: number;
  writeLimit?: number;
}

export interface AdminForceReloadCommand {
  id: string;
  issuedAt: number;
  reason: string;
  issuedBy: string;
}

export interface AdminForceReloadSummary {
  totalReported: number;
  savedOkCount: number;
  savedFailedCount: number;
}

export interface AdminForceReloadReport {
  commandId: string;
  savedOk: boolean;
  errorMessage: string | null;
  page: string;
  examId: string | null;
  mode: string | null;
  qid: string | null;
  userId: number | null;
  username: string | null;
  clientId: string;
  reportedAt: number;
}

export interface AdminForceReloadResponse {
  command: AdminForceReloadCommand | null;
  summary: AdminForceReloadSummary;
  reports: AdminForceReloadReport[];
}

export interface AdminOverviewResponse {
  authMode: 'secret' | 'user';
  stats: AdminOverviewStats;
  topMistakes: AdminTopMistakeItem[];
  activity?: AdminActivityDay[];
  users: AdminUserRow[];
  d1Budget?: D1BudgetSummary;
}

export interface AdminCatalogBankItem {
  baseVersion: AdminBankBaseVersion;
  id: string;
  subjectId: string;
  title: string;
  file: string;
  loadMode: BankLoadMode;
  contentVersion: string;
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
  widgetKeys?: string[];
}

export interface AdminCatalogSubjectItem {
  id: string;
  name: string;
  shortName: string;
  description: string;
  hidden: boolean;
  /** 密钥隐藏状态（服务端只下发状态，不下发密钥）。 */
  hasKey: boolean;
  keyWeak: boolean;
  keyUpdatedAt: number | null;
  banks: AdminCatalogBankItem[];
}

export interface AdminCatalogResponse {
  configVersion: number;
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
  baseVersion: AdminBankBaseVersion;
  bank: ExamBank;
  isOverridden: boolean;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
  hasStaticFallback: boolean;
  history: AdminBankHistoryItem[];
}

export interface AdminQuestionSearchItem {
  baseVersion: AdminBankBaseVersion;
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
    examTags: string[];
    tags: string[];
  };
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

export function fetchAdminD1Budget(): Promise<AdminD1BudgetResponse> {
  return requestJson<AdminD1BudgetResponse>('/api/admin/budget');
}

export function updateAdminD1Budget(
  payload: AdminD1BudgetUpdatePayload
): Promise<{ ok: boolean; d1Budget: D1BudgetSummary }> {
  return requestJson<{ ok: boolean; d1Budget: D1BudgetSummary }>('/api/admin/budget', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function fetchAdminForceReload(): Promise<AdminForceReloadResponse> {
  return requestJson<AdminForceReloadResponse>('/api/admin/force-reload');
}

export function triggerAdminForceReload(
  reason?: string
): Promise<{ ok: boolean; command: AdminForceReloadCommand }> {
  return requestJson<{ ok: boolean; command: AdminForceReloadCommand }>(
    '/api/admin/force-reload',
    {
      method: 'POST',
      body: JSON.stringify({ reason: reason?.trim() ?? '' }),
    }
  );
}

export function fetchAdminCatalog(): Promise<AdminCatalogResponse> {
  return requestJson<AdminCatalogResponse>('/api/admin/catalog');
}

export async function saveAdminConfig(config: AdminGlobalConfig, baseVersion: number) {
  const res = await requestJson<{ ok: boolean; config: AdminGlobalConfig; configVersion: number }>('/api/admin/config', {
    method: 'PUT',
    body: JSON.stringify({ ...config, baseVersion }),
  });
  invalidateBankCache();
  return res;
}

export function fetchAdminKeys() {
  return requestJson<{ subjects: SubjectKeyOverview[] }>('/api/admin/subject-keys');
}

async function keyAction<T = { ok: true }>(id: string, path: string, method: string, body?: object) {
  const result = await requestJson<T>('/api/admin/subjects/' + encodeURIComponent(id) + '/' + path,
    { method, body: body ? JSON.stringify(body) : undefined });
  invalidateBankCache();
  return result;
}

export const setAdminSubjectKey = (id: string, key: string, keep: boolean | number[], expectedUpdatedAt: number | null) =>
  keyAction(id, 'key', 'PUT', { key, keep, expectedUpdatedAt });
export const clearAdminSubjectKey = (id: string) => keyAction(id, 'key', 'DELETE');
export const revokeAllActivations = (id: string) => keyAction(id, 'key/revoke-all', 'POST');
export const retireLegacyActivations = (id: string) => keyAction(id, 'key/retire-legacy', 'POST');
export const revokeLimitedKey = (id: string, kid: string) =>
  keyAction(id, 'limited-keys/' + encodeURIComponent(kid), 'DELETE');
export const createLimitedKey = (id: string, maxUses: number, expiresInDays?: number, label?: string) =>
  keyAction<{ plaintext: string; limitedKey: LimitedKeyView }>(id, 'limited-keys', 'POST', { maxUses, expiresInDays, label });

export function fetchAdminBankDetail(bankId: string): Promise<AdminBankDetailResponse> {
  return requestJson<AdminBankDetailResponse>(`/api/admin/banks/${encodeURIComponent(bankId)}`);
}

export async function uploadAdminBank(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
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
    body: JSON.stringify({ baseVersion, bank, summary }),
  });
  invalidateBankCache(bankId);
  return res;
}

export async function rollbackAdminBank(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  historyId: number
): Promise<{ ok: boolean; bank: ExamBank; version: number; history: AdminBankHistoryItem[] }> {
  const res = await requestJson<{
    ok: boolean;
    bank: ExamBank;
    version: number;
    history: AdminBankHistoryItem[];
  }>(`/api/admin/banks/${encodeURIComponent(bankId)}/rollback`, {
    method: 'POST',
    body: JSON.stringify({ baseVersion, historyId }),
  });
  invalidateBankCache(bankId);
  return res;
}

export async function restoreStaticAdminBank(
  bankId: string,
  baseVersion: AdminBankBaseVersion
): Promise<{ ok: boolean; restoredStatic: boolean }> {
  const res = await requestJson<{ ok: boolean; restoredStatic: boolean }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/override`,
    { method: 'DELETE', body: JSON.stringify({ baseVersion }) }
  );
  invalidateBankCache(bankId);
  return res;
}

export function searchAdminQuestions(params: {
  bankId?: string;
  topic?: string;
  type?: string;
  examTag?: string;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
}): Promise<AdminQuestionSearchResponse> {
  const qs = new URLSearchParams();
  if (params.bankId) qs.set('bankId', params.bankId);
  if (params.topic) qs.set('topic', params.topic);
  if (params.type) qs.set('type', params.type);
  if (params.examTag) qs.set('examTag', params.examTag);
  if (params.tag) qs.set('tag', params.tag);
  if (params.q) qs.set('q', params.q);
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestJson<AdminQuestionSearchResponse>(`/api/admin/questions${suffix}`);
}

export type AdminQuestionBulkAction =
  | { action: 'delete'; qids: string[] }
  | { action: 'set_exam_tag'; qids: string[]; examTag: string }
  | { action: 'set_topic'; qids: string[]; topic: string };

export async function bulkUpdateAdminQuestions(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  payload: AdminQuestionBulkAction
): Promise<{ ok: boolean; affected: number; version: number }> {
  const res = await requestJson<{ ok: boolean; affected: number; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions/bulk`,
    {
      method: 'POST',
      body: JSON.stringify({ ...payload, baseVersion }),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function createAdminQuestion(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  question: Question
): Promise<{ ok: boolean; question: Question; version: number }> {
  const res = await requestJson<{ ok: boolean; question: Question; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions`,
    {
      method: 'POST',
      body: JSON.stringify({ ...question, baseVersion }),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function updateAdminQuestion(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  originalQid: string,
  question: Question
): Promise<{ ok: boolean; question: Question; version: number }> {
  const res = await requestJson<{ ok: boolean; question: Question; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions/${encodeURIComponent(originalQid)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ ...question, baseVersion }),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function deleteAdminQuestion(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  qid: string
): Promise<{ ok: boolean; deletedQid: string; version: number }> {
  const res = await requestJson<{ ok: boolean; deletedQid: string; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/questions/${encodeURIComponent(qid)}`,
    { method: 'DELETE', body: JSON.stringify({ baseVersion }) }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function saveAdminBlueprint(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  examBlueprint: ExamBlueprint | null
): Promise<{ ok: boolean; examBlueprint: ExamBlueprint | null; version: number }> {
  const res = await requestJson<{ ok: boolean; examBlueprint: ExamBlueprint | null; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/blueprint`,
    {
      method: 'PUT',
      body: JSON.stringify({ baseVersion, examBlueprint }),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export async function saveAdminBankWidgets(
  bankId: string,
  baseVersion: AdminBankBaseVersion,
  widgets: Record<string, unknown> | null
): Promise<{ ok: boolean; widgets: Record<string, unknown> | null; version: number }> {
  const res = await requestJson<{ ok: boolean; widgets: Record<string, unknown> | null; version: number }>(
    `/api/admin/banks/${encodeURIComponent(bankId)}/widgets`,
    {
      method: 'PUT',
      body: JSON.stringify({ baseVersion, widgets }),
    }
  );
  invalidateBankCache(bankId);
  return res;
}

export function fetchAdminUsers(keyword = ''): Promise<{ users: AdminUserRow[]; total?: number }> {
  const q = keyword.trim();
  return requestJson<{ users: AdminUserRow[]; total?: number }>(
    q ? `/api/admin/users?q=${encodeURIComponent(q)}` : '/api/admin/users'
  );
}

export function resetAdminUserProgress(
  userId: number
): Promise<{ ok: boolean; userId: number; username: string; clearedStates: number }> {
  return requestJson(`/api/admin/users/${encodeURIComponent(String(userId))}/reset`, {
    method: 'POST',
  });
}

export function fetchAdminUserDetail(userId: number): Promise<AdminUserDetailResponse> {
  return requestJson<AdminUserDetailResponse>(`/api/admin/users/${encodeURIComponent(String(userId))}`);
}

export function revokeAdminUserSessions(
  userId: number
): Promise<{ ok: boolean; userId: number; username: string; revoked: number }> {
  return requestJson(`/api/admin/users/${encodeURIComponent(String(userId))}/sessions/revoke`, {
    method: 'POST',
  });
}

export interface AdminPasswordResetCodeResponse {
  ok: boolean;
  userId: number;
  username: string;
  /** 明文重置码，仅在生成时返回一次 */
  code: string;
  expiresAt: number;
  createdAt: number;
}

export function createAdminPasswordResetCode(
  userId: number
): Promise<AdminPasswordResetCodeResponse> {
  return requestJson(`/api/admin/users/${encodeURIComponent(String(userId))}/password-reset-code`, {
    method: 'POST',
  });
}

export interface AdminAnnouncementPayload {
  title: string;
  content: string;
  kind: AnnouncementKind;
  level: AnnouncementLevel;
  targetScope: string;
  status: AnnouncementStatus;
  pinned: boolean;
  dismissible: boolean;
  actionLabel?: string | null;
  actionUrl?: string | null;
  startsAt?: number | null;
  expiresAt?: number | null;
  repush?: boolean;
}

export interface AdminAnnouncementsResponse {
  serverTime: number;
  announcements: AnnouncementRecord[];
  activeCount: number;
}

export function fetchAdminAnnouncements(): Promise<AdminAnnouncementsResponse> {
  return requestJson<AdminAnnouncementsResponse>('/api/admin/announcements');
}

export function createAdminAnnouncement(
  payload: AdminAnnouncementPayload
): Promise<{ ok: boolean; announcement: AnnouncementRecord }> {
  return requestJson('/api/admin/announcements', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateAdminAnnouncement(
  id: number,
  payload: AdminAnnouncementPayload
): Promise<{ ok: boolean; announcement: AnnouncementRecord }> {
  return requestJson(`/api/admin/announcements/${encodeURIComponent(String(id))}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function repushAdminAnnouncement(
  id: number
): Promise<{ ok: boolean; announcement: AnnouncementRecord }> {
  return requestJson(`/api/admin/announcements/${encodeURIComponent(String(id))}/repush`, {
    method: 'POST',
  });
}

export function deleteAdminAnnouncement(
  id: number
): Promise<{ ok: boolean; deletedId: number }> {
  return requestJson(`/api/admin/announcements/${encodeURIComponent(String(id))}`, {
    method: 'DELETE',
  });
}

export function fetchAdminTelemetry(days = 14): Promise<AdminTelemetryResponse> {
  const qs = new URLSearchParams({ days: String(days) });
  return requestJson<AdminTelemetryResponse>(`/api/admin/telemetry?${qs.toString()}`);
}

export function fetchAdminAiOverview(): Promise<AdminAiOverview> {
  return requestJson<AdminAiOverview>('/api/admin/ai/overview');
}

export function updateAdminAiDefaults(
  defaults: AiLimits
): Promise<{ ok: boolean; defaults: AiLimits }> {
  return requestJson<{ ok: boolean; defaults: AiLimits }>('/api/admin/ai/defaults', {
    method: 'PUT',
    body: JSON.stringify(defaults),
  });
}

export function updateAdminAiUserQuota(
  userId: number,
  overrides: { ask: number | null; grade: number | null; explain: number | null }
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(
    `/api/admin/ai/quota/${encodeURIComponent(String(userId))}`,
    {
      method: 'PUT',
      body: JSON.stringify(overrides),
    }
  );
}

export function fetchAdminBackup() {
  return requestJson<AdminBackupStatus>('/api/admin/backup');
}

export function fetchFullBackup() {
  return requestJson<FullBackupStatus>('/api/admin/backup/full');
}

export function startFullBackup(config: BackupConfig) {
  return requestJson<FullBackupStatus>('/api/admin/backup/full', {
    method: 'POST', body: JSON.stringify(config),
  });
}

export function saveAdminBackupConfig(config: BackupConfig) {
  return requestJson<BackupConfig>('/api/admin/backup/config', {
    method: 'PUT', body: JSON.stringify(config),
  });
}

export function testAdminBackup(name: string) {
  return requestJson<BackupProviderResult>('/api/admin/backup/test', {
    method: 'POST', body: JSON.stringify({ name }),
  });
}

export function replayAdminBackup(cursor: string | null) {
  const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
  return requestJson<BackupReplayResult & { cursor: string | null }>('/api/admin/backup/replay' + query, {
    method: 'POST',
  });
}

export function fetchAdminFeatureFlags(): Promise<AdminFeatureFlagsResponse> {
  return requestJson<AdminFeatureFlagsResponse>('/api/admin/features');
}

export function updateAdminFeatureFlag(
  key: FeatureFlagKey,
  enabled: boolean
): Promise<{ ok: boolean } & AdminFeatureFlagsResponse> {
  return requestJson<{ ok: boolean } & AdminFeatureFlagsResponse>(
    `/api/admin/features/${encodeURIComponent(key)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }
  );
}

export function fetchAdminFeedback(
  type: FeedbackType | '', status: FeedbackStatus | '', page: number, signal: AbortSignal
): Promise<FeedbackPage<AdminFeedbackSummary>> {
  // 空筛选项必须省略，服务端把显式空串视为非法枚举值。
  const params = new URLSearchParams({ page: String(page) });
  if (type) params.set('type', type);
  if (status) params.set('status', status);
  return requestJson('/api/admin/feedback?' + params, { signal });
}

export function fetchAdminFeedbackDetail(id: number, signal: AbortSignal): Promise<{ item: AdminFeedbackItem }> {
  return requestJson('/api/admin/feedback/' + id, { signal });
}

export function updateAdminFeedback(
  id: number, changes: { status?: FeedbackStatus; reply?: string }
): Promise<{ item: FeedbackItem }> {
  return requestJson('/api/admin/feedback/' + id, { method: 'PUT', body: JSON.stringify(changes) });
}
