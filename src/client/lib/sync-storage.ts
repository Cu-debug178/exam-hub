import type { FilterConfig, QuestionStateRecord, ShortcutAction, UserSettingsRecord } from '../../shared/types';

export type SyncStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const LEGACY_SYNC_KEY = 'exam_hub_v2_sync_store';
export const ACTIVE_USER_KEY = 'exam_hub_v3_active';
export const PREVIEW_PREFIX = 'exam_hub_v3_preview_';

// 本地补丁按动作合并快捷键。空字符串表示撤销该动作的覆盖，发往服务端的是合并后的完整 filter。
export type SettingsPatch = Partial<Omit<UserSettingsRecord, 'filter'>> & { filter?: Partial<FilterConfig> };

export function preferencePatch(pending: SettingsPatch | null): SettingsPatch | null {
  if (!pending) return null;
  const { lastExamId, lastMode, lastQid, ...prefs } = pending;
  return prefs.theme || prefs.answerFormat || prefs.filter ? prefs : null;
}

export function mergePatches(first: SettingsPatch | null, last: SettingsPatch): SettingsPatch {
  const filter = last.filter && { ...first?.filter, ...last.filter };
  if (filter && last.filter?.shortcuts) {
    filter.shortcuts = { ...first?.filter?.shortcuts, ...last.filter.shortcuts };
  }
  return {
    ...first, ...last,
    ...(filter && { filter }),
    updatedAt: Math.max(first?.updatedAt ?? 0, last.updatedAt ?? 0),
  };
}

export function applyPatch(settings: UserSettingsRecord, patch: SettingsPatch, base = 0): UserSettingsRecord {
  const filter = patch.filter ? { ...settings.filter, ...patch.filter } : settings.filter;
  if (patch.filter?.shortcuts) {
    const shortcuts = { ...settings.filter.shortcuts, ...patch.filter.shortcuts };
    for (const action of Object.keys(shortcuts) as ShortcutAction[]) {
      if (!shortcuts[action]) delete shortcuts[action];
    }
    filter.shortcuts = shortcuts;
  }
  return {
    ...settings, ...patch,
    filter,
    updatedAt: Math.max(settings.updatedAt, patch.updatedAt ?? 0, base + 1),
  };
}

// 飞行期间可能只改了另一个子字段。仅扣掉已确认的内容，续做位置整体比较。
export function afterAck(pending: SettingsPatch | null, sent?: SettingsPatch): SettingsPatch | null {
  if (!pending || !sent) return pending;
  const rest = { ...pending };
  for (const key of ['theme', 'answerFormat'] as const) {
    if (rest[key] === sent[key]) delete rest[key];
  }
  const anchor = ['lastExamId', 'lastMode', 'lastQid'] as const;
  if (anchor.every(key => rest[key] === sent[key])) for (const key of anchor) delete rest[key];
  if (rest.filter && sent.filter) {
    rest.filter = { ...rest.filter };
    if (rest.filter.shortcuts && sent.filter.shortcuts) {
      const shortcuts = { ...rest.filter.shortcuts };
      for (const action of Object.keys(shortcuts) as ShortcutAction[]) {
        if (shortcuts[action] === sent.filter.shortcuts[action]) delete shortcuts[action];
      }
      if (Object.keys(shortcuts).length) rest.filter.shortcuts = shortcuts;
      else delete rest.filter.shortcuts;
    }
    for (const key of Object.keys(rest.filter) as (keyof FilterConfig)[]) {
      if (JSON.stringify(rest.filter[key]) === JSON.stringify(sent.filter[key])) delete rest.filter[key];
    }
    if (!Object.keys(rest.filter).length) delete rest.filter;
  }
  return Object.keys(rest).some(k => k !== 'updatedAt') ? rest : null;
}

export interface LocalMeta {
  generation: number;
  resetAt: number;
  version: number;
  settings: UserSettingsRecord;
  settingsBase?: number;
  pendingSettings: SettingsPatch | null;
  dismissedResumeUpdatedAt: number;
}

// 一个题态与它的待发标记只有一份物理副本，不能只提交其中之一。
export interface LocalQuestion {
  record: QuestionStateRecord;
  pending: boolean;
}

export interface LocalSnapshot {
  meta: LocalMeta;
  rows: LocalQuestion[];
}

export type StorageOperation = LocalWrite | { claimGuest: number };

export interface LocalWrite extends LocalSnapshot {
  owner: number;
  // 仅服务端确认过的页面能推进持久游标。旧页晚到不能回退代次或污染新快照。
  page?: boolean;
  settingsChanged?: boolean;
  sentSettings?: SettingsPatch;
  editedSettings?: SettingsPatch;
  // 迁移旧单键时允许合并，不能越过已有的清空代次。
  importing?: boolean;
}

