import { applyStudyLabelChanges, makeStudyLabel, normalizeStudyLabelName, readStudyLabelChange } from '../../shared/study-labels';
import type { StudyLabelChange, StudyLabelLink, StudyLabelsSnapshot } from '../../shared/types';

const STORAGE_PREFIX = 'exam-hub:study-labels:v1:';
const EMPTY: StudyLabelsSnapshot = { labels: [], links: [] };

interface CachedLabels {
  snapshot: StudyLabelsSnapshot;
  pending: StudyLabelChange[];
}

function readCache(owner: number): CachedLabels {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_PREFIX + owner) ?? 'null') as CachedLabels | null;
    if (Array.isArray(raw?.snapshot?.labels) && Array.isArray(raw.snapshot.links) && Array.isArray(raw.pending)) {
      return { snapshot: raw.snapshot, pending: raw.pending.flatMap((entry) => readStudyLabelChange(entry) ?? []) };
    }
  } catch {
    // 损坏或被禁用的浏览器存储不能让题库打不开。
  }
  return { snapshot: EMPTY, pending: [] };
}

class StudyLabelStore {
  owner = $state<number | null>(null);
  #snapshot = $state.raw<StudyLabelsSnapshot>(EMPTY);
  #pending = $state.raw<StudyLabelChange[]>([]);
  #epoch = 0;
  #request: Promise<void> | null = null;
  #lastPull = 0;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #abort: AbortController | undefined;
  syncError = $state(false);
  storageError = $state(false);
  pendingCount = $derived(this.#pending.length);
  data = $derived(applyStudyLabelChanges(this.#snapshot, this.#pending));
  byId = $derived(new Map(this.data.labels.map((label) => [label.id, label])));
  #byBank = $derived.by(() => {
    const index = new Map<string, { questions: Map<string, Set<string>>; labels: Map<string, Set<string>> }>();
    for (const { bankId, labelId, qid } of this.data.links) {
      let bank = index.get(bankId);
      if (!bank) index.set(bankId, bank = { questions: new Map(), labels: new Map() });
      for (const [map, key, value] of [[bank.labels, labelId, qid], [bank.questions, qid, labelId]] as const) {
        let set = map.get(key);
        if (!set) map.set(key, set = new Set());
        set.add(value);
      }
    }
    return index;
  });

  labelIdsFor(bankId: string, qid: string): ReadonlySet<string> {
    return this.#byBank.get(bankId)?.questions.get(qid) ?? NO_IDS;
  }

  booksFor(bankId: string): ReadonlyMap<string, ReadonlySet<string>> {
    return this.#byBank.get(bankId)?.labels ?? NO_BOOKS;
  }

  selectOwner(owner: number): void {
    if (owner === this.owner) return;
    this.#epoch++;
    this.#abort?.abort();
    clearTimeout(this.#flushTimer);
    this.#request = null;
    this.#lastPull = 0;
    this.syncError = this.storageError = false;
    const cached = readCache(owner);
    this.#snapshot = cached.snapshot;
    this.#pending = cached.pending;
    this.owner = owner;
  }

  #save(): void {
    try {
      if (this.owner === null) return;
      localStorage.setItem(STORAGE_PREFIX + this.owner, JSON.stringify({ snapshot: this.#snapshot, pending: this.#pending }));
      this.storageError = false;
    } catch {
      this.storageError = true;
    }
  }

  async add(raw: string, bankId: string, qid: string): Promise<boolean> {
    if (this.owner === null) return false;
    const epoch = this.#epoch;
    const name = normalizeStudyLabelName(raw);
    if (!name) return false;
    const label = await makeStudyLabel(name);
    // 用户可能在计算标签 ID 时退出登录。
    if (epoch !== this.#epoch) return false;
    return this.#enqueue({ kind: 'create', name, bankId, qid, labelId: label.id });
  }

  setLink(link: StudyLabelLink, selected: boolean): boolean {
    if (!this.byId.has(link.labelId)) return false;
    return this.#enqueue({ ...link, kind: 'link', selected });
  }

  #enqueue(change: StudyLabelChange): boolean {
    if (this.owner === null || !readStudyLabelChange(change)) return false;
    if (this.owner === 0) {
      this.#snapshot = applyStudyLabelChanges(this.#snapshot, [change]);
    } else {
      this.#pending = [...this.#pending, change];
      clearTimeout(this.#flushTimer);
      this.#flushTimer = setTimeout(() => void this.refresh({ pull: false }), 350);
    }
    this.#save();
    return true;
  }

  refresh({ pull = true, force = false } = {}): Promise<void> {
    if (!this.owner) return Promise.resolve();
    if (this.#request) return this.#request.then(() => {
      if (force && this.syncError) return;
      // 一次写入期间又有操作入队，或收到首次深链读取请求，等本次串行结束再处理。
      if ((pull && Date.now() - this.#lastPull >= 30_000) || (!this.syncError && this.#pending.length)) {
        return this.refresh({ pull });
      }
    });
    const canPull = pull && (force || Date.now() - this.#lastPull >= 30_000);
    if (!canPull && !this.#pending.length) return Promise.resolve();
    const epoch = this.#epoch;
    const controller = new AbortController();
    this.#abort = controller;
    const request = (method: 'GET' | 'POST', changes?: StudyLabelChange[]) => fetch('/api/study-labels', {
      method,
      credentials: 'same-origin',
      signal: controller.signal,
      headers: { 'X-Study-Label-User': String(this.owner), ...(changes ? { 'Content-Type': 'application/json' } : {}) },
      body: changes && JSON.stringify(changes),
    });
    this.#request = (async () => {
      try {
        while (epoch === this.#epoch && this.#pending.length) {
          const changes = this.#pending.slice(0, 20);
          const res = await request('POST', changes);
          if (epoch !== this.#epoch) return;
          if (!res.ok) throw new Error('Study label write failed');
          this.#snapshot = applyStudyLabelChanges(this.#snapshot, changes);
          this.#pending = this.#pending.slice(changes.length);
          this.#save();
        }
        if (canPull && epoch === this.#epoch) {
          const res = await request('GET');
          if (!res.ok) throw new Error('Study label read failed');
          const snapshot = await res.json() as StudyLabelsSnapshot;
          if (epoch !== this.#epoch) return;
          this.#snapshot = snapshot;
          this.#lastPull = Date.now();
          this.#save();
        }
        this.syncError = false;
      } catch {
        if (epoch === this.#epoch) this.syncError = true;
      } finally {
        if (epoch === this.#epoch) this.#request = null;
      }
    })();
    return this.#request;
  }
}

const NO_IDS: ReadonlySet<string> = new Set();
const NO_BOOKS: ReadonlyMap<string, ReadonlySet<string>> = new Map();
export const studyLabelStore = new StudyLabelStore();
