# Exam Hub v2 设计文档：本地/共享题库导入、全站分级 `Shift+左键` 编辑、AI 审核治理与注册准入关闭

**日期**: 2026-12-31  
**状态**: 已批准（方案 1 + 全部推荐策略）  
**部署目标**: Cloudflare Workers + D1 + OPS_KV (`exam.zhoushoutong.us.ci`)，分支 `main`

---

## 1. 背景与目标

本次更新一次性落地三项紧密关联的能力，并全部支持超级管理员在后台实时调整策略：

1. **书架 `+` 本地导入与专门「共享题库」文件夹（一期）**
   - 在首页科目书架、科目主书架、低权重书架所有书本末尾各放置一张虚框 `+` 书卡（复用 `.book-cover.book-cover-create` / `.book-create-plus`）。
   - 移除首页底部割裂的旧版 `LocalShelf.svelte`，保留并无损迁移已有 IndexedDB v1 书目。
   - 导入弹窗支持三种方式：① 直接上传/粘贴完整 JSON（含 `fenlu`）；② 一键复制标准化清洗提示词 + 下载示例；③ 调用站内已配置 AI 分块自动整理（独立每日额度，前端分块防 30s 超时）。
   - 默认私密（仅存浏览器 IndexedDB，零 D1 消耗、免登录）；用户可主动勾选「共享」，填写必填「共享书名」，经敏感词 + 内置 AI 核验后进入专门的**「共享题库」**文件夹（首页独立文件夹书卡 + 科目内共享栏目），清晰标注共享书名与贡献者昵称。
   - 本地库（`local_<key>`）与共享库（`sh_<id>`）均直接接入完整 `Quiz.svelte` 引擎（刷题 / 背题 / 错题 / 筛选 / 答题卡 / 快捷键 / 导出）。

2. **全站 `Shift + 鼠标左键` 四级就地编辑与全民纠错（二期）**
   - 数据分为四级：
     - **L1 题目内容级**：题干、选项、标准答案、分点/速记/完整解析、章节、标签（严格保留 `fenlu` 内联填空不变量）。
     - **L2 目录与元信息级**：科目名、科目简介、题库标题、预设卷标题/说明、共享题库标题。
     - **L3 界面固定文案级**：导航、按钮、标题、提示、空状态、引导文字（稳定 `copyKey` 覆写表为主，非动态区域安全 DOM 兜底为辅）。
     - **L4 系统安全级**：账号、角色、权限、密钥、后台危险操作——永久锁定不可就地改。
   - 共用一套审核管道（`src/worker/lib/moderation.ts`）：格式安全校验 → 归一化敏感词筛查（含学术白名单防误伤毛概/计算机术语） → 站内 AI 核验（防提示词注入、严格 JSON 输出） → 按后台策略路由（`three_way` 默认 / `binary_ai` / `manual_only`）。
   - 后台「共创与策略」页签（`AdminGovernanceTab.svelte`）支持超管动态调整：审核模式、AI 置信度阈值、每日额度、角色 × 级别权限矩阵、单用户信任免审/封禁、敏感词/学术白名单、待复核队列、L1 单题精准回滚审计日志、共享题库上下架、L3 文案覆写管理。

3. **关闭新用户注册与非注册用户访问门禁 + 全站公告**
   - `auth_policy` 新增 `requireLoginToAccess` 与 `accessNotice`。
   - 生产环境启用 `registrationMode: 'closed'`、`requireLoginToAccess: true`，未登录请求访问 `/api/catalog`、`/api/banks-manifest`、`/api/banks/:id`、`/banks/*`、`/api/shared-banks*` 返回 401 `auth_required`；前端渲染单层 Apple Daylight 登录墙并展示「服务器资源有限，不再新增用户，十分抱歉。」公告。
   - 同步发布两条线上公告：① 顶部常驻置顶警告横幅（关闭注册说明）；② 功能更新弹窗（本地导入、共享文件夹与全员纠错指南）。

---

## 2. 架构方案对比与决策

| 方案 | 核心做法 | 权衡 | 结论 |
|---|---|---|---|
| **方案 1（已选）** | 共享审核底座 + 隔离 D1 表（`shared_banks` / `content_edits` / `site_copy_overrides`）+ 稳定文案键 | 初期需建新表和标注关键文案键，但不污染官方静态库、最省 D1 读写、页面改版不失效 | **采用** |
| 方案 2 | 共享库混入 `admin_banks`，L3 靠全量 DOM 选择器补丁 | 改动少，但易与官方静态缓存冲突且文案改版后补丁容易错位闪烁 | 放弃 |

### 关键用户与审阅决策（全部按推荐落地）

1. **共享题库上限与生命周期**：单本共享库上限 **800 KiB / 1,000 题**（安全落在 D1 单行 1 MB 限制内）；本地私密库仍维持 5 MiB / 3,000 题。贡献者本人可更新重审或删除自己的共享库。
2. **共享题库同步、AI 与纠错**：已发布的共享库 `sh_<id>` 刷题进度写入 D1（`sync/write.ts` 动态放行已发布 `sh_*`）、支持站内 AI 讲解/改卷、支持全民 `Shift + 左键` 纠错。纯本地库 `local_<key>` 状态仅留本机，不污染云端同步和跨设备续做锚点。
3. **首页「共享题库」展现**：首页科目书架中放一本专门的**「共享题库」文件夹书卡**（带已收录本数），点击进入 `SharedFolder.svelte` 视图（可按科目筛选、搜索、查看本人待审/被拒记录）；科目页内亦单独展示归属该科目的共享书。
4. **北京中继缓存兼容**：每用户个性化 `editCapabilities` 挂在 `/api/auth/me` 返回，而不挂在 `/api/catalog`，确保未启用登录墙时 `/api/catalog` 仍可安全走北京中继缓存；公共 `siteCopyOverrides` 与已发布 `sharedBanks` 摘要随 `/api/catalog` 下发（D1 `budget.level >= 2` 时优雅降级为空）。
5. **富文本安全渲染**：`RichText.svelte` / `text-blocks.ts` 支持 `safeMode`，本地库、共享库及普通用户 L1 编辑屏蔽外链 `http(s)://` 图片（避免 IP 追踪和违背零外部依赖约束），保留安全 Markdown、代码块、表格、`fenlu` 内联填空。
6. **L2 轻量覆写不降级静态通道**：`subjectDescriptions` / `bankTitles` / `presetMeta` 写入 `admin_config`，在 `resolvePublicCatalog` 叠加返回，静态题库继续保持 `loadMode: 'static'`。
7. **L1 单题精准回滚**：`content_edits` 保存 `beforeJson` / `afterJson`，后台撤回直接把该题的 `beforeJson` 精准打补丁到最新题库（即使中间已产生超过 3 次其他修改也不会丢失历史或误撤他题），并检测同题后续是否被二次修改。
8. **私有科目隔离**：私有/密钥锁定科目（`dip` / `javaee-ai` / 设密钥科目）的编辑审计行标记 `is_private_subject = 1`，非 `super_admin` 即使持有 `edit:review` 权限也不可见、不可审、不可撤。
9. **`fenlu` 题型兼容**：显式 `type: 'fenlu'` 在本地/共享题库中也按分录题严格校验和内联渲染，保留原有 `javaee` / `javaee-ai` 全部约束。
10. **选区安全 `Shift + 左键`**：仅在 `window.getSelection()?.isCollapsed !== false` 且非 `[data-eh-edit="locked"]` 时拦截，避免破坏划词「问 AI」交互。