export function sameQuestion(a: QuestionStateRecord, b: QuestionStateRecord): boolean {
  return a.updatedAt === b.updatedAt && a.isMistake === b.isMistake &&
    a.isMastered === b.isMastered && a.result === b.result;
}

function mergedRow(old: LocalQuestion | undefined, row: LocalQuestion, importing = false): LocalQuestion {
  if (!old || old.record.updatedAt < row.record.updatedAt) return row;
  if (old.record.updatedAt > row.record.updatedAt) return old;
  if (importing) return row.pending && !old.pending ? row : old;
  if (!row.pending) return row;
  if (sameQuestion(old.record, row.record)) return old;
  // 两页同毫秒改同题时，第二个提交本机事务的编辑也必须越过首笔 LWW 时间。
  return { ...row, record: { ...row.record, updatedAt: old.record.updatedAt + 1 } };
}

function mergedMeta(old: LocalMeta | undefined, write: LocalWrite): LocalMeta {
  const next = write.meta;
  if (!old) return next;
  if (old.generation > next.generation) return old;
  if (old.generation < next.generation) {
    // 清空与另一页修改偏好可以交错，旧仓里只保留尚未确认的非进度字段。
    const prefs = preferencePatch(old.pendingSettings);
    if (!prefs) return { ...next, pendingSettings: null };
    const settings = applyPatch(next.settings, prefs, next.settingsBase);
    return { ...next, settings, pendingSettings: { ...prefs, updatedAt: settings.updatedAt } };
  }
  const result = { ...old };
  if (write.page) result.version = Math.max(old.version, next.version);
  result.dismissedResumeUpdatedAt = Math.max(old.dismissedResumeUpdatedAt, next.dismissedResumeUpdatedAt);
  if (!write.settingsChanged) return result;
  if (write.importing && next.settings.updatedAt <= old.settings.updatedAt) return result;
  if (write.page && (next.settingsBase ?? 0) < (old.settingsBase ?? 0)) return result;
  if (write.page) result.settingsBase = next.settingsBase;
  const remaining = afterAck(old.pendingSettings, write.sentSettings);
  // 本机编辑都排在回包事务之前。旧回包携带的待传快照可能已被另一页确认，不能重新入队。
  const patch = write.importing ? next.pendingSettings : write.editedSettings;
  const pending = patch ? mergePatches(remaining, patch) : remaining;
  // 旧标签只更新自己改过的字段。服务器回包则提供完整偏好，再叠加本机尚未确认的字段。
  if (write.page || write.importing || (!write.editedSettings && next.settings.updatedAt >= old.settings.updatedAt)) {
    result.settings = next.settings;
  }
  if (pending) {
    result.settings = applyPatch(result.settings, pending, result.settingsBase);
    result.pendingSettings = { ...pending, updatedAt: result.settings.updatedAt };
  } else {
    result.pendingSettings = null;
  }
  return result;
}

// 只有尚未归属任何账号的匿名答题可以认领。已登录账号的旧代次数据永远不能改标为新代次。
function guestWrite(owner: number, guest: LocalSnapshot, account?: LocalMeta): LocalWrite {
  const patch = guest.meta.pendingSettings;
  return {
    owner, rows: guest.rows,
    meta: account ?? guest.meta,
    settingsChanged: !!patch, editedSettings: patch ?? undefined,
  };
}

