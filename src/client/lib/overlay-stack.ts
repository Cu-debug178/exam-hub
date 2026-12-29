type Close = () => void;

// 只在壳内绑定 History。Tauri Android 的 AppPlugin 将系统返回键交给 WebView 历史。
// 同一页共用一个同 URL 标记，避免弹层互换或乱序卸载留下多条空历史。
export function createOverlayStack() {
  const layers: { close: Close }[] = [];
  let guard: Close | undefined;
  let history: History | undefined;
  let marked = false;
  let removing = false;
  let replaceUrl: string | undefined;
  let pendingPush: string | undefined;

  function removeMarker(target: History) {
    target.back();
    removing = true;
  }

  function syncMarker() {
    if (!history || removing) return;
    try {
      if (layers.length || guard) {
        if (!marked) {
          history.pushState({ ehOverlay: true }, '');
          marked = true;
        }
      } else if (marked && history.state?.ehOverlay) {
        // 点叉、Esc、原生轻触关闭也要回收标记。back 是异步的，期间可能又打开了导出。
        removeMarker(history);
      }
    } catch {
      // 受限 WebView 可能拒绝写历史，仍保留按钮和原生关闭路径。
    }
  }

  function registerOverlay(close: Close) {
    const layer = { close };
    layers.push(layer);
    syncMarker();
    return () => {
      const index = layers.indexOf(layer);
      if (index < 0) return;
      layers.splice(index, 1);
      queueMicrotask(syncMarker);
    };
  }

  function handleBack(): boolean {
    // 先出栈，关闭动画完成后再注销也不会误删下一层。
    const layer = layers.pop();
    if (!layer) return false;
    layer.close();
    queueMicrotask(syncMarker);
    return true;
  }

  function writeRoute(url: string, push: boolean) {
    const target = history ?? window.history;
    if (!marked) {
      if (push) target.pushState(null, '', url);
      else target.replaceState(null, '', url);
    } else if (removing) {
      // 组件卸载与切页可能同帧发生，等标记回收后再写，避免退掉新页面。
      if (push || pendingPush) pendingPush = url;
      else replaceUrl = url;
    } else if (push && replaceUrl) {
      // 连续切模式再离页时，先把新模式写进真正的题组记录，再追加目标页。
      removeMarker(target);
      pendingPush = url;
    } else if (push) {
      // 将当前标记直接用作新路由，原页面仍在下一层。
      target.replaceState(null, '', url);
      marked = false;
      queueMicrotask(syncMarker);
    } else {
      // 抽屉打开时仍可切换学习模式。回到下面的真实记录时把新模式补写回去。
      target.replaceState(target.state, '', url);
      replaceUrl = url;
    }
  }

  function onPopState(): boolean {
    if (!history || !marked) return false;
    marked = false;
    const manual = removing;
    removing = false;
    if (replaceUrl) history.replaceState(history.state, '', replaceUrl);
    if (pendingPush) history.pushState(null, '', pendingPush);
    replaceUrl = pendingPush = undefined;
    if (!manual && !handleBack()) guard?.();
    syncMarker();
    return true;
  }

  return {
    registerOverlay, handleBack, onPopState, writeRoute,
    bindHistory(target: History) {
      history = target;
      syncMarker();
    },
    protectRoute(onBack: Close) {
      guard = onBack;
      syncMarker();
      return () => {
        if (guard === onBack) guard = undefined;
        queueMicrotask(syncMarker);
      };
    },
  };
}

export const overlayStack = createOverlayStack();
export const { registerOverlay, handleBack } = overlayStack;
