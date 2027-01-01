import { isQuizCheckpoint } from '../../shared/checkpoints';
import type { ForceRefreshCommand, OpsStatusResponse, QuizCheckpoint } from '../../shared/types';
import { deleteCachedBank } from './bank-cache';
import { invalidateBankCache } from './banks';
import { fetchWithTimeout } from './fetch-timeout';

/**
 * 全站强制刷新客户端控制器（Module 3A / `ops:refresh`）。
 *
 * 设计要点：
 * - 与 `main.ts` 的 60s SW 自动更新共享互斥锁，避免 `controllerchange` 与 `ops:refresh` 并发双刷新。
 * - 每个 `commandId` 在当前标签页 `sessionStorage['eh_force_refresh_done_v1']` 中幂等记录一次
 *   （最多保留最近 20 条）；新打开的标签页通过 `bootServerTime - 15_000` 守卫跳过启动前已下发的旧指令。
 * - 刷新前严格执行「本机落盘 -> 捕获当前练习节点（绝不覆盖用户手动 1–3 号节点槽位）并回读校验 ->
 *   已登录且有待传变更时强制同步云端」三步流水线；任一步骤失败立即中止刷新、保留现场并向用户报错。
 */

export const FORCE_REFRESH_DONE_KEY = 'eh_force_refresh_done_v1';
export const FORCE_REFRESH_RESTORE_KEY = 'eh_force_refresh_restore_v1';

const MAX_DONE_COMMAND_IDS = 20;
const RESTORE_MAX_AGE_MS = 5 * 60_000;
const BOOT_SKEW_GUARD_MS = 15_000;
const POLL_INTERVAL_MS = 60_000;
const VISIBILITY_THROTTLE_MS = 10_000;
const STATUS_FETCH_TIMEOUT_MS = 10_000;
const CACHE_CLEAR_TIMEOUT_MS = 3_500;

export interface ForceRefreshRestorePayload {
  v: 1;
  commandId: string;
  userId: number;
  url: string;
  savedAt: number;
  checkpoint: QuizCheckpoint;
}

export type ForceRefreshStatus =
  | { state: 'idle' }
  | { state: 'saving'; command: ForceRefreshCommand }
  | { state: 'failed'; command: ForceRefreshCommand; reason: string };

export interface ForceRefreshCallbacks {
  /** 返回 true 时跳过强制刷新（例如正在 `/admin` 管理后台内操作）。 */
  isAdminView?: () => boolean;
  /** Step A：把本机模拟卷、刷题会话与同步库全部落盘。任一项有错必须返回 `{ ok: false, reason }`。 */
  flushLocalState: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Step B：在活跃练习（非 mock、非 undone、非管理员辅助答题）时捕获当前节点。
   * 不处于可捕获的练习态时返回 `null`；捕获异常时抛错即可触发中止。
   */
  captureActiveCheckpoint: () => { userId: number; checkpoint: QuizCheckpoint } | null;
  /** Step C：已登录且存在待传变更时执行云端同步，并校验未残余待传变更或错误。 */
  syncPendingCloud: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** 向界面报告保存中 / 已中止失败 / 空闲状态。 */
  onStatusChange: (status: ForceRefreshStatus) => void;
  /** 每次轮询 /api/ops/status 成功后回调，用于同步服务端降级档位与防抖间隔。 */
  onOpsStatus?: (status: OpsStatusResponse) => void;
}

export interface ForceRefreshExecuteOptions {
  clearCaches?: () => Promise<void>;
  reload?: () => void;
}

export interface ForceRefreshController {
  stop: () => void;
  retry: () => Promise<boolean>;
  dismissFailed: () => void;
  pollNow: () => Promise<void>;
}

// 与 main.ts SW controllerchange 共享的进程内刷新互斥锁。
let refreshInProgress = false;
// sessionStorage 被禁时的兜底内存去重集，防止单次页面生命周期内重复处理同一 commandId。
const memoryDoneIds = new Set<string>();

export function isForceRefreshInProgress(): boolean {
  return refreshInProgress;
}

export function tryAcquireRefreshLock(): boolean {
  if (refreshInProgress) return false;
  refreshInProgress = true;
  return true;
}

export function releaseRefreshLock(): void {
  refreshInProgress = false;
}

function isAdminLocation(): boolean {
  if (typeof window === 'undefined') return false;
  return /^\/admin(\/|$)/.test(window.location.pathname);
}

