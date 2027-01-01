import { sqliteTable, integer, text, primaryKey, index, uniqueIndex, foreignKey } from 'drizzle-orm/sqlite-core';
import type {
  AccessCodeKind,
  AdminFeedbackItem,
  BankCatalogSummary,
  ContentEditStatus,
  EditLevel,
  EditTargetType,
  EditTrustMode,
  FeedbackStatus,
  FeedbackType,
  SharedBankPlacement,
  SharedBankStatus,
  SharedBankSummary,
} from '../../shared/types';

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

// 只保留最后一次成功改名的时间，不随客户端 user_settings 覆盖。
export const userRenames = sqliteTable('user_renames', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  changedAt: integer('changed_at').notNull(),
});

// 保留现有 sessions 表
export const sessions = sqliteTable('sessions', {
  token: text('token').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [index('idx_sessions_user_expires').on(table.userId, table.expiresAt)]);

export const deviceTokens = sqliteTable('device_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  label: text('label').notNull().default(''),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  revokedAt: integer('revoked_at'),
}, (table) => [index('idx_device_tokens_user').on(table.userId)]);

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

export const quizCheckpoints = sqliteTable('quiz_checkpoints', {
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  slot: integer('slot').notNull(),
  savedAt: integer('saved_at').notNull(),
  summaryJson: text('summary_json').notNull(),
  snapshotJson: text('snapshot_json').notNull(),
}, (table) => [primaryKey({ columns: [table.userId, table.slot] })]);

export const studyLabels = sqliteTable('study_labels', {
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  id: text('id').notNull(),
  name: text('name').notNull(),
}, (table) => [primaryKey({ columns: [table.userId, table.id] })]);

export const studyLabelLinks = sqliteTable('study_label_links', {
  userId: integer('user_id').notNull(),
  labelId: text('label_id').notNull(),
  bankId: text('bank_id').notNull(),
  qid: text('qid').notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.labelId, table.bankId, table.qid] }),
  foreignKey({ columns: [table.userId, table.labelId], foreignColumns: [studyLabels.userId, studyLabels.id] }).onDelete('cascade'),
]);

// 新增：按单题粒度的极简进度表（解决多端整包覆盖，且只保留“正确/其他”和错题/掌握标记）
// 行存在即已处理 v1 迁移。清空只递增代次，保留提交序号上界。
export const userSync = sqliteTable('user_sync', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  version: integer('version').notNull().default(0),
  resetGeneration: integer('reset_generation').notNull().default(0),
  resetAt: integer('reset_at').notNull().default(0),
});

export const legacyProgress = sqliteTable('user_progress', {
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  examId: text('exam_id').notNull(),
  payload: text('payload').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [primaryKey({ columns: [table.userId, table.examId] })]);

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
    updatedAt: integer('updated_at').notNull(), // 设备编辑时间，只用于同题 LWW
    version: integer('version').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.examId, table.qid] }),
    index('idx_qstates_user_exam_updated').on(table.userId, table.examId, table.updatedAt),
    uniqueIndex('idx_qstates_user_version').on(table.userId, table.version),
    // 兼容仅传 since 的老客户端。
    index('idx_qstates_user_updated').on(table.userId, table.updatedAt),
  ]
);

// 0026：按「用户×题库」分桶打包主表（零二级索引，每次更新仅计 1 行写入）
export const userExamStates = sqliteTable(
  'user_exam_states',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    examId: text('exam_id').notNull(),
    statesJson: text('states_json').notNull().default('{}'),
    doneCount: integer('done_count').notNull().default(0),
    correctCount: integer('correct_count').notNull().default(0),
    mistakeCount: integer('mistake_count').notNull().default(0),
    masteredCount: integer('mastered_count').notNull().default(0),
    updatedAt: integer('updated_at').notNull().default(0),
    version: integer('version').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.examId] })]
);

