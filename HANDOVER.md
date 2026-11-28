# Exam Hub · 项目交接手册（HANDOVER）

> 本文件供你在 **Antigravity** 中将本目录 `/home/cudebug/workspaces/exam-hub` 独立建为专属项目后，快速交接给新对话中的 AI 助手与后续维护使用。
> 配套的自动上下文规则文件见根目录 `AGENTS.md`（打开本项目后 Antigravity 会自动加载）。

---

## 1. 项目定位与当前线上状态

- **项目名称**：Exam Hub（多科目复习刷题与云端错题本平台）
- **正式访问地址**：https://exam.zhoushoutong.us.ci/
- **备用 Pages 地址**：https://exam-hub-8y7.pages.dev/
- **本地工作目录**：`/home/cudebug/workspaces/exam-hub`
- **GitHub 公开仓库**：https://github.com/Cu-debug178/exam-hub （默认分支 `main`）
- **自动部署机制**：已安装并授权 Cloudflare Pages GitHub App，每次执行 `git push origin main` 后约 **10–20 秒**自动完成构建、Pages Functions 打包并上线（无需构建命令，输出目录为仓库根目录）。

---

## 2. 云基础设施清单（Cloudflare）

- **Cloudflare 账号**：`1738202484@qq.com`（Account ID: `16148d372c6dfb7724fcb2c92b2f24e5`）
- **Cloudflare Pages 项目**：`exam-hub`
  - 绑定自定义域名：`exam.zhoushoutong.us.ci`（Zone: `zhoushoutong.us.ci`，Zone ID: `be14859f2971ed11c1d78e97f696c919`，状态 `active`）
- **Cloudflare D1 数据库**：`exam-hub-db`（Database ID: `b5cfe2ba-02e9-4c0b-853d-b1aa6347b540`，位置提示 `apac`）
  - 已同时绑定到 `exam-hub` 的 `production` 与 `preview` 环境，绑定变量名：`DB`
- **免费额度优化（`_routes.json`）**：
  - `_routes.json` 严格限定仅 `["/api/*"]` 走 Pages Functions，所有 HTML / JS / 题库 / SVG 思维导图静态资源均走 Cloudflare 无限免费静态流量。
- **同账号下其他无关项目（维护本项目时请勿动）**：
  - `zhoushoutong-site`（`zhoushoutong.us.ci`）
  - `llm-exam`（`llm.zhoushoutong.us.ci`，早期单页版）
  - `cudebug`（`zhoushoutong.cc.cd`）

---

## 3. 数据库表结构与管理员权限体系

### 3.1 D1 数据表（`exam-hub-db`）

