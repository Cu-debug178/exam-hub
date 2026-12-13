# Exam Hub 导出功能实现报告（REPORT-export.md）

> 日期：2026-12-13  
> 基准提交：`f217470`（Svelte 5 Runes + TypeScript + Vite + Tailwind CSS v4 + Cloudflare Workers）  
> 红线校验：未改动任何题库 JSON 数据、AI 后端逻辑与 D1 表结构；首屏入口零重型导出依赖。

---

## 一、架构总览（Export IR + 分层适配器 + 三级按需懒加载）

所有导出格式共享同一份纯函数生成的中间表示 `ExportIR`（`src/client/lib/export/ir-builder.ts`），确保预览区与最终导出文件在题序、大题分组、随机打乱、选项重映射标准答案与用户模考复盘数据上 **100% 严格一致**。

### 核心模块清单

| 层级 | 文件路径 | 职责 |
|---|---|---|
| 类型契约 | `src/client/lib/export/types.ts` | `ExportFormat` / `ExportScope` / `ExportPreset` / `ExportIR` / `ExportContext` / `AnkiRow` 等核心类型 |
| 文本与公式工具 | `src/client/lib/export/text-utils.ts` | LaTeX 片段拆分（`$$`/`\[`/`\(`/`$`，规避货币 `$10` 误判）、Markdown/Anki 定界符互转、`eh-widget` 结构化文本降级、文件名清洗与模板拼接、Blob 下载与剪贴板复制 |
| IR 构建引擎 | `src/client/lib/export/ir-builder.ts` | 上下文感知智能默认配置、8 种范围过滤、4 大试卷预设、FNV-1a + Mulberry32 确定性种子打乱、选项打乱与答案重映射、成对导出（`buildPairedExportIRs`） |
| 可发现性工具 | `src/client/lib/export/discoverability.ts` | 平台修饰键（`⌘`/`Ctrl`）识别、高意图一次性 Toast（`localStorage` 持久化）、右键原生菜单保护 |
| 0KB 适配器 | `src/client/lib/export/adapters/print-pdf.ts` | 隐藏 `<iframe>`（`width:210mm; position:fixed; left:-9999px; visibility:hidden`，非 `display:none`）+ 原生 `@media print` 矢量 PDF/打印；Safari flex/grid 断页重置；打印前等待 `document.fonts.ready` 与全部 `img.decode()` |
| 0KB 适配器 | `src/client/lib/export/adapters/markdown.ts` | 规范 Markdown 序列化（代码围栏、GFM 表格、LaTeX 公式、图片与 `eh-widget` 引用块） |
| 0KB 适配器 | `src/client/lib/export/adapters/txt.ts` | 干净纯文本序列化（适合微信/QQ 转发与电纸书阅读） |
| 0KB 适配器 | `src/client/lib/export/adapters/anki-tsv.ts` | Anki 2.1.54+ 5 列 TSV 序列化（`#separator:tab` / `#html:true` / `#guid column:1` / `#notetype column:2` / `#tags column:5`）、GUID 防重、`\(...\)` 公式定界符、安全单次转义 Cloze 挖空（不破坏代码块/图片 URL） |
| 懒加载适配器 | `src/client/lib/export/adapters/docx.ts` | `docx` + `latex-to-docx` 动态加载：Word 原生可编辑 OMML 公式（`<m:oMath>`）、显式声明 `ascii`/`hAnsi`/`eastAsia`/`cs` 字体防乱码、内嵌本地图片（WebP/SVG 自动 Canvas 转 PNG）、真实 Word 表格与页眉页码 |
| 懒加载适配器 | `src/client/lib/export/adapters/anki-apkg.ts` | `anki-apkg-export` + 自托管 `sql.js/dist/sql-wasm.wasm?url` 动态加载：Basic + Cloze 混合牌组打包、固定 `noteId` GUID 防重、自动抓取本地图片内嵌离线媒体并重写 `<img src>` |
| 纸面与预览组件 | `src/client/components/export/ExportPaperView.svelte`<br>`ExportRichContent.svelte`<br>`ExportStaticWidget.svelte` | 右侧纯白不透明 A4 预览纸（210mm `scale` 自适应缩放）与隐藏 iframe 打印共用同一份 DOM；同步静态渲染 CFG 矢量 SVG 与 GridStepper 表格 |
| 玻璃弹窗 | `src/client/components/ExportModal.svelte` | 原生 `<dialog showModal>`；Tier-1 液态玻璃（`blur(18px) saturate(165%)` + 72% 白）、独立「减弱透明」无障碍开关、内部零嵌套玻璃、全量离屏打印暂存与大题库 50 题预览软上限 |
| 全局入口组件 | `src/client/components/CommandPaletteModal.svelte`<br>`src/client/components/export/ExportContextMenu.svelte` | `Cmd/Ctrl+K` 全局命令面板（含导出命令与刷题页题目搜索）与书本/题面右键快捷导出菜单（带 `<kbd>` 徽章） |

