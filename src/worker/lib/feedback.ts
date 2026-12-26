import { nicknameBlockError, sanitizeNickname } from '../../shared/nickname';
import {
  FEEDBACK_LIMITS, FEEDBACK_STATUSES,
  type FeedbackContext, type FeedbackInput, type FeedbackStatus,
} from '../../shared/types';
import { isPlainObject, MAX_ID_LENGTH, type ValidationResult } from '../sync/validation';
import { isFeedbackType } from './feedback-review';

const ready = new WeakSet<D1Database>();

// 生产库可能先收到请求再执行 0010 迁移。整批成功才记为已建表，失败后下一次请求可重试。
export async function ensureFeedbackTable(db: D1Database): Promise<void> {
  if (ready.has(db)) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nickname TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      context_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      ai_type TEXT,
      follow_up_json TEXT,
      admin_reply TEXT NOT NULL DEFAULT '',
      match_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_feedback_user_created ON feedback (user_id, created_at)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback (created_at)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_feedback_status_type ON feedback (status, type)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_feedback_match ON feedback (match_key)`),
  ]);
  ready.add(db);
}

export function isFeedbackStatus(value: unknown): value is FeedbackStatus {
  return typeof value === 'string' && Object.hasOwn(FEEDBACK_STATUSES, value);
}

function parseContext(raw: unknown): FeedbackContext | null {
  if (raw === undefined) return { page: 'unknown' };
  if (!isPlainObject(raw)) return null;
  // 只保留定位所需的字段，不收集完整 URL、搜索参数、答题内容或客户端传入的身份信息。
  const context: FeedbackContext = { page: 'unknown' };
  for (const key of ['page', 'subjectId', 'bankId', 'questionId'] as const) {
    const value = raw[key];
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || value.length > MAX_ID_LENGTH || /[?#&\s]/.test(value)) return null;
    context[key] = value;
  }
  const mode = raw.mode;
  if (mode === 'practice' || mode === 'recite' || mode === 'mock' || mode === 'wrong') context.mode = mode;
  return context;
}

export function parseFeedback(raw: unknown): ValidationResult<FeedbackInput> {
  if (!isPlainObject(raw) || !isFeedbackType(raw.type)) return { ok: false, error: '请选择反馈类型' };
  const context = parseContext(raw.context);
  if (!context) return { ok: false, error: '反馈上下文格式错误' };
  const { title, content, supplement } = raw;
  if (typeof title !== 'string' || !title.trim() || title.length > FEEDBACK_LIMITS.title || /[\n\r]/.test(title)) {
    return { ok: false, error: '请填写 1–80 字的单行标题' };
  }
  if (typeof content !== 'string' || !content.trim() || content.length > FEEDBACK_LIMITS.content) {
    return { ok: false, error: '请填写 1–2000 字的反馈内容' };
  }
  if (supplement !== undefined && (typeof supplement !== 'string' || supplement.length > FEEDBACK_LIMITS.supplement)) {
    return { ok: false, error: '补充说明最多 1000 字' };
  }
  if (nicknameBlockError([title, content, supplement].join(' '))) {
    return { ok: false, error: '反馈含有不合适的词，请修改后再提交' };
  }
  return {
    ok: true,
    value: {
      type: raw.type, context,
      title: sanitizeNickname(title.trim()), content: sanitizeNickname(content.trim()),
      supplement: supplement === undefined ? undefined : sanitizeNickname(supplement.trim()),
    },
  };
}
