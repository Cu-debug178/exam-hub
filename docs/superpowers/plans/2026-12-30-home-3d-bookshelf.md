# Home 3D Bookshelf Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate a clean-room 3D hardcover bookshelf view into Exam Hub's Home page alongside the classic grid view, backed by real catalog/progress data, stripped of decorative filler copy, and engineered with smooth pointer/wheel/keyboard interactions.

**Architecture:** Extract all carousel slot calculation, shortest-path jumping, continuous 3D drag interpolation, wheel momentum-tail filtering, cursor reconciliation, and deterministic emblem selection into a pure TypeScript module (`src/client/lib/book-stage.ts`) so every interaction invariant is unit-tested in Node before touching Svelte components. Persist the optional `shelfViewMode` preference inside `FilterConfig` (`filter_json`) for cross-device sync and e-ink auto-fallback, then wire two focused Svelte 5 Runes components (`SubjectBookArt.svelte` and `HomeBookStage.svelte`) into `Home.svelte`, `SettingsModal.svelte`, and `app.css` on the new `feat/home-3d-bookshelf` branch without modifying `main` or `codex/book-gallery`.

**Tech Stack:** Svelte 5 (Runes only), TypeScript, Tailwind CSS v4 + layered CSS (`src/client/app.css`), Node `node:test` + `node:assert/strict` + Vite SSR test runner (matching `scripts/test-stores.mjs`), Cloudflare Workers static assets SPA.

**Spec:** [docs/superpowers/specs/2026-12-30-home-3d-bookshelf-design.md](../specs/2026-12-30-home-3d-bookshelf-design.md)

## Global Constraints

- Work strictly on branch `feat/home-3d-bookshelf`; never modify `main` or `codex/book-gallery`.
- Svelte 5 Runes only (`$state`, `$derived`, `$effect`, `$props`); zero Svelte 4 syntax.
- Zero external CDN dependencies, zero third-party packages, zero copied assets; system fonts only.
- No MPA split: do not add `gallery/index.html`, `vite.config.ts` multi-entry, or `public/sw.js` gallery shell.
- Clean-room visual compliance: delete palm opening (`LaunchArt`), exhibition sepia/rust skin, `Reader` fake trial, and `collection.ts`; use Exam Hub tokens (`DESIGN.md`: Apple Daylight, True Dark, E-ink, 8 `--book-*` cloth palettes, no blue-purple gradients, no card-in-card nesting, no stacked glass layers).
- Continuous-curvature squircle rules: do not scatter `corner-shape` per component; exempt circular prev/next buttons (`.book-stage-nav-btn`) in the single `@supports (corner-shape: squircle)` override block in `src/client/app.css`.
- Forbidden filler copy: zero occurrences of `EXAM HUB`, `VOL.`, English subject subtitles, `纸上万象`, `THE COLLECTION`, `互动展厅`, `滚轮 / ← → 切换`, `左右滑动切换`, `试读一题`, or `不计入学习进度` in the new bookshelf UI.
- Before finishing, run `npm run check`, `npm run build`, `node scripts/test-home-shelf-stage.mjs`, `node scripts/test-fenlu.mjs`, `node scripts/test-stores.mjs`, and `npm run verify:release`.

## Review Focus

1. **Dynamic subject counts (`0..N`) & list mutations**: 1–4 subjects must render bounded non-duplicating slots; 5+ subjects must loop cleanly with general shortest-path jumping; removing/reordering subjects while focused must keep the active subject ID pinned or fall back to index `0` without NaN/undefined access. *(Pinned in Task 2 tests)*
2. **Trackpad inertial tail vs deliberate flick**: decaying post-flick wheel events must be suppressed so one flick moves exactly 1 book, while an immediate opposite-direction swipe or fresh impulse after pause steps immediately. *(Pinned in Task 2 tests)*
3. **Drag vs click & interactive child controls**: local pointer tracking must suppress synthetic click after dragging `>= 8px` without installing a global `window` click-capture listener, and must ignore pointerdowns originating inside `<input>` (admin inline rename). *(Pinned in Task 2 & Task 3)*
4. **Long CJK titles & unknown/activated subject IDs**: 20-char names (e.g., `毛泽东思想和中国特色社会主义理论体系概论`) render in balanced multi-line HTML/CSS typography inside the cover without overflow, and arbitrary new subject IDs deterministically map to a clean-room geometric emblem. *(Pinned in Task 2 & Task 3)*
5. **E-ink auto-fallback & legacy `filter_json` compatibility**: older D1 rows omitting `shelfViewMode` deserialize cleanly and resolve to `'grid'` on e-ink / `'carousel'` otherwise; explicit user choices override the default; invalid values are rejected by `validateFilterConfig` and safely stripped by client sanitization. *(Pinned in Task 1 tests)*

