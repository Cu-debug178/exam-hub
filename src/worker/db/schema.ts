import { sqliteTable, integer, text, primaryKey, index } from 'drizzle-orm/sqlite-core';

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
