// 新增 API 只能走本模块的 apiFetch、requestJson 或 createRpcClient。
// scripts/test-platform-adapter.mjs 守住传输与凭证边界，避免新调用漏带设备令牌。
import { hc } from 'hono/client';
import type { AppType } from '../../worker/index';
import { SIGNED_OUT_KEY } from './local-study-owner.ts';

export type ShellKind = 'web' | 'tauri' | 'capacitor';
export type FormFactor = 'phone' | 'tablet' | 'desktop';

const APP_HOST = (() => {
  const fallback = 'exam.zhoushoutong.us.ci';
  try {
    // Node 直接转译时没有 Vite 注入的 env。HTTPS 和 WSS 共用主机名及可选端口。
    return import.meta.env?.VITE_APP_HOST?.trim() || fallback;
  } catch {
    return fallback;
  }
})();

type ShellHost = Window & {
  __TAURI_INTERNALS__?: { invoke?: (command: TokenCommand | 'open_study_window', args?: { token: string }) => Promise<unknown> };
  __TAURI__?: unknown;
  Capacitor?: { isNativePlatform?: () => boolean };
};

function shellHost(): ShellHost | undefined {
  return typeof window === 'undefined' ? undefined : window as ShellHost;
}

export function detectShell(): ShellKind {
  // 只读宿主桥接，避免 Web 构建依赖壳层 SDK。
  const host = shellHost();
  if (host?.__TAURI_INTERNALS__ || host?.__TAURI__) return 'tauri';
  return host?.Capacitor?.isNativePlatform?.() ? 'capacitor' : 'web';
}

/** 音量键桥接只存在于 Android Activity，不能按视口宽度判断。 */
export function supportsVolumeKeys(): boolean {
  return detectShell() === 'tauri' && typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

/** 桌面布局只在 Windows 宿主启用，浏览器和接键盘的平板沿用各自布局。 */
export function isWindowsApp(): boolean {
  return detectShell() === 'tauri' && typeof navigator !== 'undefined' && /Windows NT/i.test(navigator.userAgent);
}

export async function openStudyWindow(): Promise<void> {
  const bridge = shellHost()?.__TAURI_INTERNALS__;
  if (!isWindowsApp() || !bridge?.invoke) throw new Error('当前宿主不支持复习窗口');
  await bridge.invoke('open_study_window');
}

export function isAppShell(): boolean {
  return detectShell() !== 'web';
}

// 沿用现有布局断点：>=768 的桌面和平板共用 AiPanel 右抽屉等布局，
// 只有 <768 的手机档用底栏和底抽屉。分型只影响窗口、返回键、密度等壳层行为。
export const TABLET_USES_DESKTOP_LAYOUT = true;

export function classifyFormFactor(width: number, _height: number, pointerCoarse: boolean): FormFactor {
  // 折叠屏和分屏按当前窗口宽度判断，按屏幕短边判断会让横屏窗口偏离布局断点。
  if (width < 768) return 'phone';
  return width < 1280 && pointerCoarse ? 'tablet' : 'desktop';
}

export function currentFormFactor(): FormFactor {
  if (typeof window === 'undefined') return 'desktop';
  return classifyFormFactor(
    window.innerWidth,
    window.innerHeight,
    isCoarsePointerDevice()
  );
}

export function deviceLabel(): string {
  return 'ExamHub App · ' + currentFormFactor();
}

// 快捷键提示取实际平台，避免把 iPad 的桌面 UA 误判成非 Apple 设备。
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const plat = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  return /mac|iphone|ipad|ipod/.test(plat);
}

export function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

// 普通 Android 手机不能仅凭 UA 中的 Android 自动进入墨水屏模式。
export function detectEinkDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;

  const ua = navigator.userAgent || '';
  if (
    /eink|e-ink|e_ink|hanvon|boox|onyx|hisense|bigme|dasung|remarkable|supernote|kobo|pocketbook/i.test(
      ua
    )
  ) {
    return true;
  }

  try {
    if (window.matchMedia('(monochrome)').matches) return true;
    if (
      window.matchMedia('(update: slow)').matches ||
      window.matchMedia('(update: none)').matches
    ) {
      return true;
    }
  } catch {
    // 旧 WebView 不支持这些媒体查询时继续用 UA 判断。
  }

  const viaOnAndroid = /android/i.test(ua) && /via\//i.test(ua);
  if (!viaOnAndroid) return false;
  try {
    return window.matchMedia('(min-width: 600px) and (min-height: 600px)').matches;
  } catch {
    return false;
  }
}

const APP_ORIGIN = 'https://' + APP_HOST;

