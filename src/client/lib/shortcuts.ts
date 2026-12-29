import type { DisplayOption, ShortcutAction, ShortcutMap } from '../../shared/types';

export const SHORTCUTS_STORAGE_KEY = 'exam_hub_v2_shortcuts';

export const OPTION_SHORTCUT_ACTIONS = [
  'opt1',
  'opt2',
  'opt3',
  'opt4',
  'opt5',
  'opt6',
] as const satisfies readonly ShortcutAction[];

/** 按键对应屏幕位置，和点击一样直接交给 store 原始键。 */
export function resolveOptionByShortcut(
  options: readonly DisplayOption[], shortcuts: ShortcutMap, key: string
): string | null {
  let index = OPTION_SHORTCUT_ACTIONS.findIndex((action) => shortcuts[action] === key);
  if (index < 0 && /^[1-6]$/.test(key) && !Object.values(shortcuts).includes(key)) {
    index = Number(key) - 1;
  }
  return options[index]?.originKey ?? null;
}

/**
 * Default home-row ergonomic keyboard bindings (A/S/D/F, extending to G/H for 5-6 options).
 * Number keys 1-6 remain built-in secondary fallbacks whenever not bound to another action.
 */
export const DEFAULT_SHORTCUTS: Readonly<ShortcutMap> = {
  opt1: 'a',
  opt2: 's',
  opt3: 'd',
  opt4: 'f',
  opt5: 'g',
  opt6: 'h',
  submitOrNext: 'Enter',
  next: 'ArrowRight',
  prev: 'ArrowLeft',
  toggleAnswer: 'r',
  toggleMistake: 'x',
  toggleMastered: 'c',
  selfCorrect: 'e',
  selfWrong: 'w',
  questionLabels: 'l',
  search: '/',
  help: '?',
};

export interface ShortcutMeta {
  action: ShortcutAction;
  label: string;
  group: 'options' | 'navigation' | 'grading';
}

export const SHORTCUT_META_LIST: readonly ShortcutMeta[] = [
  { action: 'opt1', label: '选项 1（判断：正确）', group: 'options' },
  { action: 'opt2', label: '选项 2（判断：错误）', group: 'options' },
  { action: 'opt3', label: '选项 3', group: 'options' },
  { action: 'opt4', label: '选项 4', group: 'options' },
  { action: 'opt5', label: '选项 5（多选顺延）', group: 'options' },
  { action: 'opt6', label: '选项 6（多选顺延）', group: 'options' },
  { action: 'submitOrNext', label: '提交 / 校验填空 / 下一题', group: 'navigation' },
  { action: 'prev', label: '上一题', group: 'navigation' },
  { action: 'next', label: '下一题', group: 'navigation' },
  { action: 'toggleAnswer', label: '显隐答案 / 知识点翻面', group: 'navigation' },
  { action: 'questionLabels', label: '本题标签', group: 'navigation' },
  { action: 'search', label: '全文搜索', group: 'navigation' },
  { action: 'help', label: '快捷键帮助', group: 'navigation' },
  { action: 'toggleMistake', label: '加入 / 移出错题', group: 'grading' },
  { action: 'toggleMastered', label: '标为 / 取消掌握', group: 'grading' },
  { action: 'selfCorrect', label: '自评 ✓ 答对 / 记住', group: 'grading' },
  { action: 'selfWrong', label: '自评 × 答错 / 没记住', group: 'grading' },
];

export const ALL_SHORTCUT_ACTIONS: readonly ShortcutAction[] = SHORTCUT_META_LIST.map(
  (m) => m.action
);
const VALID_ACTION_SET = new Set<string>(ALL_SHORTCUT_ACTIONS);

const IGNORED_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'Tab',
  'Escape',
  'Dead',
  'Process',
  'Unidentified',
]);

/**
 * Normalizes a raw keyboard key string into a canonical comparable token:
 * - Single ASCII letters lowercase (`'A'` -> `'a'`)
 * - Space `' '` -> `'Space'`
 * - Named keys preserved (`'Enter'`, `'ArrowLeft'`, `'ArrowRight'`, etc.)
 */
export function normalizeShortcutKey(rawKey: string): string | null {
  if (!rawKey || IGNORED_KEYS.has(rawKey)) return null;
  if (rawKey === ' ' || rawKey === 'Spacebar' || rawKey === 'Space') return 'Space';
  if (rawKey.length === 1) {
    if (/^[a-zA-Z]$/.test(rawKey)) return rawKey.toLowerCase();
    return rawKey;
  }
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.length > 24) return null;
  return trimmed;
}

/**
 * Normalizes a live KeyboardEvent into a canonical shortcut token.
 */
