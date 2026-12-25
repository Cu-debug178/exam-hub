import { desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type {
  AnnouncementKind,
  AnnouncementLevel,
  AnnouncementRecord,
  AnnouncementStatus,
} from '../../shared/types';
import { adminAnnouncements } from '../db/schema';
import type { WorkerBindings } from '../types';
import { isPlainObject } from './bank-store';
import { budgetCacheTtlMs } from './d1-budget';

const VALID_KINDS = new Set<string>(['banner', 'modal']);
const VALID_LEVELS = new Set<string>(['info', 'success', 'warning', 'urgent']);
const VALID_STATUSES = new Set<string>(['draft', 'published', 'archived']);
const SUBJECT_SCOPE_RE = /^subject:[a-zA-Z0-9_-]{1,64}$/;

export interface AnnouncementInput {
  title: string;
  content: string;
  kind: AnnouncementKind;
  level: AnnouncementLevel;
  targetScope: string;
  status: AnnouncementStatus;
  pinned: boolean;
  dismissible: boolean;
  actionLabel: string | null;
  actionUrl: string | null;
  startsAt: number | null;
  expiresAt: number | null;
}

const ensuredAnnouncementDbs = new WeakSet<object>();

// 管理员改配置后其它 isolate 最多延迟 60s（按 D1 额度等级动态拉长）生效；本 isolate 写操作主动失效。
let publicAnnouncementsCache: { at: number; value: AnnouncementRecord[] } | null = null;

export async function ensureAnnouncementsTable(env: WorkerBindings): Promise<void> {
  if (!env.DB || ensuredAnnouncementDbs.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS admin_announcements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'banner',
        level TEXT NOT NULL DEFAULT 'info',
        target_scope TEXT NOT NULL DEFAULT 'all',
        status TEXT NOT NULL DEFAULT 'published',
        pinned INTEGER NOT NULL DEFAULT 0,
        dismissible INTEGER NOT NULL DEFAULT 1,
        action_label TEXT,
        action_url TEXT,
        starts_at INTEGER,
        expires_at INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'admin'
      )`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_admin_announcements_status_pinned
        ON admin_announcements (status, pinned, updated_at)`
    ),
  ]);
  ensuredAnnouncementDbs.add(env.DB);
}

function isSafeActionUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return /^https?:\/\//i.test(trimmed);
}

function parseOptionalTimestamp(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: '时间格式无效' };
  }
  return { ok: true, value: Math.floor(num) };
}