function readDoneCommandIds(): string[] {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(FORCE_REFRESH_DONE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const out: string[] = [];
          const seen = new Set<string>();
          for (const item of parsed) {
            if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
              const clean = item.trim();
              seen.add(clean);
              out.push(clean);
            }
          }
          return out.slice(-MAX_DONE_COMMAND_IDS);
        }
      }
      return [];
    }
  } catch {
    // 隐私模式或受损 JSON 时退回内存集合。
  }
  return Array.from(memoryDoneIds).slice(-MAX_DONE_COMMAND_IDS);
}

export function isForceRefreshDone(commandId: string): boolean {
  const clean = commandId.trim();
  if (!clean) return false;
  return readDoneCommandIds().includes(clean) || memoryDoneIds.has(clean);
}

export function markForceRefreshDone(commandId: string): void {
  const clean = commandId.trim();
  if (!clean) return;
  memoryDoneIds.delete(clean);
  memoryDoneIds.add(clean);
  while (memoryDoneIds.size > MAX_DONE_COMMAND_IDS) {
    const oldest = memoryDoneIds.values().next().value;
    if (oldest !== undefined) memoryDoneIds.delete(oldest);
    else break;
  }
  const next = readDoneCommandIds().filter((id) => id !== clean);
  next.push(clean);
  const trimmed = next.slice(-MAX_DONE_COMMAND_IDS);
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(FORCE_REFRESH_DONE_KEY, JSON.stringify(trimmed));
    }
  } catch {
    // sessionStorage 不可用时保留内存记录。
  }
}

function clearRestoreStorage(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(FORCE_REFRESH_RESTORE_KEY);
    }
  } catch {
    // Ignore storage removal errors.
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(FORCE_REFRESH_RESTORE_KEY);
    }
  } catch {
    // Ignore storage removal errors.
  }
}

function writeRestorePayloadVerified(payload: ForceRefreshRestorePayload): boolean {
  let raw: string;
  try {
    raw = JSON.stringify(payload);
  } catch {
    return false;
  }
  try {
    if (typeof sessionStorage === 'undefined' || typeof localStorage === 'undefined') {
      return false;
    }
    sessionStorage.setItem(FORCE_REFRESH_RESTORE_KEY, raw);
    const sessionMatches = sessionStorage.getItem(FORCE_REFRESH_RESTORE_KEY) === raw;
    localStorage.setItem(FORCE_REFRESH_RESTORE_KEY, raw);
    const localMatches = localStorage.getItem(FORCE_REFRESH_RESTORE_KEY) === raw;
    if (!sessionMatches || !localMatches) {
      clearRestoreStorage();
      return false;
    }
    return true;
  } catch {
    clearRestoreStorage();
    return false;
  }
}

/** 非破坏性探测当前是否存在待恢复的强制刷新暂存载荷，用于启动阶段避免与默认 URL 路由竞态。 */
export function hasPendingForceRefreshRestore(): boolean {
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(FORCE_REFRESH_RESTORE_KEY)) {
      return true;
    }
  } catch {
    // Fall through to localStorage check.
  }
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(FORCE_REFRESH_RESTORE_KEY)) {
      return true;
    }
  } catch {
    // Storage unavailable.
  }
  return false;
}

/**
 * 读取并立即销毁强制刷新前暂存的练习节点。
 * 超过 5 分钟、格式不合法或账号 userId 不一致的载荷一律丢弃。
 */
export function consumeForceRefreshRestore(currentUserId: number): ForceRefreshRestorePayload | null {
  let raw: string | null = null;
  try {
    if (typeof sessionStorage !== 'undefined') {
      raw = sessionStorage.getItem(FORCE_REFRESH_RESTORE_KEY);
    }
  } catch {
    raw = null;
  }
  if (!raw) {
    try {
      if (typeof localStorage !== 'undefined') {
        raw = localStorage.getItem(FORCE_REFRESH_RESTORE_KEY);
      }
    } catch {
      raw = null;
    }
  }
  // 无论解析是否通过都立即删除，确保一次性消费且不跨账号残留。
  clearRestoreStorage();
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (typeof obj.commandId !== 'string' || !obj.commandId.trim()) return null;
    if (typeof obj.userId !== 'number' || !Number.isSafeInteger(obj.userId) || obj.userId < 0) return null;
    if (obj.userId !== currentUserId) return null;
    if (typeof obj.url !== 'string') return null;
    if (typeof obj.savedAt !== 'number' || !Number.isFinite(obj.savedAt)) return null;
    const ageMs = Date.now() - obj.savedAt;
    if (ageMs > RESTORE_MAX_AGE_MS || ageMs < -60_000) return null;
    if (!isQuizCheckpoint(obj.checkpoint)) return null;
    return {
      v: 1,
      commandId: obj.commandId.trim(),
      userId: obj.userId,
      url: obj.url,
      savedAt: obj.savedAt,
      checkpoint: obj.checkpoint,
    };
  } catch {
    return null;
  }
}

