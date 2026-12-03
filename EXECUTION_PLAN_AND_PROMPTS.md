# Exam Hub v2 详细重构规划与反重力（Antigravity）分阶段执行手册

## 一、 模型搭配策略（Neon 攻坚 + Hydrogen 收尾）
- **Gemini 4 Neon（主力攻坚）**：负责 **Phase 0 工程搭建**、**Phase 1 后端 D1 增量同步与鉴权**、**Phase 2A 核心状态引擎（抽题池去重、多端唤醒、填空锁死）**。用 Neon 一次把底层和复杂状态写对，比用低档模型反复返工更省 5 小时和周额度。
- **Gemini 4 Hydrogen（日常轻量）**：负责 **Phase 2B/2C UI 页面样式、背题模式眼睛图标、搜索弹窗、水墨屏主题微调** 以及零星小 Bug 修复。
- **云端 Gemini（我）**：负责 **Phase 3 全部旧题库清洗、合并简答题、拆高质量分点答案**（不消耗你的 Antigravity 额度）。

> **防烧额度铁律**：每个 Phase 或子步骤完成后，务必**新开一个对话窗口**再执行下一步；同一个编译错误连续修 2 次没过就暂停，把报错发给云端 Gemini 诊断。

---

## 二、 详细阶段规划与可直接复制的 Prompt

### Phase 0：预备工作与项目初始化（建议模型：Neon）
**目标**：基于 `exam-hub-v2-starter-full.zip` 搭建完整可运行的 Vite + Svelte 5 + Tailwind CSS v4 + Hono + Drizzle + Cloudflare Workers 骨架，并确保 `.antigravityignore` 生效。

**操作步骤**：
1. 在本地新建 Git 分支 `git checkout -b refactor/v2-svelte5`（或新建干净目录 `exam-hub-v2`）。
2. 解压 `exam-hub-v2-starter-full.zip` 到项目根目录。
3. 新开 Antigravity 对话（选 **Neon**），直接发送下面这段 Prompt：

```text
请先阅读根目录的 AGENTS.md、REFACTOR_BLUEPRINT.md、wrangler.jsonc、src/shared/types.ts 和 src/worker/db/schema.ts。
本阶段（Phase 0）只做工程初始化，不要写业务页面：
1. 生成 package.json（使用 Svelte 5、TypeScript、Vite、Tailwind CSS v4、Hono、Drizzle ORM、Wrangler、svelte-check），配置好 dev / build / check / db:migrate:local 脚本。
2. 配置 vite.config.ts、tsconfig.json、svelte.config.js，确保 Cloudflare Workers Static Assets 静态构建输出到 dist/client。
3. 安装依赖后，写一个最小可运行的 src/worker/index.ts（含 /api/health）和 src/client/App.svelte（仅显示标题与 /api/health 状态）。
4. 在本地运行 npm run check 和 npm run build 验证通过，不要索引或修改 public/banks/ 下的内容。
```

**Phase 0 验收标准**：`npm run check` 0 报错、`npm run build` 成功、本地 `wrangler dev` 打开页面能看到 `/api/health` 返回正常。

---

### Phase 1：后端鉴权复用 + D1 增量同步引擎（建议模型：Neon）
**目标**：完全兼容现有 `users` / `sessions` 表的 PBKDF2 登录鉴权，落地 `user_settings` 与 `question_states` 增量同步，以及首次登录自动从旧表 `user_progress` 迁入数据的逻辑。

**新开对话（选 Neon），发送 Prompt**：

```text
请阅读 AGENTS.md、src/shared/types.ts、src/worker/db/schema.ts 和 drizzle/migrations/0001_v2_migration.sql。
本阶段（Phase 1）完成后端全部 API（src/worker/）：
1. 鉴权路由（/api/auth/register、/api/auth/login、/api/auth/logout、/api/auth/me）：复用 PBKDF2-SHA256 (100,000 次迭代) + HttpOnly Cookie `exam_sid`（30 天有效），完全兼容现有 D1 users 和 sessions 表。
2. 增量同步路由（POST /api/sync）：
   - 接收 IncrementalSyncRequest（since、settings、changes）。
   - 对 question_states 按 (user_id, exam_id, qid) 执行 LWW（仅当客户端 updatedAt > 数据库 updated_at 时更新），仅保存 result ('correct'|'other')、is_mistake、is_mastered、updated_at。
   - 对 user_settings 执行 LWW 更新（保存 answer_format、theme、last_exam_id、last_mode、last_qid、filter_json）。
   - 若当前用户 question_states 为空但旧表 user_progress 存在记录，自动一次性将旧 payload 的 mistakes 和 mastered 迁移进 question_states。
   - 返回 serverTime、最新 settings 以及 updated_at > since 的增量 changes。
3. 导出 Hono AppType 供前端 RPC 类型推导。
4. 运行本地 D1 迁移并执行 npm run check 确保类型零报错。
```

**Phase 1 验收标准**：本地 D1 迁移成功，注册/登录/增量同步接口均可用，且 `npm run check` 通过。

---

