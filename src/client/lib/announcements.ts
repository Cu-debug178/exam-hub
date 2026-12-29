import type { AnnouncementLevel, AnnouncementRecord } from '../../shared/types';
import { fetchWithTimeout } from './fetch-timeout';

const SEEN_STORAGE_KEY = 'examhub_seen_announcements_v1';

export const ANNOUNCEMENT_LEVEL_LABELS: Record<AnnouncementLevel, string> = {
  info: '通知',
  success: '更新',
  warning: '提醒',
  urgent: '重要',
};

export type SeenAnnouncementMap = Record<string, number>;

export function readSeenAnnouncements(): SeenAnnouncementMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(SEEN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SeenAnnouncementMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeSeenAnnouncements(seen: SeenAnnouncementMap): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(seen));
  } catch {
    // Ignore private browsing / quota errors.
  }
}

export function isAnnouncementSeen(
  item: Pick<AnnouncementRecord, 'id' | 'version'>,
  seen: SeenAnnouncementMap
): boolean {
  const seenVersion = seen[String(item.id)];
  return typeof seenVersion === 'number' && seenVersion >= item.version;
}

/**
 * 自动弹窗只弹最新一条 modal 公告（updatedAt 最大，id 兜底）；
 * 更早的未读 modal 不再连环弹窗，只留在公告中心以未读状态展示（铃铛红点计数不变）。
 * 最新一条已读时返回 null，即使还有更早的未读 modal。
 */
export function pickAutoModalAnnouncement(
  items: AnnouncementRecord[],
  seen: SeenAnnouncementMap
): AnnouncementRecord | null {
  let latest: AnnouncementRecord | null = null;
  for (const item of items) {
    if (item.kind !== 'modal') continue;
    if (
      !latest ||
      item.updatedAt > latest.updatedAt ||
      (item.updatedAt === latest.updatedAt && item.id > latest.id)
    ) {
      latest = item;
    }
  }
  return latest && !isAnnouncementSeen(latest, seen) ? latest : null;
}

export function matchesAnnouncementScope(
  item: Pick<AnnouncementRecord, 'targetScope'>,
  view: 'home' | 'subject' | 'quiz' | 'pk' | 'pk-lobby' | 'admin',
  activeSubjectId: string | null
): boolean {
  if (view === 'admin') return false;
  const scope = (item.targetScope || 'all').trim();
  if (scope === 'all') return true;
  if (scope === 'home') return view === 'home';
  if (scope.startsWith('subject:')) {
    const targetSubj = scope.slice('subject:'.length);
    return Boolean(activeSubjectId && activeSubjectId === targetSubj);
  }
  return false;
}

/**
 * Strips inline Markdown markers (`**bold**`, `` `code` ``, fenced blocks) so the single-line
 * top announcement banner always shows clean plain text while clicking opens full RichText detail.
 */
export function formatAnnouncementExcerpt(content: string, maxLen = 80): string {
  const plain = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^\n*]+?)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen).trimEnd()}…`;
}

export async function loadActiveAnnouncements(signal?: AbortSignal): Promise<AnnouncementRecord[]> {
  try {
    const res = await fetchWithTimeout('/api/announcements', {
      headers: { Accept: 'application/json' },
      signal,
    }, 10_000);
    if (!res.ok) return [];
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) return [];
    const data = (await res.json()) as { announcements?: unknown };
    return Array.isArray(data.announcements) ? (data.announcements as AnnouncementRecord[]) : [];
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    return [];
  }
}
