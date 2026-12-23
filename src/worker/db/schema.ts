import { sqliteTable, integer, text, primaryKey, index } from 'drizzle-orm/sqlite-core';
import type { AdminFeedbackItem, FeedbackStatus, FeedbackType } from '../../shared/types';

// 保留现有 users 表，确保旧账号密码哈希无缝兼容
export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull().default('user'),
  passwordHash: text('password_hash').notNull(),
  passwordSalt: text('password_salt').notNull(),
  createdAt: text('created_at').notNull(),
});

// 保留现有 sessions 表
export const sessions = sqliteTable('sessions', {
  token: text('token').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
});

// 新增：用户全局偏好与多端断点恢复锚点（解决后台挂起恢复最新进度 + 答案展示形式设置）
export const userSettings = sqliteTable('user_settings', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  answerFormat: text('answer_format').notNull().default('points'), // 'points' | 'brief' | 'detail'
  theme: text('theme').notNull().default('light'), // 'light' | 'dark' | 'eink'
  lastExamId: text('last_exam_id'),
  lastMode: text('last_mode'), // 'practice' | 'recite' | 'wrong'
  lastQid: text('last_qid'),
  filterJson: text('filter_json'), // JSON: { includeTypes, excludeTypes, topics, skipMastered }
  updatedAt: integer('updated_at').notNull(),
});

// 新增：按单题粒度的极简进度表（解决多端整包覆盖，且只保留“正确/其他”和错题/掌握标记）
export const questionStates = sqliteTable(
  'question_states',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    examId: text('exam_id').notNull(),
    qid: text('qid').notNull(),
    result: text('result').notNull().default('other'), // 'correct' | 'other'
    isMistake: integer('is_mistake').notNull().default(0), // 0 | 1
    isMastered: integer('is_mastered').notNull().default(0), // 0 | 1
    updatedAt: integer('updated_at').notNull(), // 毫秒级时间戳，用于 LWW 增量合并
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.examId, table.qid] }),
    index('idx_qstates_user_exam_updated').on(table.userId, table.examId, table.updatedAt),
  ]
);

// 阶段 3：管理员后台 D1 覆盖题库（优先于静态 /banks/*.json 返回，支持在线纠错与蓝图编辑）
export const adminBanks = sqliteTable('admin_banks', {
  bankId: text('bank_id').primaryKey(),
  subjectId: text('subject_id').notNull(),
  title: text('title').notNull(),
  bankJson: text('bank_json').notNull(),
  questionCount: integer('question_count').notNull().default(0),
  version: integer('version').notNull().default(1),
  updatedAt: integer('updated_at').notNull(),
  updatedBy: text('updated_by').notNull().default('admin'),
});

// 阶段 3：题库历史版本快照（每库自动裁剪保留最近 3 个版本支持一键回滚）
export const adminBankHistory = sqliteTable(
  'admin_bank_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    bankId: text('bank_id').notNull(),
    version: integer('version').notNull(),
    bankJson: text('bank_json').notNull(),
    questionCount: integer('question_count').notNull().default(0),
    summary: text('summary').notNull().default(''),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_admin_bank_history_bank_created').on(table.bankId, table.createdAt),
  ]
);

// 阶段 3：全局后台配置（存科目/题库/章节可见性及默认模拟卷开关等 JSON 配置）
export const adminConfig = sqliteTable('admin_config', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// 阶段 4：管理员通知与公告（支持顶部横幅 / 重要弹窗、定时生效/过期、定向科目、重推版本）
export const adminAnnouncements = sqliteTable(
  'admin_announcements',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title').notNull(),
    content: text('content').notNull(),
    kind: text('kind').notNull().default('banner'), // 'banner' | 'modal'
    level: text('level').notNull().default('info'), // 'info' | 'success' | 'warning' | 'urgent'
    targetScope: text('target_scope').notNull().default('all'), // 'all' | 'home' | 'subject:<id>'
    status: text('status').notNull().default('published'), // 'draft' | 'published' | 'archived'
    pinned: integer('pinned').notNull().default(0), // 0 | 1
    dismissible: integer('dismissible').notNull().default(1), // 0 | 1
    actionLabel: text('action_label'),
    actionUrl: text('action_url'),
    startsAt: integer('starts_at'),
    expiresAt: integer('expires_at'),
    version: integer('version').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    createdBy: text('created_by').notNull().default('admin'),
  },
  (table) => [
    index('idx_admin_announcements_status_pinned').on(table.status, table.pinned, table.updatedAt),
  ]
);

