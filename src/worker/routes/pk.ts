import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { normalizePkName } from '../../shared/nickname';
import type {
  PkCreateRoomRequest,
  PkCreateRoomResponse,
  PkMode,
  PkQuestionCount,
  PkQuestionType,
  Question,
} from '../../shared/types';
import { resolvePublicBank } from '../lib/bank-store';
import { requireAdminRole, requireAuth } from '../lib/auth';
import { isFeatureEnabled } from '../lib/feature-flags';
import { randomHex } from '../lib/crypto';
import { sha256 } from '../lib/key-store';
import { ipRateLimit } from '../lib/rate-limit';

const MINUTE = 60_000;
function tooMany(c: { json: (body: unknown, status: number, headers?: Record<string, string>) => Response }, retry: number) {
  return c.json({ error: '操作过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
}
import type { PkInitPayload, PkStoredQuestion } from '../pk-room';
import type { WorkerAppEnv } from '../types';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const VALID_COUNTS = new Set<number>([5, 10, 20]);
const VALID_TYPES: readonly PkQuestionType[] = ['single', 'multi', 'judge'];
const VALID_PLAYER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_CODE_ATTEMPTS = 5;

function generateRoomCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return out;
}

function generatePlayerId(): string {
  return `p_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function isObjectiveQuestion(q: Question): q is Question & {
  type: PkQuestionType;
  options: { key: string; text: string }[];
} {
  return (
    (q.type === 'single' || q.type === 'multi' || q.type === 'judge') &&
    Array.isArray(q.options) &&
    q.options.length >= 2
  );
}

/** 缺省 race 保持旧客户端行为；非法值显式报错，避免静默建错模式的房间。 */
function parseMode(raw: unknown): PkMode | 'invalid' {
  if (raw === undefined || raw === null || raw === 'race') return 'race';
  if (raw === 'duel') return 'duel';
  return 'invalid';
}

/** 解析题型白名单：undefined = 全部客观题；返回 'invalid' 表示参数不合法 */
function parseQuestionTypes(raw: unknown): PkQuestionType[] | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0) return 'invalid';
  const picked = new Set(raw);
  if ([...picked].some((item) => !VALID_TYPES.includes(item as PkQuestionType))) {
    return 'invalid';
  }
  // 固定按 single → multi → judge 输出，顺序不受请求影响。
  return VALID_TYPES.filter((type) => picked.has(type));
}

function sampleObjectiveQuestions(
  questions: Question[],
  count: PkQuestionCount,
  types: PkQuestionType[] | null,
): PkStoredQuestion[] {
  // 先用类型守卫收窄，再按题型白名单过滤，避免在回调里丢失窄化。
  const pool = questions.filter(isObjectiveQuestion).filter(
    (q) => types === null || types.includes(q.type),
  );
  if (pool.length < count) {
    const scope = types === null ? '客观题' : '所选题型客观题';
    throw new Error(`该题库${scope}仅 ${pool.length} 题，不足以开启 ${count} 题 PK`);
  }

  // Fisher-Yates shuffle using CSPRNG for fair random draws
  const arr = [...pool];
  const rand = new Uint32Array(arr.length);
  crypto.getRandomValues(rand);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rand[i] % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }

  return arr.slice(0, count).map((q, index) => ({
    index,
    id: q.id,
    type: q.type,
    topic: q.topic ?? '',
    stem: q.stem,
    options: q.options.map((o) => ({ key: o.key, text: o.text })),
    correctAnswer: q.correctAnswer,
    answerFormats: q.answerFormats,
  }));
}

/**
 * Realtime PK battle room routes (guest-friendly, no auth required):
 * - `POST /api/pk/create`: draws objective questions via ASSETS / D1 override and initializes a DO room
 * - `GET /api/pk/:room/meta`: lightweight room existence & metadata probe for join validation
 * - `GET /api/pk/:room/ws`: upgrades to the room's Durable Object WebSocket hibernation handler
 */
export const pkRoutes = new Hono<WorkerAppEnv>()
  // 管理员功能开关总闸：pk_enabled 关闭时创建/加入/连接全部拒绝（不只是藏入口）
  .use('*', async (c, next) => {
    if (!(await isFeatureEnabled(c.env, 'pk_enabled'))) {
      return c.json({ error: 'PK 功能已关闭' }, 403);
    }
    await next();
  })
  // 大厅（二期）：须在 /:room/* 之前注册，否则 lobby 会被当房间码匹配。
  // pk_lobby 开关关时拒绝连接（pk_enabled 总闸已在上方中间件校验）。
  .get('/lobby/ws', async (c) => {
    const url = new URL(c.req.url);
    if (!(await isFeatureEnabled(c.env, 'pk_lobby'))) {
      return c.json({ error: 'PK 大厅已关闭' }, 403);
    }
    const upgradeHeader = c.req.header('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return c.json({ error: 'Expected WebSocket upgrade' }, 426);
    }
    const lobbyRetry = ipRateLimit(c.req.raw, [['pk-lobby', 120, MINUTE]]);
    if (lobbyRetry) return tooMany(c, lobbyRetry);
    const stub = c.env.PK_LOBBY.get(c.env.PK_LOBBY.idFromName('global'));
    return stub.fetch(`http://pk-lobby/ws${url.search}`, {
      method: 'GET',
      headers: c.req.raw.headers,
    });
  })
  .post('/create', bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }), async (c) => {
    let body: Partial<PkCreateRoomRequest>;
    try {
      body = (await c.req.json()) as Partial<PkCreateRoomRequest>;
    } catch {
      return c.json({ error: '请求格式错误' }, 400);
    }

    const bankId = typeof body.bankId === 'string' ? body.bankId.trim() : '';
    const count = Number(body.count) as PkQuestionCount;
    const name = normalizePkName(body.name);
    const rawPlayerId = typeof body.playerId === 'string' ? body.playerId.trim() : '';
    const playerId = VALID_PLAYER_ID_RE.test(rawPlayerId) ? rawPlayerId : generatePlayerId();

    // 建房落 DO 存储+抽题：按 IP+playerId 与 IP 总量双维限流（校园 NAT 靠 playerId 区分）。
    const createRetry = ipRateLimit(c.req.raw, [
      [`pk-create:${playerId}`, 10, MINUTE],
      ['pk-create-ip', 120, MINUTE],
    ]);
    if (createRetry) return tooMany(c, createRetry);
    if (!bankId) {
      return c.json({ error: '请选择题库' }, 400);
    }
    if (!VALID_COUNTS.has(count)) {
      return c.json({ error: '题数仅支持 5 / 10 / 20 题' }, 400);
    }
    const types = parseQuestionTypes(body.types);
    if (types === 'invalid') {
      return c.json({ error: '题型参数无效' }, 400);
    }
    const mode = parseMode(body.mode);
    if (mode === 'invalid') {
      return c.json({ error: '模式参数无效' }, 400);
    }
    // 入口隐藏不算关闭：服务端也拒绝，开关关掉就真的建不了决斗房。
    if (mode === 'duel' && !(await isFeatureEnabled(c.env, 'pk_duel'))) {
      return c.json({ error: '决斗模式未开启' }, 403);
    }

    // 禁止 super_admin 免密钥穿透把隐藏题目抽进游客可加入的 PK 房间。
    const bank = await resolvePublicBank(c.req.raw, c.env, bankId, { ignoreAdminBypass: true });
    if (!bank) {
      return c.json({ error: '题库不存在或已隐藏' }, 404);
    }

    let sampled: PkStoredQuestion[];
    try {
      sampled = sampleObjectiveQuestions(bank.questions, count, types);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : '客观题数量不足' },
        400
      );
    }

    // 房主凭证：明文只回给建房者一次，DO 里只存哈希——拿到房间码 + playerId 也冒充不了重连。
    const sessionToken = randomHex(32);
    const hostTokenHash = await sha256(sessionToken);

    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const roomCode = generateRoomCode();
      const stub = c.env.PK_ROOM.get(c.env.PK_ROOM.idFromName(roomCode));
      const init: PkInitPayload = {
        roomCode,
        bankId: bank.id,
        subjectId: bank.subjectId,
        bankTitle: bank.title,
        hostId: playerId,
        hostName: name,
        questions: sampled,
        mode,
        hostTokenHash,
      };
      const initRes = await stub.fetch('http://pk-room/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(init),
      });

      if (initRes.status === 409) {
        continue;
      }
      if (!initRes.ok) {
        return c.json({ error: '创建房间失败，请稍后重试' }, 500);
      }

      const payload: PkCreateRoomResponse = {
        roomCode,
        bankId: bank.id,
        bankTitle: bank.title,
        questionCount: sampled.length,
        playerId,
        mode,
        sessionToken,
      };
      return c.json(payload, 201);
    }

    return c.json({ error: '房间码生成繁忙，请重试' }, 503);
  })
  // PK 的公开连接仍允许游客。只有单独取答案才查站内登录态，不能用房主身份替代管理员。
  .post('/:room/answer-key', requireAuth, requireAdminRole, bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }), async (c) => {
    const roomCode = c.req.param('room').trim().toUpperCase();
    if (!ROOM_CODE_RE.test(roomCode)) return c.json({ error: '房间码格式错误' }, 400);
    const body = await c.req.json<{ playerId?: unknown; sessionToken?: unknown }>().catch(() => null);
    if (typeof body?.playerId !== 'string' || !VALID_PLAYER_ID_RE.test(body.playerId) ||
        typeof body.sessionToken !== 'string' || !/^[a-f0-9]{64}$/.test(body.sessionToken)) {
      return c.json({ error: '房间凭证无效' }, 403);
    }
    const stub = c.env.PK_ROOM.get(c.env.PK_ROOM.idFromName(roomCode));
    return stub.fetch('http://pk-room/answer-key', {
      method: 'POST',
      body: JSON.stringify({ playerId: body.playerId, tokenHash: await sha256(body.sessionToken) }),
    });
  })
  .get('/:room/meta', async (c) => {
    const roomCode = c.req.param('room').trim().toUpperCase();
    if (!ROOM_CODE_RE.test(roomCode)) {
      return c.json({ error: '房间码格式错误（需 6 位字母或数字）' }, 400);
    }
    const stub = c.env.PK_ROOM.get(c.env.PK_ROOM.idFromName(roomCode));
    // 只把激活头交给本站房间校验。连接前换一张短效、仅当前房间可用的入场票。
    const headers = new Headers();
    const activations = c.req.header('X-Subject-Activations');
    if (activations) headers.set('X-Subject-Activations', activations);
    const connect = c.req.query('connect') === '1';
    // meta 可枚举房间码、connect=1 铸票落盘：分别限流，铸票更严。
    const metaRetry = connect
      ? ipRateLimit(c.req.raw, [
          [`pk-ticket:${roomCode}`, 30, MINUTE],
          ['pk-ticket-ip', 120, MINUTE],
        ])
      : ipRateLimit(c.req.raw, [['pk-meta', 240, MINUTE]]);
    if (metaRetry) return tooMany(c, metaRetry);
    const res = await stub.fetch('http://pk-room/meta' + (connect ? '?connect=1' : ''), { headers });
    const response = new Response(res.body, res);
    const ticket = response.headers.get('X-PK-Ticket');
    response.headers.delete('X-PK-Ticket');
    if (connect && ticket) {
      const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
      response.headers.append('Set-Cookie', 'eh_pk=' + ticket + '; Path=/api/pk/' + roomCode + '/ws; Max-Age=30; HttpOnly; SameSite=Strict' + secure);
    }
    return response;
  })
  .get('/:room/ws', async (c) => {
    const url = new URL(c.req.url);
    const roomCode = c.req.param('room').trim().toUpperCase();
    if (!ROOM_CODE_RE.test(roomCode)) {
      return c.json({ error: '房间码格式错误' }, 400);
    }
    const upgradeHeader = c.req.header('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return c.json({ error: 'Expected WebSocket upgrade' }, 426);
    }

    const stub = c.env.PK_ROOM.get(c.env.PK_ROOM.idFromName(roomCode));
    const forwardUrl = `http://pk-room/ws${url.search}`;
    return stub.fetch(forwardUrl, {
      method: 'GET',
      headers: c.req.raw.headers,
    });
  });
