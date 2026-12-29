import { ImportError, parseLocalBank, type LocalBank } from './local-bank';

export interface LocalBook {
  key: number;
  title: string;
  count: number;
  results: boolean[];
  round: number;
}

// 与可清空的官方题库缓存隔离。首页只读书目，进入练习才加载题目。
function openLibrary(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('exam-hub-local-library', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      const shelf = db.createObjectStore('shelf', { keyPath: 'key', autoIncrement: true });
      for (const field of ['name', 'id', 'digest']) shelf.createIndex(field, field, { unique: true });
      db.createObjectStore('questions');
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new ImportError('请关闭其他书架标签页后重试'));
    req.onsuccess = () => resolve(req.result);
  });
}

async function transaction<T>(mode: IDBTransactionMode, run: (shelf: IDBObjectStore, data: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openLibrary();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['shelf', 'questions'], mode);
      tx.onabort = () => reject(tx.error?.name === 'ConstraintError'
        ? new ImportError('题库名称、ID 或内容重复，未覆盖原题库') : tx.error);
      const request = run(tx.objectStore('shelf'), tx.objectStore('questions'));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

export function listBooks(): Promise<LocalBook[]> {
  return transaction('readonly', shelf => shelf.getAll());
}

export async function addBook(bank: LocalBank) {
  const canonical = bank.questions.map(q => [q.type, q.stem, q.options, q.correctAnswer]);
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return transaction('readwrite', (shelf, data) => {
    const req = shelf.add({ title: bank.title, name: bank.title.normalize('NFKC').toLowerCase(),
      id: bank.id, digest, count: bank.questions.length, results: [], round: 0 });
    req.onsuccess = () => data.add(bank.questions, req.result);
    return req;
  });
}

export async function loadBook(key: number) {
  let questions: unknown;
  const book: LocalBook | undefined = await transaction('readonly', (shelf, data) => {
    const req = data.get(key);
    req.onsuccess = () => { questions = req.result; };
    return shelf.get(key);
  });
  if (!book || !questions) throw new ImportError('题库已移除，请刷新书架');
  return { book, questions: parseLocalBank({ title: book.title, questions }).questions };
}

export function deleteBook(key: number) {
  return transaction('readwrite', (shelf, data) => {
    data.delete(key);
    return shelf.delete(key);
  });
}

export async function saveResult(key: number, round: number, index: number, correct: boolean | null): Promise<LocalBook> {
  let updated = false;
  const book: LocalBook | undefined = await transaction('readwrite', shelf => {
    const req = shelf.get(key);
    req.onsuccess = () => {
      const current: LocalBook | undefined = req.result;
      // 校验轮次和位置，防止旧页面在重练后向相同题号写入。
      if (!current || (current.round ?? 0) !== round || current.results.length !== index ||
        (correct === null ? index !== current.count : index >= current.count)) return;
      if (correct === null) {
        current.results = [];
        current.round = round + 1;
      } else current.results.push(correct);
      updated = true;
      shelf.put(current);
    };
    return req;
  });
  if (!book || !updated) {
    throw new ImportError('进度已在其他页面更改，请重新打开题库');
  }
  return book;
}
