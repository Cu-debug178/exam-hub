import type { QuestionType } from '../../shared/types';
import type { MockPaperItem } from './quiz.svelte';

export interface SavedMockPaperDraft {
  selectedOptions: string[];
  blankInputs: string[];
  shortDraft: string;
}

export interface SavedMockPaper {
  id: string;
  serial: number;
  subjectId: string;
  bankId: string;
  /** All bank IDs that supplied questions for this paper (supports multi-bank custom mock sources). */
  sourceBankIds?: string[];
  title: string;
  blueprintTitle: string;
  /** Set when this attempt came from a fixed preset paper (teacher-issued). */
  presetId?: string;
  durationMinutes: number;
  totalMax: number;
  createdAt: number;
  updatedAt: number;
  items: MockPaperItem[];
  drafts: Record<string, SavedMockPaperDraft>;
  /** Per-question shuffled option order (canonical originKeys), local-only so review matches exam layout. */
  optionOrders?: Record<string, string[]>;
  submitted: boolean;
  submittedAt: number | null;
  selfScores: Record<string, number>;
  objectiveResults: Record<string, boolean>;
  /** Per-question earned fraction (0..1) for multi-blank questions; absent means all-or-nothing. */
  objectiveFractions?: Record<string, number>;
  objectiveScore: number;
  subjectiveScore: number;
  totalScore: number;
}

export interface CreateMockPaperInput {
  subjectId: string;
  bankId: string;
  sourceBankIds?: string[];
  blueprintTitle: string;
  /** Preset papers keep their teacher-issued title instead of the serial title. */
  title?: string;
  presetId?: string;
  durationMinutes: number;
  totalMax: number;
  items: MockPaperItem[];
  optionOrders?: Record<string, string[]>;
}

export interface MockPaperProgressPatch {
  /** 缺题不传，已解析但清空的题传 null。 */
  drafts: Record<string, SavedMockPaperDraft | null>;
  optionOrders?: Record<string, string[]>;
  submitted: boolean;
  selfScores: Record<string, number>;
  objectiveResults: Record<string, boolean>;
  objectiveFractions?: Record<string, number>;
  objectiveScore: number;
  subjectiveScore: number;
  totalScore: number;
}

export type CreatedMockPaper = SavedMockPaper & { persisted: boolean };

export interface MockPaperStoreOptions {
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  now?: () => number;
}

const STORAGE_KEY = 'exam_hub_v2_mock_papers';
const STORAGE_VERSION = 1;
const MAX_SAVED_PAPERS = 40;

const VALID_TYPES = new Set<string>(['single', 'multi', 'judge', 'blank', 'fenlu', 'short', 'application']);

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sanitizeDraft(raw: unknown): SavedMockPaperDraft | null {
  if (!isPlainObject(raw)) return null;
  const selectedOptions = Array.isArray(raw.selectedOptions)
    ? raw.selectedOptions.filter((x): x is string => typeof x === 'string')
    : [];
  const blankInputs = Array.isArray(raw.blankInputs)
    ? raw.blankInputs.filter((x): x is string => typeof x === 'string')
    : [];
  const shortDraft = typeof raw.shortDraft === 'string' ? raw.shortDraft : '';
  return { selectedOptions, blankInputs, shortDraft };
}

function sanitizeItem(raw: unknown, fallbackIdx: number): MockPaperItem | null {
  if (!isPlainObject(raw)) return null;
  const qid = typeof raw.qid === 'string' ? raw.qid.trim() : '';
  const sectionId = typeof raw.sectionId === 'string' ? raw.sectionId.trim() : '';
  const sectionTitle = typeof raw.sectionTitle === 'string' ? raw.sectionTitle : '';
  const rawType = typeof raw.type === 'string' && VALID_TYPES.has(raw.type) ? raw.type : 'short';
  const examTag = typeof raw.examTag === 'string' ? raw.examTag : '';
  const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : 0;
  const indexInSection =
    typeof raw.indexInSection === 'number' && Number.isFinite(raw.indexInSection)
      ? raw.indexInSection
      : 1;
  const sectionCount =
    typeof raw.sectionCount === 'number' && Number.isFinite(raw.sectionCount) ? raw.sectionCount : 1;
  const globalIndex =
    typeof raw.globalIndex === 'number' && Number.isFinite(raw.globalIndex)
      ? raw.globalIndex
      : fallbackIdx;
  const sourceBankId =
    typeof raw.sourceBankId === 'string' && raw.sourceBankId.trim()
      ? raw.sourceBankId.trim()
      : undefined;

  if (!qid || !sectionId) return null;
  return {
    qid,
    sectionId,
    sectionTitle,
    type: rawType as QuestionType,
    examTag,
    score,
    indexInSection,
    sectionCount,
    globalIndex,
    ...(sourceBankId ? { sourceBankId } : {}),
  };
}

