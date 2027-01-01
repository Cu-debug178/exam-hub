import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { questionContext } from '../lib/ai-context';
import { aiCache } from '../db/schema';
import { requireAuth } from '../lib/auth';
import { resolvePublicBank } from '../lib/bank-store';
import { AiUnavailableError, aiChat, aiChatStream, hasAiProvider, type AiChatMessage } from '../lib/ai-provider';
import { consumeAiQuota, getAiLimits, getAiUsageToday, refundAiQuota } from '../lib/ai-quota';
import { isFeatureEnabled } from '../lib/feature-flags';
import { isSaverOrWorse } from '../lib/d1-budget';
import { consumeGovernanceQuota, refundGovernanceQuota } from '../lib/governance';
import { getSharedBankById, SHARED_BANK_ID_RE, validateSharedQuestion } from '../lib/shared-banks-store';
import { ipRateLimit, rateLimitAll } from '../lib/rate-limit';
import type { WorkerAppEnv } from '../types';
import type { AiGradeResult, AiQuotaInfo, Question } from '../../shared/types';
import { AI_EXPLAIN_PROMPT_VERSION } from '../../shared/ai';

/**
 * AI endpoints: subjective grading, cached question explanations, and
 * streaming Q&A (including ask-about-selected-text). All require login;
 * per-user daily quotas (admin-tunable, see lib/ai-quota.ts) protect the
 * upstream credit balance and the relay server's traffic budget.
 * Upstream keys live in Worker secrets only (see lib/ai-provider.ts).
 *
 * Answers are deliberately concise: every token costs upstream credits and
 * relay traffic, so prompts and max_tokens both enforce brevity.
 */

async function loadQuestion(
  request: Request,
  env: WorkerAppEnv['Bindings'],
  bankId: string,
  questionId: string
): Promise<Question | null> {
  if (SHARED_BANK_ID_RE.test(bankId)) {
    const shared = await getSharedBankById(env, bankId);
    if (!shared || shared.status !== 'published') return null;
    return shared.bank.questions.find((q) => q.id === questionId) ?? null;
  }
  const bank = await resolvePublicBank(request, env, bankId);
  if (!bank) return null;
  return bank.questions.find((q) => q.id === questionId) ?? null;
}

async function sha256Short(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function buildExplainCacheKey(
  bankId: string,
  questionId: string,
  context: string
): Promise<string> {
  const fingerprint = await sha256Short(context);
  return `explain:${AI_EXPLAIN_PROMPT_VERSION}:${bankId}:${questionId}:${fingerprint}`;
}

function parseGradeJson(raw: string, maxScore: number): AiGradeResult | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const scoreRaw = Number(parsed.score);
    if (!Number.isFinite(scoreRaw)) return null;
    const score = Math.min(maxScore, Math.max(0, Math.round(scoreRaw * 2) / 2));
    const deductions = Array.isArray(parsed.deductions)
      ? parsed.deductions
          .filter(
            (d): d is { point: string; reason: string } =>
              typeof d === 'object' &&
              d !== null &&
              typeof (d as { point?: unknown }).point === 'string' &&
              typeof (d as { reason?: unknown }).reason === 'string'
          )
          .slice(0, 10)
      : [];
    const comment = typeof parsed.comment === 'string' ? parsed.comment.slice(0, 300) : '';
    return { score, maxScore, deductions, comment, provider: '' };
  } catch {
    return null;
  }
}