async function defaultClearCachesAndUpdateSw(): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  try {
    invalidateBankCache();
  } catch {
    // Ignore in-memory invalidation errors.
  }
  tasks.push(deleteCachedBank().catch(() => {}));

  if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
    tasks.push(
      caches
        .keys()
        .then((names) =>
          Promise.allSettled(
            names.filter((name) => name.startsWith('exam-hub-')).map((name) => caches.delete(name))
          )
        )
        .catch(() => {})
    );
  }

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    tasks.push(
      navigator.serviceWorker
        .getRegistration()
        .then((reg) => reg?.update())
        .catch(() => {})
    );
  }

  await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => setTimeout(resolve, CACHE_CLEAR_TIMEOUT_MS)),
  ]);
}

function isValidForceRefreshCommand(raw: unknown): raw is ForceRefreshCommand {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const cmd = raw as Record<string, unknown>;
  return (
    typeof cmd.commandId === 'string' &&
    cmd.commandId.trim().length > 0 &&
    typeof cmd.issuedAt === 'number' &&
    Number.isFinite(cmd.issuedAt) &&
    typeof cmd.expiresAt === 'number' &&
    Number.isFinite(cmd.expiresAt) &&
    typeof cmd.issuedBy === 'string'
  );
}

/**
 * 严格执行「先保存、后重载；任一环节失败即中止」的强制刷新流水线。
 * 返回 `true` 表示已通过全部校验并触发重载，`false` 表示已中止（或互斥锁被占用）。
 */
export async function executeForceRefresh(
  command: ForceRefreshCommand,
  callbacks: ForceRefreshCallbacks,
  options: ForceRefreshExecuteOptions = {}
): Promise<boolean> {
  if (!tryAcquireRefreshLock()) return false;

  callbacks.onStatusChange({ state: 'saving', command });
  let wroteRestore = false;

  const abort = (reason: string): false => {
    if (wroteRestore) {
      // 中止重载后用户会继续原地作答，必须清除本次临时快照，避免下次手动刷新误回滚。
      clearRestoreStorage();
    }
    releaseRefreshLock();
    callbacks.onStatusChange({ state: 'failed', command, reason });
    return false;
  };

  // Step A: 本机模拟卷 / 刷题会话 / 同步库强制落盘
  try {
    const localResult = await callbacks.flushLocalState();
    if (!localResult.ok) {
      return abort(localResult.reason || '本机进度保存失败');
    }
  } catch (err) {
    return abort(err instanceof Error ? err.message : '本机进度保存失败');
  }

  // Step B: 捕获活跃练习节点并双写 sessionStorage + localStorage + 回读校验（不触碰手动槽 1–3）
  try {
    const captured = callbacks.captureActiveCheckpoint();
    if (captured !== null) {
      if (!isQuizCheckpoint(captured.checkpoint)) {
        return abort('当前练习节点数据不完整');
      }
      const payload: ForceRefreshRestorePayload = {
        v: 1,
        commandId: command.commandId,
        userId: captured.userId,
        url: typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/',
        savedAt: Date.now(),
        checkpoint: captured.checkpoint,
      };
      if (!writeRestorePayloadVerified(payload)) {
        return abort('本机存储空间不足或被禁用，节点暂存校验未通过');
      }
      wroteRestore = true;
    }
  } catch (err) {
    return abort(err instanceof Error ? err.message : '当前练习节点保存失败');
  }

  // Step C: 已登录且存在待同步记录时必须成功提交云端
  try {
    const syncResult = await callbacks.syncPendingCloud();
    if (!syncResult.ok) {
      return abort(syncResult.reason || '云端同步失败');
    }
  } catch (err) {
    return abort(err instanceof Error ? err.message : '云端同步失败');
  }

  // 全部保存成功：先记录幂等 commandId，再清缓存并触发重载（保持互斥锁直至页面卸载）。
  markForceRefreshDone(command.commandId);
  try {
    if (options.clearCaches) {
      await options.clearCaches();
    } else {
      await defaultClearCachesAndUpdateSw();
    }
  } catch {
    // 缓存清理失败不影响以最新版本重新加载页面。
  }

  if (options.reload) {
    options.reload();
  } else if (typeof window !== 'undefined') {
    window.location.reload();
  }
  return true;
}

