# Exam Hub v2 重构蓝图（供 Coding Agent 直接执行）

## 1. 技术栈与目标目录结构
- **前端**：Svelte 5 (Runes) + TypeScript + Vite + Tailwind CSS v4
- **后端**：Hono + Drizzle ORM + Cloudflare Workers (Static Assets) + Cloudflare D1 (`exam-hub-db`)
- **同步策略**：Local-First 本地乐观更新 + 按单题增量同步（LWW 时间戳合并）

```text
exam-hub/
├── AGENTS.md
├── wrangler.jsonc
├── drizzle/
│   └── migrations/
│       └── 0001_v2_migration.sql
├── scripts/
│   └── migrate-banks.mjs        # 旧题库 data/*.js 一键转 v2 JSON
├── public/
│   └── banks/                   # 转换后的标准题库 JSON
└── src/
    ├── shared/
    │   └── types.ts             # 前后端共享类型契约
    ├── worker/
    │   ├── index.ts             # Hono 入口 + /api/auth + /api/sync
    │   └── db/schema.ts         # Drizzle 4 张表定义
    └── client/
        ├── stores/
        │   ├── sync.svelte.ts   # Local-First 状态与后台唤醒恢复逻辑
        │   └── quiz.svelte.ts   # 抽题池去重、筛选、填空锁死逻辑
        ├── components/
        │   ├── FilterBar.svelte # 第一层题型多选/剔除 + 第二层专题
        │   ├── AnswerBox.svelte # 多形式分点渲染 + 眼睛显隐切换
        │   └── SearchModal.svelte
        └── pages/
            ├── Home.svelte
            ├── Quiz.svelte      # 刷题模式 / 背题模式统一引擎
            └── Mistakes.svelte
```

## 2. 核心功能规格（全部落实用户需求）

### A. 多端后台挂起与最新进度恢复
- 监听 `document.addEventListener('visibilitychange', ...)` 与 `window.addEventListener('pageshow', ...)`。
- 页面切回前台时，调用 `POST /api/sync` 传入本地 `since` 时间戳，拉取最新 `user_settings` 与 `question_states` 增量。
- 若云端 `user_settings.updatedAt > localUpdatedAt` 且 `lastQid` 发生变化，在顶部显示轻量恢复条（“检测到另一端最新进度，点击跳转”），避免静默强制跳页打断阅读。

### B. 题型筛选重构（多选 + 剔除 + 合并简答题）
- **第一层级固定为题型**：`single`（单选）、`multi`（多选）、`judge`（判断）、`blank`（填空）、`short`（简答）。所有旧任务分类简答题全部归一化进 `short`。
- **三态切换按钮**：点击题型标签在 `不限 -> 仅看(包含) -> 剔除(排除)` 间切换（或提供清晰的排除态样式），支持同时包含/剔除多个题型。
- **第二层级为专题（`topic`）**：仅作为次级折叠筛选，不与题型平级混淆。

### C. 刷题引擎与“再来一组”不重复机制
1. **跳过已掌握**：生成抽题池时，若开启“跳过已掌握”，直接排除 `isMastered === true` 的题。
2. **“再来一组”防重复**：维护本轮已出题集合 `seenInCycle: Set<string>`。抽题优先从 `eligible - seenInCycle` 中随机抽取；仅当剩余不足一整组时，提示本轮已刷完并重置 `seenInCycle`。
3. **查看/隐藏答案 + 看答案未做自动入错题**：
   - 按钮为切换态：`查看答案` <-> `隐藏答案`。
   - 标记当前题 `hasPeeked = true`。若用户点过查看答案但未提交作答就直接切下一题，自动执行 `isMistake = true, result = 'other'`。
4. **填空题错题强化闭环**：
   - 提交填空题有任意一空错误时：**立即写入 `isMistake = true, result = 'other'`**，标红错误空位并锁定“下一题”按钮。
   - 用户必须继续修改输入并重新校验，直到所有空全部正确才解锁“下一题”（但仍保留已计入错题集的状态，加强记忆）。
5. **点击“已掌握”自动显示答案**：
   - 触发 `已掌握`（或快捷键 `C`）时，**先自动展开答案区**供用户核对确认，同时标记 `isMastered = true`（支持随时取消）。
6. **数据极简存储**：
   - 做完切题后不保存过程草稿，只同步 `{ result: 'correct' | 'other', isMistake, isMastered, updatedAt }`。

### D. 背题模式（无答题框 + 眼睛显隐）
- 切入背题模式时，**完全移除答题输入框与作答选项交互区**，直接展示题目与标准答案。
- 卡片右上角及底部栏提供**眼睛图标**：支持单题点击自由隐藏/显示答案，也支持一键全部隐藏/显示用于自测抽背。

### E. 检索页全文搜索
- 前端直接对内存中的 `ExamBank.questions` 做 150ms 防抖过滤，匹配 `stem`、`options`、`answerFormats.points`、`answerFormats.detail` 与 `topic`，高亮命中关键词，点击直接定位到该题。

### F. 答案多形式 + 强制分点排版
- 在设置面板中提供默认答案形式选择（同步至 `user_settings.answer_format`）：
  - `points`（默认）：有序/无序列表分点展示，每点独立行距与清晰间距，严禁整段堆成一团。
  - `brief`：核心速记/关键词精简版。
  - `detail`：完整原题解析。

## 3. 旧数据迁移执行顺序
1. 在 Cloudflare D1 执行 `drizzle/migrations/0001_v2_migration.sql` 新增两张表。
2. 首次用户登录触发 `/api/sync` 时，若 `question_states` 为空且旧表 `user_progress` 有数据，后端自动一次性把旧 `payload` 中的 `mistakes` 和 `mastered` 迁移写入 `question_states`。
3. 本地运行 `node scripts/migrate-banks.mjs ./old-data ./public/banks` 批量生成标准题库 JSON。
