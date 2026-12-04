# Exam Hub v2 Workspace Instructions (Antigravity)

This repository is **Exam Hub v2**, a multi-subject exam review & cloud mistake-book platform built with **Svelte 5 (Runes) + TypeScript + Vite + Tailwind CSS v4 + Hono + Drizzle ORM**, deployed on **Cloudflare Workers (Static Assets) + Cloudflare D1**.

## Quick Context & Branch Guardrails
- **Live URL**: https://exam.zhoushoutong.us.ci/
- **GitHub Repo (Public)**: `Cu-debug178/exam-hub`
- **Active Refactor Branch**: `refactor/v2` (**NEVER push directly to `main`** until v2 migration & testing are explicitly approved by the user).
- **Cloudflare Resources**:
  - Account ID: `16148d372c6dfb7724fcb2c92b2f24e5`
  - D1 Database: `exam-hub-db` (`b5cfe2ba-02e9-4c0b-853d-b1aa6347b540`, bound as `DB` in `wrangler.jsonc`)
  - Unrelated projects in same CF account (`zhoushoutong-site`, `llm-exam`, `cudebug`): **do not modify**.

## Mandatory Product & Engineering Rules
1. **Locked Stack & Svelte 5 Runes Only**:
   - Stack is locked to **Svelte 5 + TypeScript + Tailwind CSS v4 + Hono + Drizzle ORM + Cloudflare D1**. External skills (including `modern-web-guidance`) only guide Web Platform best practices and UI quality—**never** switch frameworks (e.g., to React/Next.js).
   - Strictly use Svelte 5 Runes (`$state`, `$derived`, `$effect`, `$props`). Never use Svelte 4 syntax (`export let`, `$:`, `createEventDispatcher`).
   - Share domain types from `src/shared/types.ts` and database tables from `src/worker/db/schema.ts`.
2. **Authoritative Mock Exam First**: Keep the 41-question authoritative mock exam (`llm-mock-01`) ranked **#1** ahead of larger banks in `public/banks/catalog.json` and the home view once imported.
3. **Preserve & Upgrade the 3 Universal Modes**:
   - `do` (做题模式): batch/full-paper practice without spoilers until submission.
   - `study` (背题模式): **no answer input boxes**; display question and structured answers directly, with per-question and global **eye-icon toggles** to hide/reveal answers.
   - `drill` (刷题模式): single-question instant-feedback mode preserving full desktop shortcuts (`A-D`/`1-4`, `Enter`, `J`/`K`/`←`/`→`, `R`, `C`/`X`, `M`/`E`, `?`), mobile touch-first bar, plus:
     - Tier-1 filter fixed to standard question types (`single`/`multi`/`judge`/`blank`/`short`, merging all short-answer sub-categories into `short`) with **include & exclude** toggles; Tier-2 collapsible `topic` filter.
     - Skip mastered questions, non-repeating `"Next Set"` cycle pool, `Show/Hide Answer` toggle (peeking without answering auto-adds to mistakes), blank-fill wrong-answer lock (immediately adds to mistakes and locks "Next" until all blanks are corrected), auto-reveal answer when clicking Mastered, and multi-format bulleted answers (`points` / `brief` / `detail`).
4. **Local-First Sync & Minimal Storage**:
   - Use `question_states` (per-question `result: 'correct' | 'other'`, `is_mistake`, `is_mastered`, `updated_at`) and `user_settings` (answer format, theme, last resume anchor `last_exam_id`/`last_mode`/`last_qid`, filter config). Do not store bloated per-paper answer drafts in D1.
   - Listen to `visibilitychange` & `pageshow` to pull incremental updates and show a non-intrusive resume banner when another device has newer progress.
5. **Mainland China Fast Direct Access**: Keep **zero external CDN dependencies** (no Google Fonts, unpkg, jsdelivr, etc.). Use system fonts and self-hosted bundled assets only.
6. **Static Assets & Context Economy**:
   - Serve `public/banks/*.json` as static assets (never routed through Worker API billing).
   - Respect `.antigravityignore`: **never** read full large bank JSON files (e.g., `public/banks/sqt-401.json`) into context; inspect only `src/shared/types.ts`, `catalog.json`, or `mock-sample.json`.
7. **Security (Public Repository)**: NEVER commit plaintext passwords, session tokens, or API keys. Keep PBKDF2-SHA256 + `exam_sid` cookie compatibility with existing `users`/`sessions` tables. All `/api/admin/*` routes MUST enforce admin auth (`zhoushoutong`, `role = 'admin'`).
8. **Before Finishing Any Step**: Always run `npm run check` (`svelte-check` + TypeScript) and `npm run build` to verify zero errors.

## Modern Web Guidance Compliance (Frontend Changes)
When modifying frontend files (`src/client/**/*.svelte`, `src/client/**/*.css`, `src/client/**/*.ts`), consult `/modern-web-guidance` for non-trivial UI/CSS/Web Platform features (dialogs, popovers, view transitions, color schemes, accessibility, keyboard/focus UX). Skip for backend (`src/worker/**`), D1 SQL, data banks, or trivial copy edits:
- **Search & Retrieve**: Run `npx -y modern-web-guidance@latest search "<query>" --skill-version 2026_11_16-268fb9ea` (or `pnpx` / `npx --offline`) and `retrieve "<id1>,<id2>"`. Reuse already-retrieved guides within the same session without re-running CLI unnecessarily.
- **Browser Support**: Baseline Widely available features may be used directly; Newly/Limited availability features must include lightweight self-hosted fallbacks (`CSS.supports()` / runtime probes), never external CDN polyfills.
- **Preserve Existing Visual Identity & Cursor Glow**:
  - Migrate and preserve the visual palette, typography, rounded surfaces, cascade layers (`@layer reset, tokens, base, components, pages, overrides;`), and **mouse-follow cursor glow effect** from `_legacy/assets/tokens.css`, `_legacy/assets/library.css`, and `_legacy/assets/modern-ui.js`.
  - Respect `color-scheme`, `forced-colors`, `prefers-reduced-motion`, and e-ink mode (`data-eink="on"` — pure `#fff`/`#000`, zero transitions, shadows, or cursor glow).
- **Disclose**: When consulted, end the reply with a concise `### Modern Web Guidance` note listing applied guide IDs.

## Visual & Code Style Guardrails
1. **No Blue-Purple Gradients**: Never use blue-to-purple, indigo-to-violet, or generic "AI/SaaS neon" gradients on backgrounds, buttons, cards, borders, or text highlights.
2. **No Card-in-Card Nesting**: Never nest a bordered, shadowed, or elevated card inside another card. Maximum one visual box layer per region; build hierarchy through typography, whitespace, and alignment.
3. **Self-Evident UI, Context in Code Comments**:
   - Keep UI copy clean—no filler subtitles or obvious instructions.
   - Document design trade-offs, edge cases, and non-obvious state/layout logic in concise code comments ("explain why, not what") so future iterations do not break invariants.
