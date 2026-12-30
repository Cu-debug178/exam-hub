# Exam Hub v2 Workspace Instructions (Antigravity)

This repository is **Exam Hub v2**, a multi-subject exam review & cloud mistake-book platform built with **Svelte 5 (Runes) + TypeScript + Vite + Tailwind CSS v4 + Hono + Drizzle ORM**, deployed on **Cloudflare Workers (Static Assets) + Cloudflare D1**.

## Quick Context & Cloudflare Resources
- **Live URL**: https://exam.zhoushoutong.us.ci/
- **GitHub Repo (Public)**: `Cu-debug178/exam-hub`
- **Production Branch**: `main`
- **Cloudflare Resources**:
  - Account ID: `16148d372c6dfb7724fcb2c92b2f24e5`
  - D1 Database: `exam-hub-db` (`b5cfe2ba-02e9-4c0b-853d-b1aa6347b540`, bound as `DB` in `wrangler.jsonc`)
  - Unrelated projects in same CF account (`zhoushoutong-site`, `llm-exam`, `cudebug`): **do not modify**.

## Mandatory Product & Engineering Rules
1. **Locked Stack & Svelte 5 Runes Only**:
   - Stack is locked to **Svelte 5 + TypeScript + Tailwind CSS v4 + Hono + Drizzle ORM + Cloudflare D1**. External skills (including `modern-web-guidance`) only guide Web Platform best practices and UI quality—**never** switch frameworks (e.g., to React/Next.js).
   - Strictly use Svelte 5 Runes (`$state`, `$derived`, `$effect`, `$props`). Never use Svelte 4 syntax (`export let`, `$:`, `createEventDispatcher`).
   - Share domain types from `src/shared/types.ts` and database tables from `src/worker/db/schema.ts`.
2. **Authoritative Mock Exam First**: Keep the 41-question authoritative mock exam (`llm-mock-01`) ranked **#1** ahead of larger banks in `public/banks/catalog.json` and the home view whenever present.
3. **Study Modes, Filters, Shortcuts & Mock Blueprint**:
   - **Modes**: `practice` (刷题), `recite` (背题 — no answer inputs, per-question & global eye-icon toggles), `wrong` (错题), and `mock` (期末模拟卷 — enabled whenever a bank defines `examBlueprint`, randomly drawing per `examTag` section while respecting `keepOrder: true`, with spoiler-free answering, auto-scored objective items, and live 100-point subjective/application self-scoring).
   - **Compact Topbar & Popovers**: Keep the quiz topbar single-row (mode switcher + right buttons: 「筛选」with active badge, 「答题卡」with progress, 「搜索」, 「设置」; no standalone keyboard button in the topbar). Filter & Answer Sheet live inside native `popover="auto"` top-layer panels.
   - **Bookshelf Fixed Structure (all subjects)**: Subject page shelves in fixed order — (1) 题库书架：第一本「全量题库」，之后一个题型一本（单选/多选/判断/填空/连线/简答/应用，种类全、数量为零不显示；连线题 blank+【连线匹配】单独成书，普通填空不含连线，书架/筛选栏/catalog typeCounts 统一 `questionFilterType` 口径）；(2) 期末模拟卷栏目统一在书架下方（预设卷+生成卷，不混入书本）；(3) 页面最下方「低权重题库」栏目（catalog entry `lowWeight: true`，可能考可能不考，不进主书架与模拟卷来源，考完清理；无内容时空栏目占位）。确定考的科目一律一个主库（如 SQT 489 题已合并），不要拆补充库。
   - **Standard Question Types (`QuestionType`)**: `single` / `multi` / `judge` / `blank` / `fenlu`（分录题，见下条）/ `short` / `application` (`application` renders structured `points` / `brief` / `detail` answers with monospace code blocks and separate answer/analysis sections). Filter popover supports tri-state visual type pills (neutral / include / exclude, no text prefixes), dynamically showing only the types actually present in the current bank/subject (错题模式按错题池；已激活题型计数为 0 时仍保留以便取消) — never hard-code one subject's type set, independent `examTag` (期末考点) filter, collapsible `topic` filter, batch size (`10 / 20 / 30 / 50 / 全部 / 自定义`), and skip-mastered switch.
   - **分录题是独立题型，永不降级简答（Cu 2026-12-30 强调，勿忘）**：JavaWeb 代码挖空题存 `type: 'fenlu'`，题干代码块内空位标记 `______n______`（连续编号），`correctAnswer` 为逐空单行答案数组；作答必须在代码原位内联填空（`QuestionStem`/`RichText` 的 `fenluBlank` 输入框 + `shared/fenlu.ts` 判分），**绝不能**改成 `short`/`application` 主观自评，也不能删内联填空只留大文本框。分录题书 = 模拟卷 mock-41/mock-42 共 2 题；5 道自测分录真题（deleteByIds/updateById/addSignon/findByName/Book-if，Cu 2026-12-30 截图）同为 `fenlu` + 标签「AI补充」，**5 题对普通用户完全隐藏、密钥激活查看、管理员免密钥可见**（Cu 2026-12-30 定版：5 题已移出公开 javaee 库（公开 475 题），单独成私有科目 `javaee-ai`「AI补充」存 `src/worker/private-banks/javaee-ai-exam.json`，同 dip 机制——静态直链/catalog 拿不到，未激活目录不下发、API 404，设置里输密钥激活后可见，管理员登录免密钥；密钥只存 D1 哈希、明文只报 Cu，勿写进仓库/文档；原 AI 变体 6 题与自测 Employee 题已删，勿恢复），同样内联填空。改题型枚举/`normalizeQuestionType`/`getFenluAnswers`/后台校验时必须保留 `fenlu`（2026-12-30 回归：旧副本 normalize 把 fenlu 吞成 short、内联判定只认 application，分录题变简答）；回归测试 `scripts/test-fenlu.mjs` 必须全过。
   - **Mastery & Mistakes**: Reuse `masteryThreshold` (`0 | 1 | 2 | 3`) for both auto-mastery and automatic removal from mistakes (`isMistake = false`, synced to cloud) with a one-time-only site notice stored in `localStorage`. Preserve non-repeating `"再来一组"` cycle pool, peek-without-answer auto-mistake, blank-fill wrong-answer lock, and auto-reveal on marking mastered.
   - **Customizable Home-Row Shortcuts**: Default option keys are `A / S / D / F` (extending to `G / H` for 5–6 options, with numeric `1–4` fallback), plus `Enter` (submit/next), `←`/`→` (prev/next), `R` (toggle answer), `X` (mistake), `C` (mastered), `E`/`W` (subjective self-grade), `/` (search), `?` (help). All shortcuts are customizable inside Settings →「快捷键」with conflict detection, one-click reset, `localStorage` persistence, and `filter_json` cloud sync; onboarding guide and help modal read active bindings dynamically.
