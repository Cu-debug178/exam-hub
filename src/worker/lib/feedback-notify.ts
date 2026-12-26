import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { WorkerBindings } from '../types';

/**
 * 新反馈即时通知阿澈（2026-12-26 Cu 选定方案，替代最长等 6 小时巡检）。
 *
 * 双通道：
 * 1. 邮件：Workers send_email 绑定发到阿澈的 Muse Mail，邮件到达触发阿澈处理。
 *    前提：收件地址须在 Cloudflare Email Routing 的已验证目标地址列表里，
 *    未验证时 send() 抛错，只记日志、不影响反馈提交。
 * 2. 本地轮询唤醒：阿澈侧 hook 每分钟查 /api/feedback-notify/state，
 *    latestId 变大且未熔断时唤醒阿澈立即处理（不依赖邮件验证）。
 *
 * 自动熔断（Cu 补充规则）：反馈请求多了就停即时通知，改数小时巡检批量处理。
 * - 触发：最近 1 小时新反馈超过 FEEDBACK_NOTIFY_HOURLY_LIMIT 条；
 * - 暂停：即时通知（邮件 + 唤醒）停 FEEDBACK_NOTIFY_MUTE_MS，期间只靠 6 小时巡检；
 * - 恢复：暂停到期后若最近 1 小时已回落到阈值内，自动恢复；仍超阈值则再延一轮。
 * 熔断状态存 OPS_KV 的 feedback_notify_state，可经状态接口查询；触发/恢复都写日志，
 * 触发时额外发一封熔断说明邮件（该封不受熔断限制，只发一次）。
 */

/** 1 小时内新反馈超过此数触发熔断（可调）。 */
export const FEEDBACK_NOTIFY_HOURLY_LIMIT = 10;
/** 熔断暂停时长：6 小时（可调）。 */
export const FEEDBACK_NOTIFY_MUTE_MS = 6 * 60 * 60 * 1000;
/** 同一用户两次即时通知的最小间隔，间隔内的新反馈合并、不重复发邮件（可调）。 */
export const FEEDBACK_NOTIFY_USER_MERGE_MS = 10 * 60 * 1000;

const STATE_KV_KEY = 'feedback_notify_state';
const NOTIFY_FROM = 'feedback@zhoushoutong.us.ci';
const NOTIFY_TO = 'ache-cu@muse.ai';

export interface FeedbackNotifyState {
  /** 熔断暂停截止时间戳；0 表示未熔断。 */
  mutedUntil: number;
  /** 最近一次触发熔断的时间戳；0 表示从未触发。 */
  lastMutedAt: number;
  /** 每位用户最近一次即时通知时间，用于合并限频。 */
  lastNotifyByUser: Record<string, number>;
}

const emptyState = (): FeedbackNotifyState => ({ mutedUntil: 0, lastMutedAt: 0, lastNotifyByUser: {} });

