import type {
  ExamBank,
  PresetPaper,
  Question,
  QuestionStateRecord,
  QuestionType,
} from '../../../shared/types';
import { questionFilterTags } from '../../../shared/types';
import {
  formatCorrectAnswerText,
  QUESTION_TYPE_BOOK_ORDER,
  QUESTION_TYPE_FULL_LABELS,
  resolveDisplayedCorrectAnswer,
} from '../banks';
import { stripWidgetBlocks } from '../widgets';
import type { SavedMockPaper } from '../../stores/mock-papers.svelte';
import {
  getExpectedBlanks,
  isSubjectiveType,
  normalizeQuestionType,
} from '../../stores/quiz.svelte';
import { formatDateStamp, sanitizeFilePart } from './text-utils';
import type {
  ExportContext,
  ExportIR,
  ExportOptionItem,
  ExportPaperOptions,
  ExportPreset,
  ExportQuestionItem,
  ExportScope,
  ExportSection,
  ExportUserRecord,
  ExportUserScoreSummary,
} from './types';

export const PRESET_LABELS: Record<ExportPreset, string> = {
  'blank-exam': '空白作答卷',
  'answers-end': '答案后置卷',
  'inline-study': '逐题背诵版',
  'mock-review': '模考复盘版',
};

export const PRESET_DESCRIPTIONS: Record<ExportPreset, string> = {
  'blank-exam': '仅含题干、选项与作答留白，适合打印刷题与模拟自测',
  'answers-end': '前半卷整洁试题，卷尾集中附标准答案与解析',
  'inline-study': '每题下方直出答案、解析与考点标签，适合背诵冲刺',
  'mock-review': '含你的作答记录、正误标示与得分复盘，查漏补缺',
};

export const SCOPE_LABELS: Record<ExportScope, string> = {
  bank: '整库',
  'current-set': '当前本组',
  topic: '按章节',
  'exam-tag': '按考点',
  mistakes: '错题本',
  unmastered: '未掌握',
  mastered: '已掌握',
  'mock-paper': '模拟卷',
};