4. **Local-First Sync & Minimal Storage**:
   - Use `question_states` (per-question `result: 'correct' | 'other'`, `is_mistake`, `is_mastered`, `updated_at`) and `user_settings` (answer format, theme, last resume anchor `last_exam_id`/`last_mode`/`last_qid`, `filter_json`). Never store bloated per-paper answer drafts in D1.
   - Listen to `visibilitychange` & `pageshow` to pull incremental updates and show a non-intrusive resume banner when another device has newer progress.
5. **Mainland China Fast Direct Access**: Keep **zero external CDN dependencies** (no Google Fonts, unpkg, jsdelivr, etc.). Use system fonts and self-hosted bundled assets only.
6. **Static Assets & Context Economy**:
   - Serve `public/banks/*.json` as static assets (never routed through Worker API billing).
   - Respect `.antigravityignore`: **never** read full large bank JSON files (e.g., `public/banks/sqt-401.json`) into context; inspect only `src/shared/types.ts` and `public/banks/catalog.json`.
7. **Security (Public Repository)**: NEVER commit plaintext passwords, session tokens, or API keys. Keep PBKDF2-SHA256 + `exam_sid` cookie compatibility with existing `users`/`sessions` tables. All `/api/admin/*` routes MUST enforce admin auth (`zhoushoutong`, `role = 'admin'`).
8. **Before Finishing Any Step**: Always run `npm run check` (`svelte-check` + TypeScript) and `npm run build` to verify zero errors.

