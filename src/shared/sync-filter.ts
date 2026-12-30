import { FILTER_QUESTION_TYPES } from './types';
import type {
  FilterConfig,
  FilterQuestionType,
  MasteryThreshold,
  PracticeOrder,
  ShelfSortMode,
  ShelfViewMode,
  ShortcutAction,
  ShortcutMap,
} from './types';
import { isMember, isPlainObject, MAX_ID_LENGTH, type ValidationResult } from './validation';

const QUESTION_TYPES = new Set<FilterQuestionType>(FILTER_QUESTION_TYPES);
const PRACTICE_ORDERS = new Set<PracticeOrder>(['by-type', 'by-type-topic', 'random']);
const SHELF_SORT_MODES = new Set<ShelfSortMode>(['recent', 'custom', 'default']);
const SHELF_VIEW_MODES = new Set<ShelfViewMode>(['carousel', 'spines', 'stack']);
const MAX_SHELF_IDS = 64;
const MASTERY_THRESHOLDS = new Set<MasteryThreshold>([0, 1, 2, 3]);
const SHORTCUT_ACTIONS = new Set<ShortcutAction>([
  'opt1', 'opt2', 'opt3', 'opt4', 'opt5', 'opt6', 'submitOrNext', 'next', 'prev',
  'toggleAnswer', 'toggleMistake', 'toggleMastered', 'selfCorrect', 'selfWrong', 'questionLabels', 'search', 'help',
]);

const MAX_TOPICS = 200;
const MAX_BATCH_SIZE = 9999;
const MAX_SHORTCUT_KEY_LENGTH = 24;
const defaults = {
  masteryThreshold: 2,
  batchSize: 10,
  practiceOrder: 'by-type',
  crossDeviceResume: true,
  autoNextOnCorrect: true,
  shuffleOptions: true,
  judgeFalseOnly: false,
  showAnalysis: true,
  showAiExplainButton: true,
  cursorGlow: true,
  widgetsEnabled: false,
  shelfSortMode: 'recent',
} as const;

export function defaultFilter(): FilterConfig {
  return { includeTypes: [], excludeTypes: [], examTags: [], topics: [], skipMastered: false, ...defaults };
}

function questionTypes(value: unknown, field: string): ValidationResult<FilterQuestionType[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: `settings.filter.${field} 必须为数组` };
  }
  const unique = new Set<FilterQuestionType>();
  for (const item of value) {
    if (!isMember(QUESTION_TYPES, item)) {
      return { ok: false, error: `settings.filter.${field} 包含无效题型` };
    }
    unique.add(item);
  }
  return { ok: true, value: [...unique] };
}

function labels(value: unknown, field: 'topics' | 'examTags'): ValidationResult<string[]> {
  if (!Array.isArray(value) || value.length > MAX_TOPICS) {
    return { ok: false, error: `settings.filter.${field} 格式错误或超出数量限制` };
  }
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') {
      return { ok: false, error: `settings.filter.${field} 必须为字符串数组` };
    }
    const label = item.trim().slice(0, MAX_ID_LENGTH);
    if (label) unique.add(label);
  }
  return { ok: true, value: [...unique] };
}