// Node 测试和显式注入的同步 Storage 适配器。每次提交只修改涉及的题键。
// 真实浏览器使用下面的 IndexedDB 事务，不依赖 localStorage 的跨窗口读改写。
export class InjectedSyncStorage {
  readonly #storage: SyncStorage;
  constructor(storage: SyncStorage) { this.#storage = storage; }
  #key(owner: number) { return 'exam_hub_v3_sync_' + owner; }
  #header(owner: number): { meta: LocalMeta; keys: string[] } | null {
    return JSON.parse(this.#storage.getItem(this.#key(owner)) ?? 'null');
  }
  #row(key: string): LocalQuestion {
    const value = this.#storage.getItem(key);
    if (!value) throw new Error('Missing sync row');
    return JSON.parse(value);
  }
  read(owner: number, _onlyChanged = false): LocalSnapshot | null {
    const header = this.#header(owner);
    return header && { meta: header.meta, rows: header.keys.map(key => this.#row(key)) };
  }
  write(write: StorageOperation): void {
    if ('claimGuest' in write) return this.#claimGuest(write.claimGuest);
    const { owner, meta, rows } = write;
    const header = this.#header(owner);
    if (header && header.meta.generation > meta.generation) return;
    const reset = header && header.meta.generation < meta.generation;
    const keys = new Set(reset ? [] : header?.keys);
    for (const row of rows) {
      const key = this.#key(owner) + ':' + JSON.stringify([meta.generation, row.record.examId, row.record.qid]);
      const current = keys.has(key) ? this.#row(key) : undefined;
      const next = mergedRow(current, row, write.importing);
      if (next !== current) this.#storage.setItem(key, JSON.stringify(next));
      keys.add(key);
    }
    this.#storage.setItem(this.#key(owner), JSON.stringify({ meta: mergedMeta(header?.meta, write), keys: [...keys] }));
    if (reset) for (const key of header.keys) this.#storage.removeItem(key);
  }
  #claimGuest(owner: number): void {
    const guest = this.read(0);
    if (!guest) return;
    this.write(guestWrite(owner, guest, this.#header(owner)?.meta));
    const keys = this.#header(0)?.keys ?? [];
    this.#storage.removeItem(this.#key(0));
    for (const key of keys) this.#storage.removeItem(key);
  }
}

const QUESTIONS = 'questions';
const META = 'accounts';
const range = (owner: number) => IDBKeyRange.bound([owner], [owner + 1], false, true);

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class IndexedSyncStorage {
  #db: IDBDatabase | null = null;
  // 本地修订号只用于判断是否需要重读另一页的快照，与服务端游标完全独立。
  #seen = new Map<number, number>();
  async #open(): Promise<IDBDatabase> {
    if (this.#db) return this.#db;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('exam-hub-sync', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(META);
        req.result.createObjectStore(QUESTIONS);
      };
      req.onblocked = () => reject(new Error('Sync database blocked'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.onversionchange = () => { db.close(); this.#db = null; };
    db.onclose = () => { this.#db = null; };
    this.#db = db;
    return db;
  }

  async #transaction<T>(mode: IDBTransactionMode, run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const db = await this.#open();
    const tx = db.transaction([META, QUESTIONS], mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Sync transaction aborted'));
    });
    try {
      const result = await run(tx);
      await done; // put 成功后仍可能因为配额不足导致整个事务失败。
      return result;
    } catch (error) {
      try { tx.abort(); } catch { /* 已终止 */ }
      await done.catch(() => {});
      throw error;
    }
  }

  async #read(tx: IDBTransaction, owner: number, onlyChanged = false) {
    const meta = await request<(LocalMeta & { revision: number }) | undefined>(tx.objectStore(META).get(owner));
    if (!meta || (onlyChanged && this.#seen.get(owner) === meta.revision)) return null;
    const rows = await request<LocalQuestion[]>(tx.objectStore(QUESTIONS).getAll(range(owner)));
    return { meta, rows };
  }

  async read(owner: number, onlyChanged = false) {
    const saved = await this.#transaction('readonly', tx => this.#read(tx, owner, onlyChanged));
    if (saved) this.#seen.set(owner, saved.meta.revision);
    return saved;
  }

  invalidate(owner: number) { this.#seen.delete(owner); }
  needsRefresh(owner: number) { return !this.#seen.has(owner); }

  async #write(tx: IDBTransaction, write: LocalWrite) {
    const { owner, meta, rows } = write;
    const accounts = tx.objectStore(META);
    const questions = tx.objectStore(QUESTIONS);
    const old = await request<(LocalMeta & { revision: number }) | undefined>(accounts.get(owner));
    if (old && old.generation > meta.generation) return;
    if (old && old.generation < meta.generation) questions.delete(range(owner));
    // 读、比较和写都在同一个 readwrite 内。另一页在网络请求期间写的新版本不能被旧回包确认。
    await Promise.all(rows.map(async row => {
      const key = [owner, row.record.examId, row.record.qid];
      const current = await request<LocalQuestion | undefined>(questions.get(key));
      const next = mergedRow(current, row, write.importing);
      if (next !== current) questions.put(next, key);
    }));
    const previous = old?.revision ?? 0;
    accounts.put({ ...mergedMeta(old, write), revision: previous + 1 }, owner);
    return previous;
  }

  async write(write: StorageOperation) {
    if ('claimGuest' in write) return this.#claimGuest(write.claimGuest);
    const previous = await this.#transaction('readwrite', tx => this.#write(tx, write));
    // 只有从上次读出开始一直由本页写入时才可跳过下次全量读取。
    if (previous !== undefined && (this.#seen.get(write.owner) ?? 0) === previous) {
      this.#seen.set(write.owner, previous + 1);
    } else {
      this.invalidate(write.owner);
    }
  }

  // 两个标签同时登录时，只有一个账号能取得匿名队列，失败回滚后匿名副本仍在。
  #claimGuest(owner: number) {
    return this.#transaction('readwrite', async tx => {
      const guest = await this.#read(tx, 0);
      if (!guest) return;
      const account = await request<LocalMeta | undefined>(tx.objectStore(META).get(owner));
      await this.#write(tx, guestWrite(owner, guest, account));
      tx.objectStore(QUESTIONS).delete(range(0));
      tx.objectStore(META).delete(0);
    });
  }
}
