import {
  ADMIN_PERMISSIONS,
  type AdminGlobalConfig,
  type AdminPermission,
  type MockSourceConfig,
  type QuestionHiddenReason,
} from './types';

const VALID_PERMISSIONS: ReadonlySet<string> = new Set(ADMIN_PERMISSIONS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean)
    )
  );
}

function normalizeStringListMap(raw: unknown): Record<string, string[]> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (!cleanKey || !Array.isArray(list)) continue;
    const cleanItems = normalizeStringList(list);
    if (cleanItems.length > 0) {
      out[cleanKey] = cleanItems;
    }
  }
  return out;
}

/** 归一化单题隐藏映射（bankId -> 去重非空 qid[]），忽略空桶。 */
export function normalizeHiddenQuestions(raw: unknown): Record<string, string[]> {
  return normalizeStringListMap(raw);
}

/** 归一化「科目密钥仅保护隐藏项」列表（去重非空 subjectId[]）。 */
export function normalizePartialKeySubjects(raw: unknown): string[] {
  return normalizeStringList(raw);
}

/**
 * 归一化管理员细粒度权限列表：接受字符串数组或 SQLite 存的 JSON 字符串，
 * 过滤未知权限并按 ADMIN_PERMISSIONS 固定顺序去重输出。
 */
export function normalizeAdminPermissions(raw: unknown): AdminPermission[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set<AdminPermission>();
  for (const item of list) {
    if (typeof item === 'string' && VALID_PERMISSIONS.has(item)) {
      seen.add(item as AdminPermission);
    }
  }
  return ADMIN_PERMISSIONS.filter((perm) => seen.has(perm));
}

export type HiddenRulesConfig = Pick<
  AdminGlobalConfig,
  'hiddenSubjects' | 'hiddenBanks' | 'hiddenTopics' | 'hiddenQuestions'
>;

/**
 * 判定单题是否命中后台隐藏规则，返回最具体的命中层级（question > topic > bank > subject）；
 * 未命中任何隐藏规则时返回 null。
 */
export function getQuestionHiddenReason(
  config: HiddenRulesConfig | null | undefined,
  subjectId: string,
  bankId: string,
  topic: string,
  qid: string
): QuestionHiddenReason | null {
  if (!config) return null;
  const cleanSubject = subjectId.trim();
  const cleanBank = bankId.trim();
  const cleanTopic = (topic ?? '').trim();
  const cleanQid = qid.trim();

  if (cleanBank && cleanQid && config.hiddenQuestions?.[cleanBank]?.includes(cleanQid)) {
    return 'question';
  }
  if (
    cleanTopic &&
    (config.hiddenTopics?.['*']?.includes(cleanTopic) ||
      (cleanBank && config.hiddenTopics?.[cleanBank]?.includes(cleanTopic)))
  ) {
    return 'topic';
  }
  if (cleanBank && config.hiddenBanks?.includes(cleanBank)) {
    return 'bank';
  }
  if (cleanSubject && config.hiddenSubjects?.includes(cleanSubject)) {
    return 'subject';
  }
  return null;
}

/**
 * 判定某题库是否受任一隐藏规则影响（整科/整库/全局章节/本库章节/本库单题）。
 * 返回 true 时该题库不能直出静态 JSON，必须经 Worker 过滤或按权限隔离下发。
 */
export function isBankAffectedByHiddenRules(
  config: HiddenRulesConfig | null | undefined,
  subjectId: string,
  bankId: string
): boolean {
  if (!config) return false;
  const cleanSubject = subjectId.trim();
  const cleanBank = bankId.trim();

  if (cleanSubject && config.hiddenSubjects?.includes(cleanSubject)) return true;
  if (cleanBank && config.hiddenBanks?.includes(cleanBank)) return true;
  if ((config.hiddenTopics?.['*']?.length ?? 0) > 0) return true;
  if (cleanBank && (config.hiddenTopics?.[cleanBank]?.length ?? 0) > 0) return true;
  if (cleanBank && (config.hiddenQuestions?.[cleanBank]?.length ?? 0) > 0) return true;
  return false;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const left = normalizeStringList(a).sort();
  const right = normalizeStringList(b).sort();
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameStringListMap(a: unknown, b: unknown): boolean {
  const left = normalizeStringListMap(a);
  const right = normalizeStringListMap(b);
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let i = 0; i < leftKeys.length; i++) {
    const key = leftKeys[i];
    if (key !== rightKeys[i]) return false;
    if (!sameStringSet(left[key], right[key])) return false;
  }
  return true;
}

