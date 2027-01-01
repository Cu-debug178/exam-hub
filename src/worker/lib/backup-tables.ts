import { getTableColumns, getTableName } from 'drizzle-orm';
import * as schema from '../db/schema.ts';

// 导出与离线转换共用白名单。表名、列名和恢复顺序均来自代码，禁止从备份文件拼接标识符。
// 登录会话、重置码、短期限流、AI 缓存和由 0016 触发器重建的目录摘要无需恢复。
const tables = [
  schema.users, schema.userRenames, schema.legacyProgress, schema.userSettings, schema.quizCheckpoints,
  schema.questionStates, schema.userSync, schema.adminBanks, schema.adminBankHistory, schema.adminConfig,
  schema.adminAnnouncements, schema.featureFlags, schema.feedback, schema.aiSettings, schema.aiQuota, schema.aiUsage,
  schema.subjectKeys, schema.subjectKeyMeta, schema.subjectKeyLegacy, schema.subjectLimitedKeys,
  schema.subjectActivations, schema.visitorDevices, schema.bankLoadMetrics,
  // 设备令牌只存摘要，与 users 密码摘要同级；课表为用户共享数据，一并备份恢复。
  schema.deviceTokens, schema.timetableEvents, schema.timetableMeta, schema.timetableTombstones, schema.poolMembers,
  // 追加到底部，避免打乱可能正在续跑的旧备份游标。引用在名称后恢复。
  schema.studyLabels, schema.studyLabelLinks,
  // 0024 权限扩展与统一码表：追加到底部保持游标稳定，核销日志在码表后恢复。
  schema.userAccessGrants, schema.accessCodes, schema.accessCodeRedemptions,
  // 0025 共享题库、共创编辑审计、文案覆写与信任设置。
  schema.sharedBanks, schema.contentEdits, schema.siteCopyOverrides, schema.userEditOverrides,
  // 0026 分桶题态主表与无状态会话吊销纪元：追加到底部保持游标稳定。
  schema.userExamStates, schema.userSessionEpochs,
];

export const backupTables = tables.map(table => ({
  name: getTableName(table),
  columns: Object.values(getTableColumns(table)).map(column => column.name),
  // 题库和旧整卷可能单行就接近 D1 上限。小行大量读取时按 rowid 续页，避免 OFFSET 反复扫表。
  limit: table === schema.questionStates ? 3000
    : table === schema.adminBanks || table === schema.adminBankHistory || table === schema.legacyProgress || table === schema.sharedBanks ? 1
    : table === schema.quizCheckpoints ? 4
    : table === schema.userExamStates ? 64
    : table === schema.adminConfig || table === schema.feedback || table === schema.userSettings || table === schema.contentEdits ? 32 : 500,
}));