export function isRelativeSitePath(path: string): boolean {
  return !/^(?:[/\\]{2}|[a-z][a-z0-9+.-]*:)/i.test(path.trim());
}

function withOrigin(origin: string, path: string): string {
  if (!isRelativeSitePath(path)) return path;
  return origin + (path.startsWith('/') ? path : '/' + path);
}

function apiUrl(path: string, app = isAppShell()): string {
  return app ? withOrigin(APP_ORIGIN, path) : path;
}

function wsUrl(path: string): string {
  if (isAppShell()) return withOrigin('wss://' + APP_HOST, path);
  if (typeof window === 'undefined' || !window.location) return path;

  // 保留本地开发代理的端口。
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return withOrigin(proto + '//' + window.location.host, path);
}

export function openApiSocket(path: string, protocols?: string | string[]): WebSocket {
  // WS 不能设置设备令牌请求头。票据由调用方先走 HTTP 换取，再通过子协议传递。
  // 票据仅限本站，禁止把外链用作房间或大厅地址。
  if (!isRelativeSitePath(path)) throw new TypeError('WebSocket 必须使用站内路径');
  const target = wsUrl(path);
  return protocols === undefined ? new WebSocket(target) : new WebSocket(target, protocols);
}

// 系统安全存储负责持久化。undefined 表示尚未读取，null 表示当前没有令牌。
type DeviceCredential = { token: string; ownerId: number | null };
const CREDENTIAL_PREFIX = 'v1:';
let current: DeviceCredential | null | undefined;
let restoring: Promise<unknown> | undefined;
let credentialWrite = Promise.resolve();

type TokenCommand = 'secure_token_get' | 'secure_token_set' | 'secure_token_delete';

async function invoke(command: TokenCommand, args?: { token: string }) {
  try {
    const bridge = shellHost()?.__TAURI_INTERNALS__;
    if (bridge?.invoke) return await bridge.invoke(command, args);
  } catch {
    // 宿主异常可能携带调用参数，警告仅使用固定文案。
  }
  console.warn(command === 'secure_token_delete'
    ? '设备令牌安全存储不可用。本次运行的内存令牌已清除，系统凭据删除未确认。'
    : '设备令牌安全存储不可用。令牌仅在本次运行的内存中保留，重启后需重新登录。');
  return null;
}

function writeCredential(command: 'secure_token_set' | 'secure_token_delete', args?: { token: string }) {
  // 系统写入可能比下一次登录或退出慢。按调用顺序提交，避免旧操作覆盖新令牌。
  return credentialWrite = credentialWrite.then(async () => { await invoke(command, args); });
}

function explicitlySignedOut(): boolean {
  try { return shellHost()?.localStorage?.getItem(SIGNED_OUT_KEY) === '1'; }
  catch { return false; }
}

function decodeCredential(value: unknown): DeviceCredential | null {
  if (typeof value !== 'string' || !value) return null;
  if (!value.startsWith(CREDENTIAL_PREFIX)) return { token: value, ownerId: null };
  const end = value.indexOf(':', CREDENTIAL_PREFIX.length);
  if (end < 0) return null;
  const id = value.slice(CREDENTIAL_PREFIX.length, end);
  const ownerId = Number(id);
  const token = value.slice(end + 1);
  return /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(ownerId) && token
    ? { token, ownerId } : null;
}

// 设备令牌可直接用于登录，禁止把明文降级写入 localStorage、sessionStorage 或 IndexedDB。
export const deviceToken = {
  async restore(): Promise<DeviceCredential | null> {
    if (!isAppShell()) return null;
    if (current === undefined) {
      // 启动时先检查本地退出标记，包含早于会话检查的普通 API 请求。
      if (explicitlySignedOut()) return current = null;
      // 启动时多个请求共享一次安全存储读取，避免重复唤起宿主。
      const saved = await (restoring ??= invoke('secure_token_get'));
      // 读取期间可能已经退出或登录了另一个账号，不能恢复旧令牌。
      if (current === undefined) current = explicitlySignedOut() ? null : decodeCredential(saved);
      restoring = undefined;
    }
    return current;
  },
  async get(): Promise<string | null> {
    return (await deviceToken.restore())?.token ?? null;
  },
  async set(token: string, ownerId?: number): Promise<void> {
    if (!isAppShell()) return;
    const owner = ownerId !== undefined && Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : null;
    current = { token, ownerId: owner };
    // Android 进程被强停时 localStorage 可能尚未落盘。归属和凭据作为同一条目保存。
    await writeCredential('secure_token_set', { token: owner === null ? token : CREDENTIAL_PREFIX + owner + ':' + token });
  },
  async clear(): Promise<void> {
    if (!isAppShell()) return;
    current = null;
    await writeCredential('secure_token_delete');
  },
};