/**
 * 启动 `/api/ops/status` 轮询（启动即查 + 每 60s + 切回前台节流 ≥10s），
 * 自动检测管理员下发的全站强制刷新指令并协调安全重载。
 */
export function startForceRefreshPoller(callbacks: ForceRefreshCallbacks): ForceRefreshController {
  let stopped = false;
  let polling = false;
  let bootServerTime: number | null = null;
  let failedCommand: ForceRefreshCommand | null = null;
  let failedCommandId: string | null = null;
  let lastVisibilityPollAt = 0;

  const isAdmin = () => isAdminLocation() || Boolean(callbacks.isAdminView?.());

  const runCommand = async (command: ForceRefreshCommand): Promise<boolean> => {
    const ok = await executeForceRefresh(command, {
      ...callbacks,
      onStatusChange: (status) => {
        if (status.state === 'failed') {
          failedCommand = status.command;
          failedCommandId = status.command.commandId;
        } else if (status.state === 'idle') {
          failedCommand = null;
          failedCommandId = null;
        }
        callbacks.onStatusChange(status);
      },
    });
    if (ok) {
      failedCommand = null;
      failedCommandId = null;
    }
    return ok;
  };

  const pollOnce = async (): Promise<void> => {
    if (stopped || polling || isForceRefreshInProgress()) return;
    polling = true;
    try {
      const res = await fetchWithTimeout(
        '/api/ops/status',
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        },
        STATUS_FETCH_TIMEOUT_MS
      );
      if (!res.ok || stopped) return;
      const data = (await res.json().catch(() => null)) as Partial<OpsStatusResponse> | null;
      if (!data || typeof data.serverTime !== 'number' || !Number.isFinite(data.serverTime)) {
        return;
      }

      if (bootServerTime === null) {
        const uptimeMs =
          typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? Math.round(performance.now())
            : 0;
        bootServerTime = data.serverTime - uptimeMs;
      }

      callbacks.onOpsStatus?.(data as OpsStatusResponse);

      const command = isValidForceRefreshCommand(data.forceRefresh) ? data.forceRefresh : null;
      if (!command) {
        // 管理员取消指令或指令自然过期后，清理残留的失败横幅。
        if (failedCommandId !== null) {
          failedCommand = null;
          failedCommandId = null;
          callbacks.onStatusChange({ state: 'idle' });
        }
        return;
      }

      if (isAdmin()) return;
      if (command.expiresAt <= data.serverTime) return;
      if (isForceRefreshDone(command.commandId)) return;

      // 新开标签页守卫：指令在当前标签启动前 15s 以上签发，说明本页已是刷新后的新会话，直接记已执行。
      if (command.issuedAt < bootServerTime - BOOT_SKEW_GUARD_MS) {
        markForceRefreshDone(command.commandId);
        return;
      }

      if (failedCommandId === command.commandId) return;

      await runCommand(command);
    } catch {
      // 网络波动或离线时静默等待下轮轮询。
    } finally {
      polling = false;
    }
  };

  const timer =
    typeof window !== 'undefined' ? window.setInterval(() => void pollOnce(), POLL_INTERVAL_MS) : null;

  const onVisibilityChange = () => {
    if (stopped || typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (now - lastVisibilityPollAt < VISIBILITY_THROTTLE_MS) return;
    lastVisibilityPollAt = now;
    void pollOnce();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  void pollOnce();

  return {
    stop() {
      stopped = true;
      if (timer !== null && typeof window !== 'undefined') {
        window.clearInterval(timer);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    },
    async retry(): Promise<boolean> {
      if (stopped || !failedCommand) return false;
      const target = failedCommand;
      failedCommandId = null;
      return runCommand(target);
    },
    dismissFailed() {
      if (failedCommand) {
        markForceRefreshDone(failedCommand.commandId);
      }
      failedCommand = null;
      failedCommandId = null;
      callbacks.onStatusChange({ state: 'idle' });
    },
    pollNow: pollOnce,
  };
}
