/**
 * 裸 fetch 的统一超时：弱网/连接挂死时请求永不 settle，UI 无限转圈且
 * 重连逻辑也等不到失败信号（hunt8 只给 requestJson 加了超时）。
 * 调用方主动取消（signal 已 abort 或中途 abort）仍原样抛 AbortError，
 * 只有超时才抛 TimeoutError，调用方据此区分文案。
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15_000
): Promise<Response> {
  const callerSignal = init.signal ?? undefined;
  if (callerSignal?.aborted) throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  // 定时器不随响应头到达清除：正文读取挂死同样要超时；正文读完后 abort 无副作用。
  // 因此只用于 JSON 小响应，不要拿去套 SSE 等长流。
  setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('请求超时，请检查网络后重试', 'TimeoutError'));
  }, timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) {
      throw new DOMException('请求超时，请检查网络后重试', 'TimeoutError');
    }
    throw err;
  }
}

export function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'TimeoutError';
}