export function normalizeKeyEvent(e: KeyboardEvent): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  if (e.key === '?' || (e.key === '/' && e.shiftKey)) return '?';
  return normalizeShortcutKey(e.key);
}

/**
 * Renders a canonical shortcut token into a compact human-readable keycap label.
 */
export function formatShortcutKey(key: string): string {
  if (!key) return '未绑定';
  switch (key) {
    case 'ArrowLeft':
      return '←';
    case 'ArrowRight':
      return '→';
    case 'ArrowUp':
      return '↑';
    case 'ArrowDown':
      return '↓';
    case 'Space':
      return 'Space';
    case 'Backspace':
      return '⌫';
    case 'Enter':
      return 'Enter';
    default:
      if (/^[a-z]$/.test(key)) return key.toUpperCase();
      return key;
  }
}

export function sanitizeShortcutOverrides(raw: unknown): Partial<ShortcutMap> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Partial<ShortcutMap> = {};
  for (const [action, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_ACTION_SET.has(action) || typeof val !== 'string') continue;
    const norm = normalizeShortcutKey(val);
    if (norm) {
      out[action as ShortcutAction] = norm;
    }
  }
  return out;
}

export function resolveShortcutMap(overrides?: Partial<ShortcutMap> | null): ShortcutMap {
  if (!overrides) return { ...DEFAULT_SHORTCUTS };
  return {
    ...DEFAULT_SHORTCUTS,
    ...sanitizeShortcutOverrides(overrides),
  };
}

export function findShortcutConflict(
  map: ShortcutMap,
  targetAction: ShortcutAction,
  candidateKey: string
): ShortcutAction | null {
  for (const action of ALL_SHORTCUT_ACTIONS) {
    if (action === targetAction) continue;
    if (map[action] === candidateKey) {
      return action;
    }
  }
  return null;
}

/**
 * 首次按默认错题/掌握键（X/C）的一次性防误触守卫。
 * A–D 直觉用户会把 C 当选项 C 按下并直接污染掌握状态；守卫只对默认绑定
 * 生效（自定义过按键的用户已明确知道该键用途），首次按下只提示不落账，
 * 标记写入 localStorage 后再按才真正执行。标记键与快捷键覆盖分开存，
 * 重置快捷键不会让提示重现。
 */
export const MARK_KEY_GUARD_STORAGE_KEY = 'exam_hub_mark_key_guard_seen_v1';

export function shouldGuardMarkKey(
  action: 'toggleMistake' | 'toggleMastered',
  map: ShortcutMap,
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  if (map[action] !== DEFAULT_SHORTCUTS[action]) return false;
  const target =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.localStorage;
            } catch {
              return null;
            }
          })()
        : null;
  if (!target) return false;
  try {
    return target.getItem(MARK_KEY_GUARD_STORAGE_KEY) !== '1';
  } catch {
    return false;
  }
}

export function markMarkKeyGuardSeen(
  storage?: Pick<Storage, 'setItem'> | null
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.localStorage;
            } catch {
              return null;
            }
          })()
        : null;
  try {
    target?.setItem(MARK_KEY_GUARD_STORAGE_KEY, '1');
  } catch {
    // 私密模式写不进标记时下次仍会提示，宁可多提示一次也不误落账。
  }
}

export function getShortcutLabel(action: ShortcutAction): string {
  return SHORTCUT_META_LIST.find((m) => m.action === action)?.label ?? action;
}

export function formatOptionShortcutRange(map: ShortcutMap, count = 4): string {
  const keys = OPTION_SHORTCUT_ACTIONS.slice(0, count).map((a) => formatShortcutKey(map[a]));
  return keys.join(' / ');
}

export function isUsingDefaultShortcuts(overrides?: Partial<ShortcutMap> | null): boolean {
  const resolved = resolveShortcutMap(overrides);
  return ALL_SHORTCUT_ACTIONS.every((action) => resolved[action] === DEFAULT_SHORTCUTS[action]);
}

export function loadLocalShortcuts(
  storage?: Pick<Storage, 'getItem'> | null
): Partial<ShortcutMap> {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.localStorage;
            } catch {
              return null;
            }
          })()
        : null;
  if (!target) return {};
  try {
    const raw = target.getItem(SHORTCUTS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeShortcutOverrides(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveLocalShortcuts(
  overrides: Partial<ShortcutMap>,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.localStorage;
            } catch {
              return null;
            }
          })()
        : null;
  if (!target) return;
  try {
    const cleaned = sanitizeShortcutOverrides(overrides);
    if (Object.keys(cleaned).length === 0) {
      target.removeItem(SHORTCUTS_STORAGE_KEY);
    } else {
      target.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(cleaned));
    }
  } catch {
    // Ignore storage quota/private mode failures.
  }
}
