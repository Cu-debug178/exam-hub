import type { AdminPermission, UserEditCapabilities, UserRole } from '../shared/types';

export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  permissions?: AdminPermission[];
  fallbackEnabled?: boolean;
  editCapabilities?: UserEditCapabilities;
}

// 设备令牌不能用作 sessions.token，退出时只允许按所属设备 ID 吊销。
export type AuthUser = PublicUser & (
  | { authMethod: 'cookie'; token: string; deviceTokenId?: never }
  | { authMethod: 'bearer'; token: ''; deviceTokenId: number }
);

export interface AdminPrincipal {
  mode: 'secret' | 'user';
  role: 'super_admin' | 'admin';
  permissions: AdminPermission[];
  label: string;
  user: PublicUser | null;
}

export interface WorkerBindings extends Pick<Env, 'DB' | 'ASSETS'> {
  /** Durable Object namespace for realtime PK battle rooms (`PkRoom`). */
  PK_ROOM: DurableObjectNamespace;
  /** Durable Object namespace for the global PK lobby (`PkLobby`, singleton). */
  PK_LOBBY: DurableObjectNamespace;
  /** Cloudflare KV namespace (`exam-hub-ops`) for ops switches such as `d1_budget_level` (D1 daily read budget tiering). */
  OPS_KV?: KVNamespace;
  BACKUP_COORDINATOR?: DurableObjectNamespace;
  /** Workers Analytics Engine dataset for zero-D1-write telemetry & API monitoring. */
  TELEMETRY_AE?: AnalyticsEngineDataset;
  /** Non-secret Cloudflare account / D1 database identifiers for live GraphQL usage queries. */
  CF_ACCOUNT_ID?: string;
  CF_D1_DATABASE_ID?: string;
  /** Optional Worker secret (`Account Analytics: Read` token) for live D1 GraphQL & AE SQL queries. */
  CF_ANALYTICS_TOKEN?: string;
  /** Optional Worker secret dedicated to HMAC-SHA256 stateless Web/device session signing. Falls back to ADMIN_SECRET. */
  SESSION_SECRET?: string;
  /** Cloudflare send_email binding: new-feedback instant notification to Ache's Muse Mail. */
  FEEDBACK_MAIL?: {
    send(message: { from: string; to: string; subject: string; text: string }): Promise<{ messageId?: string }>;
  };
  /** Cloudflare Workers secret: bearer token for the feedback-notify state poll endpoint. Never commit the value. */
  FEEDBACK_NOTIFY_TOKEN?: string;
  /** Cloudflare Workers secret for `/admin` portal authentication (`wrangler secret put ADMIN_SECRET`). */
  ADMIN_SECRET?: string;
  /**
   * 管理员 users.id（wrangler vars）。D1 读额度用完时验不了管理员密码，
   * 应急登录（用户名 + ADMIN_SECRET 作密码）靠它合成管理员身份，
   * 备用同步仍按真实 id 归并、额度恢复后能搬回 D1。
   */
  ADMIN_USER_ID?: string;
  /** Workers secret，值为 base64url 编码的 PKCS8 DER Ed25519 私钥，永不入库。 */
  MANIFEST_SIGNING_KEY?: string;
  /** Cloudflare Workers secret: bearer key for Xingchi. Never commit the value. */
  XINGCHI_API_KEY?: string;
  /** Xingchi Responses API base URL (default: https://api.xingchiapi.com/v1). */
  XINGCHI_BASE_URL?: string;
  /** Xingchi model name (default: gpt-6.1-sol). */
  XINGCHI_MODEL?: string;
  /** WorkBuddy gateway base URL (OpenAI-compatible), e.g. https://ai.zhoushoutong.us.ci/wb/v1 */
  WORKBUDDY_URL?: string;
  /** WorkBuddy model name, as listed by the gateway's /v1/models (default: deepseek-v4-flash). */
  WORKBUDDY_MODEL?: string;
  /** Cloudflare Workers secret: bearer key for the WorkBuddy gateway. Never commit the value. */
  WORKBUDDY_KEY?: string;
  /** Doubao reverse-proxy base URL (OpenAI-compatible), e.g. https://ai.zhoushoutong.us.ci/v1 */
  AI_PROXY_URL?: string;
  /** Doubao reverse-proxy model name (default: doubao-pro-chat). */
  AI_PROXY_MODEL?: string;
  /** Cloudflare Workers secret: bearer key for the Doubao reverse proxy. Never commit the value. */
  AI_PROXY_KEY?: string;
  /** DeepSeek official model name for fallback (default: deepseek-chat). */
  DEEPSEEK_MODEL?: string;
  /** DeepSeek-compatible base URL override (default: https://api.deepseek.com). */
  DEEPSEEK_BASE_URL?: string;
  /** Cloudflare Workers secret: DeepSeek official API key (fallback provider). Never commit the value. */
  DEEPSEEK_API_KEY?: string;
}

export interface WorkerAppEnv {
  Bindings: WorkerBindings;
  Variables: {
    authUser: AuthUser;
    adminPrincipal: AdminPrincipal;
  };
}