export function validateFilterConfig(value: unknown): ValidationResult<FilterConfig> {
  if (!isPlainObject(value)) return { ok: false, error: 'settings.filter 格式错误' };

  const include = questionTypes(value.includeTypes, 'includeTypes');
  if (!include.ok) return include;
  const exclude = questionTypes(value.excludeTypes, 'excludeTypes');
  if (!exclude.ok) return exclude;
  const tags = labels(value.examTags === undefined ? [] : value.examTags, 'examTags');
  if (!tags.ok) return tags;
  const topics = labels(value.topics, 'topics');
  if (!topics.ok) return topics;
  if (typeof value.skipMastered !== 'boolean') {
    return { ok: false, error: 'settings.filter.skipMastered 必须为布尔值' };
  }

  const {
    masteryThreshold = defaults.masteryThreshold,
    batchSize = defaults.batchSize,
    practiceOrder = defaults.practiceOrder,
  } = value;
  if (!isMember(MASTERY_THRESHOLDS, masteryThreshold)) {
    return { ok: false, error: 'settings.filter.masteryThreshold 必须为 0、1、2 或 3' };
  }
  if (
    typeof batchSize !== 'number' || !Number.isFinite(batchSize) ||
    batchSize < 0 || batchSize > MAX_BATCH_SIZE
  ) {
    return { ok: false, error: `settings.filter.batchSize 必须为 0–${MAX_BATCH_SIZE} 之间的数字` };
  }
  if (!isMember(PRACTICE_ORDERS, practiceOrder)) {
    return {
      ok: false,
      error: "settings.filter.practiceOrder 必须为 'by-type'、'by-type-topic' 或 'random'",
    };
  }

  const filter: FilterConfig = {
    includeTypes: include.value,
    excludeTypes: exclude.value,
    examTags: tags.value,
    topics: topics.value,
    skipMastered: value.skipMastered,
    ...defaults,
    masteryThreshold,
    batchSize: Math.floor(batchSize),
    practiceOrder,
  };
  for (const key of [
    'crossDeviceResume', 'autoNextOnCorrect', 'shuffleOptions', 'showAnalysis',
    'showAiExplainButton', 'cursorGlow', 'widgetsEnabled', 'judgeFalseOnly',
  ] as const) {
    const flag = value[key];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') {
      return { ok: false, error: `settings.filter.${key} 必须为布尔值` };
    }
    filter[key] = flag;
  }
  if (value.shelfSortMode !== undefined) {
    if (!isMember(SHELF_SORT_MODES, value.shelfSortMode)) {
      return { ok: false, error: "settings.filter.shelfSortMode 必须为 'recent'、'custom' 或 'default'" };
    }
    filter.shelfSortMode = value.shelfSortMode;
  }
  if (value.shelfViewMode !== undefined) {
    if (value.shelfViewMode === 'grid') {
      // 兼容旧版 D1 同步偏好：历史平铺网格映射为书脊视图，避免老账号校验失败。
      filter.shelfViewMode = 'spines';
    } else if (isMember(SHELF_VIEW_MODES, value.shelfViewMode)) {
      filter.shelfViewMode = value.shelfViewMode;
    } else {
      return { ok: false, error: "settings.filter.shelfViewMode 必须为 'carousel'、'spines' 或 'stack'" };
    }
  }
  for (const key of ['shelfOrder', 'shelfPinned'] as const) {
    if (value[key] === undefined) continue;
    if (!Array.isArray(value[key]) || value[key].length > MAX_SHELF_IDS) {
      return { ok: false, error: `settings.filter.${key} 格式错误或超出数量限制` };
    }
    const ids: string[] = [];
    for (const item of value[key]) {
      if (typeof item !== 'string') {
        return { ok: false, error: `settings.filter.${key} 必须为字符串数组` };
      }
      const id = item.trim().slice(0, MAX_ID_LENGTH);
      if (id && !ids.includes(id)) ids.push(id);
    }
    filter[key] = ids;
  }
  if (value.shortcuts !== undefined) {
    if (!isPlainObject(value.shortcuts)) {
      return { ok: false, error: 'settings.filter.shortcuts 必须为对象' };
    }
    const shortcuts: Partial<ShortcutMap> = {};
    for (const [action, key] of Object.entries(value.shortcuts)) {
      if (!isMember(SHORTCUT_ACTIONS, action)) continue;
      if (typeof key !== 'string') {
        return { ok: false, error: 'settings.filter.shortcuts 按键值必须为字符串' };
      }
      const trimmed = key.trim();
      if (trimmed && trimmed.length <= MAX_SHORTCUT_KEY_LENGTH) shortcuts[action] = trimmed;
    }
    if (Object.keys(shortcuts).length) filter.shortcuts = shortcuts;
  }
  return { ok: true, value: filter };
}

export function deserializeFilter(raw: string | null): FilterConfig {
  if (raw) {
    try {
      const checked = validateFilterConfig(JSON.parse(raw));
      if (checked.ok) return checked.value;
    } catch {
      // Unreadable preferences from an older client must not block progress sync.
    }
  }
  return defaultFilter();
}
