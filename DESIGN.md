# Exam Hub Design System

Design tokens, corner rules, and component patterns for Exam Hub v2. `AGENTS.md` holds the enforceable agent rules and points here; this file is the design reference behind them. Read it before frontend/visual work. Source of truth for values is `src/client/app.css` (tokens layer) — if this file and the CSS disagree, fix this file.

## Visual Identity

- **Apple Daylight neutrals**: light gray canvas (`--bg #f5f5f7`), white surfaces, hairline borders; True Dark palette under `[data-theme="dark"]`.
- **One primary**: Apple System Blue (`--primary #0071e3` light / `#4da3ff` dark). Warm editorial bookmark accent (`--accent #a64b00`) for book/spine details only.
- **No blue-purple gradients**, no neon/AI-SaaS styling, anywhere (backgrounds, buttons, cards, borders, text).
- **One visual box layer per region**: never nest a bordered/shadowed card inside another card. Hierarchy comes from typography, whitespace, hairlines, and alignment.
- **Single glass layer only**: translucent `backdrop-filter` applies to at most one floating surface layer at a time (e.g., dialog panel, popover panel, sticky bar, or AI drawer chrome). Never stack glass over glass (modal `::backdrop` stays dimmed without blur; AI edge tab, floating pill, reading body, bubbles, and quote blocks use solid surfaces + hairlines).
- **Zero external dependencies**: system font stacks only (SF Pro / PingFang SC / Microsoft YaHei UI; New York / Songti SC serif for book titles), no CDN fonts or assets (mainland-China direct access).

## Corners: Continuous Curvature (Squircle)

**Rule: every rounded surface uses continuous-curvature corners.** A plain `border-radius` arc jumps curvature from 0 on the straight edge to maximum at the junction — like snapping a steering wheel to full lock — and reads as "hard" next to Apple UI. Squircle eases curvature in and out (the same reason railways and highways use transition curves at bend entries), so corners look smooth at any size. Reference: Ludi, 《苹果圆角为什么看着更顺：连续曲率圆角》 (Notion「UI 设计」column).

### Implementation (do not scatter)

- One block: `@supports (corner-shape: squircle)` in the **overrides layer** of `src/client/app.css`, mirrored scoped to `.adm-root` in `src/client/admin.css`. It applies `corner-shape: squircle` universally (inert where `border-radius` is 0).
- Browsers without `corner-shape` ignore it and keep ordinary rounded corners — progressive enhancement, zero layout impact. Never add a JS/polyfill fallback.
- A few components (dialog, popover panel, book cover, option item, settings group) also declare `corner-shape: squircle` locally from before the universal rule; harmless duplication, do not add more.

### Exemptions (stay `round`)

- **True circles** (50% radius): status dots, unread dots, avatars, round icon buttons (book create/delete, home bookshelf prev/next `.bk-nav-btn` and spine pin dots `.bk-spine-pin-dot` in `bookshelf.css`, quiz back/tool buttons, drill prev, AI quote clear, AI thinking dots & spinner), option keys in single-choice mode, and the Apple switch capsule track/thumb (`.eh-switch-*`). A superellipse would deform them into blobs. Multi-choice option keys are rounded squares and stay squircle. `bookshelf.css` also keeps classic book bindings and 2-page spreads `round` via `:is(...)` inside `@layer overrides` so it unconditionally beats `app.css` `:where(*)`.
- **Progress bar** (`progress.eh-progress`): track/fill pseudo-elements use plain arcs; keep the element `round` so clip and fill agree.
- **E-ink mode** (`html[data-eink="on"]`): all corners return to plain arcs at the reduced 2–4px radii for print-like crispness.
- Pseudo-elements (switch knob, scrollbar thumb, progress fill) are not matched by the universal rule and keep their own arcs — do not "fix" them.

### Radius sizing

Squircle looks **squarer than a plain arc at the same value** (its bend starts earlier and ends later). When the universal rule landed, radii ≥ 7px were bumped ~+2–3px to preserve the previous roundness. Follow the same offset for new surfaces:

| Surface | Radius |
|---|---|
| Pills (buttons, chips, badges, segmented tracks) | `999px` / `var(--radius-pill)` (continuous capsule) |
| Large cards, dialogs, popovers | 17–24px (`--radius: 17px`; dialog 20px, popover 18px) |
| Option cards, settings groups | 14px (pre-tuned with squircle, do not bump) |
| Inputs, banners, widgets, code/table wraps | 13–16px |
| Small controls (nav items, sheet numbers, tabs) | 10–13px |
| Tiny details (kbd, code tags, marks, ≤6px) | unchanged; squircle is invisible at this size |

- **Concentric nesting**: inner radius ≈ outer radius − padding (e.g., segmented track 13px → option 9px; auth tabs 15px → tab 11px). Check this whenever you change either side.
- **Never** respond to "make it rounder/more premium" by only enlarging a plain radius — the curvature jump is the problem, not the size. New surfaces get squircle via the universal rule automatically; just size the radius with the +2–3px offset.

## Tokens (summary; CSS is authoritative)

- **Surfaces**: `--bg`, `--surface`, `--surface-2`, `--surface-hover`, `--primary-surface` (opaque primary-tinted surface safe over underlying text in dark mode); glass: `--glass-bg/-stuck/-surface`, `--glass-border`, `--glass-hairline` (backdrop blur + saturate; solid under `prefers-reduced-transparency` / `prefers-contrast: more`).
- **Text**: `--text`, `--text-2`, `--text-3` (WCAG AA ≥ 4.5:1 on surfaces). Semantic: `--green/-soft/-border`, `--red/-soft/-border`, `--amber/-soft/-border`, `--switch-on`, `--switch-track-off/-border`, `--switch-thumb-shadow`, `--switch-glass-bg/-shadow`, `--focus-ring`.
- **Shadows**: `--shadow-sm`, `--shadow-book(-hover)`, `--shadow-md`, `--shadow-glass` — layered, physical, never neon glows. Mouse-follow cursor glow (`--mx`/`--my` radial highlight on `.eh-glow-surface` / `.book-cover`) is part of the identity; keep it, gated by `data-cursor-glow`.
- **Type**: `--font-ui` system stack, `--font-serif` for book titles; base 0.9375rem, line-height 1.62; `text-wrap: balance` on headings.
- **Motion**: `--ease-out cubic-bezier(0.23, 1, 0.32, 1)` for UI; **zero `ease-in` on UI**; spring approximations via `linear()` when supported; durations `--dur-tap 110ms` → `--dur-sheet 340ms`. Compositor-only `transform`/`opacity`. All `:hover` rules gated behind `@media (hover: hover) and (pointer: fine)`; immediate `:active` press response (scale ≈ 0.965) on every control.
- **Layout**: `--container-max 1120px`, `--reading-max 740px`, `--header-height 56px`, `--gutter-inline 18px`; safe-area insets respected on sticky bars and sheets.

## Components

