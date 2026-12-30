# Home 3D Bookshelf Integration Design (Approach 1)

**Date**: 2026-12-30  
**Scope**: Small-to-medium frontend integration (Home bookshelf view + synced view preference + clean-room cover art + interaction overhaul)

## 1. Intent & Why

Bring the tactile 3D hardcover bookshelf experience explored on `origin/codex/book-gallery` into Exam Hub v2's real Home bookshelf (`Home.svelte`), while removing disconnected demo copy, fixing interaction friction, and eliminating visual-similarity / IP risks for this public MIT repository.

## 2. Approaches Considered

1. **Dual-view Home Bookshelf (`3D 书架` / `网格` switchable) — Selected**
   - Integrates the 3D hardcover carousel directly into `Home.svelte` using real `catalog.subjects`, progress stats, sorting/pinning, prefetching, admin rename, and right-click export.
   - Removes the isolated `/gallery/` MPA page, hardcoded sample questions, and palm opening overlay.
   - Trade-off: Keeps one-glance scanning available in `网格` view while making the 3D hardcover bookshelf a first-class, zero-detour entry to real study.
2. **Replace Home Grid Entirely**
   - Drops grid scanning on Home; slower when quickly comparing progress across many subjects or reordering by drag-and-drop.
3. **Keep Grid Only, Upgrade Cover Styling**
   - Avoids carousel complexity, but discards the spatial 3D book-flipping browsing feel the user specifically wanted to integrate.

## 3. Compliance & Clean-Room Rules (Public MIT Repo)

- **Audit of `origin/codex/book-gallery`**: All existing code is self-written Svelte 5 + CSS + inline SVG with zero third-party packages, CDN assets, or commercial fonts (system fonts only). No third-party code license notices are required.
- **Eliminate visual-similarity risk**:
  - **Delete** `LaunchArt.svelte` (upturned bronze palm + golden orbit 5.4s intro) — both the highest visual-similarity risk and a startup bottleneck.
  - **Delete** the standalone sepia/rust exhibition skin (`#f4f1e9` / `#b34320`), `Reader.svelte` sample spread, and `collection.ts` mock data.
  - **Use Exam Hub's native design system (`DESIGN.md`)**: Apple Daylight (`--bg #f5f5f7`), True Dark (`[data-theme="dark"]`), E-ink (`data-eink="on"`), and the existing 8 cloth book palettes (`--book-ochre/sage/slate/teal/olive/walnut/plum/terracotta`) with continuous-curvature squircle corners and cursor glow.
  - **Original clean-room subject emblems (`SubjectBookArt.svelte`)**: Redraw minimalist hairline geometric SVG emblems tailored to Exam Hub's actual subjects (`sqt`, `coa`, `javaee`, `maogai`, `cloud`), plus deterministic geometric fallbacks for any newly added or key-activated subjects.
- **Attribution**: Unless the user identifies an open-source codebase/asset with a required notice, no `LICENSE` change is needed; if a public design article/methodology inspired the layout and the user wants to credit it, we can add a one-line reference in `DESIGN.md`.

## 4. Copy Cleanup (Removing Meaningless Text)

Remove all decorative/filler labels from the book frontend:
- Cover: drop `EXAM HUB`, `VOL. 01`, English subtitles, and `个人学习图书馆`. Keep only the real subject title (responsive HTML/CSS multi-line typography so 20-char names like `毛泽东思想和中国特色社会主义理论体系概论` never overflow), optional `置顶` ribbon, original geometric emblem, and `{stats.total} 题`.
- Page chrome: drop `纸上万象`, `THE COLLECTION`, `互动展厅`, `01 / 05`, `滚轮 / ← → 切换`, `左右滑动切换`, `试读一题`, and `不计入学习进度`.

## 5. UX & Interaction Design

### View Toggle & Persistence
- Add optional `shelfViewMode?: 'carousel' | 'grid'` to `FilterConfig` (`src/shared/types.ts`, `src/shared/sync-filter.ts`, `src/client/lib/shelf-order.ts`, `src/client/stores/sync.svelte.ts`), defaulting to `'carousel'` (auto-falling back to `'grid'` on hardware e-ink unless explicitly switched).
- Render a compact segmented switch (`3D 书架` / `网格`) in the Home shelf header bar (coexisting cleanly with `编辑顺序` when `shelfSortMode === 'custom'`) and mirror the setting in `SettingsModal.svelte` →「书架设置」.
- Keep `LocalShelf` below the main subject shelf in both views.