export function validateAnnouncementPayload(
  raw: unknown
): { ok: true; data: AnnouncementInput; repush: boolean } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: '公告请求体必须是 JSON 对象' };
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) {
    return { ok: false, error: '请填写公告标题' };
  }
  if (title.length > 120) {
    return { ok: false, error: '公告标题不能超过 120 字' };
  }

  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!content) {
    return { ok: false, error: '请填写公告正文内容' };
  }
  if (content.length > 4000) {
    return { ok: false, error: '公告正文不能超过 4000 字' };
  }

  const rawKind = typeof raw.kind === 'string' ? raw.kind.trim() : 'banner';
  if (!VALID_KINDS.has(rawKind)) {
    return { ok: false, error: '展示形式仅支持 banner（顶部横幅）或 modal（重要弹窗）' };
  }
  const kind = rawKind as AnnouncementKind;

  const rawLevel = typeof raw.level === 'string' ? raw.level.trim() : 'info';
  if (!VALID_LEVELS.has(rawLevel)) {
    return { ok: false, error: '重要级别仅支持 info / success / warning / urgent' };
  }
  const level = rawLevel as AnnouncementLevel;

  const rawScope = typeof raw.targetScope === 'string' ? raw.targetScope.trim() : 'all';
  if (rawScope !== 'all' && rawScope !== 'home' && !SUBJECT_SCOPE_RE.test(rawScope)) {
    return { ok: false, error: '投放范围格式无效（仅支持全站、首页或指定科目）' };
  }

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim() : 'published';
  if (!VALID_STATUSES.has(rawStatus)) {
    return { ok: false, error: '状态仅支持 draft / published / archived' };
  }
  const status = rawStatus as AnnouncementStatus;

  const pinned = Boolean(raw.pinned);
  // Modals must always remain closeable so users are never trapped on screen.
  const dismissible = kind === 'modal' ? true : raw.dismissible === undefined ? true : Boolean(raw.dismissible);

  const actionLabelRaw = typeof raw.actionLabel === 'string' ? raw.actionLabel.trim() : '';
  const actionUrlRaw = typeof raw.actionUrl === 'string' ? raw.actionUrl.trim() : '';
  if (actionLabelRaw.length > 32) {
    return { ok: false, error: '行动按钮文案不能超过 32 字' };
  }
  if ((actionLabelRaw && !actionUrlRaw) || (!actionLabelRaw && actionUrlRaw)) {
    return { ok: false, error: '行动按钮文案与跳转链接需同时填写或同时留空' };
  }
  if (actionUrlRaw && !isSafeActionUrl(actionUrlRaw)) {
    return { ok: false, error: '跳转链接仅允许站内相对路径（以 / 开头）或 http(s) 网址' };
  }

  const startsRes = parseOptionalTimestamp(raw.startsAt);
  if (!startsRes.ok) return { ok: false, error: `生效时间无效：${startsRes.error}` };
  const expiresRes = parseOptionalTimestamp(raw.expiresAt);
  if (!expiresRes.ok) return { ok: false, error: `过期时间无效：${expiresRes.error}` };
  if (
    startsRes.value !== null &&
    expiresRes.value !== null &&
    expiresRes.value <= startsRes.value
  ) {
    return { ok: false, error: '过期时间必须晚于生效时间' };
  }

  return {
    ok: true,
    repush: Boolean(raw.repush),
    data: {
      title,
      content,
      kind,
      level,
      targetScope: rawScope,
      status,
      pinned,
      dismissible,
      actionLabel: actionLabelRaw || null,
      actionUrl: actionUrlRaw || null,
      startsAt: startsRes.value,
      expiresAt: expiresRes.value,
    },
  };
}

function mapRow(row: typeof adminAnnouncements.$inferSelect): AnnouncementRecord {
  const kind = VALID_KINDS.has(row.kind) ? (row.kind as AnnouncementKind) : 'banner';
  const level = VALID_LEVELS.has(row.level) ? (row.level as AnnouncementLevel) : 'info';
  const status = VALID_STATUSES.has(row.status) ? (row.status as AnnouncementStatus) : 'published';
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    kind,
    level,
    targetScope: row.targetScope || 'all',
    status,
    pinned: Boolean(row.pinned),
    dismissible: kind === 'modal' ? true : Boolean(row.dismissible),
    actionLabel: row.actionLabel ?? null,
    actionUrl: row.actionUrl ?? null,
    startsAt: row.startsAt ?? null,
    expiresAt: row.expiresAt ?? null,
    version: Number(row.version || 1),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy || 'admin',
  };
}

export function isAnnouncementLiveAt(item: AnnouncementRecord, now: number): boolean {
  if (item.status !== 'published') return false;
  if (item.startsAt !== null && item.startsAt > now) return false;
  if (item.expiresAt !== null && item.expiresAt <= now) return false;
  return true;
}

export async function listAllAdminAnnouncements(env: WorkerBindings): Promise<AnnouncementRecord[]> {
  if (!env.DB) return [];
  try {
    const db = drizzle(env.DB);
    const rows = await db
      .select()
      .from(adminAnnouncements)
      .orderBy(
        desc(adminAnnouncements.pinned),
        desc(adminAnnouncements.updatedAt),
        desc(adminAnnouncements.id)
      )
      .limit(100)
      .all();
    return rows.map(mapRow);
  } catch {
    return [];
  }
}