function normalizeSubjectNames(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [id, name] of Object.entries(raw)) {
    const cleanId = id.trim();
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    if (cleanId && cleanName) out[cleanId] = cleanName;
  }
  return out;
}

function normalizeMockSources(
  raw: Record<string, MockSourceConfig> | undefined
): Record<string, { enabledBankIds: string[]; disabledTopics: string[] }> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, { enabledBankIds: string[]; disabledTopics: string[] }> = {};
  for (const [subjectId, cfg] of Object.entries(raw)) {
    const cleanSubj = subjectId.trim();
    if (!cleanSubj || !isPlainRecord(cfg)) continue;
    const enabledBankIds = normalizeStringList(cfg.enabledBankIds).sort();
    const disabledTopics = normalizeStringList(cfg.disabledTopics).sort();
    if (enabledBankIds.length > 0 || disabledTopics.length > 0) {
      out[cleanSubj] = { enabledBankIds, disabledTopics };
    }
  }
  return out;
}

/**
 * 检查两份后台配置在隐藏相关字段上是否存在差异（用于 PUT /api/admin/config 的 bank:hide 字段级鉴权）：
 * hiddenSubjects / hiddenBanks / hiddenTopics / hiddenQuestions / partialKeySubjects。
 */
export function hasHiddenConfigDiff(prev: AdminGlobalConfig, next: AdminGlobalConfig): boolean {
  if (!sameStringSet(prev.hiddenSubjects, next.hiddenSubjects)) return true;
  if (!sameStringSet(prev.hiddenBanks, next.hiddenBanks)) return true;
  if (!sameStringListMap(prev.hiddenTopics, next.hiddenTopics)) return true;
  if (!sameStringListMap(prev.hiddenQuestions, next.hiddenQuestions)) return true;
  if (!sameStringSet(prev.partialKeySubjects ?? [], next.partialKeySubjects ?? [])) return true;
  return false;
}

/**
 * 检查两份后台配置在非隐藏字段上是否存在差异（用于 PUT /api/admin/config 的 bank:edit 字段级鉴权）：
 * defaultMockSources / preloadBankId / subjectNames。
 */
export function hasNonHiddenConfigDiff(prev: AdminGlobalConfig, next: AdminGlobalConfig): boolean {
  const prevPreload = typeof prev.preloadBankId === 'string' ? prev.preloadBankId.trim() || null : null;
  const nextPreload = typeof next.preloadBankId === 'string' ? next.preloadBankId.trim() || null : null;
  if (prevPreload !== nextPreload) return true;

  const prevNames = normalizeSubjectNames(prev.subjectNames);
  const nextNames = normalizeSubjectNames(next.subjectNames);
  const prevNameKeys = Object.keys(prevNames).sort();
  const nextNameKeys = Object.keys(nextNames).sort();
  if (prevNameKeys.length !== nextNameKeys.length) return true;
  for (let i = 0; i < prevNameKeys.length; i++) {
    const key = prevNameKeys[i];
    if (key !== nextNameKeys[i] || prevNames[key] !== nextNames[key]) return true;
  }

  const prevSources = normalizeMockSources(prev.defaultMockSources);
  const nextSources = normalizeMockSources(next.defaultMockSources);
  const prevSourceKeys = Object.keys(prevSources).sort();
  const nextSourceKeys = Object.keys(nextSources).sort();
  if (prevSourceKeys.length !== nextSourceKeys.length) return true;
  for (let i = 0; i < prevSourceKeys.length; i++) {
    const key = prevSourceKeys[i];
    if (key !== nextSourceKeys[i]) return true;
    if (!sameStringSet(prevSources[key].enabledBankIds, nextSources[key].enabledBankIds)) return true;
    if (!sameStringSet(prevSources[key].disabledTopics, nextSources[key].disabledTopics)) return true;
  }

  return false;
}
