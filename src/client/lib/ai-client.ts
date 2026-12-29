import { fetchWithTimeout } from './fetch-timeout';
import { activationHeaders } from './subject-activation';
import type { AiExplainResult, AiGradeResult, AiQuotaInfo } from '../../shared/types';

export type AiChatRole = 'user' | 'assistant';

export interface AiChatMessage {
  role: AiChatRole;
  content: string;
}

export type AiErrorCode =
  | 'unauthorized'
  | 'quota'
  | 'unavailable'
  | 'bad_request'
  | 'aborted'
  | 'unknown';

export class AiClientError extends Error {
  readonly code: AiErrorCode;
  readonly status: number;

  constructor(code: AiErrorCode, status: number, message: string) {
    super(message);
    this.name = 'AiClientError';
    this.code = code;
    this.status = status;
  }
}

export interface GradeAnswerParams {
  bankId: string;
  questionId: string;
  answer: string;
  maxScore: number;
  signal?: AbortSignal;
}

export interface AskAiStreamParams {
  bankId?: string;
  questionId?: string;
  optionOrder?: readonly string[];
  selection?: string;
  messages: AiChatMessage[];
  signal?: AbortSignal;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

async function readServerErrorText(res: Response): Promise<string | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Non-JSON or empty error response body.
  }
  return null;
}

async function toAiHttpError(res: Response): Promise<AiClientError> {
  if (res.status === 401) {
    return new AiClientError('unauthorized', 401, '请先登录后再使用 AI 功能');
  }
  if (res.status === 429) {
    return new AiClientError('quota', 429, '今日次数已用完，明天再来');
  }
  if (res.status === 503) {
    return new AiClientError('unavailable', 503, 'AI 服务暂时不可用，请稍后再试');
  }
  if (res.status === 400 || res.status === 404) {
    const serverMsg = await readServerErrorText(res);
    return new AiClientError('bad_request', res.status, serverMsg || '请求参数有误，请重试');
  }
  return new AiClientError('unknown', res.status, 'AI 请求失败，请稍后重试');
}

function toNetworkError(err: unknown): AiClientError {
  if (err instanceof AiClientError) return err;
  if (isAbortError(err)) {
    return new AiClientError('aborted', 0, '已取消生成');
  }
  return new AiClientError('unknown', 0, '网络连接失败，请稍后重试');
}

export function getAiErrorMessage(err: unknown): string {
  if (err instanceof AiClientError) return err.message;
  if (err instanceof Error && err.message.trim()) return err.message;
  return 'AI 请求失败，请稍后重试';
}

// ---------------------------------------------------------------------------
// Lightweight shared quota cache so multiple mounted AiPanels (e.g. Recite
// mode list) coalesce into a single `/api/ai/quota` request and stay in sync.
// ---------------------------------------------------------------------------

let cachedQuota: AiQuotaInfo | null = null;
let cachedQuotaAt = 0;
let inFlightQuota: Promise<AiQuotaInfo> | null = null;
// 跨日、管理员改限额和其他设备消耗后，最多缓存一分钟再重拉。
const QUOTA_CACHE_TTL_MS = 60_000;
// 账号代次：换账号清理时递增，上一账号在途的配额请求回来后不得回填缓存，
// 否则共用浏览器上 B 会看到 A 的剩余额度（面板未挂载时登出走不到面板的清理 effect）。
let quotaEpoch = 0;
const quotaListeners = new Set<(q: AiQuotaInfo | null) => void>();

function broadcastQuota(next: AiQuotaInfo | null): void {
  cachedQuota = next;
  cachedQuotaAt = next ? Date.now() : 0;
  for (const listener of quotaListeners) {
    listener(next);
  }
}

export function getCachedAiQuota(): AiQuotaInfo | null {
  return cachedQuota;
}

export function clearCachedAiQuota(): void {
  quotaEpoch += 1;
  inFlightQuota = null;
  broadcastQuota(null);
}

export function subscribeAiQuota(listener: (q: AiQuotaInfo | null) => void): () => void {
  quotaListeners.add(listener);
  return () => {
    quotaListeners.delete(listener);
  };
}