type ApiRequestInit = Omit<RequestInit, 'credentials'> & {
  subjectActivations?: Readonly<Record<string, string>>;
};

export interface RpcOptions {
  /** Web 可覆盖 Hono 路由基址；壳内始终直连配置的站点。 */
  baseUrl?: string;
  /** 测试与 SSR 可替换底层传输，凭证仍由适配器管理。 */
  fetch?: typeof globalThis.fetch;
}

function withoutCredentials(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.delete('Authorization');
  headers.delete('Cookie');
  headers.delete('X-Subject-Activations');
  return headers;
}

function webBase() {
  return typeof window !== 'undefined' ? window.location?.origin || undefined : undefined;
}

async function sendApi(
  input: RequestInfo | URL,
  { subjectActivations, ...init }: ApiRequestInit = {},
  transport: typeof globalThis.fetch = globalThis.fetch,
): Promise<Response> {
  const app = isAppShell();
  const request = input instanceof Request ? input : undefined;
  const path = request?.url ?? String(input);
  const target = apiUrl(path, app);
  const origin = app ? new URL(APP_ORIGIN).origin : webBase() ?? 'https://relative.invalid';
  const base = !app && typeof document !== 'undefined' ? document.baseURI || origin : origin;
  const url = new URL(target, base);
  // blob: 可能报告站点同源；设备令牌只给本站 HTTPS 请求。
  const local = !/^[/\\]{2}/.test(path.trim()) && /^https?:$/.test(url.protocol) && url.origin === origin;
  const headers = withoutCredentials(init.headers ?? request?.headers);
  const activations = local ? Object.entries(subjectActivations ?? {}).slice(0, 32) : [];
  if (local) {
    // 首个请求可能先于 checkSession，必须等安全存储读完才发出。
    if (app && current === undefined) await deviceToken.restore();
    if (app && current) headers.set('Authorization', 'Bearer ' + current.token);
    if (activations.length) {
      headers.set('X-Subject-Activations', activations.map(([id, value]) => id + ':' + value).join(','));
    }
  }
  // 原样交还响应流，取消信号、请求体与 keepalive 仍由调用方控制。
  // 浏览器跨源跳转时会去掉标准认证头，但不会去掉科目激活头。
  return transport(request ?? target, {
    ...init, headers, credentials: app ? 'omit' : 'same-origin',
    ...(activations.length ? { redirect: 'error' } : {}),
  });
}

export function apiFetch(path: string, init?: ApiRequestInit): Promise<Response> {
  return sendApi(path, init);
}

export function createRpcClient(options: RpcOptions = {}) {
  return hc<AppType>(isAppShell() ? APP_ORIGIN + '/' : options.baseUrl ?? '/', {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => sendApi(input, init, options.fetch),
  });
}

function sendAsset(target: string | URL, init: Omit<RequestInit, 'credentials'> = {}): Promise<Response> {
  const pageBase = typeof document !== 'undefined' ? document.baseURI : undefined;
  const pageOrigin = webBase();
  const fallback = pageBase || pageOrigin || 'https://relative.invalid';
  const url = new URL(target, fallback);
  // 资源出口不能用于站内 API，否则新增接口仍可能漏带令牌。
  if (url.origin === pageOrigin || url.origin === new URL(fallback).origin || url.origin === new URL(APP_ORIGIN).origin) {
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* 畸形路径交给浏览器处理。 */ }
    if (/^\/api(?:[/\\]|$)/i.test(path)) throw new TypeError('站内 API 必须使用 apiFetch');
  }
  return fetch(target, { ...init, headers: withoutCredentials(init.headers), credentials: 'omit' });
}

/** 公开静态资源和外链无权使用设备令牌或 Cookie，站内相对路径在壳内回源。 */
export function fetchPublicAsset(path: string, init?: Omit<RequestInit, 'credentials'>): Promise<Response> {
  return sendAsset(apiUrl(path), init);
}

export function fetchBundledAsset(path: string, init?: Omit<RequestInit, 'credentials'>): Promise<Response> {
  if (!isRelativeSitePath(path)) throw new TypeError('随包资源必须使用相对路径');
  // App 以相对 base 打包，离线读取必须跟随入口而非线上 API 源。
  return sendAsset(new URL(path.replace(/^\//, ''), document.baseURI), init);
}

export async function bundledJson<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetchBundledAsset(path, { signal });
  return res.ok ? res.json() as Promise<T> : null;
}

export async function requestJson<T>(url: string, init: ApiRequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await apiFetch(url, { ...init, headers });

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
}
