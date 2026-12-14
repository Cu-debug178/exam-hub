# Exam Hub

**Live: https://exam.zhoushoutong.us.ci**

Exam Hub is a multi-subject exam review platform with mock exams and a cloud-synced mistake notebook. Students across five classes use it to prepare for finals. It currently serves **623 questions** across software quality testing and computer organization, and ships new features weekly.

## Highlights

- **Interactive diagrams, not just text** — questions can embed step-by-step widgets: control-flow graphs for CPU datapaths, multi-module memory addressing grids, and interrupt-mask matrices, with mode switching, step highlighting, and dark/light themes.
- **Three study modes** — practice (answer first, reveal after), recite (answers expanded for memorization), and mock exams (blueprint-based random papers with auto-scored objective items and live 100-point self-scoring for subjective ones).
- **Mistake notebook with cloud sync** — per-question mastery tracking, mistake collection, and progress sync across phone and desktop (Cloudflare D1, local-first).
- **Fast bank loading** — question banks are static JSON assets with content-hash caching. An admin-configurable preload scheduler loads the entry bank immediately and the rest during browser idle time, so opening a bank feels instant even as banks grow.
- **Built for real exam prep** — full keyboard operation on desktop, thumb-friendly layout on mobile, e-ink friendly theme, and zero external CDN dependencies for fast direct access.

## Tech stack

- **Frontend**: Svelte 5 (Runes) + TypeScript + Vite + Tailwind CSS v4
- **Backend**: Hono + Drizzle ORM on Cloudflare Workers, Cloudflare D1 for accounts and sync
- **Content**: static question-bank JSON under `public/banks/`, validated and hash-manifested at build time (`npm run verify:banks`)
- **Auth**: PBKDF2-SHA256 salted hashing, HttpOnly session cookies, `user` / `admin` roles

## Repository layout

```text
exam-hub/
├── src/
│   ├── client/          # Svelte 5 app: pages, components, stores, widget renderers
│   ├── worker/          # Hono API: auth, sync, admin, bank store (D1)
│   └── shared/          # Shared domain types
├── public/
│   ├── banks/           # Static question-bank JSON + catalog
│   └── images/          # Question figures
├── scripts/             # Bank validation & hash-manifest tooling
├── drizzle/             # D1 migrations
└── wrangler.jsonc       # Cloudflare Workers + D1 configuration
```

## Development

```bash
npm run check         # svelte-check + TypeScript, zero errors expected
npm run verify:banks  # validate bank JSON, widget references, hash manifest
npm run build         # production build
```

Pushes to `main` deploy automatically to Cloudflare.

---

## 中文说明

Exam Hub 是多科目复习刷题与云端错题本平台，五个班的同学在用它备考期末。当前题库共 **623 题**（软件质量测试 + 计算机组成原理），支持做题 / 背题 / 模拟卷三种模式、错题本云同步、交互式图解（流程图、交叉编址网格、屏蔽字矩阵等步进组件）、全键盘操作与墨水屏主题。

技术栈：Svelte 5 + TypeScript + Hono + Drizzle ORM，部署于 Cloudflare Workers + D1；题库为静态 JSON 资产，带内容 hash 缓存与管理员可配置的预加载调度（入口题库优先、其余空闲加载），题库变大也不拖慢打开速度。推送 `main` 分支即自动部署。

访问地址：https://exam.zhoushoutong.us.ci/

## Contributing

Issues and pull requests are welcome. Question-bank corrections are especially
appreciated — please cite the source (textbook chapter or exam paper) so the
fix can be verified. Run `npm run check` and `npm run verify:banks` before
opening a PR.

## License

[MIT](LICENSE)
