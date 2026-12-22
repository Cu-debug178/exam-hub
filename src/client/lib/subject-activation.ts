/**
 * 科目密钥激活（客户端侧）：设置里输入密钥，服务端校验后发激活凭证，
 * 存 localStorage 记住；目录/题库请求带 X-Subject-Activations 头放行。
 * 密钥本身不保存，凭证在管理员换/清密钥后自动失效。
 */

const STORAGE_KEY = 'eh_subject_activations';

export type SubjectActivations = Record<string, string>;

export function readSubjectActivations(): SubjectActivations {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SubjectActivations = {};
    for (const [id, token] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof token === 'string' && token) out[id] = token;
    }
    return out;
  } catch {
    return {};
  }
}

function writeSubjectActivations(map: SubjectActivations): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // localStorage 不可用（隐私模式）：激活只在本次请求有效，刷新需重新输入。
  }
}

/** 请求头值；无激活时返回空串（调用方可走中继缓存通道）。 */
export function subjectActivationsHeader(): string {
  return Object.entries(readSubjectActivations())
    .map(([id, token]) => `${id}:${token}`)
    .join(',');
}

export function activatedSubjectCount(): number {
  return Object.keys(readSubjectActivations()).length;
}

export function clearSubjectActivations(): void {
  writeSubjectActivations({});
}

export async function activateSubjectByKey(
  key: string
): Promise<{ ok: true; subjectId: string } | { ok: false; error: string }> {
  try {
    const res = await fetch('/api/subjects/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ key }),
    });
    const data = (await res.json().catch(() => null)) as {
      subjectId?: unknown;
      token?: unknown;
      error?: unknown;
    } | null;
    if (!res.ok || typeof data?.subjectId !== 'string' || typeof data?.token !== 'string') {
      return {
        ok: false,
        error: typeof data?.error === 'string' ? data.error : `激活失败 (HTTP ${res.status})`,
      };
    }
    const map = readSubjectActivations();
    map[data.subjectId] = data.token;
    writeSubjectActivations(map);
    return { ok: true, subjectId: data.subjectId };
  } catch {
    return { ok: false, error: '网络异常，激活失败' };
  }
}
