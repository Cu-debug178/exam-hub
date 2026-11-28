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