---

### Task 1: Synced `shelfViewMode` Preference & E-ink Resolution

**Files:**
- Modify: `src/shared/types.ts:34-40`, `src/shared/types.ts:335-346`
- Modify: `src/shared/sync-filter.ts:1-20`, `src/shared/sync-filter.ts:130-150`
- Modify: `src/client/lib/shelf-order.ts:95-118`
- Modify: `src/client/stores/sync.svelte.ts:38-40`, `src/client/stores/sync.svelte.ts:210-222`, `src/client/stores/sync.svelte.ts:320-332`
- Create/Test: `scripts/test-home-shelf-stage.mjs`

**Interfaces:**
- Consumes: `FilterConfig`, `ShelfSortMode` from `src/shared/types.ts`; `validateFilterConfig`, `deserializeFilter` from `src/shared/sync-filter.ts`.
- Produces:
  - `export type ShelfViewMode = 'carousel' | 'grid'` in `src/shared/types.ts`
  - `shelfViewMode?: ShelfViewMode` optional property on `FilterConfig` in `src/shared/types.ts`
  - `sanitizeShelfViewMode(raw: unknown): ShelfViewMode | undefined` in `src/client/lib/shelf-order.ts`
  - `resolveShelfViewMode(mode: ShelfViewMode | undefined, isEink: boolean): ShelfViewMode` in `src/client/lib/shelf-order.ts`

- [ ] **Step 1: Write the failing test in `scripts/test-home-shelf-stage.mjs`**

Create `scripts/test-home-shelf-stage.mjs` using `node:test`, `node:assert/strict`, and Vite `createServer` (`ssrLoadModule`, matching `scripts/test-stores.mjs` so TypeScript modules execute directly without separate build steps) with tests for:
- `validateFilterConfig`: accepts omitted `shelfViewMode` (leaving it `undefined`), accepts `'carousel'` and `'grid'`, rejects `'3d'` or non-strings with `{ ok: false }`.
- `deserializeFilter`: legacy JSON without `shelfViewMode` succeeds and omits `shelfViewMode`.
- `sanitizeShelfViewMode`: `'carousel'` -> `'carousel'`, `'grid'` -> `'grid'`, anything else (`undefined`, `null`, `'list'`, `123`) -> `undefined`.
- `resolveShelfViewMode`: `(undefined, false) -> 'carousel'`, `(undefined, true) -> 'grid'`, `('carousel', true) -> 'carousel'`, `('grid', false) -> 'grid'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-home-shelf-stage.mjs`
Expected: FAIL (missing `sanitizeShelfViewMode` / `resolveShelfViewMode` and `validateFilterConfig` ignoring `shelfViewMode`).

- [ ] **Step 3: Implement `ShelfViewMode` across shared & store files**