export async function listActivePublicAnnouncements(
  env: WorkerBindings,
  now = Date.now()
): Promise<AnnouncementRecord[]> {
  if (!env.DB) return [];
  if (
    publicAnnouncementsCache &&
    Date.now() - publicAnnouncementsCache.at < budgetCacheTtlMs(60_000)
  ) {
    return publicAnnouncementsCache.value
      .filter((item) => isAnnouncementLiveAt(item, now))
      .slice(0, 20)
      .map((item) => ({ ...item }));
  }
  try {
    const db = drizzle(env.DB);
    const rows = await db
      .select()
      .from(adminAnnouncements)
      .where(eq(adminAnnouncements.status, 'published'))
      .orderBy(
        desc(adminAnnouncements.pinned),
        desc(adminAnnouncements.updatedAt),
        desc(adminAnnouncements.id)
      )
      .limit(40)
      .all();
    const mapped = rows.map(mapRow);
    publicAnnouncementsCache = { at: Date.now(), value: mapped };
    return mapped
      .filter((item) => isAnnouncementLiveAt(item, now))
      .slice(0, 20)
      .map((item) => ({ ...item }));
  } catch {
    return [];
  }
}

export async function createAnnouncement(
  env: WorkerBindings,
  input: AnnouncementInput,
  createdBy: string
): Promise<AnnouncementRecord> {
  await ensureAnnouncementsTable(env);
  const db = drizzle(env.DB);
  const now = Date.now();
  const inserted = await db
    .insert(adminAnnouncements)
    .values({
      title: input.title,
      content: input.content,
      kind: input.kind,
      level: input.level,
      targetScope: input.targetScope,
      status: input.status,
      pinned: input.pinned ? 1 : 0,
      dismissible: input.dismissible ? 1 : 0,
      actionLabel: input.actionLabel,
      actionUrl: input.actionUrl,
      startsAt: input.startsAt,
      expiresAt: input.expiresAt,
      version: 1,
      createdAt: now,
      updatedAt: now,
      createdBy: createdBy || 'admin',
    })
    .returning()
    .get();
  publicAnnouncementsCache = null;
  return mapRow(inserted);
}

export async function updateAnnouncement(
  env: WorkerBindings,
  id: number,
  input: AnnouncementInput,
  repush = false
): Promise<AnnouncementRecord | null> {
  await ensureAnnouncementsTable(env);
  const db = drizzle(env.DB);
  const existing = await db
    .select()
    .from(adminAnnouncements)
    .where(eq(adminAnnouncements.id, id))
    .get();
  if (!existing) return null;

  const now = Date.now();
  const nextVersion = repush ? Number(existing.version || 1) + 1 : Number(existing.version || 1);
  const updated = await db
    .update(adminAnnouncements)
    .set({
      title: input.title,
      content: input.content,
      kind: input.kind,
      level: input.level,
      targetScope: input.targetScope,
      status: input.status,
      pinned: input.pinned ? 1 : 0,
      dismissible: input.dismissible ? 1 : 0,
      actionLabel: input.actionLabel,
      actionUrl: input.actionUrl,
      startsAt: input.startsAt,
      expiresAt: input.expiresAt,
      version: nextVersion,
      updatedAt: now,
    })
    .where(eq(adminAnnouncements.id, id))
    .returning()
    .get();
  if (updated) publicAnnouncementsCache = null;
  return updated ? mapRow(updated) : null;
}

export async function repushAnnouncement(
  env: WorkerBindings,
  id: number
): Promise<AnnouncementRecord | null> {
  await ensureAnnouncementsTable(env);
  const db = drizzle(env.DB);
  const existing = await db
    .select()
    .from(adminAnnouncements)
    .where(eq(adminAnnouncements.id, id))
    .get();
  if (!existing) return null;

  const updated = await db
    .update(adminAnnouncements)
    .set({
      status: 'published',
      version: Number(existing.version || 1) + 1,
      updatedAt: Date.now(),
    })
    .where(eq(adminAnnouncements.id, id))
    .returning()
    .get();
  if (updated) publicAnnouncementsCache = null;
  return updated ? mapRow(updated) : null;
}

export async function deleteAnnouncement(env: WorkerBindings, id: number): Promise<boolean> {
  await ensureAnnouncementsTable(env);
  const db = drizzle(env.DB);
  const removed = await db
    .delete(adminAnnouncements)
    .where(eq(adminAnnouncements.id, id))
    .returning({ id: adminAnnouncements.id })
    .all();
  if (removed.length > 0) publicAnnouncementsCache = null;
  return removed.length > 0;
}
