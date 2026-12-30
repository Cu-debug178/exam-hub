import type { CatalogSubject, ExamBank } from '../../shared/types';
import dipExamBank from '../private-banks/dip-exam.json' with { type: 'json' };
import javaeeAiExamBank from '../private-banks/javaee-ai-exam.json' with { type: 'json' };
import privateCatalog from '../private-banks/catalog.json' with { type: 'json' };

/**
 * 密钥隐藏题库（dip）只打包进 Worker，绝不进 `public/` / Static Assets：
 * 静态目录与 `/banks/*.json` 直链都拿不到题目，只能经 `/api/banks/:id`
 * 在服务端校验科目激活凭证后下发。新增隐藏库时把 JSON 放到
 * `src/worker/private-banks/` 并在此登记，构建校验会拒绝它出现在公开目录。
 */
export interface PrivateCatalogSubject extends CatalogSubject {
  /** 合并进公开目录时插在该科目之后，保持原书架顺序；缺省追加到末尾。 */
  insertAfter?: string;
}

const PRIVATE_BANK_LIST = [dipExamBank, javaeeAiExamBank] as unknown as ExamBank[];

export const PRIVATE_BANKS: ReadonlyMap<string, ExamBank> = new Map(
  PRIVATE_BANK_LIST.map((bank) => [bank.id, bank])
);

export const PRIVATE_BANK_IDS: ReadonlySet<string> = new Set(PRIVATE_BANKS.keys());

export const PRIVATE_CATALOG_SUBJECTS: readonly PrivateCatalogSubject[] =
  (privateCatalog as { subjects: PrivateCatalogSubject[] }).subjects;

export const PRIVATE_SUBJECT_IDS: ReadonlySet<string> = new Set(
  PRIVATE_CATALOG_SUBJECTS.map((subject) => subject.id)
);

/** 旧静态直链路径：Worker 优先拦截并 404，避免 SPA fallback 返回首页冒充成功。 */
export const PRIVATE_STATIC_PATHS: readonly string[] = [...PRIVATE_BANK_IDS].map(
  (bankId) => `/banks/${bankId}.json`
);

/** 返回深拷贝，调用方的过滤/规范化不能污染打包进 Worker 的原始题库。 */
export function getPrivateBank(bankId: string): ExamBank | null {
  const bank = PRIVATE_BANKS.get(bankId);
  return bank ? structuredClone(bank) : null;
}