### 3D Stage Interactions (`HomeBookStage.svelte`)
- **Direct entry**: Clicking a side book rotates it to center (and prefetches on hover/press/focus); clicking the centered book opens the subject directly (`onOpenSubject(subject.id)`). Admin `Shift+Click` on the centered book triggers inline rename; right-click on any visible book opens the export context menu.
- **Any subject count `N`**:
  - `N === 1`: centered book only; hide prev/next arrows and subject index pills.
  - `2 <= N <= 4`: bounded non-looping 3D stage (zero duplicate books or teleportation; arrows disable at bounds).
  - `N >= 5`: seamless circular 5-slot carousel (`[-2, -1, 0, 1, 2]`) with general shortest-path calculation for any `N`.
- **Continuous 3D pointer drag**: Attached to the full stage viewport (including gaps between books). Normalizes horizontal drag distance to interpolate all visible books' `translateX`, `scale`, and `rotateY` in real time, with velocity flick support and local click suppression (no global `window` capture handler).
- **Non-trapping wheel/trackpad support**: Wheel/trackpad navigation listens only inside the book stage band (leaving margins and `LocalShelf` free for vertical page scrolling), with momentum-decay filtering so one trackpad flick advances cleanly by one book instead of overshooting or locking sluggishly.
- **Keyboard & Focus**: Scoped to active Home view when no dialog/popover/input is open: `←`/`→` switch books, `Home`/`End` jump to ends, `Enter` on focused stage/center book opens the subject. Zero conflict with global `Shift+E`, `Cmd/Ctrl+K`, `Cmd/Ctrl+P`, `?`.
- **Active focus memory**: Remember the last opened subject ID in session memory so returning via `← 书架` keeps focus on that book; otherwise default to index `0` (most recent or pinned subject).
- **Below-book bar**: Compact progress bar (`<progress class="eh-progress">` + `已做 X/Y · Z%`) flanked by round `←` / `→` buttons (`round` squircle exemption), followed by clean 1-click subject pills (`shortName || name`). When `custom` sort edit mode is active, show compact `← 前移` / `置顶` / `后移 →` controls for the active book.
- **Mode Parity**: Full Light, True Dark, E-ink (`data-eink="on"` flattened high-contrast 4px corners, no glow/shadows/transitions), `prefers-reduced-motion: reduce`, and `forced-colors: active` support; all `:hover` gated by `@media (hover: hover) and (pointer: fine)` and touch targets ≥ 44px on coarse pointers.

## 6. Architecture & Files Left to Implementation

- **No MPA split**: Do not merge `gallery/index.html`, `public/sw.js` gallery shell, or `vite.config.ts` multi-entry changes.
- **New components**:
  - `src/client/components/HomeBookStage.svelte` — 3D stage, drag/wheel/keyboard state, progress bar, subject index pills.
  - `src/client/components/SubjectBookArt.svelte` — Clean-room minimalist discipline SVG emblems + deterministic fallback.
- **Modified files**:
  - `src/shared/types.ts`, `src/shared/sync-filter.ts`, `src/client/lib/shelf-order.ts`, `src/client/stores/sync.svelte.ts` — `shelfViewMode` setting.
  - `src/client/pages/Home.svelte` — dual-view toggle + wiring real stats/prefetch/rename/export/reorder into both Grid and 3D Stage.
  - `src/client/components/SettingsModal.svelte` — mirror `书架视图` segmented control in「书架设置」.
  - `src/client/app.css` — 3D stage styles, dark/e-ink/reduced-motion/forced-colors parity, squircle round-button exemptions.
  - `DESIGN.md` — document the 3D Home bookshelf view & tokens/exemptions.
- **Verification**: `npm run check`, `npm run build`, `scripts/test-fenlu.mjs`, plus unit tests for shelf carousel slot/shortest-path math and `shelfViewMode` validation.