---

## 二、触发快捷键与桌面零按钮可发现性设计

桌面端严格遵守 **「不提供按钮，快捷键触发」** 原则：主界面顶栏、底栏与书架不新增任何导出按钮，全部通过快捷键、命令面板与右键菜单触发；触屏设备（`@media (pointer: coarse)`）提供隐藏收纳入口保障无外接键盘可用。

### 快捷键一览（均含 IME `isComposing` / `keyCode === 229` 与 `repeat` 连发守卫）

| 快捷键 | 作用域 | 行为 |
|---|---|---|
| `Shift + E` | 首页 / 科目书架 / 刷题页（非输入焦点、无弹窗/浮层时） | 主入口：打开导出中心并自动感知当前上下文范围与默认预设；捕获阶段优先拦截并在 `Quiz.svelte` 放行 `Shift+字母`，不会误触主观题自评快捷键 `E` |
| `Cmd / Ctrl + K` | 首页 / 科目书架 / 刷题页 | 打开全局命令面板：输入「导出 / PDF / Word / Markdown / Anki / 错题」直达对应格式导出；刷题页内同时保留题目关键词实时检索与跳转 |
| `Cmd / Ctrl + P` | 首页 / 科目书架 / 刷题页（无其他弹窗时） | 温和拦截并打开导出中心（默认选中 `PDF / 打印`），左下角保留「仍需直接打印当前网页？调用浏览器原生打印」逃生入口；在导出弹窗内处于 `PDF / 打印` 模式再按 `Cmd/Ctrl+P` 直接触发 A4 打印；`Shift + Cmd/Ctrl + P` 不拦截 |
| `?`（可自定义帮助键） | 全站（除 `/admin`） | 打开桌面快捷键速查弹窗，已补充导出、命令面板与打印快捷键说明 |
| `/`（刷题页全文检索） | 刷题页 `SearchModal` | 检索「导出 / PDF / Word / Anki / 打印」时顶部同步浮现快捷导出命令项 |

### 可发现性通道

1. **高意图一次性 Toast**（全站 `localStorage` 键 `exam_hub_v2_export_tip_shown`，仅触发一次；若用户曾主动打开导出弹窗则永久静默）：
   - **模拟卷交卷后**（延迟 3.4s 避让分数提示）：提示 `按 Shift + E 可导出本套模考卷与复盘 PDF / Word`。
   - **错题本 ≥ 5 题**（进入错题模式或新错题达到 ≥ 5 题时）：提示 `错题已达 5 道 · 按 Shift + E 可一键导出错题 PDF / Word / Anki`。
2. **页脚淡字提示 + `?` 速查**：首页、科目书架、背题列表与模考复盘页底部提供低对比纯文本 `<kbd>` 提示（无按钮样式，触屏自动隐藏）；`KeyboardHelpModal` 与「设置 → 快捷键」均列出全局导出快捷键。
3. **右键上下文菜单（带 `<kbd>` 标签）**：右键首页科目书本、科目页全量/题型/老师原卷/历史模拟卷书本、刷题页题面，可按对应书本/题型/模拟卷/错题范围一键直达 PDF/Word/Markdown/Anki 导出。选中文本、输入框、链接、图片或弹窗内不劫持，完整保留浏览器原生右键菜单。
4. **触屏 `pointer: coarse` 收纳入口（桌面完全隐藏 `display: none`）**：
   - 刷题页底栏「更多」浮层（`#ehMorePopover`）底部增加导出入口；
   - 「设置 → 数据与帮助」中增加触屏专用导出入口，方便首页/科目页/背题/模考页面触屏使用。

---

## 三、支持格式、范围、预设与预览能力

### 6 种导出格式

