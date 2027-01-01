/**
 * Minimal ambient types for Cloudflare Workers globals referenced transitively
 * when client code imports `type { AppType } from '../../worker/index'` for Hono RPC.
 *
 * Why this exists instead of loading `worker-configuration.d.ts` in `tsconfig.json`:
 * `worker-configuration.d.ts` declares `workerd` versions of `Request`, `Response`,
 * `WebSocket`, `fetch`, etc. that conflict with `"lib": ["DOM"]` in the browser build.
 * `tsconfig.worker.json` excludes `src/client`, so Worker typechecking still uses
 * the full generated `worker-configuration.d.ts`.
 */

interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: Record<string, unknown>;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

interface KVNamespace {
  get(key: string): Promise<string | null>;
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string | ArrayBuffer, options?: { expirationTtl: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string }[];
  } & ({ list_complete: true } | { list_complete: false; cursor: string })>;
}

interface Fetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

interface AnalyticsEngineDataset {
  writeDataPoint(event?: {
    blobs?: (string | ArrayBuffer | null)[];
    doubles?: number[];
    indexes?: (string | ArrayBuffer | null)[];
  }): void;
}

interface SubtleCrypto {
  timingSafeEqual(a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean;
}

/* PK Durable Object ambient (see header note) */
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}
declare class WebSocketPair {
  0: WebSocket;
  1: WebSocket;
}
interface WebSocket {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}
interface ResponseInit {
  webSocket?: WebSocket;
}
declare module 'cloudflare:workers' {
  interface DurableObjectState {
    storage: {
      get<T>(key: string): Promise<T | undefined>;
      put(key: string, value: unknown): Promise<void>;
      delete(key: string): Promise<boolean>;
      delete(keys: string[]): Promise<number>;
      list<T>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>;
      deleteAll(): Promise<void>;
      getAlarm(): Promise<number | null>;
      setAlarm(time: number): Promise<void>;
    };
    acceptWebSocket(ws: WebSocket, tags?: string[]): void;
    getWebSockets(tag?: string): WebSocket[];
    blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T>;
  }
  export class DurableObject<Env = unknown> {
    ctx: DurableObjectState;
    env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