- In `src/shared/types.ts`: define `export type ShelfViewMode = 'carousel' | 'grid';` next to `ShelfSortMode`, and add optional `shelfViewMode?: ShelfViewMode;` to `FilterConfig`.
- In `src/shared/sync-filter.ts`: add `const SHELF_VIEW_MODES = new Set<ShelfViewMode>(['carousel', 'grid']);` and validate `value.shelfViewMode` when `!== undefined`, assigning `filter.shelfViewMode = value.shelfViewMode` (never forcing a value into `defaults` so omitted remains auto).
- In `src/client/lib/shelf-order.ts`: export `sanitizeShelfViewMode(raw: unknown): ShelfViewMode | undefined` and `resolveShelfViewMode(mode: ShelfViewMode | undefined, isEink: boolean): ShelfViewMode`.
- In `src/client/stores/sync.svelte.ts`: import `sanitizeShelfViewMode`; in both `normalizeFilter` (~line 215) and `sanitizeFilter` (~line 324), compute `const shelfViewMode = sanitizeShelfViewMode(...)` and spread `...(shelfViewMode ? { shelfViewMode } : {})`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node scripts/test-home-shelf-stage.mjs`
Expected: PASS (all Task 1 assertions green).

- [ ] **Step 5: Commit Task 1**

```bash
git add docs/superpowers/specs/2026-12-30-home-3d-bookshelf-design.md docs/superpowers/plans/2026-12-30-home-3d-bookshelf.md src/shared/types.ts src/shared/sync-filter.ts src/client/lib/shelf-order.ts src/client/stores/sync.svelte.ts scripts/test-home-shelf-stage.mjs
git commit -m "feat(shelf): add synced shelfViewMode preference with e-ink fallback"
```

---

### Task 2: Pure 3D Book Stage Math, Gesture & Emblem Logic

**Files:**
- Create: `src/client/lib/book-stage.ts`
- Modify/Test: `scripts/test-home-shelf-stage.mjs`

**Interfaces:**
- Consumes: none (pure zero-dependency TypeScript module).
- Produces (all exported from `src/client/lib/book-stage.ts`):
  - `export interface StageSlot { key: number; offset: number; index: number }`
  - `export interface SlotTransform { xPct: number; yPct: number; scale: number; yawDeg: number; opacity: number; zIndex: number }`
  - `export type SubjectEmblemVariant = 'sqt' | 'coa' | 'javaee' | 'maogai' | 'cloud' | 'geo-rings' | 'geo-lattice' | 'geo-prism'`
  - `export interface WheelStepper { feed(dx: number, dy: number, deltaMode: number, nowMs: number): -1 | 0 | 1; reset(): void }`
  - `export function isLoopingStage(count: number): boolean` (`count >= 5`)
  - `export function normalizeStageIndex(cursor: number, count: number): number`
  - `export function computeStageSlots(cursor: number, count: number): StageSlot[]`
  - `export function clampOrStepCursor(cursor: number, delta: number, count: number): number`
  - `export function computeStepDelta(currentIndex: number, targetIndex: number, count: number): number`
  - `export function reconcileActiveSubjectCursor(orderedIds: readonly string[], activeSubjectId: string | null, currentCursor: number): { cursor: number; activeId: string | null }`
  - `export function interpolateSlotTransform(offset: number, dragProgress: number): SlotTransform`
  - `export function resolveDragStep(distancePx: number, velocityPxPerMs: number, stepPx: number): -1 | 0 | 1`
  - `export function createWheelStepper(): WheelStepper`
  - `export function pickSubjectEmblemVariant(subjectId: string): SubjectEmblemVariant`

- [ ] **Step 1: Add failing tests for `book-stage.ts` to `scripts/test-home-shelf-stage.mjs`**

Add test cases covering every Review Focus invariant:
- `computeStageSlots`:
  - `count = 0` -> `[]`; `count = 1` -> 1 slot at `offset: 0, index: 0`.
  - `count = 2, 3, 4` -> bounded non-duplicating unique indices (e.g. `count = 3, cursor = 0` -> indices `[0, 1, 2]` with offsets `[0, 1, 2]`; `count = 4, cursor = 3` -> offsets `[-2, -1, 0]` for indices `[1, 2, 3]`, never duplicating an index).
  - `count = 5, 7` -> 5 circular slots with `offsets [-2, -1, 0, 1, 2]`, continuous `key = cursor + offset`, wrapped indices (including negative `cursor = -1`).
- `computeStepDelta`:
  - Bounded `count = 4`: `0 -> 3` returns `+3`; `3 -> 1` returns `-2`.
  - Looping `count = 5`: `0 -> 4` returns `-1`, `4 -> 0` returns `+1`.
  - Looping `count = 6`: `0 -> 5` returns `-1`, `1 -> 4` returns `3` or `-3` (general shortest path, never broken by hardcoded `+2/-2`).
  - Looping `count = 7`: `0 -> 5` returns `-2`, `6 -> 1` returns `+2`.
- `clampOrStepCursor`: clamps `[0, count - 1]` for `count <= 4`; steps freely for `count >= 5`.
- `reconcileActiveSubjectCursor`:
  - Preserves active subject when list reorders (e.g., `['a','b','c','d','e']` -> `['c','a','b','d','e']` with `activeSubjectId: 'b'` moves cursor to point at `'b'` via shortest step).
  - Falls back to index `0` when active subject is hidden/removed (`activeSubjectId: 'deleted'`).
  - Handles empty list (`{ cursor: 0, activeId: null }`).
- `interpolateSlotTransform`:
  - At `dragProgress = 0`: `offset = 0` has `scale = 1, xPct = 0, opacity = 1, zIndex = 5`; `offset = ±1` has symmetric `±xPct`, `scale < 1`; `offset = ±2` has larger `±xPct`, smaller `scale`.
  - At `dragProgress = -1`: `offset = 1` smoothly reaches the exact center (`xPct = 0, scale = 1, yawDeg = -5`).
  - At `dragProgress = +0.5`: `offset = 0` interpolates halfway toward `+1` (`xPct > 0`, `scale` between `0.84` and `1`).
- `resolveDragStep`:
  - Small jitter (`distancePx = 6, velocity = 0.05`) -> `0`.
  - Deliberate swipe left (`distancePx = -70, velocity = -0.1, stepPx = 220`) -> `+1`.
  - Quick flick right (`distancePx = 18, velocity = 0.6, stepPx = 260`) -> `-1`.
  - Distance below flick minimum (`distancePx = 5, velocity = 0.8`) -> `0`.
- `createWheelStepper`:
  - Normal wheel notch (`dy = 100` once) -> `+1`.
  - Decaying trackpad inertia tail after a step (`dy = 50 -> 40 -> 30 -> 22 -> 15 -> 10` at 16ms intervals) -> fires `+1` ONCE and suppresses trailing inertia steps.
  - Direction reversal mid-gesture (`dy = +50` then `dy = -55` after 200ms) -> fires `-1` immediately.
  - Line/page `deltaMode` scaling (`deltaMode = 1, dy = 3` -> `48px` -> `+1`).
- `pickSubjectEmblemVariant`:
  - Known IDs `'sqt' | 'coa' | 'javaee' | 'maogai' | 'cloud'` return themselves.
  - Unknown IDs (`'dip'`, `'custom-1'`, `'custom-2'`) deterministically return one of `'geo-rings' | 'geo-lattice' | 'geo-prism'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-home-shelf-stage.mjs`
Expected: FAIL with module not found for `src/client/lib/book-stage.ts`.

- [ ] **Step 3: Implement `src/client/lib/book-stage.ts`**

Implement the exact exported functions above with clean piecewise-linear interpolation across slot anchor points `[-3, -2, -1, 0, 1, 2, 3]` and trackpad momentum-decay tracking (`lastAbsDelta` + `tailLockUntil` cleared on fresh impulse spike `absDelta > peakDecay * 1.35`, sign reversal, or `> 160ms` silence).

- [ ] **Step 4: Run test to verify it passes**

Run: `node scripts/test-home-shelf-stage.mjs`
Expected: PASS (all Task 1 + Task 2 assertions green).

- [ ] **Step 5: Commit Task 2**

```bash
git add src/client/lib/book-stage.ts scripts/test-home-shelf-stage.mjs
git commit -m "feat(shelf): add pure 3D book stage math, gesture, and emblem logic"
```

---

### Task 3: Clean-Room Discipline Art, 3D Book Stage Component & CSS Parity

**Files:**
- Create: `src/client/components/SubjectBookArt.svelte`
- Create: `src/client/components/HomeBookStage.svelte`
- Modify: `src/client/app.css` (add `.home-shelf-head` & `.book-stage*` styles in `@layer pages`, add `.book-stage-nav-btn` to `@supports (corner-shape: squircle)` round exemptions around line 11195, add e-ink / reduced-motion / forced-colors / coarse-pointer overrides)
- Modify/Test: `scripts/test-home-shelf-stage.mjs`

**Interfaces:**
- Consumes: `CatalogSubject`, `ProgressStats`, `pickBookColor`, `prefetchSubjectOnIntent`, `cancelSubjectIntentPrefetch` from `src/client/lib/banks.ts`; all exports from `src/client/lib/book-stage.ts`; `isMotionSuppressed` from `src/client/lib/eink.ts`.
- Produces:
  - `SubjectBookArt.svelte` props: `{ subjectId: string }`
  - `HomeBookStage.svelte` props:
    ```ts
    interface Props {
      subjects: CatalogSubject[];
      getStats: (subject: CatalogSubject) => ProgressStats;
      pinnedIds: readonly string[];
      editingOrder: boolean;
      isAdmin: boolean;
      editingSubjectId: string | null;
      editingName: string;
      renameSaving: boolean;
      renameError: string;
      initialFocusedId?: string | null;
      onFocusedIdChange?: (subjectId: string | null) => void;
      onOpenSubject: (subjectId: string) => void;
      onStartRename: (subject: CatalogSubject) => void;
      onEditingNameChange: (name: string) => void;
      onCommitRename: (subject: CatalogSubject) => void;
      onCancelRename: () => void;
      onContextMenu: (e: MouseEvent, subject: CatalogSubject, mistakes: number) => void;
      onMoveSubject: (subjectId: string, delta: -1 | 1) => void;
      onTogglePin: (subjectId: string) => void;
    }
    ```

- [ ] **Step 1: Add failing static & contract tests to `scripts/test-home-shelf-stage.mjs`**

Add tests that verify:
- `src/client/components/SubjectBookArt.svelte` and `src/client/components/HomeBookStage.svelte` exist and contain ZERO forbidden filler strings (`EXAM HUB`, `VOL.`, `纸上万象`, `THE COLLECTION`, `互动展厅`, `滚轮 / ← →`, `左右滑动`, `试读一题`, `不计入学习进度`, `Cloud Computing`, `Computer Architecture`, `Enterprise Java`, `Theory & Practice`, `Software Testing`).
- `HomeBookStage.svelte` does NOT install a `window` `onclickcapture` listener (uses local click suppression only) and skips pointer drag when target is inside `input`/`textarea`.
- `src/client/app.css` includes `.book-stage-nav-btn` in the `@supports (corner-shape: squircle)` `round` exemption list and defines `html[data-eink="on"]` overrides for `.book-stage`.
- No MPA `gallery/index.html` file exists in the repository.

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-home-shelf-stage.mjs`
Expected: FAIL (component files and CSS rules do not exist yet).

