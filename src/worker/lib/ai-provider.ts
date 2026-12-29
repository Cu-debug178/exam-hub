import { logWorkerError } from './error-log';
import type { WorkerBindings } from '../types';

/**
 * AI provider chain for grading / Q&A.
 *
 * Xingchi uses the Responses API. The WorkBuddy gateway, Doubao reverse
 * proxy, and DeepSeek API remain available in that order via Chat Completions.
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
  provider: 'xingchi' | 'workbuddy' | 'doubao-proxy' | 'deepseek';
}

export class AiUnavailableError extends Error {
  constructor(message = 'AI 服务暂时不可用') {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

interface ProviderConfig {
  name: AiCompletionResult['provider'];
  protocol: 'responses' | 'chat';
  url: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

function providerChain(env: WorkerBindings): ProviderConfig[] {
  const chain: ProviderConfig[] = [];
  if (env.XINGCHI_API_KEY) {
    chain.push({
      name: 'xingchi',
      protocol: 'responses',
      url: `${(env.XINGCHI_BASE_URL || 'https://api.xingchiapi.com/v1').replace(/\/+$/, '')}/responses`,
      apiKey: env.XINGCHI_API_KEY,
      model: env.XINGCHI_MODEL || 'gpt-6.1-sol',
      timeoutMs: 30_000,
    });
  }
  if (env.WORKBUDDY_KEY) {
    chain.push({
      name: 'workbuddy',
      protocol: 'chat',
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
      protocol: 'chat',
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
      protocol: 'chat',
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

interface ProviderCall {
  resp: Response;
  /** 响应体读完/放弃后调用，停掉超时计时。 */
  done: () => void;
  /** 流式：每收到一块重置空闲计时，防上游中途挂死无限等待。 */
  touch: () => void;
}

interface ResponsesOutput {
  output_text?: string;
  output?: { content?: { type?: string; text?: string }[] }[];
}

async function callProvider(
  provider: ProviderConfig,
  messages: AiChatMessage[],
  stream: boolean,
  options?: AiCallOptions
): Promise<ProviderCall> {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), provider.timeoutMs);
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), provider.timeoutMs);
  };
  const done = () => clearTimeout(timer);
  try {
    const resp = await fetch(provider.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        stream,
        ...(provider.protocol === 'responses'
          ? { input: messages, ...(options?.maxTokens ? { max_output_tokens: options.maxTokens } : {}) }
          : { messages, temperature: 0.3, ...(options?.maxTokens ? { max_tokens: options.maxTokens } : {}) }),
      }),
      // 外部总时限与本通道超时同时生效；旧写法 signal 存在时通道超时被完全绕过，
      // 且计时在响应头到达时就清掉，响应体/流中途挂死没有任何超时兜底。
      signal: options?.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal,
    });
    return { resp, done, touch };
  } catch (err) {
    done();
    throw err;
  }
}

function readResponsesText(data: ResponsesOutput | null): string {
  const direct = typeof data?.output_text === 'string' ? data.output_text.trim() : '';
  if (direct) return direct;

  const parts: string[] = [];
  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (!Array.isArray(item?.content)) continue;
      for (const part of item.content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
      }
    }
  }
  return parts.join('').trim();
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
    let call: ProviderCall | null = null;
    try {
      call = await callProvider(provider, messages, false, options);
      const { resp } = call;
      if (!resp.ok) {
        lastError = new Error(`${provider.name} HTTP ${resp.status}`);
        await resp.body?.cancel().catch(() => {});
        continue;
      }
      const data = await resp.json();
      const text = provider.protocol === 'responses'
        ? readResponsesText(data as ResponsesOutput | null)
        : (data as { choices?: { message?: { content?: string } }[] } | null)
          ?.choices?.[0]?.message?.content?.trim() ?? '';
      if (!text) {
        lastError = new Error(`${provider.name} empty response`);
        continue;
      }
      return { text, provider: provider.name };
    } catch (err) {
      if (options?.signal?.aborted) throw new AiUnavailableError();
      lastError = err;
    } finally {
      call?.done();
    }
  }

  logWorkerError('ai-completion', lastError);
  throw new AiUnavailableError();
}