// 0026：无状态 HMAC 会话吊销纪元（仅在重置密码或强制下线时写入 1 行）
export const userSessionEpochs = sqliteTable('user_session_epochs', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  validAfter: integer('valid_after').notNull().default(0),
});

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

// 0016 由 admin_banks 的写入触发器同步，目录无需读取 bank_json。
export const adminBankCatalog = sqliteTable('admin_bank_catalog', {
  bankId: text('bank_id').primaryKey().references(() => adminBanks.bankId, { onDelete: 'cascade' }),
  summary: text('summary_json', { mode: 'json' }).notNull().$type<BankCatalogSummary & {
    subjectId: string;
    version: number;
    updatedAt: number;
    updatedBy: string;
  }>(),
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
export const visitorDevices = sqliteTable('visitor_devices', {
  clientId: text('client_id').primaryKey(),
  lastUserId: integer('last_user_id'),
  userIdsJson: text('user_ids_json').notNull().default('[]'),
  lastIp: text('last_ip').notNull().default(''),
  ipsJson: text('ips_json').notNull().default('[]'),
  uaSummary: text('ua_summary').notNull().default(''),
  firstSeenAt: integer('first_seen_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  visitCount: integer('visit_count').notNull().default(1),
});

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
    index('idx_feedback_created').on(table.createdAt),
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
  ]
);

// 有效码只存摘要，重置成功后 code_hash 改存本次批量操作的随机标记。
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

// 科目密钥二期。固定密钥与限次密钥只存 PBKDF2 盐+哈希，激活凭证只存 SHA-256，
// 明文密钥和凭证只在生成时返回一次。
// revoked_at：这个时刻之前签发的旧凭证全部作废（换/清密钥时选「全部失效」会推进它）。
// key_weak 默认 1：升级前设置的密钥最短只有 4 位，后台据此提示更换。
export const subjectKeyMeta = sqliteTable('subject_key_meta', {
  subjectId: text('subject_id').primaryKey(),
  revokedAt: integer('revoked_at').notNull().default(0),
  keyWeak: integer('key_weak').notNull().default(1),
  legacyRetired: integer('legacy_retired').notNull().default(0),
});

// 升级前签发的凭证由「密钥哈希 + 更新时间」确定。换密钥时选「保留已激活的人」，
// 就把旧组合登记在这里，旧设备无需重新激活；每个科目只留最近几个版本。
export const subjectKeyLegacy = sqliteTable(
  'subject_key_legacy',
  {
    subjectId: text('subject_id').notNull(),
    keyHash: text('key_hash').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.subjectId, table.keyHash] })]
);

// 激活凭证：激活成功后签发的随机 token，只存 SHA-256，可逐条或整体撤销。
export const subjectActivations = sqliteTable(
  'subject_activations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    subjectId: text('subject_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: integer('created_at').notNull(),
    origin: text('origin').notNull().default('key'),
    limitedKeyId: text('limited_key_id'),
  },
  (table) => [index('idx_subject_activations_subject').on(table.subjectId, table.createdAt)]
);

// 限次密钥（max_uses = 1 即一次性密钥）：用完 / 过期 / 被撤销后不能再激活。
export const subjectLimitedKeys = sqliteTable(
  'subject_limited_keys',
  {
    id: text('id').primaryKey(),
    subjectId: text('subject_id').notNull(),
    keySalt: text('key_salt').notNull(),
    keyHash: text('key_hash').notNull(),
    maxUses: integer('max_uses').notNull(),
    useCount: integer('use_count').notNull().default(0),
    label: text('label').notNull().default(''),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
  },
  (table) => [index('idx_subject_limited_keys_subject').on(table.subjectId, table.createdAt)]
);

// 失败计数落到 D1：Worker 各实例不共享内存，只靠内存限流时换个实例就重新计数。
// scope 区分登录、激活和签发，不保存 IP 明文。
export const activationRateLimits = sqliteTable('activation_rate_limits', {
  scope: text('scope').primaryKey(),
  windowStart: integer('window_start').notNull(),
  failCount: integer('fail_count').notNull().default(0),
});