- [ ] **Step 3: Create `src/client/components/SubjectBookArt.svelte`**

Author 100% clean-room minimalist hairline geometric SVG emblems (`viewBox="0 0 180 112"`, `fill="none"`, `stroke="currentColor"`, `aria-hidden="true"`), selected via `pickSubjectEmblemVariant(subjectId)`:
- `'sqt'`: structured test-case matrix & verified check-node geometry.
- `'coa'`: CPU register/ALU block diagram & parallel data-bus traces.
- `'javaee'`: three stacked isometric architectural service planes with request/response arc.
- `'maogai'`: crisp five-point geometric star crest over calm arched horizon lines.
- `'cloud'`: distributed hexagonal/circular cluster nodes bridged by clean linkage arcs.
- `'geo-rings'`, `'geo-lattice'`, `'geo-prism'`: three clean geometric fallbacks for any future or key-activated subject.
Keep strokes subtle (`stroke-opacity` / `opacity`) and free of hard-coded external colors so they harmonize automatically with all 8 `--book-*` cloth palettes, Dark mode, E-ink, and Forced-Colors.

- [ ] **Step 4: Create `src/client/components/HomeBookStage.svelte`**

Implement the real-data 3D hardcover bookshelf stage using Svelte 5 Runes:
- State: `cursor`, `activeId` (initialized from `initialFocusedId` and kept reconciled via `reconcileActiveSubjectCursor` whenever `subjects` changes), `dragPx`, `isDragging`, `viewportEl`, local `suppressNextClick` flag (cleared on next pointerdown inside stage or right after suppressing the single trailing click).
- Drag gesture: attached to `.book-stage-viewport`; ignores non-primary buttons, ignores drags starting inside `input`/`textarea` or while `editingSubjectId !== null`; tracks recent pointer samples to compute velocity `velocityPxPerMs`; converts `dragPx` into `dragProgress = dragPx / bookStepPx` (clamped at bounds in bounded mode with light rubber-band `0.28x` resistance!); updates every visible book's CSS transform continuously via `interpolateSlotTransform(slot.offset, dragProgress)`!
- Wheel navigation: attached only to `.book-stage-viewport` via `createWheelStepper()`; ignores `ctrlKey`/`metaKey`/`altKey` (pinch-zoom safe) and active drags; calls `e.preventDefault()` only when the event targets the stage band and produces non-zero directional delta (and in bounded mode, lets wheel pass through at bounds if user keeps scrolling vertically, OR only consumes when stage can step or horizontal swipe!).
- Keyboard navigation: `<svelte:window onkeydown={handleKeydown} />` gated strictly by: no modifier keys, not inside `INPUT`/`TEXTAREA`/`SELECT`/`contentEditable`, no open `<dialog open>`, no open `.eh-popover-panel:is(:popover-open, .eh-popover-open)`, and `subjects.length > 0`. Handles `ArrowLeft`, `ArrowRight`, `Home`, `End`, and `Enter` (only when `document.activeElement === viewportEl` — focused `<button>` handles `Enter` natively).
- Cover anatomy (zero filler text):
  - `.book-stage-hardback` containing `.book-stage-pages` (right edge), `.book-stage-spine` (left 3D spine), and `.book-stage-face.eh-glow-surface` styled with `book-c-{pickBookColor(slot.index)}` (so colors stay consistent with the subject's palette!).
  - Inside `.book-stage-face`: optional `置顶` ribbon when pinned, thin embossed `.book-cover-rule`, clean multi-line HTML subject title (or admin inline `<input>` when `editingSubjectId === subject.id`), `<SubjectBookArt subjectId={subject.id} />`, and `{stats.total} 题`.
  - Hover/press/focus on any visible book triggers `prefetchSubjectOnIntent` / `cancelSubjectIntentPrefetch`; right-click triggers `onContextMenu`.
- Below-book bar:
  - Centered controls row: circular `←` button (`.book-stage-nav-btn`, disabled at bound when `!looping && activeIndex === 0`, hidden when `subjects.length <= 1`), active subject progress bar (`<progress class="eh-progress">` + `{stats.pct}% · {stats.answered}/{stats.total}`), circular `→` button.
  - When `editingOrder` is true: compact `.shelf-edit-row` for the active subject (`← 前移` / `置顶` / `后移 →`).
  - When `subjects.length > 1`: clean horizontal `.book-stage-index` pill bar using `subject.shortName || subject.name`, jumping smoothly via `computeStepDelta`.

- [ ] **Step 5: Add 3D Book Stage styles & mode parity in `src/client/app.css`**

- Add `.home-shelf-head`, `.book-stage`, `.book-stage-viewport`, `.book-stage-slot`, `.book-stage-hardback`, `.book-stage-face`, `.book-stage-spine`, `.book-stage-pages`, `.book-stage-bar`, `.book-stage-nav-btn`, `.book-stage-prog`, `.book-stage-index` inside `@layer pages`.
- Use existing design tokens (`--book-*-cover`, `--book-*-spine`, `--book-*-ink`, `--surface`, `--border`, `--text`, `--text-2`, `--primary`, `--ease-out`, `--shadow-book`), keeping book covers responsive across desktop, tablet, narrow mobile (`<= 620px`), and short viewports.
- Gate all `:hover` effects behind `@media (hover: hover) and (pointer: fine)`; add active press feedback.
- Add `.book-stage-nav-btn` to the `@supports (corner-shape: squircle)` `round` exemption list in `@layer overrides`.
- Add `prefers-reduced-motion: reduce`, `forced-colors: active`, tablet coarse-pointer 44px touch targets, and complete `html[data-eink="on"]` flattened pure `#fff`/`#000` 4px-corner parity.

- [ ] **Step 6: Run tests & check**

Run: `node scripts/test-home-shelf-stage.mjs` and `npm run check`
Expected: PASS and 0 svelte-check/tsc errors.

- [ ] **Step 7: Commit Task 3**

```bash
git add src/client/components/SubjectBookArt.svelte src/client/components/HomeBookStage.svelte src/client/app.css scripts/test-home-shelf-stage.mjs
git commit -m "feat(shelf): add clean-room 3D book stage and discipline cover art"
```

---

### Task 4: Wire Dual-View Switch in `Home.svelte`, `SettingsModal.svelte`, `DESIGN.md` & Full Verification

**Files:**
- Modify: `src/client/pages/Home.svelte`
- Modify: `src/client/components/SettingsModal.svelte:900-945`
- Modify: `DESIGN.md`
- Modify/Test: `scripts/test-home-shelf-stage.mjs`

**Interfaces:**
- Consumes: `HomeBookStage.svelte`, `resolveShelfViewMode` from `src/client/lib/shelf-order.ts`, `refreshSegmentedControls` from `src/client/lib/modern-ui.ts`, `detectEinkDevice` from `src/client/lib/eink.ts`.
- Produces: Complete dual-view Home bookshelf (`3D 书架` / `网格`) synced with `SettingsModal` and documented in `DESIGN.md`.

- [ ] **Step 1: Add failing integration check to `scripts/test-home-shelf-stage.mjs`**

Add checks confirming:
- `Home.svelte` imports and renders `HomeBookStage` and provides a segmented `3D 书架` / `网格` toggle without introducing `/gallery/`.
- `SettingsModal.svelte` exposes `书架视图` (`3D 书架` / `网格`) inside the `shelf` settings panel.

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-home-shelf-stage.mjs`
Expected: FAIL (Home.svelte and SettingsModal.svelte not wired yet).

- [ ] **Step 3: Wire `Home.svelte`**

- Keep module-level `let lastFocusedSubjectId: string | null = null;` in `<script module>` so returning from `SubjectSpace` via `← 书架` keeps focus on the book just visited.
- Derive effective view mode:
  ```ts
  const isEink = $derived(
    syncStore.theme === 'eink' ||
      (syncStore.settings.updatedAt === 0 && detectEinkDevice() && syncStore.theme === 'light')
  );
  const shelfViewMode = $derived(
    resolveShelfViewMode(syncStore.settings.filter.shelfViewMode, isEink)
  );
  ```
- Render a clean single-row `.home-shelf-head` above the shelf containing:
  - Left side (only when `shelfMode === 'custom'`): existing `编辑顺序` button.
  - Right side: compact `.eh-seg-pill` segmented control (`3D 书架` / `网格`) wired to `syncStore.updateFilter({ shelfViewMode: next })`, with an `$effect` calling `refreshSegmentedControls(shelfHeadEl)` on mount and view change so the sliding thumb stays crisp.
- Render `<HomeBookStage ... />` when `shelfViewMode === 'carousel'`, and the existing `.bookshelf-grid.home-shelf-grid` when `shelfViewMode === 'grid'`, sharing the exact same `orderedSubjects`, stats, rename handlers, reorder handlers, and right-click export menu.
- Keep `<LocalShelf />` and the subtle footer intact below.

- [ ] **Step 4: Wire `SettingsModal.svelte` & update `DESIGN.md`**

- In `SettingsModal.svelte` (`activeSection === 'shelf'`):
  - Add a `书架视图` row with `.eh-seg-pill` (`3D 书架` / `网格`) reading `resolveShelfViewMode(syncStore.settings.filter.shelfViewMode, isEink)` and updating `syncStore.updateFilter({ shelfViewMode: ... })`.
  - Update the `恢复默认书架 -> 重置` button to also pass `shelfViewMode: undefined` so reset returns to automatic default.
- In `DESIGN.md`:
  - Add `.book-stage-nav-btn` to the squircle `round` exemption note.
  - Add a concise subsection under `## Components` documenting the dual-view Home bookshelf (`3D 书架` / `网格`), clean-room discipline emblems, continuous 3D drag / non-trapping wheel, and Dark / E-ink / Reduced-Motion parity.

- [ ] **Step 5: Run full verification suite**

Run in sequence:
1. `node scripts/test-home-shelf-stage.mjs`
2. `node scripts/test-fenlu.mjs`
3. `node scripts/test-stores.mjs`
4. `npm run check`
5. `npm run build`
6. `npm run verify:release`

Expected: ALL tests pass with 0 failures, `check` & `build` exit 0, and `git branch` confirms `main` and `codex/book-gallery` remain completely untouched.

- [ ] **Step 6: Commit Task 4**

```bash
git add src/client/pages/Home.svelte src/client/components/SettingsModal.svelte DESIGN.md scripts/test-home-shelf-stage.mjs
git commit -m "feat(home): integrate switchable 3D hardcover bookshelf view"
```