/** 生成 6 位易读随机种子（剔除易混淆字符 0/O/1/I） */
export function generateRandomSeed(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

/** FNV-1a 32-bit 哈希 + Mulberry32 确定性伪随机数生成器，保证同一种子成对导出题序与选项完全一致 */
export function createSeededRng(seedStr: string): () => number {
  let state = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    state ^= seedStr.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * 判断该题选项是否适合打乱：
 * 仅单选/多选且至少 2 个选项，且排除「以上都对 / 以上皆非 / A和B」等位置依赖选项。
 */
function canShuffleOptionsForExport(q: Question): boolean {
  if (!q.options || q.options.length < 2) return false;
  const qType = normalizeQuestionType(q.type);
  if (qType !== 'single' && qType !== 'multi') return false;
  const POSITION_DEP_RE = /(以上[均都全皆]|上述[均都全皆]|前[两三]项|^[A-F]\s*[和与及、]\s*[A-F])/i;
  return !q.options.some((opt) => POSITION_DEP_RE.test(opt.text.trim()));
}

/** 按确定性种子打乱单题选项，并返回展示顺序与原始键映射 */
function buildDisplayOptions(
  q: Question,
  shuffleOptions: boolean,
  seed: string,
  presetOptionOrder?: readonly string[]
): ExportOptionItem[] {
  if (!q.options || q.options.length === 0) return [];

  // 若模拟卷已有本地记录的选项打乱顺序且当前未额外指定新种子打乱，优先忠实还原当时卷面
  if (presetOptionOrder && presetOptionOrder.length === q.options.length && !shuffleOptions) {
    const byKey = new Map<string, { key: string; text: string }>();
    for (const o of q.options) byKey.set(o.key.trim().toUpperCase(), o);
    const valid = presetOptionOrder.every((k) => byKey.has(k.trim().toUpperCase()));
    if (valid) {
      return presetOptionOrder.map((originKey, idx) => {
        const orig = byKey.get(originKey.trim().toUpperCase()) ?? q.options![idx];
        return {
          displayKey: q.options![idx].key,
          originKey: orig.key,
          text: orig.text,
        };
      });
    }
  }

  if (!shuffleOptions || !canShuffleOptionsForExport(q)) {
    return q.options.map((opt) => ({
      displayKey: opt.key,
      originKey: opt.key,
      text: opt.text,
    }));
  }

  const rng = createSeededRng(`${seed}:opt:${q.id}`);
  const perm = seededShuffle(q.options, rng);
  // 避免 2+ 选项打乱结果恰好与原序完全重合
  if (perm.length >= 2 && perm.every((o, i) => o.key === q.options![i].key)) {
    const swapIdx = 1 + Math.floor(rng() * (perm.length - 1));
    const tmp = perm[0];
    perm[0] = perm[swapIdx];
    perm[swapIdx] = tmp;
  }

  return perm.map((orig, idx) => ({
    displayKey: q.options![idx].key,
    originKey: orig.key,
    text: orig.text,
  }));
}

/** 复用 AnswerBox 的文本去重逻辑，避免解析区重复打印标准答案 */
function stripLeadingAnswer(detail: string, answerText: string): string {
  const cleanDetail = detail.trim();
  const cleanAns = answerText.trim();
  if (!cleanDetail) return '';
  if (!cleanAns) return cleanDetail;
  if (cleanDetail === cleanAns) return '';
  if (cleanDetail.startsWith(cleanAns)) {
    return cleanDetail.slice(cleanAns.length).replace(/^[\s:：。；;—–-]+/, '').trim();
  }
  return cleanDetail;
}

function normalizeForOverlap(text: string): string {
  return text
    .replace(/\*\*/g, '')
    .replace(/[一二三四五六七八九十]+[、.．]/g, '')
    .replace(/[\s，。、：:；;（）()「」""''\-—–·\d.]+/g, '')
    .toLowerCase();
}

function isSubstantiallyDuplicated(refText: string, detailText: string): boolean {
  const a = normalizeForOverlap(stripWidgetBlocks(refText));
  const b = normalizeForOverlap(stripWidgetBlocks(detailText));
  if (!a || !b) return false;
  if (a === b || b.includes(a) || a.includes(b)) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length < 16) return false;
  let hits = 0;
  let total = 0;
  const step = Math.max(4, Math.floor(shorter.length / 10));
  for (let i = 0; i + 6 <= shorter.length; i += step) {
    total += 1;
    if (longer.includes(shorter.slice(i, i + 6))) hits += 1;
  }
  return total > 0 && hits / total >= 0.65;
}

function extractCleanAnalysis(q: Question, originalRefKey: string): string {
  const qType = normalizeQuestionType(q.type);
  const rawDetail = q.answerFormats?.detail?.trim() ?? '';
  const pointsList = (q.answerFormats?.points ?? []).map((p) => p.trim()).filter(Boolean);
  const brief = q.answerFormats?.brief?.trim() ?? '';

  if (!isSubjectiveType(qType)) {
    const fromDetail = stripLeadingAnswer(rawDetail, originalRefKey);
    if (fromDetail) return fromDetail;
    if (pointsList.length > 0) {
      const stripped = stripLeadingAnswer(pointsList.join('\n'), originalRefKey);
      if (stripped) return stripped;
    }
    return stripLeadingAnswer(brief, originalRefKey);
  }

  if (rawDetail && (!originalRefKey || isSubstantiallyDuplicated(originalRefKey, rawDetail))) {
    return rawDetail;
  }
  return stripLeadingAnswer(rawDetail, originalRefKey) || rawDetail || pointsList.join('\n') || brief;
}

function detectLetterBlank(q: Question, blanks: string[]): boolean {
  if (normalizeQuestionType(q.type) !== 'blank' || blanks.length === 0) return false;
  return blanks.every((b) => /^[A-D]$/i.test(b.trim()));
}

/** 应用预设到导出配置（切换预设时自动联动答案位置、解析与复盘开关） */
export function applyPresetToOptions(
  current: ExportPaperOptions,
  preset: ExportPreset
): ExportPaperOptions {
  switch (preset) {
    case 'blank-exam':
      return {
        ...current,
        preset,
        answerPlacement: 'none',
        includeAnalysis: false,
        includeUserRecord: false,
        showHeaderInfoLine: true,
      };
    case 'answers-end':
      return {
        ...current,
        preset,
        answerPlacement: 'end',
        includeAnalysis: true,
        includeUserRecord: false,
        showHeaderInfoLine: true,
      };
    case 'inline-study':
      return {
        ...current,
        preset,
        answerPlacement: 'inline',
        includeAnalysis: true,
        includeMeta: true,
        includeUserRecord: false,
        showHeaderInfoLine: false,
      };
    case 'mock-review':
      return {
        ...current,
        preset,
        answerPlacement: 'inline',
        includeAnalysis: true,
        includeMeta: true,
        includeUserRecord: true,
        showHeaderInfoLine: false,
      };
  }
}

/**
 * 上下文感知的智能默认配置：
 * - 在模拟卷模式打开：默认选中当前模拟卷（已交卷选「模考复盘版」，未交卷选「空白作答卷」）
 * - 在错题模式打开：默认「错题本」+「逐题背诵版」
 * - 在背题模式打开：默认「当前筛选/整库」+「逐题背诵版」
 * - 在刷题模式且有筛选条件：自动感知当前章节/考点/本组
 * - 在科目页或首页：默认整库 +「答案后置卷」
 */
export function resolveDefaultExportOptions(
  ctx: ExportContext,
  userAnswerFormat: 'points' | 'brief' | 'detail' = 'points'
): ExportPaperOptions {
  const seed = generateRandomSeed();
  let scope: ExportScope = 'bank';
  let preset: ExportPreset = 'answers-end';
  let mockPaperId: string | null = null;
  let selectedTopics: string[] = [];
  let selectedExamTags: string[] = [];
  let selectedTypes: QuestionType[] = [];
  let groupBy: ExportPaperOptions['groupBy'] = 'type';

  if (ctx.initialScope) {
    scope = ctx.initialScope;
    if (ctx.initialTypes?.length) selectedTypes = [...ctx.initialTypes];
    if (ctx.initialMockPaperId) {
      mockPaperId = ctx.initialMockPaperId;
      const targetPaper = ctx.savedMockPapers.find((p) => p.id === ctx.initialMockPaperId);
      preset = targetPaper?.submitted ? 'mock-review' : 'blank-exam';
      groupBy = 'mock-section';
    }
  } else if (ctx.view === 'quiz' && ctx.studyMode === 'mock') {
    scope = 'mock-paper';
    mockPaperId = ctx.activeMockPaper?.id ?? ctx.savedMockPapers[0]?.id ?? null;
    preset = ctx.activeMockPaper?.submitted ? 'mock-review' : 'blank-exam';
    groupBy = 'mock-section';
  } else if (ctx.view === 'quiz' && ctx.studyMode === 'wrong') {
    scope = 'mistakes';
    preset = 'inline-study';
  } else if (ctx.view === 'quiz' && ctx.studyMode === 'recite') {
    if (ctx.activeFilterTopics.length > 0) {
      scope = 'topic';
      selectedTopics = [...ctx.activeFilterTopics];
    } else if (ctx.activeFilterExamTags.length > 0) {
      scope = 'exam-tag';
      selectedExamTags = [...ctx.activeFilterExamTags];
    } else if (ctx.currentSetIds.length > 0 && ctx.bank && ctx.currentSetIds.length < ctx.bank.questions.length) {
      scope = 'current-set';
    } else {
      scope = 'bank';
    }
    preset = 'inline-study';
  } else if (ctx.view === 'quiz' && ctx.studyMode === 'practice') {
    if (ctx.activeFilterTopics.length > 0) {
      scope = 'topic';
      selectedTopics = [...ctx.activeFilterTopics];
    } else if (ctx.activeFilterExamTags.length > 0) {
      scope = 'exam-tag';
      selectedExamTags = [...ctx.activeFilterExamTags];
    } else if (ctx.currentSetIds.length > 0 && ctx.bank && ctx.currentSetIds.length < ctx.bank.questions.length) {
      scope = 'current-set';
    }
    preset = 'answers-end';
  }

  const base: ExportPaperOptions = {
    format: ctx.initialFormat ?? 'print-pdf',
    scope,
    selectedTopics,
    selectedExamTags,
    selectedTypes,
    mockPaperId,
    preset,
    answerPlacement: 'end',
    includeAnalysis: true,
    includeMeta: true,
    includeUserRecord: false,
    answerFormat: userAnswerFormat,
    groupBy,
    shuffleQuestions: false,
    shuffleOptions: false,
    seed,
    pairExport: false,
    fontSize: 'standard',
    showHeaderInfoLine: true,
    ankiClozeForBlank: true,
    ankiIncludeAnalysis: true,
  };

  return applyPresetToOptions(base, preset);
}

/** 构造模拟卷候选项（包含已保存的随机模拟卷与题库内预置老师原卷） */
export interface ExportMockCandidate {
  id: string;
  kind: 'saved' | 'preset';
  title: string;
  subtitle: string;
  questionCount: number;
  submitted: boolean;
  savedPaper?: SavedMockPaper;
  presetPaper?: PresetPaper;
}

export function listMockCandidates(
  bank: ExamBank | null,
  savedPapers: readonly SavedMockPaper[]
): ExportMockCandidate[] {
  const out: ExportMockCandidate[] = [];
  for (const p of savedPapers) {
    if (bank && p.bankId !== bank.id && p.subjectId !== bank.subjectId) continue;
    out.push({
      id: p.id,
      kind: 'saved',
      title: p.title,
      subtitle: p.submitted
        ? `已交卷 · ${p.totalScore}/${p.totalMax} 分`
        : `${p.items.length} 题 · 满分 ${p.totalMax} 分`,
      questionCount: p.items.length,
      submitted: p.submitted,
      savedPaper: p,
    });
  }
  if (bank?.presetPapers) {
    for (const preset of bank.presetPapers) {
      const total = preset.sections.reduce((acc, s) => acc + s.questionIds.length, 0);
      out.push({
        id: `preset:${preset.id}`,
        kind: 'preset',
        title: preset.title,
        subtitle: `老师原卷 · ${total} 题 · 满分 ${preset.totalScore} 分`,
        questionCount: total,
        submitted: false,
        presetPaper: preset,
      });
    }
  }
  return out;
}

export interface BuildExportIRParams {
  bank: ExamBank;
  extraBanks?: readonly ExamBank[];
  subjectName?: string;
  options: ExportPaperOptions;
  currentSetIds?: readonly string[];
  savedMockPapers?: readonly SavedMockPaper[];
  getQuestionState: (examId: string, qid: string) => QuestionStateRecord | undefined;
  now?: number;
}

function formatUserDraftAnswer(
  q: Question,
  draft: { selectedOptions: string[]; blankInputs: string[]; shortDraft: string } | undefined,
  displayOptions: readonly ExportOptionItem[]
): { answered: boolean; text: string } {
  if (!draft) return { answered: false, text: '未作答' };
  const qType = normalizeQuestionType(q.type);
  if (qType === 'single' || qType === 'multi' || qType === 'judge') {
    if (!draft.selectedOptions.length) return { answered: false, text: '未作答' };
    if (qType === 'judge') {
      const k = draft.selectedOptions[0].trim().toUpperCase();
      return {
        answered: true,
        text: k === 'T' || k === 'TRUE' || k === '对' ? '正确' : k === 'F' || k === 'FALSE' || k === '错' ? '错误' : k,
      };
    }
    // 将用户勾选的 originKey 映射为当前展示的 displayKey
    const map = new Map<string, string>();
    for (const o of displayOptions) map.set(o.originKey.trim().toUpperCase(), o.displayKey);
    const labels = draft.selectedOptions.map((k) => map.get(k.trim().toUpperCase()) ?? k);
    return { answered: true, text: labels.join('、') };
  }
  if (qType === 'blank') {
    const hasAny = draft.blankInputs.some((v) => v.trim().length > 0);
    if (!hasAny) return { answered: false, text: '未作答' };
    return { answered: true, text: draft.blankInputs.map((v) => v.trim() || '（空）').join('；') };
  }
  const clean = draft.shortDraft.trim();
  if (!clean) return { answered: false, text: '未作答' };
  return { answered: true, text: clean };
}

const CHINESE_NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function sectionPrefix(idx: number): string {
  return CHINESE_NUMERALS[idx] ? `${CHINESE_NUMERALS[idx]}、` : `${idx + 1}. `;
}

/**
 * 构建完整 Export IR（纯函数，无副作用）。
 * 给定相同的 bank / options / seed，永远输出完全一致的题目顺序、选项顺序与重映射答案。
 */
export function buildExportIR(params: BuildExportIRParams): ExportIR {
  const {
    bank,
    extraBanks = [],
    subjectName = '',
    options,
    currentSetIds = [],
    savedMockPapers = [],
    getQuestionState,
    now = Date.now(),
  } = params;

  const bankById = new Map<string, ExamBank>([[bank.id, bank]]);
  const questionById = new Map<string, { q: Question; ownerBank: ExamBank }>();
  for (const q of bank.questions) {
    questionById.set(q.id, { q, ownerBank: bank });
  }
  for (const eb of extraBanks) {
    bankById.set(eb.id, eb);
    for (const q of eb.questions) {
      if (!questionById.has(q.id)) {
        questionById.set(q.id, { q, ownerBank: eb });
      }
    }
  }

  let sections: ExportSection[] = [];
  let scopeLabel = SCOPE_LABELS[options.scope];
  let title = bank.title;
  let subtitle = subjectName ? `${subjectName} · ${PRESET_LABELS[options.preset]}` : PRESET_LABELS[options.preset];
  let totalScore: number | undefined;
  let durationMinutes: number | undefined;
  let userScoreSummary: ExportUserScoreSummary | undefined;

  const makeItem = (
    q: Question,
    ownerBank: ExamBank,
    extra?: {
      score?: number;
      presetOptionOrder?: readonly string[];
      mockPaper?: SavedMockPaper;
    }
  ): ExportQuestionItem => {
    const qType = normalizeQuestionType(q.type);
    const displayOptions = buildDisplayOptions(
      q,
      options.shuffleOptions,
      options.seed,
      extra?.presetOptionOrder
    );
    const resolved = resolveDisplayedCorrectAnswer(q, displayOptions);
    const originalRefKey = formatCorrectAnswerText(q).trim();
    const expectedBlanks = qType === 'blank' ? getExpectedBlanks(q) : [];
    const points = (q.answerFormats?.points ?? []).map((p) => p.trim()).filter(Boolean);
    const brief = q.answerFormats?.brief?.trim() ?? '';
    const detail = q.answerFormats?.detail?.trim() ?? '';
    const analysis = extractCleanAnalysis(q, originalRefKey);
    const state = getQuestionState(ownerBank.id, q.id);

    let userRecord: ExportUserRecord | undefined;
    if (extra?.mockPaper) {
      const mp = extra.mockPaper;
      const draftInfo = formatUserDraftAnswer(q, mp.drafts[q.id], displayOptions);
      let isCorrect: boolean | null = null;
      let earnedScore: number | undefined;
      if (mp.submitted) {
        if (isSubjectiveType(qType)) {
          const self = mp.selfScores[q.id];
          if (typeof self === 'number') {
            earnedScore = self;
            isCorrect = extra.score ? self >= extra.score : self > 0;
          }
        } else {
          const ok = Boolean(mp.objectiveResults[q.id]);
          isCorrect = ok;
          const frac = mp.objectiveFractions?.[q.id];
          earnedScore =
            typeof frac === 'number' && extra.score !== undefined
              ? Math.round(extra.score * frac * 10) / 10
              : ok
                ? (extra.score ?? 0)
                : 0;
        }
      }
      userRecord = {
        answered: draftInfo.answered,
        userAnswerText: draftInfo.text,
        isCorrect,
        earnedScore,
        maxScore: extra.score,
        isMistake: Boolean(state?.isMistake),
        isMastered: Boolean(state?.isMastered),
      };
    } else if (state) {
      userRecord = {
        answered: true,
        userAnswerText: state.result === 'correct' ? '最近一次作答正确' : '最近一次有误/待巩固',
        isCorrect: state.result === 'correct',
        isMistake: state.isMistake,
        isMastered: state.isMastered,
      };
    }

    return {
      index: 0,
      sectionIndex: 0,
      id: q.id,
      ownerBankId: ownerBank.id,
      type: qType,
      typeLabel: QUESTION_TYPE_FULL_LABELS[qType],
      topic: (q.topic ?? '').trim(),
      examTag: (q.examTag ?? '').trim(),
      tags: (q.tags ?? []).map((t) => t.trim()).filter(Boolean),
      source: (q.source ?? '').trim(),
      score: extra?.score,
      stem: q.stem,
      displayOptions,
      answerText: resolved.displayText || originalRefKey,
      originalAnswerText: resolved.originalText || originalRefKey,
      isAnswerRemapped: resolved.isRemapped,
      isLetterBlank: detectLetterBlank(q, expectedBlanks),
      blankCount: expectedBlanks.length,
      expectedBlanks,
      points,
      brief,
      detail,
      analysis,
      widgets: ownerBank.widgets,
      userRecord,
      question: q,
    };
  };

  // 分支一：导出模拟卷（支持已保存的随机模拟卷与题库内预置老师原卷）
  if (options.scope === 'mock-paper') {
    const candidates = listMockCandidates(bank, savedMockPapers);
    const chosen =
      candidates.find((c) => c.id === options.mockPaperId) ?? candidates[0] ?? null;

    if (chosen?.savedPaper) {
      const mp = chosen.savedPaper;
      title = mp.title;
      scopeLabel = mp.title;
      subtitle = `${mp.blueprintTitle} · 满分 ${mp.totalMax} 分 · 限时 ${mp.durationMinutes} 分钟`;
      totalScore = mp.totalMax;
      durationMinutes = mp.durationMinutes;
      const answeredCount = mp.items.filter((it) => {
        const d = mp.drafts[it.qid];
        return Boolean(
          d &&
            (d.selectedOptions.length > 0 ||
              d.shortDraft.trim().length > 0 ||
              d.blankInputs.some((v) => v.trim().length > 0))
        );
      }).length;
      userScoreSummary = {
        submitted: mp.submitted,
        objectiveScore: mp.objectiveScore,
        subjectiveScore: mp.subjectiveScore,
        totalScore: mp.totalScore,
        totalMax: mp.totalMax,
        answeredCount,
      };

      const secMap = new Map<string, ExportSection>();
      const secOrder: ExportSection[] = [];
      for (const mpItem of mp.items) {
        const resolved = questionById.get(mpItem.qid);
        if (!resolved) continue;
        if (options.selectedTypes.length > 0 && !options.selectedTypes.includes(normalizeQuestionType(resolved.q.type))) {
          continue;
        }
        const ownerBank =
          (mpItem.sourceBankId ? bankById.get(mpItem.sourceBankId) : undefined) ?? resolved.ownerBank;
        const expItem = makeItem(resolved.q, ownerBank, {
          score: mpItem.score,
          presetOptionOrder: mp.optionOrders?.[mpItem.qid],
          mockPaper: mp,
        });

        let sec = secMap.get(mpItem.sectionId);
        if (!sec) {
          sec = {
            id: mpItem.sectionId,
            title: mpItem.sectionTitle || QUESTION_TYPE_FULL_LABELS[mpItem.type],
            scorePerQuestion: mpItem.score,
            totalScore: 0,
            items: [],
          };
          secMap.set(mpItem.sectionId, sec);
          secOrder.push(sec);
        }
        sec.items.push(expItem);
        sec.totalScore = Math.round(((sec.totalScore ?? 0) + mpItem.score) * 10) / 10;
      }
      sections = secOrder;
    } else if (chosen?.presetPaper) {
      const preset = chosen.presetPaper;
      title = preset.title;
      scopeLabel = preset.title;
      subtitle = `${preset.description || '固定预置试卷'} · 满分 ${preset.totalScore} 分 · 限时 ${preset.durationMinutes} 分钟`;
      totalScore = preset.totalScore;
      durationMinutes = preset.durationMinutes;

      for (const pSec of preset.sections) {
        const items: ExportQuestionItem[] = [];
        for (const qid of pSec.questionIds) {
          const resolved = questionById.get(qid);
          if (!resolved) continue;
          if (options.selectedTypes.length > 0 && !options.selectedTypes.includes(normalizeQuestionType(resolved.q.type))) {
            continue;
          }
          items.push(makeItem(resolved.q, resolved.ownerBank, { score: pSec.scorePerQuestion }));
        }
        if (items.length > 0) {
          sections.push({
            id: pSec.id,
            title: pSec.title,
            scorePerQuestion: pSec.scorePerQuestion,
            totalScore: Math.round(items.length * pSec.scorePerQuestion * 10) / 10,
            items,
          });
        }
      }
    }

    // 模拟卷内也允许按大题内打乱题序（开启打乱题序时生效，默认保持试卷原序）
    if (options.shuffleQuestions) {
      const rng = createSeededRng(`${options.seed}:mock-q`);
      sections = sections.map((sec) => ({
        ...sec,
        items: seededShuffle(sec.items, rng),
      }));
    }
  } else {
    // 分支二：题库 / 本组 / 章节 / 考点 / 错题本 / 未掌握 / 已掌握
    let filtered: Question[] = [];
    const typeSet = options.selectedTypes.length > 0 ? new Set(options.selectedTypes) : null;

    if (options.scope === 'current-set') {
      const idSet = new Set(currentSetIds);
      filtered = currentSetIds
        .map((id) => questionById.get(id)?.q)
        .filter((q): q is Question => Boolean(q && idSet.has(q.id)));
      scopeLabel = '当前本组';
    } else {
      filtered = bank.questions.filter((q) => {
        const st = getQuestionState(bank.id, q.id);
        if (options.scope === 'mistakes' && !st?.isMistake) return false;
        if (options.scope === 'mastered' && !st?.isMastered) return false;
        if (options.scope === 'unmastered' && st?.isMastered) return false;
        if (options.scope === 'topic') {
          if (options.selectedTopics.length > 0 && !options.selectedTopics.includes(q.topic.trim())) {
            return false;
          }
        }
        if (options.scope === 'exam-tag') {
          if (
            options.selectedExamTags.length > 0 &&
            !questionFilterTags(q).some((t) => options.selectedExamTags.includes(t))
          ) {
            return false;
          }
        }
        return true;
      });

      if (options.scope === 'topic') {
        scopeLabel =
          options.selectedTopics.length === 1
            ? options.selectedTopics[0]
            : options.selectedTopics.length > 1
              ? `${options.selectedTopics[0]}等${options.selectedTopics.length}章`
              : '全部章节';
      } else if (options.scope === 'exam-tag') {
        scopeLabel =
          options.selectedExamTags.length === 1
            ? options.selectedExamTags[0]
            : options.selectedExamTags.length > 1
              ? `${options.selectedExamTags[0]}等${options.selectedExamTags.length}考点`
              : '全部考点';
      }
    }

    if (typeSet) {
      filtered = filtered.filter((q) => typeSet.has(normalizeQuestionType(q.type)));
    }

    let items = filtered.map((q) => makeItem(q, bank));

    if (options.shuffleQuestions) {
      const rng = createSeededRng(`${options.seed}:q-order`);
      items = seededShuffle(items, rng);
    }

    const effectiveGroupBy = options.groupBy === 'mock-section' ? 'type' : options.groupBy;

    if (effectiveGroupBy === 'none') {
      if (items.length > 0) {
        sections = [
          {
            id: 'all',
            title: scopeLabel === '整库' ? '全部试题' : scopeLabel,
            items,
          },
        ];
      }
    } else if (effectiveGroupBy === 'topic') {
      const map = new Map<string, ExportQuestionItem[]>();
      for (const it of items) {
        const key = it.topic || '未分章节';
        const list = map.get(key) ?? [];
        list.push(it);
        map.set(key, list);
      }
      let sIdx = 0;
      for (const [topicName, list] of map.entries()) {
        sections.push({
          id: `topic-${sIdx}`,
          title: `${sectionPrefix(sIdx)}${topicName}`,
          items: list,
        });
        sIdx += 1;
      }
    } else {
      // 默认按标准题型顺序分组（单选 -> 多选 -> 判断 -> 填空 -> 简答 -> 应用）
      const byType = new Map<QuestionType, ExportQuestionItem[]>();
      for (const it of items) {
        const list = byType.get(it.type) ?? [];
        list.push(it);
        byType.set(it.type, list);
      }
      let sIdx = 0;
      for (const t of QUESTION_TYPE_BOOK_ORDER) {
        const list = byType.get(t);
        if (!list || list.length === 0) continue;
        sections.push({
          id: `type-${t}`,
          title: `${sectionPrefix(sIdx)}${QUESTION_TYPE_FULL_LABELS[t]}`,
          items: list,
        });
        sIdx += 1;
      }
    }

    subtitle = [subjectName, scopeLabel !== '整库' ? scopeLabel : '', PRESET_LABELS[options.preset]]
      .filter(Boolean)
      .join(' · ');
  }

  // 统一重编全局题号与大题内序号
  const flatItems: ExportQuestionItem[] = [];
  let globalNum = 0;
  for (const sec of sections) {
    sec.items.forEach((item, idx) => {
      globalNum += 1;
      item.index = globalNum;
      item.sectionIndex = idx + 1;
      flatItems.push(item);
    });
  }

  const dateStamp = formatDateStamp(now);
  const isAnki = options.format === 'anki-tsv' || options.format === 'anki-apkg';
  const versionLabel = isAnki
    ? options.format === 'anki-apkg'
      ? 'Anki牌组'
      : 'Anki卡片'
    : options.pairExport
      ? '成对卷'
      : PRESET_LABELS[options.preset];
  const fileBaseName = [
    sanitizeFilePart(bank.title, 26),
    sanitizeFilePart(scopeLabel, 18),
    sanitizeFilePart(versionLabel, 14),
    dateStamp,
  ].join('_');

  return {
    meta: {
      title,
      subtitle,
      bankId: bank.id,
      bankTitle: bank.title,
      subjectName,
      scopeLabel,
      presetLabel: PRESET_LABELS[options.preset],
      generatedAt: now,
      dateStamp,
      seed: options.seed,
      shuffled: options.shuffleQuestions,
      shuffledOptions: options.shuffleOptions,
      totalQuestions: flatItems.length,
      totalScore,
      durationMinutes,
      userScoreSummary,
      fileBaseName,
    },
    options,
    sections,
    flatItems,
  };
}

/**
 * 为「成对导出」构造配套的两份 IR（同一种子，确保题序、选项顺序与重映射答案 100% 严格一致）：
 * - blankIR：纯空白作答卷（无答案无解析，带抬头与答题留白）
 * - answerIR：配套答案与解析卷（卷尾或逐题展示完整答案与解析，题号一一对应）
 */
export function buildPairedExportIRs(params: BuildExportIRParams): {
  blankIR: ExportIR;
  answerIR: ExportIR;
} {
  const blankOptions: ExportPaperOptions = {
    ...params.options,
    preset: 'blank-exam',
    answerPlacement: 'none',
    includeAnalysis: false,
    includeUserRecord: false,
    showHeaderInfoLine: true,
    pairExport: false,
  };
  const answerOptions: ExportPaperOptions = {
    ...params.options,
    preset: 'inline-study',
    answerPlacement: 'inline',
    includeAnalysis: params.options.includeAnalysis,
    showHeaderInfoLine: false,
    pairExport: false,
  };

  const blankIR = buildExportIR({ ...params, options: blankOptions });
  const answerIR = buildExportIR({ ...params, options: answerOptions });
  answerIR.meta = {
    ...answerIR.meta,
    presetLabel: '配套答案卷',
    subtitle: answerIR.meta.subtitle.replace(PRESET_LABELS['inline-study'], '配套答案卷'),
  };
  return { blankIR, answerIR };
}
