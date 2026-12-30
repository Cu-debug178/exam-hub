import type { FilterConfig, QuestionStateRecord, ShelfViewMode, ShortcutAction, UserSettingsRecord } from '../../shared/types';

export type SyncStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const LEGACY_SYNC_KEY = 'exam_hub_v2_sync_store';
export const ACTIVE_USER_KEY = 'exam_hub_v3_active';
export const PREVIEW_PREFIX = 'exam_hub_v3_preview_';

// 本地补丁按动作合并快捷键与可选字段。空字符串表示撤销覆盖，发往服务端的是合并后的完整 filter。
export type FilterPatch = Partial<Omit<FilterConfig, 'shelfViewMode'>> & {
  shelfViewMode?: ShelfViewMode | '';
};
export type SettingsPatch = Partial<Omit<UserSettingsRecord, 'filter'>> & { filter?: FilterPatch };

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
  let filter = settings.filter;
  if (patch.filter) {
    const { shelfViewMode, ...restFilter } = patch.filter;
    filter = { ...settings.filter, ...restFilter };
    if (shelfViewMode === '') {
      delete filter.shelfViewMode;
    } else if (shelfViewMode !== undefined) {
      // 兼容离线旧待发补丁里的历史 'grid' 值，重放时直接归一为 'spines'。
      filter.shelfViewMode = (shelfViewMode as string) === 'grid' ? 'spines' : shelfViewMode;
    }
    if (patch.filter.shortcuts) {
      const shortcuts = { ...settings.filter.shortcuts, ...patch.filter.shortcuts };
      for (const action of Object.keys(shortcuts) as ShortcutAction[]) {
        if (!shortcuts[action]) delete shortcuts[action];
      }
      filter.shortcuts = shortcuts;
    }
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
    for (const key of Object.keys(rest.filter) as (keyof FilterPatch)[]) {
      if (key === 'shortcuts') continue;
      if (key in sent.filter && JSON.stringify(rest.filter[key]) === JSON.stringify(sent.filter[key])) {
        delete rest.filter[key];
      }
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

/** 本机同步库内容损坏（结构垃圾/缺 store/打不开），区别于配额等暂时失败。 */
export class SyncStorageCorruptError extends Error {
  constructor(message = 'Sync database content is corrupt') {
    super(message);
    this.name = 'SyncStorageCorruptError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * 结构校验而非业务清洗：只判断这行还能不能被同步层安全使用。
 * 校验不过的行在修复时单独丢弃，有效行原样保留，绝不整库陪葬。
 */
export function isValidLocalMeta(value: unknown): value is LocalMeta & { revision: number } {
  if (!isPlainRecord(value)) return false;
  return (
    isNonNegativeFinite(value.generation) &&
    isNonNegativeFinite(value.resetAt) &&
    isNonNegativeFinite(value.version) &&
    isNonNegativeFinite(value.revision) &&
    isPlainRecord(value.settings) &&
    isPlainRecord(value.settings.filter) &&
    (value.pendingSettings === null || isPlainRecord(value.pendingSettings)) &&
    isNonNegativeFinite(value.dismissedResumeUpdatedAt)
  );
}

export function isValidLocalQuestion(value: unknown): value is LocalQuestion {
  if (!isPlainRecord(value) || typeof value.pending !== 'boolean') return false;
  const record = value.record;
  if (!isPlainRecord(record)) return false;
  return (
    typeof record.examId === 'string' && record.examId.length > 0 &&
    typeof record.qid === 'string' && record.qid.length > 0 &&
    (record.result === 'correct' || record.result === 'other') &&
    typeof record.isMistake === 'boolean' &&
    typeof record.isMastered === 'boolean' &&
    isNonNegativeFinite(record.updatedAt)
  );
}

export interface SyncStorageRepairResult {
  /** 保留下来的可读账号元数据 / 题态行数。 */
  keptAccounts: number;
  keptQuestions: number;
  /** 结构损坏、无法恢复而被单独清除的账号元数据 / 题态行数。 */
  droppedAccounts: number;
  droppedQuestions: number;
  /** true 表示原库打不开/读不出，整库重建（可读部分为零）。 */
  rebuilt: boolean;
  /** 可读部分是否已备份到 localStorage（配额不足时可能为 false）。 */
  backedUp: boolean;
}

export class IndexedSyncStorage {
  #db: IDBDatabase | null = null;
  // 本地修订号只用于判断是否需要重读另一页的快照，与服务端游标完全独立。
  #seen = new Map<number, number>();
  async #open(): Promise<IDBDatabase> {
    if (this.#db) return this.#db;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      // 不写死版本号：修复升版补建 store 后，这里仍能打开现库；
      // 全新库走 onupgradeneeded 建 store，缺 store 的旧库在下方报损坏。
      const req = indexedDB.open('exam-hub-sync');
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(META)) req.result.createObjectStore(META);
        if (!req.result.objectStoreNames.contains(QUESTIONS)) req.result.createObjectStore(QUESTIONS);
      };
      req.onblocked = () => reject(new SyncStorageCorruptError('Sync database blocked'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(
        req.error?.name === 'VersionError' || req.error?.name === 'InvalidStateError'
          ? new SyncStorageCorruptError(req.error.message)
          : req.error
      );
    });
    // 库在、store 缺失（被外部工具改过版本/结构）：继续用只会每次事务抛错，
    // 明确报损坏，让上层走修复入口（修复会升版补建缺失 store，保留已有数据）。
    if (!db.objectStoreNames.contains(META) || !db.objectStoreNames.contains(QUESTIONS)) {
      db.close();
      throw new SyncStorageCorruptError('Sync database stores missing');
    }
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
    const meta = await request<unknown>(tx.objectStore(META).get(owner));
    if (meta === undefined) return null;
    // 垃圾 meta/题行不能进内存状态机（会污染进度或让恢复崩掉），
    // 报损坏触发自愈：修复只丢垃圾行，有效进度保留。
    if (!isValidLocalMeta(meta)) throw new SyncStorageCorruptError('Sync account metadata is corrupt');
    if (onlyChanged && this.#seen.get(owner) === meta.revision) return null;
    const rows = await request<unknown[]>(tx.objectStore(QUESTIONS).getAll(range(owner)));
    if (!rows.every(isValidLocalQuestion)) {
      throw new SyncStorageCorruptError('Sync question rows are corrupt');
    }
    return { meta, rows: rows as LocalQuestion[] };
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
    const oldRaw = await request<unknown>(accounts.get(owner));
    if (oldRaw !== undefined && !isValidLocalMeta(oldRaw)) {
      throw new SyncStorageCorruptError('Sync account metadata is corrupt');
    }
    const old = oldRaw as (LocalMeta & { revision: number }) | undefined;
    if (old && old.generation > meta.generation) return;
    if (old && old.generation < meta.generation) questions.delete(range(owner));
    // 读、比较和写都在同一个 readwrite 内。另一页在网络请求期间写的新版本不能被旧回包确认。
    await Promise.all(rows.map(async row => {
      const key = [owner, row.record.examId, row.record.qid];
      const currentRaw = await request<unknown>(questions.get(key));
      if (currentRaw !== undefined && !isValidLocalQuestion(currentRaw)) {
        throw new SyncStorageCorruptError('Sync question rows are corrupt');
      }
      const current = currentRaw as LocalQuestion | undefined;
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

  /**
   * 自愈：先抢救可读部分并备份，再只清除结构损坏的行；原库完全打不开时
   * 才整库重建。有效进度（账号 meta + 题行）原样保留，损坏行单独丢弃并
   * 在结果里如实计数，由上层提示用户。其它标签页占着库时删除/升版会被
   * blocked，此时抛错让用户关掉其它标签页重试，不强删。
   */
  async repair(): Promise<SyncStorageRepairResult> {
    this.#db?.close();
    this.#db = null;
    this.#seen.clear();

    let salvagedAccounts: [number, LocalMeta & { revision: number }][] = [];
    let salvagedQuestions: [[number, string, string], LocalQuestion][] = [];
    let droppedAccounts = 0;
    let droppedQuestions = 0;
    let rebuilt = false;

    try {
      const db = await this.#openForRepair();
      try {
        const tx = db.transaction([META, QUESTIONS], 'readonly');
        const [accountKeys, accountValues, questionKeys, questionValues] = await Promise.all([
          request<IDBValidKey[]>(tx.objectStore(META).getAllKeys()),
          request<unknown[]>(tx.objectStore(META).getAll()),
          request<IDBValidKey[]>(tx.objectStore(QUESTIONS).getAllKeys()),
          request<unknown[]>(tx.objectStore(QUESTIONS).getAll()),
        ]);
        accountKeys.forEach((key, i) => {
          const value = accountValues[i];
          if (typeof key === 'number' && key >= 0 && isValidLocalMeta(value)) {
            salvagedAccounts.push([key, value]);
          } else droppedAccounts++;
        });
        questionKeys.forEach((key, i) => {
          const value = questionValues[i];
          const validKey = Array.isArray(key) && key.length === 3 &&
            typeof key[0] === 'number' && key[0] >= 0 &&
            typeof key[1] === 'string' && typeof key[2] === 'string';
          if (validKey && isValidLocalQuestion(value) &&
              value.record.examId === key[1] && value.record.qid === key[2]) {
            salvagedQuestions.push([key as [number, string, string], value]);
          } else droppedQuestions++;
        });
      } finally {
        db.close();
      }
    } catch {
      // 打不开/读不出：可读部分为零，只能整库重建。先删后建，
      // 删除被其它标签页阻塞时抛错，不假装修好。
      rebuilt = true;
      salvagedAccounts = [];
      salvagedQuestions = [];
      await this.#deleteDatabase();
    }

    // 动手清理前把可读部分备份到 localStorage，修复中途出事还能人工找回。
    let backedUp = false;
    try {
      globalThis.localStorage?.setItem(
        'exam_hub_sync_repair_backup',
        JSON.stringify({
          at: Date.now(),
          accounts: salvagedAccounts,
          questions: salvagedQuestions,
          droppedAccounts,
          droppedQuestions,
          rebuilt,
        })
      );
      backedUp = true;
    } catch { /* 配额不足时跳过备份，有效行仍会写回原库。 */ }

    if (!rebuilt) {
      // 单事务清两 store 再写回有效行：中途失败整体回滚，不留半成品。
      const db = await this.#open();
      const tx = db.transaction([META, QUESTIONS], 'readwrite');
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Repair transaction aborted'));
      });
      tx.objectStore(META).clear();
      tx.objectStore(QUESTIONS).clear();
      for (const [key, value] of salvagedAccounts) tx.objectStore(META).put(value, key);
      for (const [key, value] of salvagedQuestions) tx.objectStore(QUESTIONS).put(value, key);
      await done;
    } else {
      // 重建空库并确认 store 齐全，后续写入直接可用。
      await this.#open();
    }

    return {
      keptAccounts: salvagedAccounts.length,
      keptQuestions: salvagedQuestions.length,
      droppedAccounts,
      droppedQuestions,
      rebuilt,
      backedUp,
    };
  }

  // 修复专用打开：store 缺失时升一版补建（保留已有 store 数据），
  // 版本号以现库为准，避免写死版本号与未来迁移打架。
  async #openForRepair(): Promise<IDBDatabase> {
    const probe = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('exam-hub-sync');
      req.onblocked = () => reject(new SyncStorageCorruptError('Sync database blocked'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (probe.objectStoreNames.contains(META) && probe.objectStoreNames.contains(QUESTIONS)) {
      return probe;
    }
    const nextVersion = probe.version + 1;
    probe.close();
    return new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('exam-hub-sync', nextVersion);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(META)) req.result.createObjectStore(META);
        if (!req.result.objectStoreNames.contains(QUESTIONS)) req.result.createObjectStore(QUESTIONS);
      };
      req.onblocked = () => reject(new SyncStorageCorruptError('Sync database blocked'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  #deleteDatabase(): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('exam-hub-sync');
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(
        new SyncStorageCorruptError('Sync database blocked by another tab')
      );
    });
  }
}