function sanitizeOptionOrders(raw: unknown): Record<string, string[]> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [qid, order] of Object.entries(raw)) {
    if (!Array.isArray(order)) continue;
    const cleaned = order.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
    if (cleaned.length > 1) {
      out[qid] = cleaned;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePaper(raw: unknown): SavedMockPaper | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const subjectId = typeof raw.subjectId === 'string' ? raw.subjectId.trim() : '';
  const bankId = typeof raw.bankId === 'string' ? raw.bankId.trim() : '';
  if (!id || !subjectId || !bankId) return null;

  const items: MockPaperItem[] = [];
  if (Array.isArray(raw.items)) {
    raw.items.forEach((it, idx) => {
      const clean = sanitizeItem(it, idx);
      if (clean) items.push(clean);
    });
  }
  if (items.length === 0) return null;

  const drafts: Record<string, SavedMockPaperDraft> = {};
  if (isPlainObject(raw.drafts)) {
    for (const [qid, d] of Object.entries(raw.drafts)) {
      const clean = sanitizeDraft(d);
      if (clean) drafts[qid] = clean;
    }
  }
  const optionOrders = sanitizeOptionOrders(raw.optionOrders);

  const selfScores: Record<string, number> = {};
  if (isPlainObject(raw.selfScores)) {
    for (const [qid, score] of Object.entries(raw.selfScores)) {
      if (typeof score === 'number' && Number.isFinite(score) && score >= 0) {
        selfScores[qid] = score;
      }
    }
  }

  const objectiveResults: Record<string, boolean> = {};
  if (isPlainObject(raw.objectiveResults)) {
    for (const [qid, ok] of Object.entries(raw.objectiveResults)) {
      if (typeof ok === 'boolean') {
        objectiveResults[qid] = ok;
      }
    }
  }

  const objectiveFractions: Record<string, number> = {};
  if (isPlainObject(raw.objectiveFractions)) {
    for (const [qid, frac] of Object.entries(raw.objectiveFractions)) {
      if (typeof frac === 'number' && Number.isFinite(frac)) {
        objectiveFractions[qid] = Math.min(1, Math.max(0, frac));
      }
    }
  }
  const presetId =
    typeof raw.presetId === 'string' && raw.presetId.trim() ? raw.presetId.trim() : undefined;

  const serial =
    typeof raw.serial === 'number' && Number.isFinite(raw.serial) && raw.serial >= 1
      ? Math.floor(raw.serial)
      : 1;
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `模拟卷 · 第 ${serial} 套`;
  const blueprintTitle =
    typeof raw.blueprintTitle === 'string' && raw.blueprintTitle.trim()
      ? raw.blueprintTitle.trim()
      : '期末模拟卷';
  const durationMinutes =
    typeof raw.durationMinutes === 'number' && Number.isFinite(raw.durationMinutes)
      ? Math.max(1, Math.floor(raw.durationMinutes))
      : 90;
  const totalMax =
    typeof raw.totalMax === 'number' && Number.isFinite(raw.totalMax) && raw.totalMax > 0
      ? raw.totalMax
      : 100;
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;
  const submitted = Boolean(raw.submitted);
  const submittedAt =
    typeof raw.submittedAt === 'number' && Number.isFinite(raw.submittedAt) ? raw.submittedAt : null;
  const sourceBankIds = Array.isArray(raw.sourceBankIds)
    ? Array.from(
        new Set(
          raw.sourceBankIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        )
      )
    : undefined;

  return {
    id,
    serial,
    subjectId,
    bankId,
    ...(sourceBankIds && sourceBankIds.length > 0 ? { sourceBankIds } : {}),
    title,
    blueprintTitle,
    ...(presetId ? { presetId } : {}),
    durationMinutes,
    totalMax,
    createdAt,
    updatedAt,
    items,
    drafts,
    ...(optionOrders ? { optionOrders } : {}),
    submitted,
    submittedAt,
    selfScores,
    objectiveResults,
    ...(Object.keys(objectiveFractions).length > 0 ? { objectiveFractions } : {}),
    objectiveScore:
      typeof raw.objectiveScore === 'number' && Number.isFinite(raw.objectiveScore)
        ? raw.objectiveScore
        : 0,
    subjectiveScore:
      typeof raw.subjectiveScore === 'number' && Number.isFinite(raw.subjectiveScore)
        ? raw.subjectiveScore
        : 0,
    totalScore:
      typeof raw.totalScore === 'number' && Number.isFinite(raw.totalScore) ? raw.totalScore : 0,
  };
}

export function isDraftAnswered(draft: SavedMockPaperDraft | undefined): boolean {
  if (!draft) return false;
  return (
    draft.selectedOptions.length > 0 ||
    draft.shortDraft.trim().length > 0 ||
    draft.blankInputs.some((v) => v.trim().length > 0)
  );
}

export function getMockPaperAnsweredCount(paper: SavedMockPaper): number {
  let count = 0;
  for (const item of paper.items) {
    if (isDraftAnswered(paper.drafts[item.qid])) count += 1;
  }
  return count;
}

export function getMockPaperProgressPct(paper: SavedMockPaper): number {
  if (paper.submitted) {
    const max = Math.max(1, paper.totalMax);
    return Math.min(100, Math.max(0, Math.round((paper.totalScore / max) * 100)));
  }
  const total = Math.max(1, paper.items.length);
  return Math.min(100, Math.round((getMockPaperAnsweredCount(paper) / total) * 100));
}

/**
 * Local-only store for generated blueprint mock exam papers (`localStorage`, never synced to D1
 * so per-paper answer drafts never bloat Cloudflare D1 storage).
 * Each generated paper appears as its own book inside the Subject Space shelf.
 */
export class MockPaperStore {
  papers = $state<SavedMockPaper[]>([]);
  lastError = $state<string | null>(null);

  readonly #storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  readonly #now: () => number;

  constructor(options: MockPaperStoreOptions = {}) {
    this.#storage = options.storage !== undefined ? options.storage : getDefaultStorage();
    this.#now = options.now ?? (() => Date.now());
    this.#hydrate();
  }

  listBySubject(subjectId: string): SavedMockPaper[] {
    return this.papers
      .filter((p) => p.subjectId === subjectId)
      .sort((a, b) => b.createdAt - a.createdAt || b.serial - a.serial);
  }

  listByBank(bankId: string): SavedMockPaper[] {
    return this.papers
      .filter((p) => p.bankId === bankId)
      .sort((a, b) => b.createdAt - a.createdAt || b.serial - a.serial);
  }

  getById(id: string): SavedMockPaper | null {
    return this.papers.find((p) => p.id === id) ?? null;
  }

  getLatestUnsubmitted(bankId: string): SavedMockPaper | null {
    return this.listByBank(bankId).find((p) => !p.submitted) ?? null;
  }

  nextSerialForSubject(subjectId: string): number {
    let max = 0;
    for (const p of this.papers) {
      if (p.subjectId === subjectId && p.serial > max) {
        max = p.serial;
      }
    }
    return max + 1;
  }

  createFromDrawn(input: CreateMockPaperInput): CreatedMockPaper {
    const now = this.#now();
    const serial = this.nextSerialForSubject(input.subjectId);
    const id = `mp-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    const sourceBankIds = input.sourceBankIds
      ? Array.from(new Set(input.sourceBankIds.filter(Boolean)))
      : [input.bankId];

    const cleanOrders = sanitizeOptionOrders(input.optionOrders);
    const paper: SavedMockPaper = {
      id,
      serial,
      subjectId: input.subjectId,
      bankId: input.bankId,
      sourceBankIds,
      title: input.title?.trim() ? input.title.trim() : `模拟卷 · 第 ${serial} 套`,
      blueprintTitle: input.blueprintTitle,
      ...(input.presetId ? { presetId: input.presetId } : {}),
      durationMinutes: input.durationMinutes,
      totalMax: input.totalMax,
      createdAt: now,
      updatedAt: now,
      items: input.items.map((item) => ({ ...item })),
      drafts: {},
      ...(cleanOrders ? { optionOrders: cleanOrders } : {}),
      submitted: false,
      submittedAt: null,
      selfScores: {},
      objectiveResults: {},
      objectiveScore: 0,
      subjectiveScore: 0,
      totalScore: 0,
    };

    // 列表按创建倒序，40 套是软上限。只从尾部淘汰已交卷，保留全部未交卷。
    const next = [paper, ...this.papers];
    for (let i = next.length - 1; i >= 0 && next.length > MAX_SAVED_PAPERS; i--) {
      if (next[i].submitted) next.splice(i, 1);
    }
    this.papers = next;
    return { ...paper, persisted: this.#persist() };
  }

  syncProgress(paperId: string, patch: MockPaperProgressPatch): boolean {
    const idx = this.papers.findIndex((p) => p.id === paperId);
    if (idx === -1) {
      this.lastError = '找不到原模拟卷，本次作答未保存，刷新后会丢失。';
      return false;
    }

    const existing = this.papers[idx];
    const now = this.#now();
    const compactDrafts = { ...existing.drafts };
    const orders = { ...existing.optionOrders };
    for (const [qid, draft] of Object.entries(patch.drafts)) {
      if (patch.optionOrders !== undefined) delete orders[qid];
      if (draft && isDraftAnswered(draft)) {
        compactDrafts[qid] = {
          selectedOptions: [...draft.selectedOptions],
          blankInputs: [...draft.blankInputs],
          shortDraft: draft.shortDraft,
        };
      } else {
        delete compactDrafts[qid];
      }
    }

    const nextOptionOrders = patch.optionOrders !== undefined
      ? sanitizeOptionOrders({ ...orders, ...patch.optionOrders })
      : existing.optionOrders;
    const updated: SavedMockPaper = {
      ...existing,
      updatedAt: now,
      drafts: compactDrafts,
      ...(nextOptionOrders ? { optionOrders: nextOptionOrders } : { optionOrders: undefined }),
      submitted: patch.submitted,
      submittedAt: patch.submitted ? (existing.submittedAt ?? now) : null,
      selfScores: { ...patch.selfScores },
      objectiveResults: { ...patch.objectiveResults },
      objectiveFractions: { ...(patch.objectiveFractions ?? {}) },
      objectiveScore: patch.objectiveScore,
      subjectiveScore: patch.subjectiveScore,
      totalScore: patch.totalScore,
    };

    const next = [...this.papers];
    next[idx] = updated;
    this.papers = next;
    return this.#persist();
  }

  remove(paperId: string): boolean {
    const before = this.papers.length;
    this.papers = this.papers.filter((p) => p.id !== paperId);
    if (this.papers.length === before) return false;
    return this.#persist(new Set([paperId]));
  }

  #readStored(): SavedMockPaper[] | null {
    if (!this.#storage) return null;
    try {
      const raw = this.#storage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed) || parsed.version !== STORAGE_VERSION) return null;
      if (!Array.isArray(parsed.papers)) return null;

      const list: SavedMockPaper[] = [];
      for (const item of parsed.papers) {
        const clean = sanitizePaper(item);
        if (clean) list.push(clean);
      }
      return list;
    } catch {
      // Ignore malformed localStorage snapshots.
      return null;
    }
  }

  #hydrate(): void {
    const list = this.#readStored();
    if (list) this.papers = list;
  }

  /**
   * 写前与存储现状按卷合并：本 store 只在构造时 hydrate 一次，整表覆盖会
   * 把另一标签页新建/更新的模拟卷抹掉（本页任何一次进度同步都触发）。
   * 合并口径：存储里有、本页没有的卷保留（deletedIds 除外）；同卷取
   * updatedAt 较新者。同一卷两页同时作答仍是整卷 LWW，草稿级合并无法
   * 区分「已清空」与「没见过」，不在此处理。
   */
  #persist(deletedIds?: ReadonlySet<string>): boolean {
    try {
      if (!this.#storage) throw new Error('Storage unavailable');
      const stored = this.#readStored();
      if (stored) {
        const byId = new Map<string, SavedMockPaper>();
        for (const paper of stored) {
          if (!deletedIds?.has(paper.id)) byId.set(paper.id, paper);
        }
        for (const paper of this.papers) {
          const other = byId.get(paper.id);
          if (!other || paper.updatedAt >= other.updatedAt) byId.set(paper.id, paper);
        }
        const merged = [...byId.values()].sort(
          (a, b) => b.createdAt - a.createdAt || b.serial - a.serial
        );
        for (let i = merged.length - 1; i >= 0 && merged.length > MAX_SAVED_PAPERS; i--) {
          if (merged[i].submitted) merged.splice(i, 1);
        }
        this.papers = merged;
      }
      this.#storage.setItem(
        STORAGE_KEY,
        JSON.stringify({ version: STORAGE_VERSION, papers: this.papers })
      );
      this.lastError = null;
      return true;
    } catch {
      this.lastError = '模拟卷更改未保存，仅保留在内存中，刷新后会丢失。请检查浏览器存储空间。';
      return false;
    }
  }
}

export function createMockPaperStore(options?: MockPaperStoreOptions): MockPaperStore {
  return new MockPaperStore(options);
}

export const mockPaperStore = createMockPaperStore();
