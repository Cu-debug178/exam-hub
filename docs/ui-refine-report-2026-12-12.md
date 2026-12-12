# Exam Hub UI 精修报告（2026-12-12）

本次精修基于 `ui-refine-brief.md`、`AGENTS.md` 与 `DESIGN.md` 执行，严格限定在**视觉与微交互层**：未改动任何页面信息架构、题卡结构、顶栏构成、AI 入口位置（右边缘标签 + 侧边抽屉 + 手机底部面板）、后端接口、题库结构或业务逻辑。

---

## 一、设计依据映射

1. **液态玻璃只放一层**（单层玻璃 + 实色内容层分工）
2. **圆角顺不顺看曲率**（连续曲率 squircle 单点规则、同心嵌套与真圆豁免）
3. **天天见却叫不出名的界面零件**（分段控件、骨架屏、空状态、进度/开关/徽标、触控目标与底部面板手感）

---

## 二、改动清单与依据

### 主题 1：AI 辅导边缘标签、抽屉排版与手机底部面板（`AiPanel.svelte`、`app.css`）

| 精修项 | 改动内容 | 依据原则 |
|---|---|---|
| **单层玻璃分层** | 仅保留 `.ai-drawer` 外壳为单层液态玻璃（供头部/快捷栏/输入栏透出）；移除 `.ai-edge-tab` 重复 `backdrop-filter` 改为实色表面；将 `.ai-drawer-body` 设为实色阅读底面（`var(--surface)`），用户气泡、引用块、快捷 chip、输入区与浮钮 `.ai-sel-pill` 均为实色 + 细描边，避免双层模糊发灰 | 原则 1（单层玻璃） |
| **边缘标签位置与层级** | `.ai-edge-tab` 改用 `clamp(...)` 结合 `--ai-drawer-top` / `--ai-drawer-bottom` 精确居中于顶栏与底部栏走廊（刷题与背题模式均与抽屉中线对齐）；抽屉与标签共享 `--ai-drawer-actual-w` 及 `var(--dur-sheet) var(--ease-drawer)` 同步滑出无漂移；静态克制、桌面 hover 微探出 `-2px`（展开态贴合抽屉不留缝）、按下 `scale: 0.96` | 原则 1 + 3（交互层级与对齐） |
| **抽屉内部排版与气泡** | 统一头部标题（`AI 辅导`）、题号徽标描边与等宽数字；额度行结构化排版并在余量为 `0` 时用 `--amber` 标注（水墨屏下划线），预留最小高度避免异步加载抖动；用户消息改为右对齐实色气泡（`max-inline-size: 86%`，`16px 16px 5px 16px`），AI 回复保持左对齐开放排版（`min(100%, 60ch)`）与 `题目讲解` 左侧细线（复用 `.ans-box` 语汇），确保 `<RichText>` 内代码块/表格绝不形成卡片套卡片 | 原则 1 + 2 + 无嵌套卡片红线 |
| **引用块与输入区** | 将 `.ai-quote-chip` 与 `.ai-msg-quote` 的 `border-inline-start` 改为内嵌竖向细胶囊 `::before`，消除圆角处边框弯折成月牙的畸变；清除按钮改用居中 SVG 叉号；`.ai-input:focus` 对齐全站 `3px var(--primary-soft)` 聚焦环；流式「停止」按钮补齐方形停止图标 | 原则 2（连续曲率视觉纯净）+ 3 |
| **流式占位与滚动跟随** | 流式 delta 滚动跟随改为 `requestAnimationFrame` 合并瞬时 `scrollTop` 写入，消除每块文本反复重启 `smooth` 动画造成的卡顿，同时保持 `>140px` 手动上滚不抢焦点；补齐首 token 前 3 点呼吸占位（`.ai-thinking-dots`）与流式末端光标（`.ai-stream-text.is-streaming::after`），并在 `prefers-reduced-motion` 与水墨屏下完全静默/隐藏 | 原则 3（微交互反馈） |
| **手机底部面板** | 把手微调至 `38×4.5px` 拖拽时高亮；高度改为 `min(max(72dvh, 380px), calc(var(--ai-vv-h, 100dvh) - safe-top - 12px))` 并辅以 `visualViewport` 键盘高度监听（`>=48px` 过滤地址栏抖动），使 Android `dvh` 与 iOS Safari 虚拟键盘弹起时面板均可读且不叠底部安全区；下拉关闭改为指数平滑瞬时速度 + 24% 比例距离阈值 + 向上回甩取消 + 蒙层透明度随拖拽联动 + `pointercancel` 独立回弹 | 原则 3（原生底部面板手感） |
| **空态 / 加载态 / 错误态 / 额度态** | 未登录态与已登录空态统一到 `.empty-state--compact`（图标 + 标题 + 说明 + 下一步主动作：去登录 / 讲讲这道题 / 选中后输入问题）；`explainError` 与 `askError` 统一为单层红语义提示条并补齐 `askError` 的「重试 / 知道了」动作；额度用尽态改为琥珀语义提示并给出具体下一步（如讲解用尽引导「去提问」、提问用尽引导「讲讲这道题」、均用尽给出「收起」） | 原则 3（零件用对） |