- **Buttons**: pill system (`.btn`, `.btn-primary`, `.btn-accent`, `.btn-ghost`, `.btn-danger`, `.btn-sm`, `.btn-input`); min touch height 34px, 44px on coarse pointers. Tablet breakpoint (`>=768px` + `pointer: coarse`, overrides layer in `app.css`): topbar buttons, mode segments, banner dismiss, guide TOC and PK chips are raised to 44px (secondary `.btn-sm`/answer-format segments 40px); desktop mouse (`pointer: fine`) keeps the compact sizing.
- **Cards/surfaces**: single-layer grouped surfaces (`.settings-group`, `.opt-item`, admin `.adm-surface`); hairline separators inside, never card-in-card.
- **Dialogs/popovers/toasts**: native `<dialog>` / `popover` top layer via `src/client/lib/modern-ui.ts`; glass surface, squircle corners, trigger-anchored origins, discrete transitions with `@starting-style`.
- **Segmented controls**: sliding thumb (`.eh-seg-sliding` + `.eh-seg-thumb`), spring-settled opaque pill (Liquid Glass is reserved for switches only); track/thumb radii concentric.
- **Switches** (`AppleSwitch.svelte` / `.eh-switch`): Apple Liquid Glass toggle — quiet opaque white pill on neutral/green capsule track at rest (zero permanent `backdrop-filter`, honoring the single-glass rule); on press, drag (1:1 pointer tracking + rubber-banding + momentum projection), or click-glide, the thumb briefly blooms into a translucent refractive glass lens overhanging the track before settling back to solid white. E-ink renders crisp `#000`/`#fff` 4px/2px square toggle with zero motion or glass.
- **Bookshelf**: hardcover book covers (spine inset shadows, page-edge, 8 cloth palettes `--book-*` for subject/local shelves) and codex-grade home bookshelf (`bookshelf.css`).
  - **Home 3-layout codex bookshelf (`3D 展台` / `书脊书架` / `桌案叠放`)**: `Home.svelte` renders a 3-way `.eh-seg-pill` switcher synced via `filter_json.shelfViewMode` (`carousel` / `spines` / `stack`), defaulting to `3D 展台` (`carousel`) and auto-falling back to `书脊书架` (`spines`) on e-ink unless explicitly overridden; default ordering uses dual-weight dynamic sorting (`sortShelfSubjects`: 0.65 recent study/visit + 0.35 added freshness, persisted locally via `eh_subject_visits_v1`). `HomeBookshelf.svelte`, `BookCover.svelte`, `BookPlate.svelte`, `BookSpread.svelte`, `book-editions.ts`, and `bookshelf.css` (`@layer pages` + `@layer overrides`, zero `filter: blur()`) render archival clothbound hardcovers (`--cloth`/`--ink`/`--foil`/`--spot`), full-bleed engraved woodcut SVG plates, woven linen hinge lighting, `.eh-glow-surface` cursor glow, and dual radial-gradient grounded shadows across three physical layouts: `3D 展台` (backward-projecting 3D cloth spine `rotateY(90deg)` + striped page edges `rotateY(-90deg)`, single-variable `--drag` GPU rail, crisp 28px wheel/trackpad stepper with inertia suppression, scoped keyboard arrows `←`/`→`/`Home`/`End`/`Enter`, quick-start/resume CTA, and subject pills), `书脊书架` (vertical cloth spines proportioned by question count on flush shelf-plank segments with live progress readout), and `桌案叠放` (gently tilted layered horizontal volumes with page-edge trim and embedded plate preview).
  - **2-page unfolding stats spread (`BookSpread.svelte`)**: opening any book unfolds a 3D cover-flip spread pairing a left frontispiece woodcut plate with a right hairline stats grid (accuracy, mastered, mistakes, undone), question-type quick-launch chips, and direct SPA actions (resume/start, subject shelf, wrong, recite, undone); collapses cleanly to a single page below `820px`, with `Esc` / `合上书` restoring trigger focus.
  - **Mode parity**: `bookshelf.css` `@layer overrides` enforces `:hover` gating behind `(hover: hover) and (pointer: fine)`, `>= 44px` coarse-pointer targets, `prefers-reduced-motion` static fallbacks, `forced-colors` `CanvasText`/`Highlight` outlines, and `html[data-eink="on"]` flat `#fff`/`#000` 4px-corner cards.
- **Knowledge cards** use three columns at 1000px and above, two at 700–999px, and one active card below 700px. Two unfocusable paper edges represent the cards beneath it. Keep the flip and grading controls in view while the contents of a long card scroll. Pair ✓ and × with accessible labels in every color mode.
- **Widgets** (`eh-widget` blocks in answers): grid-stepper, cfg diagrams, code wraps — radii follow the table above; answer GFM tables render as real tables.

## Modes & Parity

- **Dark**: full token remap under `[data-theme="dark"]`; question images inverted in dark mode.
- **E-ink** (`data-eink="on"`): pure `#fff`/`#000`, zero shadows/transitions/glow, plain-arc 2–4px corners, skeletons hidden. Any new surface needs an e-ink rule.
- **Reduced motion / transparency / contrast**: honored via media queries in the tokens/base layers; new animation must respect them.
- **Forced colors**: key surfaces get `CanvasText` borders in the overrides layer; add new interactive surfaces there.

## Visual Change Checklist

