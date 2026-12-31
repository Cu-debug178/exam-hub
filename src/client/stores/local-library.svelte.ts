import type { SharedBankPlacement } from '../../shared/types';
import type { LocalBank } from '../lib/local-bank';
import {
  addBook,
  deleteBook,
  listBooks,
  loadLocalAsExamBank,
  makeLocalExamId,
  type AddLocalBookOptions,
  type LocalBook,
} from '../lib/local-library';

class LocalLibraryStore {
  books = $state<LocalBook[]>([]);
  loaded = $state(false);
  loading = $state(false);

  async refresh(): Promise<LocalBook[]> {
    if (typeof indexedDB === 'undefined') return [];
    this.loading = true;
    try {
      const list = await listBooks();
      this.books = list;
      this.loaded = true;
      return list;
    } catch {
      return this.books;
    } finally {
      this.loading = false;
    }
  }

  forPlacement(placement: SharedBankPlacement, subjectId: string | null): LocalBook[] {
    return this.books.filter((b) => {
      if (placement === 'home') return b.placement === 'home' && !b.subjectId;
      return b.placement === placement && b.subjectId === subjectId;
    });
  }

  async add(bank: LocalBank, options: AddLocalBookOptions = {}): Promise<number> {
    const key = await addBook(bank, options);
    await this.refresh();
    return key;
  }

  async remove(key: number): Promise<void> {
    await deleteBook(key);
    this.books = this.books.filter((b) => b.key !== key);
  }

  loadAsExamBank(examId: string) {
    return loadLocalAsExamBank(examId);
  }

  examIdFor(book: LocalBook): string {
    return makeLocalExamId(book.key);
  }
}

export const localLibraryStore = new LocalLibraryStore();