1. **PDF / 打印（`print-pdf`）**：0KB 外部依赖，隐藏 iframe 原生矢量打印，保留中文可选中文本层、矢量 CFG 控制流图、GFM 表格与代码围栏。
2. **Word 文档（`docx`）**：按需懒加载 `docx` + `latex-to-docx`，原生 OMML 可编辑公式、规范 `Calibri + 宋体/黑体 + Consolas/等线` 中英字体声明、本地配图自动内嵌（WebP/SVG 自动转 PNG）、真 Word 表格与页眉页脚页码。
3. **Markdown（`markdown`）**：0KB 纯 TS 序列化，标准 `$...$`/`$$...$$` LaTeX 公式、GFM 表格、代码块与 `eh-widget` 引用块，支持源码实时预览与一键复制。
4. **纯文本（`txt`）**：0KB 纯 TS 序列化，清晰分隔线排版，适合微信/QQ 转发与电纸书阅读，支持一键复制。
5. **Anki TSV（`anki-tsv`）**：0KB 纯 TS 序列化，UTF-8 BOM + Anki 2.1.54+ 标准 5 列头部，固定 `eh-<bankId>-<qid>` GUID 防重、MathJax 定界符 `\(...\)`/`\[...\]`、填空题自动转 Cloze 挖空卡，带 **5 列校验表** 与源码切换预览。
6. **Anki 原生牌组（`anki-apkg`）**：按需懒加载 `anki-apkg-export` + 自托管 `sql-wasm.wasm`（零外网 CDN），自动构建 Basic + Cloze 混合模型并抓取本地图片打包入离线媒体库。

### 8 种题目范围 & 上下文感知默认

- 范围：`整库` / `当前本组` / `按章节` / `按考点` / `错题本` / `未掌握` / `已掌握` / `模拟卷（已保存随机卷 + 预置老师原卷）`，并支持叠加标准题型细化筛选。
- 上下文感知：模拟卷已交卷默认「当前模拟卷 + 模考复盘版」、未交卷默认「当前模拟卷 + 空白作答卷」；错题模式默认「错题本 + 逐题背诵版」；背题/刷题自动感知已选章节/考点或当前本组。

### 4 大预设、打乱重映射与成对导出

- 预设：**空白作答卷** / **答案后置卷** / **逐题背诵版** / **模考复盘版**。
- 打乱与重映射：支持确定性 6 位随机种子打乱题序与选项（自动排除「以上都对/A和B」等位置依赖题），标准答案按展示键自动重映射并标注原选项。
- **成对导出**：同一种子一键生成/打印「空白作答卷」+「配套答案卷」，题号与选项顺序严格一一对应，支持预览区实时切换查看两份卷面。
- **文件名模板**：`{题库名}_{范围}_{版本}_{YYYYMMDD}.{ext}`（成对导出自动附加 `-空白卷` / `-答案卷`）。

---

## 四、审查修复、构建体积与验证结果

### 本次审计发现并修复的关键问题

1. **`.apkg` SQLite WASM 版本错配（严重运行时缺陷）**：`anki-apkg-export@5.0.0` 内置的 `dist/sql-wasm.wasm`（658KB）来自 `sql.js@1.14.2`，而项目实际安装的 `sql.js` 为 `1.17.0`（688KB），导致运行 `AnkiExport.create` 时抛出 `TypeError: pa is not a function`。已改为直接引用 `sql.js/dist/sql-wasm.wasm?url`，与实际打包的 `sql.js` 胶水版本 100% 一致，实测生成有效 `.apkg`。
2. **Anki Cloze 双重 HTML 转义与代码块误替换**：原实现先在原始题干字符串上做占位符替换再交给富文本渲染器，会导致填空答案中的 `<`/`&` 被二次转义（`&amp;lt;`）且代码块内的 `__` 被误替为挖空。已改为仅对纯文本块植入安全占位符并单次转义，同时额外转义 `{{` 防止 Cloze 深度校验失败。
3. **弹窗内 Toast 被延迟吞掉**：`modern-ui.ts` 的 `showToast` 会在 `<dialog open>` 时延迟吐司至弹窗关闭。已为 `ExportModal` 底部栏新增即时内联绿色确认提示，复制/导出/打印反馈当场可见。
4. **`ExportModal` 后台同步重置配置风险**：通过 `wasOpen` + `untrack` 守卫，确保仅在弹窗由关闭转为打开时初始化上下文默认配置，避免后台云同步或目录更新冲掉用户正在调整的参数。
5. **`Shift+E` 与主观题自评 `e` 冲突防御**：在 `App.svelte` 捕获阶段处理 `Shift+E` 并在 `Quiz.svelte` 显式跳过 `Shift + ASCII 字母`，彻底杜绝误触发主观题判对。
6. **补全整套液态玻璃与 A4 预览样式**：新增符合 `DESIGN.md` 的 Tier-1 液态玻璃弹窗、纯白不透明 A4 预览（含深色模式隔离）、命令面板、右键菜单、淡字页脚、触屏隐藏入口以及 `forced-colors` / `prefers-reduced-transparency` / `prefers-reduced-motion` / `data-eink="on"` 全模式适配。