1. New rounded surface? Size radius with the squircle offset, check concentric nesting, confirm it is not a true circle that needs the `round` exemption.
2. New color/shadow/motion? Use existing tokens first; new tokens go in the tokens layer for both light and dark, plus e-ink parity.
3. Hover styles gated to `(hover: hover) and (pointer: fine)`; `:active` press feedback present; focus-visible ring intact.
4. Run `npm run check` and `npm run build` (zero errors), then verify on the live site after deploy.
5. If you change a token or rule described here, update this file in the same commit.

## PK 擂台（`.pk-arena`）

- **单层实心表面**：`.pk-arena` 采用单层 `var(--surface)` + `1px solid var(--border)` + `var(--radius)`（17px 连续曲率圆角），绝不嵌套卡片、绝不使用 `backdrop-filter` 玻璃或蓝紫渐变；内部以 4px 倒计时槽和对齐留白区分 HUD 与画布。
- **尺寸预算**：手机端总高约 `160px`（HUD ~46px + 倒计时条 4px + 画布 110px），桌面端（`>= 640px`）约 `220px`（HUD ~52px + 倒计时条 4px + 画布 164px），保证移动端答题卡始终可见且阶段切换零高度抖动。
- **双色身份与像素造型**：Canvas 程序化像素格斗小人（方块肢体、7×7 位图方头、拳套/鞋/腰带、表情像素）实时读取 CSS 变量——我方用 `--text` 墨色（并配头带双飘带，确保暗色与黑白墨水屏都能一眼辨认），对方用 `--accent` 暖橙；双方按玩家 id 种子轮换四套造型（刺猬头/鸭舌帽/兜帽围巾/发髻，撞造型时右方顺延），强调色取书架暖纸/陶土/鼠尾草色板，杜绝霓虹色与蓝紫渐变。零外部素材与特效库：外部 sprite/VFX 包多禁止再分发原始素材（本仓库公开），粒子/动效库体积与授权亦不划算，故全部程序化实现、零 CDN。
- **血条与语义反馈**：血条按剩余比例切换 `--green`（>50%）→ `--amber`（25%–50%）→ `--red`（≤25%），血条与回合倒计时条全部以 `transform: scaleX()` 驱动（纯合成层，无布局重排）；回合最后 3 秒切 `--red` 并仅以 `opacity` 呼吸。终局印章（`K.O.` / `决胜` / `平局`）采用 `--font-serif` 大字配 `--red` 双线印框，使用 `--ease-out` 盖章动效且支持点击擂台跳过动画直达定格。
- **动作多样性（确定性轮换）**：攻击按连对分档、档内以「题序 + 玩家 id」哈希种子轮换（直拳/交叉拳/反手背拳、摆拳/肘击/提膝撞、飞踢/旋风腿/扫堂腿、升龙拳/蓄力重锤/旋风腿/蓄力冲拳），受击分后仰/捂腹/击退滑步，胜利分举拳/跳跃/转圈/秀肌肉/抱拳，另有入场滑步与蓄力气浪；像素速度线、斩弧、星爆、碎块、冲击波方块环、格挡护盾弧与突进残影均走同一粒子池（硬顶 60），粒子生成用分镜种子 PRNG 保证双方客户端一致，静态模式取各动作定格帧。命中瞬间有 hitstop 打击停顿（普通约 70ms、重击约 110ms、K.O. 约 140ms、格挡约 60ms，粒子与震屏照常推进），震屏位移量化到 2px 网格。
- **像素渲染管线**：电脑/平板（画布高 ≥140px）非静态时场景先画到 1/2 分辨率离屏画布、再以 `image-rendering: pixelated` 无平滑放大，伤害飘字在主画布全分辨率补画保持清晰；小舞台与静态模式直绘。擂台画面不堆常驻提示文字，特效本身说话，详细讲解只进指南说明文档。
- **性能与无障碍兜底**：画布 `DPR <= 2`，粒子硬顶 `<= 60`、飘字硬顶 8，离屏画布复用不每帧分配，`visibilitychange` 自动暂停 rAF；`prefers-reduced-motion: reduce` 或 `html[data-eink="on"]` 下关闭 rAF 连续帧、粒子、震屏、hitstop 与低分辨率放大，仅以全分辨率渲染像素造型的定格关键帧并保持倒计时/血量/飘字同步；墨水屏回归纯 `#fff`/`#000`（造型靠形状区分）与 `4px` 普通圆角。