1. `users`
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`
   - `username TEXT NOT NULL UNIQUE COLLATE NOCASE`
   - `display_name TEXT NOT NULL`
   - `role TEXT NOT NULL DEFAULT 'user'`（普通用户为 `'user'`，管理员为 `'admin'`）
   - `password_hash TEXT NOT NULL`（PBKDF2-SHA256，100,000 次迭代）
   - `password_salt TEXT NOT NULL`（16 字节随机盐）
   - `created_at TEXT NOT NULL`
2. `sessions`
   - `token TEXT PRIMARY KEY`（32 字节随机 hex，经 `HttpOnly; Secure; SameSite=Lax` Cookie `exam_sid` 下发，30 天有效）
   - `user_id INTEGER NOT NULL`
   - `expires_at INTEGER NOT NULL`
   - `created_at TEXT NOT NULL`
3. `user_progress`
   - `user_id INTEGER NOT NULL`
   - `exam_id TEXT NOT NULL`
   - `payload TEXT NOT NULL`（JSON：`answers / flags / mistakes / mastered / selfScores / graded / updatedAt`）
   - `updated_at INTEGER NOT NULL`
   - `PRIMARY KEY (user_id, exam_id)`

### 3.2 管理员账号与扩展接口

- **管理员账号用户名**：`zhoushoutong`（`role = 'admin'`）
  > 安全提醒：本仓库为**公开仓库**，切勿将管理员密码或任何密钥明文写入仓库文件。如需重置密码，可通过 Cloudflare D1 控制台操作或后续在管理员后台增加改密接口。
- **权限校验封装**：`functions/_auth.js` 已导出 `isAdmin(user)` 与 `requireAdmin(request, env)`。
- **现有管理员接口**：
  - `GET /api/admin/overview`（`functions/api/admin/overview.js`）：返回全站注册用户数、活跃会话数、云端进度条数及用户清单（自动过滤密码字段），前端登录后在右上角账号弹窗中自动展示「管理员概览」面板。
- **后续扩展管理员功能建议**：
  - 在 `functions/api/admin/` 下新增接口（如重置同学密码、管理公告、在线新增/编辑题库或导入试卷、清理过期 session），统一首行调用 `const auth = await requireAdmin(request, env); if (!auth.ok) return auth.response;` 即可安全鉴权。

---

## 4. 目录结构与核心模块说明

```text
exam-hub/
├── index.html                     # 平台主页：总览统计、同步状态与课程入口列表
├── course.html                    # 课程复习大厅：按优先级展示 ①模拟卷 ②721+109简答+综合练习 ③错题本 ④导图手册
├── guide.html                     # 在线 PDF 思维导图与考点手册阅读器（431 + 290 双手册）
├── exam.html                      # 通用三模式刷题引擎（做题模式 / 背题模式 / 刷题模式，支持 ?concept=&random=1）
├── mistakes.html                  # 跨题库云端错题集与重点标记本
├── _routes.json                   # 仅路由 /api/* 到 Pages Functions
├── ASSETS & CODE:
│   ├── assets/tokens.css          # 共享设计变量（浅色/护眼/深色三套主题与大字号，纸张+墨色+赭石标注）
│   └── assets/account.js          # 账号同步、mix 跨库路由（loadMixProgress/saveMixProgress）、emitChange(kind) 与判分引擎
├── BACKEND (Cloudflare Pages Functions):
│   └── functions/
│       ├── _auth.js               # PBKDF2 加密、Session Cookie、getAuthUser / isAdmin / requireAdmin
│       └── api/
│           ├── auth/{register,login,logout,me}.js
│           ├── sync.js            # GET/POST 云端进度同步（支持单套与 batch 批量）
│           └── admin/overview.js  # 管理员全站概览统计接口
├── DATA (零外部依赖纯前端数据):
│   └── data/
│       ├── catalog.js             # 科目与题库注册表（权威模拟卷排首位，含虚拟 mix 题库 llm-all）
│       ├── llm-mock-01.js         # 大模型权威模拟卷（41 题 / 100 分，含简答与论述）
│       ├── llm-721-bank.js        # 大模型 721 题全题型分类题库（M1–M7：单选257/多选124/填空112/判断178/论述50）
│       ├── llm-short-109.js       # 大模型简答题 109 题（M1–M7，含参考答案与评分说明）
│       └── llm-guide-data.js      # 两份 PDF 手册结构化数据（100 核心考点 + 16 张矢量 SVG 导图）
├── COMPATIBILITY REDIRECTS:
│   └── subjects/llm/{mock-01,bank}.html  # 旧链接保留参数无缝跳转到 exam.html
├── HANDOVER.md                    # 本交接文档
└── AGENTS.md                      # Antigravity 工作区自动加载规则
```

---

## 5. 产品设计规范与硬性约束（后续迭代务必保持）

1. **内容优先级顺序**：**权威模拟卷永远排在第一位**（首页卡片、课程大厅 Step 1、导图底部跳转按钮、`catalog.js` 均优先呈现），其次为全量分类题库、PDF 知识导图手册。
2. **通用三模式设计（全部题库/模拟卷共用）**：
   - **做题模式（`do`，默认）**：整卷/成组作答，不剧透答案，配答题卡，点「交卷核对」统一判分并自动收错题，简答/论述支持分档自评。
   - **背题模式（`study`）**：保持原汁原味，直接展开答案、解析与论述 3 步采分要点。
   - **刷题模式（`drill`，继承 QuizDesk 理念）**：单题聚焦、即答即出解析；电脑端全键盘操作（`A-D`/`1-4`、`Enter`、`J`/`K`/`←`/`→`、`R`、`C`/`X`、`M`/`E`、`?`），手机端大按钮直点与底部拇指固定栏。
3. **国内直连 & 零外部 CDN**：禁止引入 Google Fonts、unpkg、jsdelivr 等海外 CDN，全部字体使用系统字体栈，全部 SVG/CSS/JS 本地自托管。
4. **旧课程清理状态**：上学期 Java Web 旧题库已彻底删除，当前仅保留大模型课程，首页与架构已预留多科目扩展能力。

---

## 6. 常见维护操作速查

### 6.1 新增一套模拟卷或题库
1. 在 `data/` 下新增数据文件（参考 `data/llm-mock-01.js` 的 `paper` 格式或 `data/llm-721-bank.js` 的 `bank` 格式），挂载到 `window.EXAM_BANKS["<new-id>"]`。
2. 在 `data/catalog.js` 的 `exams` 数组中注册该题库，并将其 ID 加入对应科目 `kind: "mix"` 综合题库（如 `llm-all`）的 `sources` 数组及 `questionCount` 中，使跨库练习与按考点联练自动纳入新题库。
3. 在 `index.html`、`course.html`、`exam.html`、`mistakes.html` 中引入新数据 `<script src="data/<file>.js"></script>`，并在 `index.html` / `course.html` 增加入口行。

### 6.2 核心前端约定（切勿破坏）
- **事件分级（`ExamAccount.onChange`）**：回调接收 `{ user, syncStatus, kind }`。`saveProgress` 与 `pushProgressToCloud` 仅发 `kind: "status"`；`exam.html` 仅在 `kind === "data"` 时重载进度并 `rerenderPreservingFocus()`，防止打字或中文输入法组合期间销毁输入框导致丢焦点。
- **跨库综合练习（`kind: "mix"`）**：`ExamAccount.buildMixBank` 聚合 `sources` 中各实体题库，并为模拟卷等无标签题目自动匹配 100 个核心考点与模块；`loadMixProgress` / `saveMixProgress` 按 `<srcId>::<qid>` 将进度拆回来源题库，`graded` 仅存内存不落盘。
- **URL 参数**：`exam.html` 支持 `id`、`mode`、`module`、`type`、`concept`、`keyword`、`count`、`random=1`、`onlyMistakes=1`、`qid`。

### 6.3 本地校验与发布上线
```bash
cd /home/cudebug/workspaces/exam-hub
# 1. 语法检查前端 JS 与 Functions ESM
node --check assets/account.js data/catalog.js data/llm-mock-01.js data/llm-721-bank.js data/llm-short-109.js data/llm-guide-data.js
for f in functions/_auth.js functions/api/sync.js functions/api/auth/*.js functions/api/admin/*.js; do
  node --input-type=module --check < "$f"
done
# 2. 推送到 GitHub 自动触发 Cloudflare Pages 部署
git add -A && git commit -m "feat: ..." && git push origin main
```

### 6.4 原始资料来源（Google Drive 备份参考）
- `大模型431题_分块思维导图与知识点手册.pdf`（已完整结构化入 `data/llm-721-bank.js` 与 `data/llm-guide-data.js`）
- `大模型290题_填空判断分类与思维导图手册.pdf`（已完整结构化入 `data/llm-721-bank.js` 与 `data/llm-guide-data.js`）
- `简答题.pdf`（109 道简答题，已完整结构化入 `data/llm-short-109.js`）
- 模拟卷源 HTML 已结构化入 `data/llm-mock-01.js`
