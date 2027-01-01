import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { IncrementalSyncRequest } from '../../shared/types';
import type { WorkerBindings } from '../types';
import {
  getQuestionStateRepository,
  MAX_QUESTION_STATES_PER_USER,
} from './repository';

export { MAX_QUESTION_STATES_PER_USER };

/**
 * 实时同步、DO 自动排空与 KV 暂存搬回统一入口。
 * 依据管理员手动设置的存储引擎（默认 `bucket`）委托给对应 Repository。
 */
export async function applySyncWrites(
  db: DrizzleD1Database,
  userId: number,
  body: IncrementalSyncRequest,
  env?: WorkerBindings
): Promise<boolean> {
  const repo = await getQuestionStateRepository(env);
  return repo.applySyncWrites(db, userId, body);
}