export async function readNotifyState(env: WorkerBindings): Promise<FeedbackNotifyState> {
  try {
    const raw = await env.OPS_KV?.get(STATE_KV_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<FeedbackNotifyState>;
    return {
      mutedUntil: Number(parsed.mutedUntil) || 0,
      lastMutedAt: Number(parsed.lastMutedAt) || 0,
      lastNotifyByUser: parsed.lastNotifyByUser ?? {},
    };
  } catch (err) {
    console.error('[feedback-notify] read state failed', err);
    return emptyState();
  }
}

async function writeNotifyState(env: WorkerBindings, state: FeedbackNotifyState): Promise<void> {
  try {
    await env.OPS_KV?.put(STATE_KV_KEY, JSON.stringify(state));
  } catch (err) {
    console.error('[feedback-notify] write state failed', err);
  }
}

export async function countFeedbackLastHour(env: WorkerBindings, now = Date.now()): Promise<number> {
  const row = await drizzle(env.DB)
    .get<{ count: number }>(sql`SELECT count(*) AS count FROM feedback WHERE created_at >= ${now - 60 * 60 * 1000}`);
  return row?.count ?? 0;
}

/**
 * 当前是否处于熔断暂停。到期时顺带判定恢复/续熔断并落盘，
 * 这样状态接口和提交通知共用同一口径。
 */
export async function isNotifyMuted(env: WorkerBindings, now = Date.now()): Promise<boolean> {
  const state = await readNotifyState(env);
  if (!state.mutedUntil) return false;
  if (now < state.mutedUntil) return true;
  const lastHour = await countFeedbackLastHour(env, now).catch(() => 0);
  if (lastHour > FEEDBACK_NOTIFY_HOURLY_LIMIT) {
    state.mutedUntil = now + FEEDBACK_NOTIFY_MUTE_MS;
    state.lastMutedAt = now;
    await writeNotifyState(env, state);
    console.log(JSON.stringify({ event: 'feedback-notify-mute-extended', lastHour, mutedUntil: state.mutedUntil }));
    return true;
  }
  state.mutedUntil = 0;
  await writeNotifyState(env, state);
  console.log(JSON.stringify({ event: 'feedback-notify-resumed', lastHour }));
  return false;
}

async function sendMail(env: WorkerBindings, subject: string, text: string): Promise<boolean> {
  if (!env.FEEDBACK_MAIL) {
    console.error('[feedback-notify] FEEDBACK_MAIL binding missing, mail skipped');
    return false;
  }
  try {
    const result = await env.FEEDBACK_MAIL.send({ from: NOTIFY_FROM, to: NOTIFY_TO, subject, text });
    console.log(JSON.stringify({ event: 'feedback-notify-mail-sent', messageId: result?.messageId ?? null }));
    return true;
  } catch (err) {
    // 常见原因：收件地址未在 Email Routing 已验证目标列表。只记日志，不影响提交。
    console.error('[feedback-notify] mail send failed', err);
    return false;
  }
}

export interface NewFeedbackNotice {
  id: number;
  userId: number;
  nickname: string;
  type: string;
  aiType: string | null;
  title: string;
  content: string;
}

/**
 * 反馈入库后调用（waitUntil 异步执行）。任何失败只记日志，绝不抛回提交请求。
 */
export async function notifyNewFeedback(env: WorkerBindings, notice: NewFeedbackNotice): Promise<void> {
  try {
    const now = Date.now();
    const lastHour = await countFeedbackLastHour(env, now);
    const state = await readNotifyState(env);

    if (state.mutedUntil && now < state.mutedUntil) {
      console.log(JSON.stringify({ event: 'feedback-notify-muted-skip', id: notice.id, lastHour, mutedUntil: state.mutedUntil }));
      return;
    }
    if (lastHour > FEEDBACK_NOTIFY_HOURLY_LIMIT) {
      state.mutedUntil = now + FEEDBACK_NOTIFY_MUTE_MS;
      state.lastMutedAt = now;
      await writeNotifyState(env, state);
      console.log(JSON.stringify({ event: 'feedback-notify-muted', id: notice.id, lastHour, mutedUntil: state.mutedUntil }));
      await sendMail(
        env,
        `【exam-hub】反馈量激增，已暂停即时通知（近1小时${lastHour}条）`,
        [
          '请阿澈注意：exam-hub 新反馈量超过即时通知阈值，已自动熔断。',
          `近 1 小时新反馈 ${lastHour} 条（阈值 ${FEEDBACK_NOTIFY_HOURLY_LIMIT} 条）。`,
          `即时通知暂停至 ${new Date(state.mutedUntil).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}，期间靠数小时一次的巡检批量处理；流量回落后自动恢复。`,
          '后台：https://exam.zhoushoutong.us.ci/admin?tab=feedback',
        ].join('\n'),
      );
      return;
    }
    if (state.mutedUntil) {
      // 熔断已到期且流量回落：恢复即时通知。
      state.mutedUntil = 0;
      console.log(JSON.stringify({ event: 'feedback-notify-resumed', lastHour }));
    }

    const lastForUser = state.lastNotifyByUser[String(notice.userId)] ?? 0;
    if (now - lastForUser < FEEDBACK_NOTIFY_USER_MERGE_MS) {
      await writeNotifyState(env, state);
      console.log(JSON.stringify({ event: 'feedback-notify-merged-skip', id: notice.id, userId: notice.userId }));
      return;
    }
    state.lastNotifyByUser[String(notice.userId)] = now;
    // 清掉过期的限频记录，避免 KV 状态无限膨胀。
    for (const [uid, at] of Object.entries(state.lastNotifyByUser)) {
      if (now - at > FEEDBACK_NOTIFY_MUTE_MS) delete state.lastNotifyByUser[uid];
    }
    await writeNotifyState(env, state);

    const summary = notice.content.length > 500 ? notice.content.slice(0, 500) + '…' : notice.content;
    await sendMail(
      env,
      `【exam-hub 新反馈 #${notice.id}】${notice.title}`,
      [
        '请阿澈立即处理这条反馈（Cu 已授权全权处理，Bug 修好验证后直接上线）。',
        '',
        `反馈 id：${notice.id}`,
        `分类：${notice.type}${notice.aiType && notice.aiType !== notice.type ? `（AI 归类：${notice.aiType}）` : ''}`,
        `提交者：${notice.nickname}（userId ${notice.userId}）`,
        `标题：${notice.title}`,
        `正文：${summary}`,
        '',
        '后台：https://exam.zhoushoutong.us.ci/admin?tab=feedback',
        `近 1 小时新反馈共 ${lastHour} 条（超过 ${FEEDBACK_NOTIFY_HOURLY_LIMIT} 条将自动暂停即时通知、改巡检批量处理）。`,
      ].join('\n'),
    );
  } catch (err) {
    console.error('[feedback-notify] notify failed', err);
  }
}
