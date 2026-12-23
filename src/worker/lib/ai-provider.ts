import type { WorkerBindings } from '../types';

/**
 * AI provider chain for grading / Q&A.
 *
 * Primary: self-hosted WorkBuddy gateway (workbuddy2api-panel,
 * OpenAI-compatible), reached over HTTPS at WORKBUDDY_URL with the
 * WORKBUDDY_KEY secret. It is a pure API gateway (no headless browser), so
 * it is faster and steadier than the Doubao proxy; its model list comes
 * from the gateway's /v1/models, WORKBUDDY_MODEL picks one.
 * Secondary: self-hosted Doubao reverse proxy (AI_PROXY_URL / AI_PROXY_KEY).
 * It runs on a single headless-browser instance, so it can be slow or
 * briefly unavailable.
 * Last resort: DeepSeek official API (DEEPSEEK_API_KEY secret).
 *
 * Secrets are read from Worker bindings only; this public repo must never
 * contain key values (see AGENTS.md rule 7).
 */

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiCompletionResult {
  text: string;
  provider: 'workbuddy' | 'doubao-proxy' | 'deepseek';
}

export class AiUnavailableError extends Error {
  constructor(message = 'AI 服务暂时不可用') {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

interface ProviderConfig {
  name: AiCompletionResult['provider'];
  url: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

function providerChain(env: WorkerBindings): ProviderConfig[] {
  const chain: ProviderConfig[] = [];
  if (env.WORKBUDDY_KEY) {
    chain.push({
      name: 'workbuddy',
      url: `${(env.WORKBUDDY_URL || 'https://ai.zhoushoutong.us.ci/wb/v1').replace(/\/$/, '')}/chat/completions`,
      apiKey: env.WORKBUDDY_KEY,
      model: env.WORKBUDDY_MODEL || 'cn:deepseek-v4.1-flash',
      // Pure API gateway, no browser queue; a normal API timeout is enough.
      timeoutMs: 30_000,
    });
  }
  if (env.AI_PROXY_KEY) {
    chain.push({
      name: 'doubao-proxy',
      url: `${(env.AI_PROXY_URL || 'https://ai.zhoushoutong.us.ci/v1').replace(/\/$/, '')}/chat/completions`,
      apiKey: env.AI_PROXY_KEY,
      model: env.AI_PROXY_MODEL || 'doubao-pro-chat',
      // The proxy serializes requests through one browser instance; give it
      // room to queue briefly, then fall back instead of hanging the request.
      timeoutMs: 30_000,
    });
  }
  if (env.DEEPSEEK_API_KEY) {
    chain.push({
      name: 'deepseek',
      url: `${(env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '')}/chat/completions`,
      apiKey: env.DEEPSEEK_API_KEY,
      model: env.DEEPSEEK_MODEL || 'deepseek-chat',
      timeoutMs: 30_000,
    });
  }
  return chain;
}

export interface AiCallOptions {
  /** Hard output cap; keeps answers short and upstream credit/traffic spend bounded. */
  maxTokens?: number;
  /** 反馈用一个总时限覆盖所有通道和响应体读取，避免逐个等待 30 秒。 */
  signal?: AbortSignal;
}

export function hasAiProvider(env: WorkerBindings): boolean {
  return providerChain(env).length > 0;
}

async function callProvider(
  provider: ProviderConfig,
  messages: AiChatMessage[],
  stream: boolean,
  options?: AiCallOptions
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), provider.timeoutMs);
  try {
    return await fetch(provider.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        messages,
        stream,
        temperature: 0.3,
        ...(options?.maxTokens ? { max_tokens: options.maxTokens } : {}),
      }),
      signal: options?.signal ?? controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Non-streaming completion with primary → fallback failover. */
export async function aiChat(
  env: WorkerBindings,
  messages: AiChatMessage[],
  options?: AiCallOptions
): Promise<AiCompletionResult> {
  const chain = providerChain(env);
  if (chain.length === 0) {
    throw new AiUnavailableError('AI 服务未配置');
  }

  let lastError: unknown = null;
  for (const provider of chain) {
    if (options?.signal?.aborted) throw new AiUnavailableError();
    try {
      const resp = await callProvider(provider, messages, false, options);
      if (!resp.ok) {
        lastError = new Error(`${provider.name} HTTP ${resp.status}`);
        continue;
      }
      const data = (await resp.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const text = data.choices?.[0]?.message?.content?.trim() ?? '';
      if (!text) {
        lastError = new Error(`${provider.name} empty response`);
        continue;
      }
      return { text, provider: provider.name };
    } catch (err) {
      if (options?.signal?.aborted) throw new AiUnavailableError();
      lastError = err;
    }
  }

  console.error(
    JSON.stringify({
      message: 'ai provider chain exhausted',
      error: lastError instanceof Error ? lastError.message : String(lastError),
    })
  );
  throw new AiUnavailableError();
}

/**
 * Streaming completion. Failover only happens before the first byte: once a
 * provider starts streaming, its body is passed through as-is.
 * Returns the upstream SSE body plus the provider that served it.
 */
export async function aiChatStream(
  env: WorkerBindings,
  messages: AiChatMessage[],
  options?: AiCallOptions
): Promise<{ body: ReadableStream<Uint8Array>; provider: AiCompletionResult['provider'] }> {
  const chain = providerChain(env);
  if (chain.length === 0) {
    throw new AiUnavailableError('AI 服务未配置');
  }

  let lastError: unknown = null;
  for (const provider of chain) {
    try {
      const resp = await callProvider(provider, messages, true, options);
      if (!resp.ok || !resp.body) {
        lastError = new Error(`${provider.name} HTTP ${resp.status}`);
        continue;
      }
      return { body: resp.body, provider: provider.name };
    } catch (err) {
      lastError = err;
    }
  }

  console.error(
    JSON.stringify({
      message: 'ai stream provider chain exhausted',
      error: lastError instanceof Error ? lastError.message : String(lastError),
    })
  );
  throw new AiUnavailableError();
}