export const aiRoutes = new Hono<WorkerAppEnv>()
  .use('*', requireAuth)
  // ask 上限为 12 条×4000 字历史 + 2000 字选区（中文 UTF-8 约 160KB），
  // 256KB 留足余量；超大 body 在 JSON 解析与配额扣减之前拒绝。
  .use('*', bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: '请求过大' }, 413) }))
  // 缓存命中及无效题目不扣模型配额，也需要限制题库解析与 D1 读放大。
  .use('*', async (c, next) => {
    const retry = rateLimitAll([[`ai-user:${c.get('authUser').id}`, 60, 60_000]]) ||
      ipRateLimit(c.req.raw, [['ai-ip', 600, 60_000]]);
    if (retry) return c.json({ error: 'AI 请求过于频繁，请稍后再试' }, 429, { 'Retry-After': String(retry) });
    await next();
  })
  .post('/grade', async (c) => {
    const user = c.get('authUser');
    const body = (await c.req.json().catch(() => null)) as {
      bankId?: string;
      questionId?: string;
      answer?: string;
      maxScore?: number;
    } | null;
    if (typeof body?.bankId !== 'string' || !body.bankId ||
        typeof body.questionId !== 'string' || !body.questionId || typeof body.answer !== 'string') {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const answer = body.answer.trim();
    if (!answer) return c.json({ error: '答案不能为空' }, 400);
    if (answer.length > 4000) return c.json({ error: '答案过长' }, 400);
    const maxScore =
      typeof body.maxScore === 'number' && body.maxScore > 0 && body.maxScore <= 100
        ? body.maxScore
        : 5;

    const question = await loadQuestion(c.req.raw, c.env, body.bankId, body.questionId);
    if (!question) return c.json({ error: '题目不存在' }, 404);
    if (question.type !== 'short' && question.type !== 'application') {
      return c.json({ error: '该题型不需要 AI 改卷' }, 400);
    }

    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content:
          '你是严格的阅卷老师。根据参考要点给学生答案打分。只输出 JSON，不要输出任何其他文字。' +
          '评分原则：按要点覆盖给分，意思正确即可，不要求措辞与参考答案一致；' +
          '答错、自相矛盾或与题无关的内容扣分；未覆盖的要点不得分。',
      },
      {
        role: 'user',
        content:
          `${questionContext(question)}\n满分：${maxScore}\n学生答案：${answer}\n` +
          '输出格式：{"score": 数字, "deductions": [{"point": "未覆盖的要点或错误", "reason": "扣分原因"}], "comment": "一句话总评"}',
      },
    ];

    if (!hasAiProvider(c.env)) return c.json({ error: 'AI 服务未配置' }, 503);
    if (!(await consumeAiQuota(c.env, user.id, 'grade'))) {
      return c.json({ error: '今日 AI 改卷次数已用完' }, 429);
    }

    try {
      const { text, provider } = await aiChat(c.env, messages, { maxTokens: 500 });
      const grade = parseGradeJson(text, maxScore);
      if (!grade) {
        await refundAiQuota(c.env, user.id, 'grade').catch(() => {});
        return c.json({ error: 'AI 改卷结果解析失败，请重试' }, 502);
      }
      grade.provider = provider;
      return c.json({ grade });
    } catch (err) {
      // 未拿到可用结果不扣次数：上游全挂/超时退回本次配额。
      await refundAiQuota(c.env, user.id, 'grade').catch(() => {});
      if (err instanceof AiUnavailableError) return c.json({ error: err.message }, 503);
      throw err;
    }
  })
  .post('/explain', async (c) => {
    const user = c.get('authUser');
    const body = (await c.req.json().catch(() => null)) as {
      bankId?: string;
      questionId?: string;
      optionOrder?: unknown;
    } | null;
    if (typeof body?.bankId !== 'string' || !body.bankId ||
        typeof body.questionId !== 'string' || !body.questionId) {
      return c.json({ error: '请求格式错误' }, 400);
    }

    const question = await loadQuestion(c.req.raw, c.env, body.bankId, body.questionId);
    if (!question) return c.json({ error: '题目不存在' }, 404);

    const context = questionContext(question, body.optionOrder);
    if (!context) return c.json({ error: '选项顺序已失效，请刷新题目' }, 400);
    const db = drizzle(c.env.DB);
    // 指纹与发给模型的题面共用 context（含展示顺序、标准答案和详细解析）。
    const cacheKey = await buildExplainCacheKey(body.bankId, body.questionId, context);
    const cached = await db
      .select()
      .from(aiCache)
      .where(eq(aiCache.cacheKey, cacheKey))
      .get();
    if (cached) {
      return c.json({ text: cached.responseText, provider: cached.provider, cached: true });
    }

    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content:
          '你是辅导老师，用中文讲解题目。结构固定为三部分，每部分不超过三句话：' +
          '1) 这道题考什么（一句话本质）；2) 逐步推理（拆开关键术语，一步步推到答案）；' +
          '3) 易错点。不要只报答案，要讲清为什么；不扩展无关内容。',
      },
      { role: 'user', content: context },
    ];

    if (!hasAiProvider(c.env)) return c.json({ error: 'AI 服务未配置' }, 503);
    if (!(await consumeAiQuota(c.env, user.id, 'explain'))) {
      return c.json({ error: '今日 AI 讲解次数已用完' }, 429);
    }

    try {
      const { text, provider } = await aiChat(c.env, messages, { maxTokens: 900 });
      // 60% 省流档或 90% 本地保命档跳过非核心 ai_cache 写入。
      if (!isSaverOrWorse()) {
        await db
          .insert(aiCache)
          .values({ cacheKey, responseText: text, provider, createdAt: Date.now() })
          .onConflictDoNothing()
          .catch(() => {});
      }
      return c.json({ text, provider, cached: false });
    } catch (err) {
      await refundAiQuota(c.env, user.id, 'explain').catch(() => {});
      if (err instanceof AiUnavailableError) return c.json({ error: err.message }, 503);
      throw err;
    }
  })
  .post('/ask', async (c) => {
    const user = c.get('authUser');
    const body = (await c.req.json().catch(() => null)) as {
      bankId?: string;
      questionId?: string;
      optionOrder?: unknown;
      /** Text the user selected on the page; the question is about this excerpt. */
      selection?: string;
      messages?: { role?: string; content?: string }[];
    } | null;
    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const history: AiChatMessage[] = [];
    for (const m of body.messages.slice(-12)) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') {
        return c.json({ error: '请求格式错误' }, 400);
      }
      const content = m.content.trim();
      if (!content || content.length > 4000) return c.json({ error: '消息过长或为空' }, 400);
      history.push({ role: m.role, content });
    }
    if (history[history.length - 1]?.role !== 'user') {
      return c.json({ error: '最后一条消息必须是用户提问' }, 400);
    }

    if ((body.selection !== undefined && typeof body.selection !== 'string') ||
        (body.bankId !== undefined && typeof body.bankId !== 'string') ||
        (body.questionId !== undefined && typeof body.questionId !== 'string')) {
      return c.json({ error: '请求格式错误' }, 400);
    }
    const selection = body.selection?.trim() ?? '';
    if (selection.length > 2000) return c.json({ error: '选中文本过长' }, 400);

    let system =
      '你是学习辅导助手，围绕当前题目答疑。回答必须简短直接：先给一句话本质，再用最少的话说清关键点；' +
      '不扩展无关内容，不重复题目，不确定就明确说不确定，不要编造。';
    if (selection) {
      system += `\n\n用户选中了页面上的这段文字，提问是针对它的：\n「${selection}」\n只围绕这段文字回答，不要复述全文。`;
    }
    if (body.bankId && body.questionId) {
      const question = await loadQuestion(c.req.raw, c.env, body.bankId, body.questionId);
      if (question) {
        const context = questionContext(question, body.optionOrder);
        if (!context) return c.json({ error: '选项顺序已失效，请刷新题目' }, 400);
        system += `\n\n当前题目上下文：\n${context}`;
      }
    }

    if (!hasAiProvider(c.env)) return c.json({ error: 'AI 服务未配置' }, 503);
    if (!(await consumeAiQuota(c.env, user.id, 'ask'))) {
      return c.json({ error: '今日 AI 提问次数已用完' }, 429);
    }

    try {
      const { body: stream, provider } = await aiChatStream(
        c.env,
        [{ role: 'system', content: system }, ...history],
        { maxTokens: 800 }
      );
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Ai-Provider': provider,
        },
      });
    } catch (err) {
      // 流尚未开始就失败：退回本次配额；已开始输出的中途断流无法在此退。
      await refundAiQuota(c.env, user.id, 'ask').catch(() => {});
      if (err instanceof AiUnavailableError) return c.json({ error: err.message }, 503);
      throw err;
    }
  })
  .post('/convert-bank-chunk', async (c) => {
    const user = c.get('authUser');
    const isSuper = user.role === 'super_admin';
    if (!isSuper && !(await isFeatureEnabled(c.env, 'ai_bank_convert_enabled').catch(() => true))) {
      return c.json({ error: '站内 AI 整理题库功能暂未开启' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as {
      text?: unknown;
      chunkIndex?: unknown;
      subjectHint?: unknown;
    } | null;
    if (typeof body?.text !== 'string' || !body.text.trim()) {
      return c.json({ error: '请提供待整理的题目文本' }, 400);
    }
    const chunkText = body.text.trim();
    if (chunkText.length > 12_000) {
      return c.json({ error: '单块文本不超过 12000 字，请拆分后再转' }, 400);
    }
    if (!hasAiProvider(c.env)) return c.json({ error: 'AI 服务未配置' }, 503);
    const quota = await consumeGovernanceQuota(c.env, user.id, 'ai_convert', isSuper);
    if (!quota.ok) {
      return c.json({ error: `今日 AI 整理题库次数已用完（上限 ${quota.limit} 次）` }, 429);
    }
    const subjectHint = typeof body.subjectHint === 'string' ? body.subjectHint.trim().slice(0, 60) : '';
    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content:
          '你是专业题库结构化清洗助手。把用户给出的原始题目文本整理成严格 JSON 数组，不要输出任何 markdown 代码围栏或多余说明。' +
          '每题结构：{"type":"single|multi|judge|blank|fenlu|short|application","topic":"章节(可选)","stem":"题干","options":[{"key":"A","text":"选项"}],"correctAnswer":"单选A/多选[\\"A\\",\\"B\\"]/判断T或F/填空数组或字符串/分录数组","answerFormats":{"points":["分点要点"],"brief":"一句话速记","detail":"完整解析"}}。' +
          '规则：1) 保留题干代码为 ```lang\\n...\\n```；2) 分录代码挖空用 ______1______ 连续编号且 correctAnswer 为同长单行字符串数组；3) 缺少答案时从文本尽力推断并放进 answerFormats.detail 标注；4) 无法辨认的碎片忽略。',
      },
      {
        role: 'user',
        content: `${subjectHint ? `科目提示：${subjectHint}\n` : ''}待整理文本：\n${chunkText}`,
      },
    ];
    try {
      const { text, provider } = await aiChat(c.env, messages, { maxTokens: 2800 });
      const start = text.indexOf('[');
      const end = text.lastIndexOf(']');
      if (start === -1 || end <= start) {
        await refundGovernanceQuota(c.env, user.id, 'ai_convert').catch(() => {});
        return c.json({ error: 'AI 输出不是有效的题目 JSON 数组，请缩小分块后重试' }, 502);
      }
      const rawArr = JSON.parse(text.slice(start, end + 1)) as unknown[];
      if (!Array.isArray(rawArr)) {
        await refundGovernanceQuota(c.env, user.id, 'ai_convert').catch(() => {});
        return c.json({ error: 'AI 输出解析失败' }, 502);
      }
      const questions: Question[] = [];
      const warnings: string[] = [];
      const offset = typeof body.chunkIndex === 'number' && Number.isFinite(body.chunkIndex) ? Math.floor(body.chunkIndex) : 0;
      for (let i = 0; i < rawArr.length; i++) {
        const res = validateSharedQuestion(rawArr[i], i);
        if (res.ok) {
          res.q.id = `ai-${offset + 1}-${i + 1}`;
          questions.push(res.q);
        } else {
          warnings.push(res.error);
        }
      }
      return c.json({ questions, warnings, provider, remaining: Math.max(0, quota.limit - quota.used) }, 200);
    } catch (err) {
      await refundGovernanceQuota(c.env, user.id, 'ai_convert').catch(() => {});
      if (err instanceof AiUnavailableError) return c.json({ error: err.message }, 503);
      throw err;
    }
  })
  .get('/quota', async (c) => {
    const user = c.get('authUser');
    const [limits, used] = await Promise.all([
      getAiLimits(c.env, user.id),
      getAiUsageToday(c.env, user.id),
    ]);
    const info: AiQuotaInfo = {
      ask: { used: used.ask, limit: limits.ask },
      grade: { used: used.grade, limit: limits.grade },
      explain: { used: used.explain, limit: limits.explain },
    };
    return c.json(info);
  });
