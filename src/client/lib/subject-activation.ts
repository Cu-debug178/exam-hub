/**
 * 科目密钥激活（客户端侧）：设置里输入密钥，服务端校验后发激活凭证，
 * 存 localStorage 记住；目录/题库请求带 X-Subject-Activations 头放行。
 * 设备独立凭证可在更换密钥时保留。只在直连本站的请求上附带。
 */

import type { SubjectActivation } from '../../shared/types';

const STORAGE_KEY = 'eh_subject_activations';

export type SubjectActivations = Record<string, string>;

let ephemeral: SubjectActivations | null = null;
const validPair = (id: string, token: unknown): token is string =>
  /^[a-zA-Z0-9_-]{1,64}$/.test(id) && typeof token === 'string' && /^[0-9a-f]{64}$/.test(token);

export function readSubjectActivations(): SubjectActivations {
  if (ephemeral) return { ...ephemeral };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SubjectActivations = {};
    for (const [id, token] of Object.entries(parsed as Record<string, unknown>)) {
      if (validPair(id, token)) out[id] = token;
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
    ephemeral = null;
  } catch {
    ephemeral = map;
  }
}

export function activationHeaders(map = readSubjectActivations()): Record<string, string> | undefined {
  const value = Object.entries(map).slice(0, 32).map(([id, token]) => id + ':' + token).join(',');
  return value ? { 'X-Subject-Activations': value } : undefined;
}

/** 只对本次发出的旧值做替换，避免慢请求复活已清除的凭证，或误删另一标签页的新激活。 */
export function applyRenewedActivations(sent: SubjectActivations, active: string[], renewed: SubjectActivation[]) {
  const current = readSubjectActivations();
  let changed = false;
  for (const [id, token] of Object.entries(sent).slice(0, 32)) {
    if (current[id] !== token) continue;
    const next = renewed.find((item) => item.subjectId === id)?.token;
    if (!active.includes(id)) delete current[id];
    else if (validPair(id, next)) current[id] = next;
    else continue;
    changed = true;
  }
  if (changed) writeSubjectActivations(current);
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
  // 兑换后不能取回明文，先确认本机还有位置且可持久存储。
  if (activatedSubjectCount() >= 32) return { ok: false, error: '本机已达 32 个科目的激活上限' };
  try {
    const probe = STORAGE_KEY + '_probe';
    localStorage.setItem(probe, '0'.repeat(160));
    localStorage.removeItem(probe);
  } catch {
    return { ok: false, error: '无法保存激活凭证，请先允许浏览器存储或释放空间' };
  }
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
    if (!res.ok || typeof data?.subjectId !== 'string' || !validPair(data.subjectId, data.token)) {
      return {
        ok: false,
        error: typeof data?.error === 'string' ? data.error : `激活失败 (HTTP ${res.status})`,
      };
    }
    const map = readSubjectActivations();
    if (!map[data.subjectId] && Object.keys(map).length >= 32) {
      return { ok: false, error: '本机已达 32 个科目的激活上限' };
    }
    map[data.subjectId] = data.token;
    writeSubjectActivations(map);
    return { ok: true, subjectId: data.subjectId };
  } catch {
    return { ok: false, error: '网络异常，激活失败' };
  }
}