export const timetableEvents = sqliteTable('timetable_events', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  room: text('room').notNull().default(''),
  weekday: integer('weekday').notNull(),
  start: integer('start_period').notNull(),
  end: integer('end_period').notNull(),
  kind: text('kind', { enum: ['COURSE', 'EXAM'] }).notNull().default('COURSE'),
  pools: text('pools_json', { mode: 'json' }).$type<string[]>().notNull().default([]),
  color: integer('color').notNull().default(0),
  teacher: text('teacher').notNull().default(''),
  weekStart: integer('week_start').notNull().default(1),
  weekEnd: integer('week_end').notNull().default(18),
  parity: text('parity', { enum: ['ALL', 'ODD', 'EVEN'] }).notNull().default('ALL'),
  examDate: text('exam_date').notNull().default(''),
  examStart: text('exam_start').notNull().default(''),
  examEnd: text('exam_end').notNull().default(''),
  classes: text('classes_json', { mode: 'json' }).$type<string[]>().notNull().default([]),
  groupId: text('group_id').notNull().default(''),
  createdById: integer('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  updatedBy: text('updated_by').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// 删除墓碑（0021）：删后 id 只有删除者本人或管理员可重建，防复活夺权。
export const timetableTombstones = sqliteTable('timetable_tombstones', {
  id: text('id').primaryKey(),
  deletedById: integer('deleted_by_id').notNull(),
  deletedAt: integer('deleted_at').notNull(),
});

export const timetableMeta = sqliteTable('timetable_meta', {
  key: text('key').primaryKey(),
  value: integer('value').notNull(),
});

// 「我的班级」真实选择：一人一行，号池人数按 pool_id 计数，不写死。
export const poolMembers = sqliteTable('pool_members', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  poolId: text('pool_id').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [index('idx_pool_members_pool').on(table.poolId)]);

// 0024：权限下放与备用同步特权（1:1 扩展 users 表，仅子管理员与特权用户有行）
export const userAccessGrants = sqliteTable(
  'user_access_grants',
  {
    userId: integer('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    permissionsJson: text('permissions_json').notNull().default('[]'),
    fallbackEnabled: integer('fallback_enabled').notNull().default(0), // 0 | 1
    fallbackGrantedAt: integer('fallback_granted_at'),
    fallbackCodeId: text('fallback_code_id'),
    updatedAt: integer('updated_at').notNull(),
    updatedBy: text('updated_by').notNull().default(''),
  },
  (table) => [index('idx_user_access_grants_fallback').on(table.fallbackEnabled)]
);

// 0024：统一邀请码与一次性备用通道特权码（PBKDF2 盐+哈希，明文永不入库）
export const accessCodes = sqliteTable(
  'access_codes',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<AccessCodeKind>().notNull(), // 'invite' | 'privilege'
    codeSalt: text('code_salt').notNull(),
    codeHash: text('code_hash').notNull(),
    maxUses: integer('max_uses').notNull().default(1),
    useCount: integer('use_count').notNull().default(0),
    expiresAt: integer('expires_at'),
    revokedAt: integer('revoked_at'),
    note: text('note').notNull().default(''),
    createdById: integer('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdBy: text('created_by').notNull().default('admin'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (table) => [index('idx_access_codes_kind_created').on(table.kind, table.createdAt)]
);

// 0024：邀请码 / 特权码核销审计日志（ip_hash 只存 SHA-256，不存明文 IP）
export const accessCodeRedemptions = sqliteTable(
  'access_code_redemptions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    codeId: text('code_id')
      .notNull()
      .references(() => accessCodes.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<AccessCodeKind>().notNull(), // 'invite' | 'privilege'
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    username: text('username').notNull(),
    redeemedAt: integer('redeemed_at').notNull(),
    ipHash: text('ip_hash').notNull().default(''),
  },
  (table) => [
    index('idx_access_code_redemptions_code').on(table.codeId, table.redeemedAt),
    index('idx_access_code_redemptions_user').on(table.userId, table.redeemedAt),
    index('idx_access_code_redemptions_kind_time').on(table.kind, table.redeemedAt),
  ]
);

// 0025：用户共享题库（独立于 admin_banks，单本 <= 800 KiB / 1000 题）
export const sharedBanks = sqliteTable(
  'shared_banks',
  {
    id: text('id').primaryKey(),
    sharedTitle: text('shared_title').notNull(),
    subjectId: text('subject_id').notNull().default(''),
    placement: text('placement').$type<SharedBankPlacement>().notNull().default('home'),
    contributorUserId: integer('contributor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    contributorName: text('contributor_name').notNull(),
    bankJson: text('bank_json').notNull(),
    summaryJson: text('summary_json', { mode: 'json' }).$type<SharedBankSummary>().notNull(),
    status: text('status').$type<SharedBankStatus>().notNull().default('pending'),
    reviewNote: text('review_note').notNull().default(''),
    aiConfidence: integer('ai_confidence', { mode: 'number' }),
    reviewedBy: text('reviewed_by').notNull().default(''),
    version: integer('version').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_shared_banks_status_subject').on(table.status, table.subjectId, table.updatedAt),
    index('idx_shared_banks_contributor').on(table.contributorUserId, table.createdAt),
  ]
);

// 0025：全站 L1/L2/L3 就地编辑审计与待复核队列
export const contentEdits = sqliteTable(
  'content_edits',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    level: text('level').$type<EditLevel>().notNull(),
    targetType: text('target_type').$type<EditTargetType>().notNull(),
    targetKey: text('target_key').notNull(),
    field: text('field').notNull(),
    beforeJson: text('before_json').notNull(),
    afterJson: text('after_json').notNull(),
    reason: text('reason').notNull().default(''),
    submitterUserId: integer('submitter_user_id').references(() => users.id, { onDelete: 'set null' }),
    submitterName: text('submitter_name').notNull(),
    submitterRole: text('submitter_role').notNull(),
    status: text('status').$type<ContentEditStatus>().notNull().default('pending'),
    moderationDecision: text('moderation_decision').notNull().default(''),
    moderationReason: text('moderation_reason').notNull().default(''),
    aiConfidence: integer('ai_confidence', { mode: 'number' }),
    baseVersion: text('base_version').notNull().default(''),
    reviewedBy: text('reviewed_by').notNull().default(''),
    isPrivateSubject: integer('is_private_subject').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    reviewedAt: integer('reviewed_at'),
    revertedAt: integer('reverted_at'),
  },
  (table) => [
    index('idx_content_edits_status_created').on(table.status, table.createdAt),
    index('idx_content_edits_target').on(table.targetType, table.targetKey),
    index('idx_content_edits_submitter').on(table.submitterUserId, table.createdAt),
  ]
);

// 0025：L3 界面固定文案覆写表（随 /api/catalog 公共下发）
export const siteCopyOverrides = sqliteTable('site_copy_overrides', {
  copyKey: text('copy_key').primaryKey(),
  defaultText: text('default_text').notNull(),
  overrideText: text('override_text').notNull(),
  updatedBy: text('updated_by').notNull().default(''),
  updatedAt: integer('updated_at').notNull(),
});

// 0025：共享题库上传 / AI 转题 / 就地纠错独立每日计数（UTC+8）
export const governanceDailyUsage = sqliteTable(
  'governance_daily_usage',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    kind: text('kind').notNull(), // 'shared_upload' | 'ai_convert' | 'inline_edit'
    count: integer('count').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.day, table.kind] })]
);

// 0025：单用户就地编辑信任覆盖（default | trusted_direct | banned）
export const userEditOverrides = sqliteTable('user_edit_overrides', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  trustMode: text('trust_mode').$type<EditTrustMode>().notNull().default('default'),
  updatedAt: integer('updated_at').notNull(),
  updatedBy: text('updated_by').notNull().default(''),
});
