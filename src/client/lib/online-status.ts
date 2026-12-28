export const OFFLINE_HINT = '离线不可用，联网后恢复';

// Svelte 的 online.current 读取 navigator.onLine 并监听 online/offline。
// WebView 未提供状态时保留原入口。在线也不保证服务可达，仍由原请求处理失败。
export function networkButton(online: boolean | undefined, title?: string, disabled = false) {
  const offline = online === false;
  return {
    disabled: offline || disabled,
    'aria-disabled': offline || disabled || undefined,
    title: offline ? OFFLINE_HINT : title,
  };
}