### 生产构建与懒加载分包验证（`npm run check && npm run build`）

- `svelte-check` + `tsc -p tsconfig.worker.json`：**0 errors, 0 warnings**
- `npm run verify:banks`：**OK**（3 banks, 660 questions, 119 eh-widget blocks）
- `vite build` 产物分包（首屏 `index-*.js` 零 `docx` / `latex-to-docx` / `anki-apkg-export` / `sql.js` 引用）：
  - `dist/client/assets/index-*.js`：404.65 kB（gzip 126.93 kB）— 首屏主包
  - `dist/client/assets/ExportModal-*.js`：90.57 kB（gzip 28.73 kB）— 首次呼出导出弹窗时按需加载
  - `dist/client/assets/docx-*.js`：269.19 kB（gzip 79.94 kB）— 仅点击导出 Word 时按需加载
  - `dist/client/assets/anki-apkg-*.js`：247.83 kB（gzip 87.31 kB）— 仅点击导出 `.apkg` 时按需加载
  - `dist/client/assets/sql-wasm-*.wasm`：688.28 kB（gzip 340.69 kB）— 自托管静态资产，仅导出 `.apkg` 时按需拉取

### 自动化测试验证

- `node scripts/test-export.mjs`：**6/6 全部通过**（种子打乱重映射与成对一致性、文件名模板、Markdown/TXT 与 `eh-widget` 降级、Anki TSV 5 列与安全 Cloze、真实 `.docx` 生成并校验 `<m:oMath>` 与中英字体、真实 `.apkg` 生成并校验 `collection.anki2` 与 `media`）。
- `node scripts/test-stores.mjs`：**19/19 全部通过**。
- `node scripts/test-worker-sync.mjs`：**4/4 全部通过**。

---

## 五、已知限制与后续可优化项

1. **屏幕与打印视图中的 LaTeX 公式**：项目为保持零外部 CDN 与极简首屏未内置 KaTeX 字体包，因此 A4 屏幕预览/浏览器打印直接展示源码公式文本；若需排版精美的原生可编辑公式，推荐使用 **Word (.docx)**（已自动转为原生 OMML 公式）或 **Anki**（自动转为 MathJax `\(...\)` / `\[...\]`）。
2. **`eh-widget` 在 Word / Markdown / TXT / Anki 中的呈现**：A4 预览与 PDF 打印会输出完整静态矢量 SVG（CFG 控制流图）与结构表（GridStepper）；Word / Markdown / TXT / Anki 中则自动降级为可读的结构化文字与独立路径摘要，避免裸吐 JSON。后续若需在 Word 中嵌入矢量图，可考虑借助离屏 SVG → Canvas PNG 转码插入。
3. **跨源外链图片打包**：同源 `/banks/...` 图片可无障碍打包进 `.docx` 与 `.apkg`；若未来题库引入无 CORS 头的第三方外链图片，浏览器 `fetch` 受同源策略限制会优雅降级为文字占位（Word）或保留原 `<img>` URL（Anki），不会阻断导出。
4. **浏览器成对文件下载提示**：选择「成对导出」下载 2 份 `.docx`/`.md`/`.txt` 时，部分浏览器首次会询问是否允许「同时下载多个文件」，允许后即可连续保存两份文件（打印/PDF 模式则会合并为同一份打印任务并自动分页，无需多文件授权）。
5. **移动端 Safari 预览打印**：iOS Safari 对隐藏 iframe 的 `window.print()` 支持受系统打印预览机制限制，若遇到空白预览建议在弹窗内改用「Word (.docx)」或「Markdown」导出，或点击弹窗左下角原生打印入口。
