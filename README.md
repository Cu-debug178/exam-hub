# Exam Hub v2

[Open Exam Hub](https://exam.zhoushoutong.us.ci/) · [中文说明](#中文说明) · [维护与发布手册](HANDOVER.md)

Exam Hub is a multi-subject review app with a cloud-synced mistake notebook, mock exams and live PK matches. The [static catalog](public/banks/catalog.json) lists **2,312 questions in 5 banks across 5 subjects** as of December 29, 2026; with the key-hidden Cloud Computing bank (`dip-exam`, 230 questions, served only via the Worker API) the total is **2,542 questions in 6 banks**. The table below uses the catalog IDs. Admin overrides, visibility rules and subject activation can change what a student sees.

| Subject | 科目 | Bank ID | Questions / 题数 |
| --- | --- | --- | ---: |
| Software Quality Testing | 软件质量测试 | `sqt-401` | 489 |
| Computer Organization | 计算机组成原理 | `coa-exam` | 656 |
| JavaEE | JavaEE | `javaee-exam` | 526 |
| Introduction to Mao Zedong Thought and the Theory of Socialism with Chinese Characteristics | 毛泽东思想和中国特色社会主义理论体系概论 | `maogai-exam` | 486 |
| Cloud Computing | 云计算 | `dip-exam` | 230 |
| Cloud Computing Technology | 云计算技术 | `cloud-exam` | 206 |

## Highlights

- Practice, recite, review mistakes or take a mock exam. Banks can supply fixed papers or a blueprint for randomized papers. Objective questions are scored automatically, with self-scoring for written answers.
- Track mistakes, mastery and resume points across devices. Study with interactive diagrams, customizable shortcuts and an e-ink theme. Export study material to Word, Markdown or Anki.
- Play live matches over WebSockets. Cloudflare Durable Objects coordinate the lobby and rooms.
- The Svelte 5 app uses Runes, TypeScript, Vite and Tailwind CSS v4. Hono and Drizzle ORM run on Cloudflare Workers with D1. Static Assets serves the client and public banks. All browser assets are self-hosted.

## Development

Use Node.js 24 and the committed npm lockfile. On a machine that permits local listeners, prepare the assets and local database first.

```bash
npm ci
npm run build
npm run db:migrate:local
```

Start `npm run dev:worker` and `npm run dev` in separate terminals. Open the Vite URL. Vite forwards `/api/*` to the local Worker on port 8787.

| Command | Purpose |
| --- | --- |
| `npm run verify:release` | Run checks, build, all `scripts/test-*.mjs` groups and a Wrangler dry-run. Report all failed groups and exit nonzero on failure. |
| `npm run check` | Check Svelte and TypeScript, including the Worker. |
| `npm run verify:banks` | Validate catalog banks and refresh the tracked hash manifest after an intentional bank change. |
| `npm run build` | Validate banks and emit the SPA and static assets to `dist/client/`. |
| `npm run verify:worker` | Check Worker packaging after the client build with `wrangler deploy --dry-run`. |

The release check defaults to in-memory SQLite for Worker route tests so it runs without opening ports. Use `EXAM_HUB_OFFLINE=0 npm run verify:release` for the local Wrangler harness where listeners are available. Neither mode deploys or applies remote migrations.

The IndexedDB group runs Firefox with all page and API requests handled locally. Install Playwright with its Firefox build, or set `PLAYWRIGHT_MODULE` to the absolute path of `playwright-core/index.mjs` and `FIREFOX_BIN` to the matching executable. Without these optional dependencies the summary shows **SKIP**. Use `EXAM_HUB_REQUIRE_BROWSER=1 npm run verify:release` to require browser coverage. Invalid explicit paths, launch errors and failed assertions always fail the run.

## 中文说明

Exam Hub 支持刷题、背题、错题和期末模拟卷四种模式，也支持 PK 对战和跨设备续学。2026 年 12 月 29 日的[静态目录](public/banks/catalog.json)共 **5 科、5 库、2,312 题**；加上密钥隐藏、只经 Worker API 下发的云计算（`dip-exam`，230 题），共 **6 库、2,542 题**。上表分别列出云计算和云计算技术。计组连线题已包含在主库内，目录外的旧文件不重复计数。实际可见范围以 `/api/catalog` 返回的目录为准。

`src/client/` 存放页面、组件、Store 和导出工具，`src/worker/` 存放 API、D1 访问和 PK 房间，`src/shared/` 存放共享类型与判题逻辑。静态题库在 `public/banks/`，数据库迁移在 `drizzle/migrations/`，部署配置见 [wrangler.jsonc](wrangler.jsonc)。

D1 写入失败时，原设备会保留待传记录并自动重试。管理员可在「备份/暂存」配置 KV 和 HTTP 副本、手动备份 D1 或按小时定时备份（默认关闭）。全量文件含密码哈希等敏感数据，请先阅读[备份、暂存与离线恢复](docs/backup-stash.md)。

发布前运行 `npm run verify:release`。**先核对并执行缺失的 D1 迁移，再推送 `main` 触发 Cloudflare 构建，最后按清单冒烟。** 生产迁移登记只到 0001，后续有手工执行历史。核对方式、回滚边界与冒烟步骤见 [v2 交接手册](HANDOVER.md#发布顺序)。

## Contributing

Issues and pull requests are welcome. For question corrections, cite the source chapter or exam paper. Run `npm run verify:release` before opening a pull request.

## License

[MIT](LICENSE)