### 主题 2：全站零件一致性、单层玻璃修复、空状态与骨架屏补漏（`app.css`、`DESIGN.md` 及 7 个页面/组件）

| 精修项 | 改动内容 | 依据原则 |
|---|---|---|
| **全站单层玻璃审计** | 移除 `dialog.eh-dialog::backdrop` 的第二层 `backdrop-filter: blur(8px)`（保留平滑暗化蒙层），使 `<dialog>` 自身为唯一玻璃层；为不透明的 `.eh-settings-dialog` 显式关闭继承的 `backdrop-filter`；新增实色主题色浅底 token `--primary-surface`（亮/暗/水墨三端）替代 `color-mix()`，同时规避 Tailwind v4 对 `color-mix()` 生成实蓝回退的对比度隐患 | 原则 1（单层玻璃） |
| **圆角、徽标与控件 Token 收敛** | 14 处硬编码 `999px` 胶囊收敛到 `var(--radius-pill)`（水墨屏自动方角一致）；对齐 `.pill-badge` / `.pill-badge-mastered` / `.q-type-pill` / `.mock-score-pill` / `.mock-ai-grade-tag` 的高度、细描边与 `tabular-nums`；补齐 `.eh-seg-opt` / `.eh-auth-tab` / `.bank-switch-pill` 的 `:active` 按压与桌面 hover 门控；`.eh-icon-close`、`.tag-eye`、`.ans-format-btn` 补齐 `≥44px` 触控热区；`input.eh-native-switch` 补齐 `prefers-reduced-motion` 与 `forced-colors` 规则；`AnswerBox.svelte` 背题隐藏占位替换内联 `rounded-xl` 为 token 化的 `.ans-hidden-placeholder`；`.ai-thinking-dot` / `.ai-chip-spinner` 纳入 overrides 层唯一 `corner-shape: round` 真圆豁免列表（未在组件中散落任何 `corner-shape`） | 原则 2 + 3 |
| **空状态与骨架屏补漏** | 补全 12-11 轮遗漏的 6 处单句空/错态：`Home.svelte` 书架加载失败、`Quiz.svelte` 题库加载失败、`App.svelte` 管理后台加载失败、`MockReviewView.svelte` 筛选无匹配（新增「查看全部题目」下一步按钮）、`AnswerSheetPopover.svelte` 空答题卡、`AnnouncementModals.svelte` 空公告中心；书架骨架屏 `.book-cover-skeleton` / `.book-prog-skeleton` 补齐统一呼吸脉冲、高度对齐与水墨屏隐藏 + 文本回退（`正在加载书架…`）；`.quiz-skel-opt` 圆角 `15px → 14px` 对齐 `.opt-item` | 原则 3（空态与骨架屏） |

---

## 三、偏离说明与理由

1. **同步更新了 `DESIGN.md`**：简报主要聚焦代码实现，但按 `DESIGN.md` 第 77 行检查项要求（修改或新增 token / 规则时需在同一提交同步文档），补充了单层玻璃原则、`--primary-surface` token 说明及新增真圆豁免项。
2. **引入 `--primary-surface` 实色 token 替代 `color-mix()`**：初版曾在 `.ai-edge-tab.is-open` 与 `.ai-msg.is-user` 中使用 `color-mix(in srgb, var(--primary) ..., var(--surface))`，但检查生产构建产物时发现 Tailwind v4 会为旧浏览器自动生成 `background: var(--primary)` 回退，导致无 `color-mix` 环境下深蓝底叠加蓝字/深灰字。改为在 `@layer tokens` 显式定义三端（亮色 `#e8f2fc` / 深色 `#223041` / 水墨 `#fff`）实色 token，彻底消除兼容风险与暗色透字。
3. **无头浏览器实机渲染未在本地执行**：当前运行环境未预装 Chromium / Playwright 二进制，未能自动截取三档视口截图；已通过 `npm run check`、`npm run build`、生产 CSS 产物核对、CSS 括号/hover 媒体门控/渐变/缓动脚本审计以及三档断点几何推演完成静态验收。建议部署前在真机或浏览器 DevTools 快速抽查桌面（1280px）、平板（820px）、手机（390px）三档及水墨屏开关表现。

---

## 四、验收结果

- `npm run check`：`svelte-check` **0 errors, 0 warnings**，`tsc -p tsconfig.worker.json --noEmit` 通过。
- `npm run build`：`verify:banks`（3 套题库 / 660 题 / 119 widgets）与 `vite build` 均成功。
- 静态红线检查：0 处未门控 `:hover`、0 处蓝紫渐变、0 处 UI `ease-in`、0 处新增散落 `corner-shape`、所有 `backdrop-filter` 均为单层且在水墨屏与 `prefers-reduced-transparency` 下全部清除。