### Phase 2A：前端 Local-First 状态层与核心刷题引擎（建议模型：Neon）
**目标**：写稳最核心的两个 Svelte 5 Runes Store，不涉及花哨样式，先用 `public/banks/mock-sample.json`（5 题）验证所有逻辑。

**新开对话（选 Neon），发送 Prompt**：

```text
请严格遵循 AGENTS.md（仅用 Svelte 5 Runes）和 REFACTOR_BLUEPRINT.md。
本阶段（Phase 2A）仅实现前端核心状态层（src/client/stores/）：
1. sync.svelte.ts：
   - 实现 Local-First 乐观更新（点击立刻更新本地状态并缓存到 localStorage，防抖 1.5s 增量推送到 POST /api/sync）。
   - 监听 document visibilitychange（切回 visible）与 window pageshow，自动触发一次增量拉取。
   - 若云端 user_settings.updatedAt > 本地时间戳且 lastQid 不同，暴露 pendingRemoteResume 状态供顶部恢复条提示“跳转到最新进度”。
2. quiz.svelte.ts：
   - 题型筛选：第一层按标准 type 支持多选包含（includeTypes）与剔除（excludeTypes），第二层按 topic 过滤，支持 skipMastered（遍复习跳过已掌握）。
   - “再来一组”防重复：维护本轮 seenInCycle 集合，优先从未抽过的合格题中抽题，全部刷完一轮才重置。
   - 查看/隐藏答案切换：记录 hasPeeked，若看过答案未作答切下一题，自动标记 isMistake = true, result = 'other'。
   - 填空题答错强化闭环：提交填空题任一空错 -> 立刻计入 isMistake = true, result = 'other'，标红错误空位并锁定“下一题”，直到全部填对才解锁。
   - 点击“已掌握”：自动展开答案区供核对，并标记 isMastered = true。
   - 切题后自动清理临时作答草稿，只保留 result ('correct'|'other') 与标记。
完成后执行 npm run check 确保零报错。
```

---

### Phase 2B：前端页面与交互 UI（建议模型：Hydrogen）
**目标**：基于 `sync.svelte.ts` 和 `quiz.svelte.ts` 做出干净、支持亮/暗/水墨屏三套主题的页面。

**新开对话（选 Hydrogen），发送 Prompt**：

```text
请严格遵循 AGENTS.md（禁蓝紫渐变、禁卡片套卡片、禁 UI 填充废话、支持 light/dark/eink 三套主题与快捷键 1-4/Enter/X/C）。
基于 src/client/stores/ 和 public/banks/mock-sample.json 实现以下页面与组件：
1. FilterBar.svelte：第一层为 5 个标准题型三态标签（不限 / 仅看 / 剔除），第二层为可折叠专题 topic 筛选，附“跳过已掌握”开关。
2. AnswerBox.svelte：
   - 根据用户设置 answerFormat（points / brief / detail）渲染答案；points 模式必须使用清晰的列表分点排版，绝不糊成一团。
   - 刷题模式提供“查看答案 / 隐藏答案”切换按钮；背题模式去掉答题框直接展示内容，并提供单题和全局“眼睛图标”自由显隐。
3. SearchModal.svelte：150ms 防抖前端全文搜索（匹配题干、选项、分点答案、解析与专题），高亮命中关键词，点击直接跳转对应题目。
4. Quiz.svelte + 顶部后台唤醒恢复条 + 设置弹窗（切换默认答案形式、主题、账号登录/退出）。
完成后执行 npm run check 和 npm run build 验证通过。
```

**Phase 2 验收标准**：用 5 道样题完整点一遍：多选/剔除题型、再来一组不重复、看答案未做入错题、填空答错锁定直到全对、点已掌握自动显答案、背题无答题框+眼睛显隐、全文搜索、切换分点/速记/详析、切水墨屏主题。

---

### Phase 3：旧题库大清洗与分点答案生成（交给云端 Gemini，0 消耗反重力额度）
**操作步骤**：
1. 把你旧仓库 `data/` 里的题库 `.js` 文件上传到 Google Drive 的 `exam-hub-v2-refactor/old-data/` 文件夹。
2. 在对话里通知我（云端 Gemini）。
3. 我直接从云盘读取，用清洗脚本 + 分点规则帮你完成：
   - 统一归并题型（所有任务简答题全部归入 `short`，原任务名存为 `topic`）。
   - 为每道题生成高质量的 `answerFormats`（分点 `points`、速记 `brief`、详析 `detail`）。
   - 生成最终版 `catalog.json` 和各个 `<exam-id>.json`，直接放回云盘 `exam-hub-v2-refactor/banks-ready/`。

---

### Phase 4：灌入真实题库与线上发布（建议模型：Hydrogen）
**新开对话（选 Hydrogen），发送 Prompt**：

```text
我已将清洗好的标准题库放入 public/banks/（含 catalog.json）。
请完成以下上线前收尾：
1. 将前端首页的题库列表接入 public/banks/catalog.json，支持按科目与试卷切换加载对应 JSON。
2. 运行 npm run check 和 npm run build 确保无报错。
3. 给出我需要在本地终端执行的 Cloudflare D1 线上迁移命令（wrangler d1 migrations apply exam-hub-db --remote）和部署验证步骤。
```
