import type { WorkerBindings } from '../types';

export const HIDDEN_ITEMS_MIRROR_KV_KEY = 'ops:hidden_items_mirror';

export interface HiddenItemsMirror {
  hiddenSubjects: string[];
  hiddenBanks: string[];
  hiddenTopics: Record<string, string[]>;
  hiddenQuestions: Record<string, string[]>;
  partialKeySubjects: string[];
  keyLockedSubjects: string[];
  updatedAt: number;
}

/**
 * Mirrors `admin_config` visibility rules and `subject_keys` subject IDs into
 * `OPS_KV` (`ops:hidden_items_mirror`) so D1 degraded/outage fallback never
 * leaks hidden items. Stubbed here for Module 3B (`be-ops`) to implement.
 */
export async function syncHiddenItemsMirror(_env: WorkerBindings): Promise<void> {
  // Implemented by be-ops (Module 3B).
}

/**
 * Reads the `OPS_KV` hidden-items mirror with isolate caching.
 * Stubbed here for Module 3B (`be-ops`) to implement.
 */
export async function readHiddenItemsMirror(_env: WorkerBindings): Promise<HiddenItemsMirror | null> {
  return null;
}