export async function fetchAiQuota(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<AiQuotaInfo> {
  const { force = false, signal } = options;
  if (!force && cachedQuota && Date.now() - cachedQuotaAt < QUOTA_CACHE_TTL_MS) return cachedQuota;
  if (!force && inFlightQuota) return inFlightQuota;

  const epoch = quotaEpoch;
  const task = (async () => {
    let res: Response;
    try {
      res = await fetchWithTimeout('/api/ai/quota', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal,
      });
    } catch (err) {
      throw toNetworkError(err);
    }

    if (!res.ok) {
      if (res.status === 401 && epoch === quotaEpoch) broadcastQuota(null);
      throw await toAiHttpError(res);
    }

    const data = (await res.json()) as AiQuotaInfo;
    // 请求期间换了账号：结果属于上一账号，只回给原调用方，不进共享缓存。
    if (epoch === quotaEpoch) broadcastQuota(data);
    return data;
  })();

  if (!force) {
    // 不能写 task.finally(...) 再与 task 比较：finally 返回新 Promise，
    // 比较恒假，失败的请求会被永久缓存，之后每次打开面板都拿到同一个拒绝。
    inFlightQuota = task;
    const clear = () => {
      if (inFlightQuota === task) inFlightQuota = null;
    };
    task.then(clear, clear);
    return inFlightQuota;
  }
  return task;
}

export async function explainQuestion(
  bankId: string,
  questionId: string,
  signal?: AbortSignal,
  optionOrder?: readonly string[]
): Promise<AiExplainResult> {
  let res: Response;
  try {
    res = await fetch('/api/ai/explain', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        ...activationHeaders(),
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bankId, questionId, optionOrder }),
      signal,
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) {
    throw await toAiHttpError(res);
  }

  const data = (await res.json()) as AiExplainResult;
  return data;
}

export async function gradeAnswer(params: GradeAnswerParams): Promise<AiGradeResult> {
  const { bankId, questionId, answer, maxScore, signal } = params;
  let res: Response;
  try {
    res = await fetch('/api/ai/grade', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        ...activationHeaders(),
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bankId, questionId, answer, maxScore }),
      signal,
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) {
    throw await toAiHttpError(res);
  }

  const data = (await res.json()) as { grade?: AiGradeResult };
  if (!data?.grade) {
    throw new AiClientError('unknown', res.status, 'AI 改卷结果异常，请重试');
  }
  return data.grade;
}

/**
 * Extracts text delta from an OpenAI-compatible SSE `data:` payload.
 * Returns `null` when the payload signals stream completion (`[DONE]`), or `''`
 * for metadata/keepalive frames without content.
 */
function parseSseDataPayload(payload: string): string | null {
  const trimmed = payload.trim();
  if (!trimmed) return '';
  if (trimmed === '[DONE]') return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      choices?: Array<{ delta?: { content?: unknown } }>;
    };
    const content = parsed?.choices?.[0]?.delta?.content;
    return typeof content === 'string' ? content : '';
  } catch {
    // Ignore malformed or non-JSON SSE comment/heartbeat payloads.
    return '';
  }
}

export async function askAiStream(
  params: AskAiStreamParams,
  onDelta: (delta: string) => void
): Promise<string> {
  const { bankId, questionId, selection, messages, signal } = params;
  const trimmedSelection = selection?.trim();
  const body: Record<string, unknown> = {
    messages,
  };
  if (bankId) body.bankId = bankId;
  if (questionId) body.questionId = questionId;
  if (params.optionOrder) body.optionOrder = params.optionOrder;
  if (trimmedSelection) body.selection = trimmedSelection.slice(0, 2000);

  let res: Response;
  try {
    res = await fetch('/api/ai/ask', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        ...activationHeaders(),
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) {
    throw await toAiHttpError(res);
  }

  if (!res.body) {
    throw new AiClientError('unknown', res.status, 'AI 响应流不可用，请重试');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) return false;
    const payload = line.slice(5);
    const parsed = parseSseDataPayload(payload);
    if (parsed === null) return true;
    if (parsed) {
      fullText += parsed;
      onDelta(parsed);
    }
    return false;
  };

  try {
    let doneReading = false;
    while (!doneReading) {
      if (signal?.aborted) {
        throw new AiClientError('aborted', 0, '已取消生成');
      }
      const { value, done } = await reader.read();
      if (done) {
        doneReading = true;
        buffer += decoder.decode();
      } else if (value) {
        buffer += decoder.decode(value, { stream: true });
      }

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (processLine(line)) {
          return fullText;
        }
        newlineIdx = buffer.indexOf('\n');
      }
    }

    if (buffer.trim()) {
      processLine(buffer);
    }
    // 上游回错误帧/立即关流时 fullText 为空：不能当成功，
    // 否则面板只留一条用户消息、配额已扣却无任何提示。
    if (!fullText.trim()) {
      throw new AiClientError('unavailable', res.status, 'AI 未返回内容，请稍后重试');
    }
    return fullText;
  } catch (err) {
    throw toNetworkError(err);
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream may already be closed or locked after abort.
    }
    reader.releaseLock();
  }
}
