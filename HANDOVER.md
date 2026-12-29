# Exam Hub v2 交接手册

维护基准为 2026 年 12 月 26 日。[正式站点](https://exam.zhoushoutong.us.ci/) 由 Cloudflare Workers 与 Static Assets 提供，生产分支为 `main`。旧版 Pages、`functions/`、根目录多页 HTML 与整卷进度写入流程已停用。历史操作记录可从 Git 历史查阅。

当前代码包含题库版本化和迁移 0000–0016。**决定发布范围时，逐一核对候选提交中的代码、SQL 和目标库实际结构。** 仓库中的文件不能证明生产已执行。

## 从哪里开始

| 路径 | 职责 |
| --- | --- |
| `index.html`、`src/client/main.ts`、`src/client/App.svelte` | Vite 单页入口、导航、题库加载和续学提示。`/guide` 与 `/admin` 是页面，科目、题库和 PK 用查询参数定位。 |
| `src/client/pages/`、`components/` | 首页、科目书架、答题、指南、管理后台、PK 大厅和房间。视觉修改先读 [DESIGN.md](DESIGN.md)。 |
| `src/client/stores/` | Svelte 5 Runes。`quiz.svelte.ts` 控制作答和判分，`mock-papers.svelte.ts` 保存本机模拟卷，`sync.svelte.ts` 管理本地进度、待发队列和云端合并。 |
| `src/client/lib/` | `question-types.ts` 处理题型与填空，`banks.ts` 和 `bank-cache.ts` 处理目录及缓存，`mock-sources.ts` 统计组卷题池，`export/` 生成导出内容。 |
| `src/shared/` | `types.ts` 定义跨端契约，`judge.ts`、`option-*.ts` 与 `shuffle.ts` 处理判题、选项映射与随机顺序，`bank-hashes.generated.ts` 是静态内容版本表。 |
| `src/worker/index.ts`、`routes/`、`lib/`、`sync/` | Hono API 入口、鉴权、题库、同步、反馈、AI、管理和监测。`pk-room.ts`、`pk-lobby.ts` 由入口导出。 |
| `src/worker/db/schema.ts`、`drizzle/migrations/` | Drizzle ORM 表映射与 D1 SQL。改表时同步检查映射、SQL、运行时建表兼容和回归测试。 |
| `public/`、`scripts/`、`vite.config.ts`、`wrangler.jsonc` | 静态资源、验收脚本、Vite 构建及 Worker 绑定。客户端使用 TypeScript 和 Tailwind CSS v4，输出 `dist/client/`。 |

工程约束见 [AGENTS.md](AGENTS.md)。[界面报告](docs/ui-refine-report-2026-12-12.md)与[导出报告](REPORT-export.md)保留了当时的题数、组件与包体积，当前统计见 [README](README.md) 和本次构建日志。

## 开发环境与验收

推荐 Node.js 24，本批使用 `24.22.1` 和 npm `10.9.4`。测试用到 Node 的 SQLite、模块钩子和 TypeScript 加载能力。用锁文件安装，构建出静态目录后再启动依赖该目录的本地 Worker。

```bash
npm ci
npm run build
npm run db:migrate:local
```

允许监听端口时，在两个终端分别运行 `npm run dev:worker` 和 `npm run dev`。访问 Vite 打印的地址，`/api/*` 被代理到 `127.0.0.1:8787`。本地 D1 命令明确使用 `--local`。预览必须使用独立的测试资源和临时账号，先确认绑定不会访问生产。

### 一键验收

```bash
npm run verify:release
```

1. `npm run check` 执行 Svelte 诊断和 Worker TypeScript 检查。
2. `npm run build` 校验题库和组件引用，生成 `dist/client/`。验收模式下若题库版本表过期会报错并保留原文件。主动更新题库时先运行 `npm run verify:banks`，核对题库、目录和版本表的差异。常规构建仍可刷新该表。
3. 脚本按文件名逐组运行全部 `scripts/test-*.mjs`，每组独立进程。构建放在测试前，供静态资源与缓存头断言读取本次产物。某组失败后仍继续其他组和打包，最后列出各项结果，任一失败退出码为 1。构建失败时不能用残留产物判断可发布性。
4. `npm run verify:worker` 调用项目锁定的 Wrangler 执行 `deploy --dry-run`，验收使用独立临时输出目录。核对 Worker 入口、SQL 文本模块和两个 Durable Object 的类名与绑定。新绑定还需运行 `npm run cf-typegen` 并审查 `worker-configuration.d.ts`、`src/worker/types.ts` 和客户端类型适配。

默认使用 `EXAM_HUB_OFFLINE=1`，后台、科目激活和同步测试在 Node 内运行真实 Hono 路由与内存 SQLite，按文件名顺序执行当前分支 SQL，模拟 D1 批事务和所需静态响应，无需监听。单独重跑示例为 `EXAM_HUB_OFFLINE=1 node scripts/test-worker-admin.mjs`。能监听的 CI 或开发机可用 `EXAM_HUB_OFFLINE=0 npm run verify:release` 补测 Wrangler 临时 D1。测试和 dry-run 均不负责远程迁移、发布或线上冒烟。预览环境仍要验证实际绑定、WebSocket、资源路由和升级路径。

`test-sync-indexeddb.mjs` 使用真实 Firefox，在本机拦截页面和 API 请求，无需监听端口。安装 Playwright 及配套 Firefox，或用 `PLAYWRIGHT_MODULE` 和 `FIREFOX_BIN` 指定本机 `playwright-core/index.mjs` 和配套浏览器的绝对路径。未指定路径且缺少依赖时，该组单独返回 77，验收汇总标记 **SKIP** 并单列跳过数。显式配置有误、启动失败或断言失败均计为失败。完整验收用 `EXAM_HUB_REQUIRE_BROWSER=1 npm run verify:release`，缺少浏览器依赖也会失败。

### 依赖维护

- `sql.js@1.17.0` 和 `jszip@3.10.2` 均取自变更前 `package-lock.json` 中 `anki-apkg-export@5.0.0` 已解析的版本，作为直接依赖精确固定。APKG 适配器从 `sql.js/dist/sql-wasm.wasm?url` 打包 WASM，升级时须保证与 JS 加载器匹配。导出与 Store 测试直接用 JSZip 解包 DOCX、APKG 等文件。
- 仓内没有 `drizzle-kit` 配置或调用，迁移由 SQL 文件和 Wrangler 驱动。TypeScript 未开启 `importHelpers`，源码也没有直接导入 `tslib`。两者已从直接开发依赖移除，其他工具仍可传递依赖 `tslib`。保留运行时 `drizzle-orm`。

## 运行链路

### 绑定与鉴权

`wrangler.jsonc` 的 `main` 指向 `src/worker/index.ts`，`/api/*` 优先进入 Worker，其余路径由 `ASSETS` 服务，未命中可回退 SPA。`DB` 绑定 `exam-hub-db`。`OPS_KV` 读取 D1 预算等级等运行配置，`FEEDBACK_MAIL` 用于反馈通知。`PK_ROOM` 和 `PK_LOBBY` 分别绑定房间和大厅。凭据只放在本地忽略的 `.dev.vars` 或对应环境的 Secret 中。公开仓库和验收日志都不得包含真实密钥、口令或会话值。

- 普通用户沿用 PBKDF2-SHA256、`users`、`sessions` 和 HttpOnly `exam_sid`。`/api/sync` 需要有效登录态。
- `/admin` 调用 `/api/admin/me` 判断状态。管理业务路由集中挂在 `protectedAdminRoutes`，由 `requireAdminAuth` 保护。当前实现接受独立管理员密钥会话 `eh_admin_sid`，也接受用户名 `zhoushoutong` 且 `role = 'admin'` 的用户会话。登录、登出、状态查询是会话入口。检查两条授权路径和未授权访问 401，扩展业务接口时沿用统一中间件。

### 学习进度与同步协议

刷题、背题、错题、模拟卷分别对应 `practice`、`recite`、`wrong`、`mock`。客户端先更新本地状态，防抖发送。`visibilitychange`、`pageshow` 触发增量拉取，页面隐藏或 `pagehide` 时尝试提交待发改动。更晚的异设备学习位置通过续学横幅提示。模拟卷草稿、选项顺序和整套答案留在本机。

| 数据 | 协议与存储 |
| --- | --- |
| 题态 | `POST /api/sync` 中的 `changes` 每次最多 2,000 条。`question_states` 按 `(user_id, exam_id, qid)` 唯一，保存 `result`（`correct` 或 `other`）、`is_mistake`、`is_mastered`、`updated_at`。同题按较新编辑时间更新，重放同一时刻的记录保留库内值。 |
| 设置 | `settings` 对应 `user_settings`，包括答案格式、主题、`last_exam_id / last_mode / last_qid` 续学位置和 `filter_json` 中的筛选、快捷键等设置。 |
| 旧版兼容 | 设备从本地快照恢复，发送 `since` 和变更。服务端返回 `{ serverTime, settings, changes }`，按 `updated_at > since` 拉取。游标取收到的最大题态时间。`user_progress` 仅供兼容导入旧错题和掌握状态。 |
| 当前协议（依赖 0015） | 新设备首次传 `sinceVersion=0`，用响应 `version` 续拉至 `hasMore=false`，无需把时间戳换算为版号。`userId` 和 `resetGeneration` 隔离账号及清空前的写入，`settingsBase` 和 `settingsApplied` 用于设置冲突处理。客户端按账号用 IndexedDB 持久化，确认账号、代次、处理条数和整页数据后才推进游标。旧版 `since` 请求保留兼容。仅执行 SQL 不会启用新协议。 |

清空学习进度须校验指定管理员的账号会话，独立密钥会话不能执行清空。清空会使旧代次的待发作答失效。测试请在预览库进行，并让旧页面刷新到新协议后再作答。

### 题库读取、保存与回滚

1. [静态目录](public/banks/catalog.json)登记 5 科 5 库，共 2,312 题（JavaEE 475）；密钥隐藏的云计算 `dip-exam`（230 题）不在静态目录、只经 Worker API 下发，含它共 6 库 2,542 题。`verify-and-hash-banks.mjs` 校验目录与题库，取内容 SHA-256 前 8 位写入版本表。`llm-mock-01` 当前不在目录，若恢复则优先排首位。
2. `GET /api/catalog` 合并静态目录、`admin_banks` 覆盖和 `admin_config` 可见性设置。客户端按 `loadMode`、`file` 和 `contentVersion` 选择内存、IndexedDB 或网络。公开静态库走 `/banks/*.json?v=…`，覆盖库、隐藏章节和需激活的视图走 `/api/banks/:id`。带激活凭据的个性化响应不得进公共缓存。目录隐藏无法撤回已公开的静态文件。
3. 后台由 `src/worker/lib/bank-store.ts` 管理覆盖，`admin_bank_history` 每库保留最近 3 份回滚快照。回滚以历史内容生成新版本。恢复静态默认后应同时核对公开目录的 `loadMode` 和单库实际内容。
4. 题库版本化将历史归档、条件写和裁剪纳入同一 D1 批事务。题库写入携带读取时的 `baseVersion`，静态库取内容哈希，覆盖库取整数版本，新建库取 0。全局配置读取 `configVersion` 并作为 `baseVersion` 提交。409 时保留草稿并重新读取、核对差异，不要盲目覆盖。管理端和 Worker 同版发布。

### PK

`GET /api/features` 返回 `flags`。`pk_enabled` 控制总入口与服务端可用性，`pk_lobby` 控制大厅，`pk_duel` 控制决斗建房。首页 PK 按钮按开关打开 `/?lobby=1` 或建房、加房弹窗，房间链接为 `/?pk=<六位房间码>`。

`POST /api/pk/create` 从可用题库抽取 5、10 或 20 道单选、多选或判断题。`/api/pk/:room/meta` 提供加房前检查，`/api/pk/:room/ws` 连接以房间码定位的 `PkRoom`，`/api/pk/lobby/ws` 连接全局 `PkLobby`。房间处理竞速、决斗、重连与结算。`wrangler.jsonc` 的 DO 类迁移 `v1`、`v2` 分别创建两个 SQLite 类，与 D1 的 SQL 编号分开管理。

声明 `cap=delta` 的连接可接收竞速和大厅增量，漏帧时请求 `resync` 补全。旧客户端保留全量协议。`test-pk-delta.mjs` 离线回放真实房间和大厅消息处理逻辑。

## 静态资源与旧链接

| 资源 | 当前去向与维护决定 |
| --- | --- |
| `public/banks/catalog.json` 及其引用的 6 个 JSON | 进入目录、题数统计和静态哈希表。`public/_headers` 给目录设置 `no-cache`，题库使用带版本参数的长缓存。 |
| `public/banks/coa-matching.json` | 目录外唯一题库 JSON，837,809 字节。Vite 仍会复制到发布目录，构建只提示，未纳入书架或哈希表。`coa-exam` 已含 24 道连线题。仓内没有现用加载入口，外部书签和访问量未知，保留待核。 |
| `subjects/llm/bank.html`、`subjects/llm/mock-01.html` | 仓库根下的旧跳转分别指向 `exam.html?id=llm-721-bank` 和 `exam.html?id=llm-mock-01`。目标文件已不存在，两页均不在 `public/`，Vite 未声明额外 HTML 入口。当前没有对应静态库，保留源码，不承诺线上重定向。确认旧链接流量与替代内容后再决定映射或退役。 |
| `public/history-atlas.html` | 毛概书架的「中国近现代史」资源，保留独立 HTML。冒烟时核对正文，避免把 SPA 回退误当作图谱。 |
| `public/images/coa/`、`public/videos/` | 题图和三张封面按页面引用交付。构建时 `scripts/assemble-guide-videos.mjs` 校验并组装 `parts/` 下的 85 个分片，发布目录仅保留带哈希的 3 个 MP4 和原封面。`test-perf.mjs` 核对分片、视频内容和懒加载依赖。 |

## D1 迁移清单

**生产历史口径**（按交接记录）为 `d1_migrations` 只登记到 `0001`。从 0002 起，后续迁移曾按文件手工执行，未统一回填迁移记录，部分表还有运行时初始化逻辑。因此，未登记的对象可能已经存在，0014、0015、0016 的实际执行状态也要逐个核实。不能直接照搬空库的 `migrations apply` 到生产，也不要凭编号补写迁移登记。本手册没有对生产做实时查询。

| 编号 | 结构变化与核验重点 |
| --- | --- |
| 0000–0001 | 空库补齐 `users`、`sessions`、旧 `user_progress`，再建 `question_states`、`user_settings` 及按用户和库的时间索引。 |
| 0002–0004 | 题库覆盖、历史、全局配置，公告，设备与题库加载统计。 |
| 0005–0008 | AI 缓存、用量、额度与配置，密码重置码，功能开关。 |
| 0009–0011 | 科目密钥、反馈表、科目激活凭据与限次、撤销、限流。 |
| 0012–0013 | 题态 `(user_id, updated_at)` 增量索引，`user_renames` 改名时间。 |
| `0014_sessions_user_expires_index.sql` | 当前分支已包含。给 `sessions(user_id, expires_at)` 添加 `idx_sessions_user_expires`。核对两列顺序，可重复创建。 |
| `0015_sync_versions.sql` | 事务内重建 `question_states`，回填 `version`，保留旧索引并增加 `idx_qstates_user_version` 唯一索引。`user_sync` 记录用户版本、清空代次和时间，`qstates_compat_insert` 和 `qstates_compat_update` 触发器兼容旧写入。升级前后比对题态总数、用户最大版本、外键和重置后旧写入。 |
| `0016_admin_read_amplification.sql` | 为反馈新增 `idx_feedback_created`，用 `admin_bank_catalog_source` 视图回填 `admin_bank_catalog` 摘要，插入和更新触发器跟随 `admin_banks`。核对合法覆盖库的摘要覆盖率、章节与连线计数，试验更新及删除级联。 |

核对目标库时可由有权限的发布人执行以下只读查询，再与候选版本的 SQL 逐项对照。对涉及回填的迁移还要核查数据，不能只看表名。

```sql
SELECT id, name, applied_at FROM d1_migrations ORDER BY id;
SELECT type, name, tbl_name, sql FROM sqlite_schema
WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%'
ORDER BY type, name;
PRAGMA index_info('idx_sessions_user_expires');
PRAGMA table_info('question_states');
```

## 发布顺序

1. **冻结候选版本。** 记录提交 SHA 及上一可用 Worker 与静态资产版本。用 `npm ci` 和 `npm run verify:release` 验收同一份源码。核对生成物、绑定、SQL 文本规则和 DO 迁移标签。检查 `git diff -- src/shared/bank-hashes.generated.ts worker-configuration.d.ts`，确认生成物与候选提交一致。
2. **迁移先行。** 在隔离预览库分别演练空库全迁移和带旧数据的升级。针对生产，先核对上表与手工记录，检查恢复点，按编号执行确认缺少的迁移。含触发器的 SQL 要按文件与事务边界执行，不能按分号手拆。特别是 0015 的重建，先验证旧 Worker 在迁移后仍能读写。记录实际执行的文件、时间、执行结果和数据校验。若候选代码依赖的迁移缺失或核验失败，暂停推送。
3. **再推送 `main`。** 按项目约定，推送触发 Cloudflare 的 Git 集成构建与部署。确认控制台的构建命令运行 `npm run build`，使用 `wrangler.jsonc` 打包 Worker 和 `dist/client/`。以平台显示的提交 SHA、部署状态和绑定为准。仓内验收不代替平台发布，也不额外执行一次正式部署。
4. **逐项冒烟。** 预览环境先跑完整流程。生产发布后以无写入检查为主，记录版本、路径、开关状态和异常。不要为了冒烟去改生产开关、重置进度或发布题库。

### 冒烟清单

| 入口 | 预期结果 |
| --- | --- |
| 首页 `/` | 刷新能渲染科目书架。`/api/catalog` 返回 JSON，能打开可见库、题图和题型筛选。核对静态库与有覆盖或隐藏章节的 API 库。 |
| 指南 `/guide` | 直接访问和刷新均显示指南，封面可见，视频能播放。毛概书架能打开 `/history-atlas.html` 的实际时间轴。 |
| 功能开关 `/api/features` | 返回 JSON，`flags.pk_enabled`、`pk_lobby`、`pk_duel` 为布尔值，和界面一致。`/api/health` 核对预算等级和 `db`，等级 ≥ 2 时允许 `skipped`。未知 API 返回 404。 |
| PK 入口 | 总开关开时点击「PK 对战」，按大厅开关显示大厅或房间弹窗。关闭时入口隐藏。预览环境用两个会话检查建房、加入、WebSocket 重连和结算。 |
| 后台登录页 `/admin` | 无痕窗口应显示登录界面，`/api/admin/me` 为未登录，直接访问 `/api/admin/overview` 返回 401。预览环境再检验两种合法登录及退出。 |
| 数据与导出 | 预览环境双端验证错题、掌握、设置和续学横幅。测试账号检查模拟卷恢复和导出，确保 APKG 获取本地 WASM，DOCX 可解包。 |

检查资源时同时核对 Content-Type 和实际正文，SPA 回退可能以 HTTP 200 返回入口 HTML。若发布异常，先判断新结构是否兼容旧 Worker。兼容时回退配套的 Worker 和静态资源，再跑冒烟。不兼容时保留现场，按预演方案修复或恢复数据。代码回退不会撤销 D1 迁移、DO 持久化状态或后台题库操作。
