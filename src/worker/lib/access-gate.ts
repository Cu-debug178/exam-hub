import type { WorkerBindings } from '../types';
import { getAuthPolicy } from './access-codes';
import { isSuperAdminRequest } from './admin-auth';
import { resolveAuthUser } from './auth';

export interface AccessGateResult {
  allowed: boolean;
  error?: string;
  registrationMode?: string;
}

/**
 * Enforces registered-users-only access when `auth_policy.requireLoginToAccess` is enabled.
 * Reads policy KV-first (zero D1 reads when cached). Allows either any authenticated user
 * (`exam_sid` cookie or Bearer device token) or a `super_admin` secret session.
 */
export async function checkAccessGate(
  request: Request,
  env: WorkerBindings
): Promise<AccessGateResult> {
  const policy = await getAuthPolicy(env, { kvFirst: true });
  if (!policy.requireLoginToAccess) {
    return { allowed: true };
  }
  const user = await resolveAuthUser(request, env, { readOnly: true }).catch(() => null);
  if (user) {
    return { allowed: true };
  }
  if (await isSuperAdminRequest(request, env, { allowBearer: true }).catch(() => false)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    error: policy.accessNotice || '服务器资源有限，本站已暂停新增用户注册并仅限已注册用户登录访问，十分抱歉。',
    registrationMode: policy.registrationMode,
  };
}
