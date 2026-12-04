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

interface Fetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

interface SubtleCrypto {
  timingSafeEqual(a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean;
}
