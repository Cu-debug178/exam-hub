/** 默认 60s 超时：弱网/上游挂死时不再无限转圈。备份回放等分片长操作也远低于此。 */
const REQUEST_TIMEOUT_MS = 60_000;

export async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  const callerSignal = init.signal ?? undefined;
  const forwardAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', forwardAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const errMsg =
        data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
          ? (data as { error: string }).error
          : `请求失败 (HTTP ${res.status})`;
      const code = data && typeof data === 'object' && 'code' in data ? data.code : undefined;
      throw Object.assign(new Error(errMsg), { status: res.status, code });
    }

    return data as T;
  } catch (err) {
    // 调用方主动取消原样抛（组件靠 AbortError 判静默）；只有本层超时才换文案。
    if (timedOut && !callerSignal?.aborted) {
      throw Object.assign(new Error('请求超时，请检查网络后重试'), { status: 0, code: 'timeout' });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', forwardAbort);
  }
}