## Frontend Platform & Modern Web Guidance (On-Demand Override)
**Workspace override**: This section overrides the global `modern-web-guidance` skill's `MANDATORY: Execute FIRST` trigger. Do **not** consult `modern-web-guidance` on routine frontend edits—including Svelte 5 state/business logic, copy updates, spacing/layout/color tweaks, or components reusing existing wrappers in `src/client/lib/modern-ui.ts` (as well as backend, D1, or bank tasks).
- **When to consult (allowlist only)**: Only consult `modern-web-guidance` when introducing a **new** Web Platform primitive not yet wrapped in `src/client/lib/modern-ui.ts` (e.g., CSS Anchor Positioning, new native form controls/validation/autofill, dates/timezones, HTML sanitization/security) or during an explicit a11y / CWV / modernization audit.
- **Local-first lookup (zero network)**: Search and read local guide files under `~/.gemini/config/skills/modern-web-guidance/guides/` directly instead of running `npx -y modern-web-guidance@latest`. Fall back to `npx --offline modern-web-guidance` (or `@latest` only when explicitly requested) if local guides are absent, and reuse already-read guides within the same session.
- **Settled Project Baseline & Fallbacks**: Reuse `src/client/lib/modern-ui.ts` for `<dialog>` / `popover` / discrete top-layer transitions rather than re-implementing them. Baseline Widely available features may be used directly; Newly/Limited availability features must include lightweight self-hosted fallbacks (`CSS.supports()` / runtime probes), never external CDN polyfills.
- **Preserve Existing Visual Identity & Cursor Glow**:
  - Maintain the visual palette, typography, rounded surfaces, cascade layers (`@layer reset, tokens, theme, base, components, pages, utilities, overrides;`), and **mouse-follow cursor glow effect** in `src/client/app.css` and `src/client/lib/modern-ui.ts`.
  - Respect `color-scheme`, `forced-colors`, `prefers-reduced-motion`, and e-ink mode (`data-eink="on"` — pure `#fff`/`#000`, zero transitions, shadows, or cursor glow).
- **Disclose only when used**: Omit any `### Modern Web Guidance` footer when skipped; include a concise note only when a consulted guide actually shaped the implementation.

## Visual & Code Style Guardrails
1. **No Blue-Purple Gradients**: Never use blue-to-purple, indigo-to-violet, or generic "AI/SaaS neon" gradients on backgrounds, buttons, cards, borders, or text highlights.
2. **No Card-in-Card Nesting**: Never nest a bordered, shadowed, or elevated card inside another card. Maximum one visual box layer per region; build hierarchy through typography, whitespace, and alignment.
3. **Self-Evident UI, Context in Code Comments**:
   - Keep UI copy clean—no filler subtitles or obvious instructions.
   - Document design trade-offs, edge cases, and non-obvious state/layout logic in concise code comments ("explain why, not what") so future iterations do not break invariants.
4. **Continuous-Curvature Corners (Squircle)**:
   - Cards, buttons, inputs, dialogs, and popovers use continuous-curvature corners, never plain circular arcs: a plain arc jumps curvature from 0 on the straight edge to max at the junction and reads as "hard"; squircle eases curvature in and out like Apple's corners.
   - The implementation lives in exactly one place: the `@supports (corner-shape: squircle)` block in the overrides layer of `src/client/app.css` (mirrored in `src/client/admin.css`). Do not scatter per-component `corner-shape` declarations, and do not remove its exemptions: true circles (50%-radius dots, avatars, round icon buttons) and the progress bar stay `round`, and e-ink mode stays plain arcs.
   - Size new radii ~2–3px larger than the plain-arc value you would pick (squircle looks squarer at equal values), and keep nested radii concentric (inner ≈ outer − padding).
   - **Before any frontend/visual work, read `DESIGN.md`** (design tokens, corner rules, component patterns, mode parity). This file (`AGENTS.md`) holds the enforceable rules; `DESIGN.md` holds the design system they point to.

## 改动联动清单（Impact Checklist）
1. **改 `ExamBank` 题库结构**：必查 `src/shared/types.ts`、`src/worker/lib/bank-store.ts`（`validateExamBankPayload` 与 D1 读写/回滚完整保留字段）、`/admin` 导入导出与单题编辑、`src/client/lib/banks.ts` + `src/client/lib/bank-cache.ts` 缓存层与 `scripts/verify-and-hash-banks.mjs` 构建校验；同时提示同步更新云端题库清洗技能。
2. **改 `AdminGlobalConfig` 后台配置**：必查 `src/shared/types.ts`、`src/worker/lib/bank-store.ts` 的 `emptyAdminConfig` / `sanitizeAdminConfig`、`/api/catalog` 公共下发、`src/client/components/admin/AdminBanksTab.svelte` 表单读写，以及对 D1 旧配置缺省字段的默认值兜底。
3. **改 `eh-widget` 规范**：必查 `src/client/lib/widgets.ts`、`src/client/lib/text-blocks.ts`、`src/client/components/RichText.svelte`（及对应组件渲染器）、`scripts/verify-and-hash-banks.mjs` 静态校验；同时提示同步更新云端题库清洗技能。