async function readBodyChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let chunk = await reader.read();
  // An empty chunk neither commits the provider nor satisfies a downstream read.
  while (!chunk.done && chunk.value.byteLength === 0) chunk = await reader.read();
  return chunk;
}

function relayStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  first: Uint8Array,
  { touch, done }: ProviderCall
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      touch();
      controller.enqueue(first);
    },
    async pull(controller) {
      try {
        const chunk = await readBodyChunk(reader);
        if (chunk.done) {
          done();
          controller.close();
        } else {
          touch();
          controller.enqueue(chunk.value);
        }
      } catch {
        done();
        controller.error(new AiUnavailableError());
      }
    },
    cancel() {
      done();
      return reader.cancel().catch(() => {});
    },
  });
}

function responsesToChatSse(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let hasText = false;

  function finish(controller: TransformStreamDefaultController<Uint8Array>) {
    // The client treats [DONE] as success even if no answer arrived.
    if (!hasText) throw new AiUnavailableError();
    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
  }

  function handleLine(line: string, controller: TransformStreamDefaultController<Uint8Array>): boolean {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    if (line) return false;

    const payload = data.join('\n');
    const eventName = event;
    event = '';
    data = [];
    if (!payload) return false;

    let frame: { type?: string; delta?: string } | null = null;
    if (payload !== '[DONE]') {
      try {
        frame = JSON.parse(payload);
      } catch {
        throw new AiUnavailableError();
      }
    }
    const type = frame?.type ?? eventName;
    if (type === 'error' || type === 'response.failed') throw new AiUnavailableError();
    if (payload === '[DONE]' || type === 'response.completed' || type === 'response.incomplete') {
      finish(controller);
      return true;
    }
    if (type === 'response.output_text.delta' && typeof frame?.delta === 'string' && frame.delta) {
      hasText ||= Boolean(frame.delta.trim());
      const chunk = { choices: [{ delta: { content: frame.delta } }] };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
    }
    return false;
  }

  function processLines(controller: TransformStreamDefaultController<Uint8Array>, eof: boolean): boolean {
    // Keep a trailing CR until the next chunk so split CRLF counts as one newline.
    const end = !eof && buffer.endsWith('\r') ? buffer.length - 1 : buffer.length;
    const lines = buffer.slice(0, end).split(/\r\n|[\r\n]/);
    buffer = lines.pop()! + buffer.slice(end);
    for (const line of lines) if (handleLine(line, controller)) return true;
    if (eof) {
      if (buffer) handleLine(buffer, controller);
      return handleLine('', controller);
    }
    return false;
  }

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      if (processLines(controller, false)) controller.terminate();
    },
    flush(controller) {
      buffer += decoder.decode();
      if (!processLines(controller, true)) finish(controller);
    },
  });
}

/** Streaming failover ends at the first upstream body byte. */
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
    if (options?.signal?.aborted) throw new AiUnavailableError();
    let call: ProviderCall | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      call = await callProvider(provider, messages, true, options);
      const { resp } = call;
      if (!resp.ok || !resp.body) {
        lastError = new Error(`${provider.name} HTTP ${resp.status}`);
        await resp.body?.cancel().catch(() => {});
        call.done();
        continue;
      }
      reader = resp.body.getReader();
      const first = await readBodyChunk(reader);
      if (first.done) throw new Error(`${provider.name} empty stream`);

      const body = relayStream(reader, first.value, call);
      return {
        body: provider.protocol === 'responses' ? body.pipeThrough(responsesToChatSse()) : body,
        provider: provider.name,
      };
    } catch (err) {
      call?.done();
      if (reader) void reader.cancel().catch(() => {});
      if (options?.signal?.aborted) throw new AiUnavailableError();
      lastError = err;
    }
  }

  logWorkerError('ai-stream', lastError);
  throw new AiUnavailableError();
}
