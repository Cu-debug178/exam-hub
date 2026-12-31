import type { ExamBank, FilterQuestionType, Question, SharedBankPlacement } from '../../shared/types';
import { buildLocalBankTypeCounts, ImportError, parseLocalBank, type LocalBank } from './local-bank';

export interface LocalBook {
  key: number;
  title: string;
  count: number;
  results: boolean[];
  round: number;
  subjectId: string | null;
  placement: SharedBankPlacement;
  typeCounts: Partial<Record<FilterQuestionType, number>>;
  sharedBankId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AddLocalBookOptions {
  subjectId?: string | null;
  placement?: SharedBankPlacement;
  sharedBankId?: string | null;
}

export const LOCAL_EXAM_PREFIX = 'local_';

export function makeLocalExamId(key: number): string {
  return `${LOCAL_EXAM_PREFIX}${key}`;
}

export function parseLocalExamKey(examId: string | null | undefined): number | null {
  if (!examId || !examId.startsWith(LOCAL_EXAM_PREFIX)) return null;
  const n = Number(examId.slice(LOCAL_EXAM_PREFIX.length));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizeBook(raw: Partial<LocalBook> & { key: number; title: string; count: number }): LocalBook {
  return {
    key: raw.key,
    title: raw.title,
    count: raw.count,
    results: Array.isArray(raw.results) ? raw.results : [],
    round: typeof raw.round === 'number' ? raw.round : 0,
    subjectId: typeof raw.subjectId === 'string' && raw.subjectId ? raw.subjectId : null,
    placement: raw.placement === 'subject' || raw.placement === 'lowWeight' ? raw.placement : 'home',
    typeCounts: raw.typeCounts && typeof raw.typeCounts === 'object' ? raw.typeCounts : {},
    sharedBankId: typeof raw.sharedBankId === 'string' && raw.sharedBankId ? raw.sharedBankId : null,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

// 与可清空的官方题库缓存隔离；v2 增加科目归属与书架位置，平滑保留 v1 老书。
function openLibrary(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('exam-hub-local-library', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('shelf')) {
        const shelf = db.createObjectStore('shelf', { keyPath: 'key', autoIncrement: true });
        for (const field of ['name', 'id', 'digest']) shelf.createIndex(field, field, { unique: true });
      }
      if (!db.objectStoreNames.contains('questions')) {
        db.createObjectStore('questions');
      }
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new ImportError('请关闭其他书架标签页后重试'));
    req.onsuccess = () => resolve(req.result);
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (shelf: IDBObjectStore, data: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openLibrary();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['shelf', 'questions'], mode);
      tx.onabort = () =>
        reject(
          tx.error?.name === 'ConstraintError'
            ? new ImportError('题库名称、ID 或内容重复，未覆盖原题库')
            : tx.error
        );
      const request = run(tx.objectStore('shelf'), tx.objectStore('questions'));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

export async function listBooks(): Promise<LocalBook[]> {
  const raw = await transaction<Array<Partial<LocalBook> & { key: number; title: string; count: number }>>(
    'readonly',
    (shelf) => shelf.getAll()
  );
  return raw.map(normalizeBook);
}

export async function addBook(bank: LocalBank, options: AddLocalBookOptions = {}): Promise<number> {
  const canonical = bank.questions.map((q) => [q.type, q.stem, q.options, q.correctAnswer]);
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const now = Date.now();
  const typeCounts = buildLocalBankTypeCounts(bank.questions);
  const record = {
    title: bank.title,
    name: bank.title.normalize('NFKC').toLowerCase(),
    ...(bank.id ? { id: bank.id } : {}),
    digest,
    count: bank.questions.length,
    results: [] as boolean[],
    round: 0,
    subjectId: options.subjectId ?? null,
    placement: options.placement ?? 'home',
    typeCounts,
    sharedBankId: options.sharedBankId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  const key = await transaction<IDBValidKey>('readwrite', (shelf, data) => {
    const req = shelf.add(record);
    req.onsuccess = () => data.add(bank.questions, req.result);
    return req;
  });
  return Number(key);
}

export async function loadBook(key: number): Promise<{ book: LocalBook; questions: Question[] }> {
  let questions: unknown;
  const raw: (Partial<LocalBook> & { key: number; title: string; count: number }) | undefined =
    await transaction('readonly', (shelf, data) => {
      const req = data.get(key);
      req.onsuccess = () => {
        questions = req.result;
      };
      return shelf.get(key);
    });
  if (!raw || !questions) throw new ImportError('题库已移除，请刷新书架');
  const book = normalizeBook(raw);
  return { book, questions: parseLocalBank({ title: book.title, questions }).questions };
}

export async function loadLocalAsExamBank(examId: string): Promise<ExamBank | null> {
  const key = parseLocalExamKey(examId);
  if (key === null) return null;
  const { book, questions } = await loadBook(key);
  return {
    id: makeLocalExamId(book.key),
    // Use `local_<key>` when unassigned so `questionFilterType` preserves `fenlu`.
    subjectId: book.subjectId ?? makeLocalExamId(book.key),
    title: book.title,
    version: 1,
    questions,
  };
}

export function deleteBook(key: number) {
  return transaction('readwrite', (shelf, data) => {
    data.delete(key);
    return shelf.delete(key);
  });
}

export async function saveResult(
  key: number,
  round: number,
  index: number,
  correct: boolean | null
): Promise<LocalBook> {
  let updated = false;
  const raw: (Partial<LocalBook> & { key: number; title: string; count: number }) | undefined =
    await transaction('readwrite', (shelf) => {
      const req = shelf.get(key);
      req.onsuccess = () => {
        const current = req.result as LocalBook | undefined;
        if (
          !current ||
          (current.round ?? 0) !== round ||
          current.results.length !== index ||
          (correct === null ? index !== current.count : index >= current.count)
        ) {
          return;
        }
        if (correct === null) {
          current.results = [];
          current.round = round + 1;
        } else {
          current.results.push(correct);
        }
        current.updatedAt = Date.now();
        updated = true;
        shelf.put(current);
      };
      return req;
    });
  if (!raw || !updated) {
    throw new ImportError('进度已在其他页面更改，请重新打开题库');
  }
  return normalizeBook(raw);
}
