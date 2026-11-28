# Exam Hub Workspace Instructions (Antigravity)

This repository is the standalone **Exam Hub** multi-subject exam review & cloud mistake-book platform deployed on Cloudflare Pages + Cloudflare D1.

## Quick Context (Read `HANDOVER.md` for full details)
- **Live URL**: https://exam.zhoushoutong.us.ci/
- **GitHub Repo (Public)**: `Cu-debug178/exam-hub` (`main` branch auto-deploys to Cloudflare Pages project `exam-hub` in ~15s on `git push`).
- **Cloudflare Resources**:
  - Account ID: `16148d372c6dfb7724fcb2c92b2f24e5`
  - Pages Project: `exam-hub` (`exam-hub-8y7.pages.dev` + custom domain `exam.zhoushoutong.us.ci`)
  - D1 Database: `exam-hub-db` (`b5cfe2ba-02e9-4c0b-853d-b1aa6347b540`, bound as `DB` in both production and preview)
  - Unrelated projects in same CF account (`zhoushoutong-site`, `llm-exam`, `cudebug`): **do not modify**.

## Mandatory Product & Engineering Rules
1. **Authoritative Mock Exam First**: Always keep the 41-question authoritative mock exam (`llm-mock-01`) ranked **#1** ahead of the 721-question bank and PDF mindmap handbooks on `index.html`, `course.html`, and `data/catalog.js`.
2. **Preserve the 3 Universal Modes (`exam.html`)**:
   - `do` (做题模式, default): full-paper/batch mode without answer spoiler until clicking「交卷核对」.
   - `study` (背题模式): answers, explanations, and 3-step essay scoring points expanded directly.
   - `drill` (刷题模式): QuizDesk single-question instant-feedback philosophy with desktop full-keyboard shortcuts (`A-D`/`1-4`, `Enter`, `J`/`K`/`←`/`→`, `R`, `C`/`X`, `M`/`E`, `?`) and mobile touch-first bottom action bar.
3. **Mainland China Fast Direct Access**: Keep **zero external CDN dependencies** (no Google Fonts, unpkg, jsdelivr, etc.). Use system fonts and local self-hosted JS/SVG/CSS only.
4. **Static Free-Tier Preservation**: Keep `_routes.json` scoped strictly to `["/api/*"]` so static files never consume Pages Functions invocations.
5. **Security (Public Repository)**: NEVER commit plaintext passwords, session tokens, or API keys into any tracked file. All admin endpoints under `functions/api/admin/*` MUST call `requireAdmin(request, env)` from `functions/_auth.js`. Admin user is `zhoushoutong` (`role = 'admin'`).
6. **Before Pushing**: Always run `node --check` on edited JS/inline scripts and `node --input-type=module --check` on edited `functions/**/*.js`, then `git push origin main` and verify live deployment status.

These rules define the hard boundaries and core principles for AI coding agents working on this project. Follow the guardrails strictly, while exercising creative freedom within them.

1. Color & Visual Style

Hard Rule — No Blue-Purple Gradients: Never use blue-to-purple, indigo-to-violet, or generic "AI/SaaS neon" gradients on backgrounds, buttons, cards, borders, or text highlights.

Creative Direction: Choose a palette that genuinely fits the product's domain and mood (whether minimal, editorial, warm, bold, or high-contrast). Prioritize intentional color choices, clear readability, and visual restraint over default templates.

2. Layout & Visual Hierarchy

Hard Rule — No Card-in-Card Nesting: Never nest a bordered, shadowed, or elevated card inside another card. Keep container boxing to a maximum of one visual layer per region.

Creative Direction: Build hierarchy primarily through typography, whitespace, alignment, and layout rhythm rather than wrapping every group of elements in boxes. Let the content breathe and carry the structure.

3. UI Copy vs. Code Comments

Keep the UI Self-Evident: Do not clutter the interface with unnecessary explanations, obvious usage instructions (e.g., "Welcome! Enter your text below and click submit..."), or filler subtitles. Show only what the end user actually needs to act or understand.

Put Context in Code Comments (For AI & Devs): Move all non-user-facing explanations into code comments instead of rendering them in the DOM.

Module/File Headers: Briefly note the module's responsibility and key data flow when helpful for future context retrieval.

Explain Why, Not What: Avoid redundant comments that restate the code. Document design trade-offs, business constraints, edge cases, and non-obvious layout or state logic so future iterations (by humans or AI) do not accidentally break them.
