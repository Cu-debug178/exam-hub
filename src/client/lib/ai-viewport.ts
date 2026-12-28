// 键盘可能只缩视觉视口，也可能连布局视口一起缩。底栏与键盘重叠的部分只能扣一次。
export function aiViewportBounds(
  layoutHeight: number,
  viewport: Pick<VisualViewport, 'height' | 'offsetTop'>,
  topBar: number,
  bottomBar: number,
) {
  const height = Math.round(viewport.height);
  const top = Math.max(0, Math.round(viewport.offsetTop));
  const inset = Math.max(0, layoutHeight - height - top);
  const start = Math.max(topBar, top);
  const end = Math.max(bottomBar, inset);
  // 上下栏之间放不下单行输入和内边距时，右抽屉临时覆盖栏区，保留自身滚动和关闭入口。
  const cramped = layoutHeight - start - end < 88;
  return {
    drawerTop: cramped ? top : start,
    drawerBottom: cramped ? inset : end,
    // 手机底抽屉忽略地址栏收放引起的微小偏移。
    sheetInset: inset >= 48 ? inset : 0,
    height,
  };
}