// 阶段 5：独立访客设备与 IP 多账号关联统计（同时覆盖未登录匿名访客与已登录用户）
export const visitorDevices = sqliteTable(
  'visitor_devices',
  {
    clientId: text('client_id').primaryKey(),
    lastUserId: integer('last_user_id'),
    userIdsJson: text('user_ids_json').notNull().default('[]'),
    lastIp: text('last_ip').notNull().default(''),
    ipsJson: text('ips_json').notNull().default('[]'),
    uaSummary: text('ua_summary').notNull().default(''),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    visitCount: integer('visit_count').notNull().default(1),
  },
  (table) => [
    index('idx_visitor_devices_last_seen').on(table.lastSeenAt),
    index('idx_visitor_devices_last_ip').on(table.lastIp),
  ]
);

// AI 功能：题目讲解缓存（同题讲解全班复用，避免重复调用上游模型）
export const aiCache = sqliteTable('ai_cache', {
  cacheKey: text('cache_key').primaryKey(),
  responseText: text('response_text').notNull(),
  provider: text('provider').notNull().default(''),
  createdAt: integer('created_at').notNull(),
});

// AI 功能：按用户 + 日期 + 类型的调用计数（防滥用限流，日期为北京时间）
export const aiUsage = sqliteTable(
  'ai_usage',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: text('day').notNull(), // 'YYYY-MM-DD' (UTC+8)
    kind: text('kind').notNull(), // 'ask' | 'grade' | 'explain'
    count: integer('count').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.day, table.kind] })]
);

// AI 功能：每用户每日额度覆盖（NULL = 跟随全局默认，管理员后台可调）
export const aiQuota = sqliteTable('ai_quota', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  dailyAsk: integer('daily_ask'),
  dailyGrade: integer('daily_grade'),
  dailyExplain: integer('daily_explain'),
  updatedAt: integer('updated_at').notNull(),
});

// AI 功能：全局设置键值（quota_ask_default / quota_grade_default / quota_explain_default）
export const aiSettings = sqliteTable('ai_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

// 管理员功能开关：key 见 shared/types.ts FEATURE_FLAG_DEFS，缺行 = 用注册表默认值
export const featureFlags = sqliteTable('feature_flags', {
  key: text('key').primaryKey(),
  enabled: integer('enabled').notNull().default(0), // 0 | 1
  updatedAt: integer('updated_at').notNull(),
});

export const feedback = sqliteTable(
  'feedback',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    nickname: text('nickname').notNull(),
    type: text('type').$type<FeedbackType>().notNull(),
    title: text('title').notNull(),
    content: text('content').notNull(),
    context: text('context_json', { mode: 'json' }).$type<AdminFeedbackItem['context']>().notNull(),
    status: text('status').$type<FeedbackStatus>().notNull().default('pending'),
    aiType: text('ai_type').$type<FeedbackType>(),
    followUp: text('follow_up_json', { mode: 'json' }).$type<AdminFeedbackItem['followUp']>(),
    reply: text('admin_reply').notNull().default(''),
    matchKey: text('match_key').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_feedback_user_created').on(table.userId, table.createdAt),
    index('idx_feedback_status_type').on(table.status, table.type),
    index('idx_feedback_match').on(table.matchKey),
  ]
);

// 阶段 5：全班题库加载耗时与来源分布聚合指标（按北京时间日期 + 题库 + 来源聚合）
export const bankLoadMetrics = sqliteTable(
  'bank_load_metrics',
  {
    day: text('day').notNull(), // 'YYYY-MM-DD' (UTC+8)
    bankId: text('bank_id').notNull(),
    loadSource: text('load_source').notNull(), // 'memory' | 'idb' | 'static' | 'api'
    loadCount: integer('load_count').notNull().default(0),
    totalWaitMs: integer('total_wait_ms').notNull().default(0),
    maxWaitMs: integer('max_wait_ms').notNull().default(0),
    preloadHitCount: integer('preload_hit_count').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.bankId, table.loadSource] }),
    index('idx_bank_load_metrics_day').on(table.day),
  ]
);

// 密码重置码：管理员生成、用户一次性使用；只保存摘要，不保存明文
export const passwordResetCodes = sqliteTable(
  'password_reset_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    attempts: integer('attempts').notNull().default(0),
    createdBy: text('created_by').notNull().default('admin'),
  },
  (table) => [index('idx_password_reset_codes_user').on(table.userId, table.expiresAt)]
);

// 科目密钥隐藏：管理员给科目设密钥后默认对所有人隐藏，设置里输密钥激活才可见。
// 只存 PBKDF2 盐+哈希，明文不落库、不下发前端。
export const subjectKeys = sqliteTable('subject_keys', {
  subjectId: text('subject_id').primaryKey(),
  keySalt: text('key_salt').notNull(),
  keyHash: text('key_hash').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
