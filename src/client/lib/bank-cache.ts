import type { ExamBank } from '../../shared/types';

/**
 * Zero-dependency IndexedDB persistence for ExamBank payloads.
 *
 * Uses native structured clone so repeat page loads skip both network download and
 * `JSON.parse`. Every stored entry carries `contentVersion` (static SHA-256 short hash
 * or D1 updated_at); mismatches trigger a fresh load and automatic overwrite.
 * Silently degrades to a no-op when IndexedDB is unavailable (private browsing, SSR, Node tests).
 */

const DB_NAME = 'exam-hub-bank-cache';
const DB_VERSION = 1;
const STORE_NAME = 'banks';

interface CachedBankRecord {
  id: string;
  contentVersion: string;
  bank: ExamBank;
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbUnavailable = false;

function openBankCacheDb(): Promise<IDBDatabase | null> {
  if (idbUnavailable || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        // Drop cached handle if another tab upgrades or browser closes the backing store.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        idbUnavailable = true;
        dbPromise = null;
        resolve(null);
      };

      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      idbUnavailable = true;
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

/**
 * Reads a cached bank by `bankId` only when `contentVersion` matches `expectedVersion`.
 * Returns `null` on cache miss, version mismatch, or unavailable IndexedDB.
 */
export async function readCachedBank(
  bankId: string,
  expectedVersion: string
): Promise<ExamBank | null> {
  if (!bankId || !expectedVersion) return null;
  const db = await openBankCacheDb();
  if (!db) return null;

  return new Promise<ExamBank | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(bankId);

      req.onsuccess = () => {
        const rec = req.result as CachedBankRecord | undefined;
        if (
          !rec ||
          rec.contentVersion !== expectedVersion ||
          !rec.bank ||
          typeof rec.bank.id !== 'string' ||
          !Array.isArray(rec.bank.questions)
        ) {
          resolve(null);
          return;
        }
        resolve(rec.bank);
      };

      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Writes or overwrites a bank record in IndexedDB. Fails silently if quota is exceeded
 * or storage is blocked.
 */
export async function writeCachedBank(
  bankId: string,
  contentVersion: string,
  bank: ExamBank
): Promise<void> {
  if (!bankId || !contentVersion || !bank) return;
  const db = await openBankCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: CachedBankRecord = {
        id: bankId,
        contentVersion,
        bank,
        savedAt: Date.now(),
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Deletes a single bank entry or clears the entire IndexedDB bank cache (e.g. after admin edits).
 */
export async function deleteCachedBank(bankId?: string): Promise<void> {
  const db = await openBankCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (bankId) store.delete(bankId);
      else store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
