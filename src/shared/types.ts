// 前后端共享的核心数据契约，避免字段命名不一致

import type { ManifestSignature } from './manifest-signature';

export interface BankManifestEntry {
  id: string;
  file: string;
  /** 随包清单省略来源，与 static 相同。 */
  source?: 'static' | 'override';
  sha256: string;
  bytes: number;
  questionCount: number;
  // 分发清单用 SHA-256 前 12 位标记版本，完整性校验仍需完整摘要。
  version: string;
}

export interface BankManifest {
  schema: 1;
  generatedAt: string;
  catalogVersion: string;
  banks: Record<string, BankManifestEntry>;
  signature?: ManifestSignature;
}

// 题库、刷题与组卷共用同一顺序，不能让组卷模块反向导入题库加载器形成初始化环。
export const STANDARD_QUESTION_TYPES = ['single', 'multi', 'judge', 'blank', 'fenlu', 'short', 'application'] as const;
export type QuestionType = (typeof STANDARD_QUESTION_TYPES)[number];
/** 筛选、书架和同步共用此顺序。连线仍存 blank，JavaWeb 分录单列。 */
export const FILTER_QUESTION_TYPES = ['single', 'multi', 'judge', 'blank', 'matching', 'fenlu', 'ai-supplement', 'short', 'application'] as const;
export type FilterQuestionType = (typeof FILTER_QUESTION_TYPES)[number];
export type AnswerFormat = 'points' | 'brief' | 'detail';
export type StudyMode = 'practice' | 'recite' | 'wrong' | 'undone' | 'mock';
export type PracticeOrder = 'by-type' | 'by-type-topic' | 'random';
/** 首页科目书架排序：recent=最近刷题在前（默认），custom=手动自定义顺序，default=目录默认顺序 */
export type ShelfSortMode = 'recent' | 'custom' | 'default';
export type QuestionResult = 'correct' | 'other';
export type MasteryThreshold = 0 | 1 | 2 | 3;

export type ShortcutAction =
  | 'opt1'
  | 'opt2'
  | 'opt3'
  | 'opt4'
  | 'opt5'
  | 'opt6'
  | 'submitOrNext'
  | 'next'
  | 'prev'
  | 'toggleAnswer'
  | 'toggleMistake'
  | 'toggleMastered'
  | 'selfCorrect'
  | 'selfWrong'
  | 'questionLabels'
  | 'search'
  | 'help';

export type ShortcutMap = Record<ShortcutAction, string>;

export interface StudyLabel {
  id: string;
  name: string;
}

export interface StudyLabelLink {
  labelId: string;
  bankId: string;
  qid: string;
}

export interface StudyLabelsSnapshot {
  labels: StudyLabel[];
  links: StudyLabelLink[];
}

export type StudyLabelChange =
  | ({ kind: 'create'; name: string } & StudyLabelLink)
  | ({ kind: 'link'; selected: boolean } & StudyLabelLink);

export interface AnswerFormats {
  /** 分点答案（默认展示，彻底告别整段糊成一团） */
  points: string[];
  /** 一句话核心速记 / 关键词 */
  brief: string;
  /** 完整原题解析 */
  detail: string;
}

/** 按屏幕从上到下排列。作答和存档使用 originKey，展示使用 displayKey。 */
export interface DisplayOption {
  originKey: string;
  displayKey: string;
  text: string;
}

export interface Question {
  id: string;
  /** 第一筛选层级：统一题型（单选 / 多选 / 判断 / 填空 / 简答 / 应用） */
  type: QuestionType;
  /** 第二筛选层级：原任务/章节/专题名称 */
  topic: string;
  /** 期末考点标签（用于「期末考点」独立筛选与模拟卷按池抽题） */
  examTag?: string;
  /** 题目来源（如章节测验、真题来源等） */
  source?: string;
  /** 知识点标签（在解析区轻量展示） */
  tags?: string[];
  stem: string;
  options?: { key: string; text: string }[];
  /** 填空和分录按空号存储。分录使用每空一个代码片段的数组。 */
  correctAnswer: string | string[];
  answerFormats: AnswerFormats;
}

/** 标签筛选的全部标签：一题可同时带 examTag 与 tags[]（如双标签题），筛选/计数按并集、去重。 */
export function questionFilterTags(question: Pick<Question, 'examTag' | 'tags'>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [question.examTag ?? '', ...(question.tags ?? [])]) {
    const tag = raw.trim();
    if (tag && !seen.has(tag)) { seen.add(tag); out.push(tag); }
  }
  return out;
}

export type BankLoadMode = 'static' | 'api';
export type BankLoadSource = 'memory' | 'idb' | 'static' | 'api';

/** 构建产物与 D1 目录共用的内部摘要，公开目录只返回过滤后的计数。 */
export interface BankCatalogSummary {
  title: string;
  questionCount: number;
  hasExamBlueprint: boolean;
  widgetKeys: string[];
  /** 按题目首次出现顺序，保留未命名章节的题量。 */
  topicCounts: [topic: string, type: FilterQuestionType, count: number][];
}

export interface CatalogBankEntry {
  id: string;
  title: string;
  file: string;
  questionCount: number;
  /** 按筛选层题型计数：连线、分录单列，不重复计入填空、应用（与书架/筛选栏口径一致）。 */
  typeCounts?: Partial<Record<FilterQuestionType, number>>;
  /** 低权重题库：可能考可能不考，书架最下方单独栏目展示，不进主书架与模拟卷来源。 */
  lowWeight?: boolean;
  hasExamBlueprint?: boolean;
  color?: string;
  /** 加载通道：'static' 静态直连 /banks/*.json 绕过 Worker 计费；'api' 走 /api/banks/:id（D1 覆盖或隐藏章节过滤） */
  loadMode: BankLoadMode;
  requiresActivation?: boolean;
  /** 内容版本指纹：static 取构建期 8 位 SHA-256 短 hash；api 取 D1 updated_at */
  contentVersion: string;
}

/** Alias for CatalogBankEntry (`BankCatalogItem`). */
export type BankCatalogItem = CatalogBankEntry;

export interface CatalogSubject {
  /** 当前浏览器的激活编号，仅用于与管理员核对，不能用于访问。 */
  activationId?: number;
  id: string;
  name: string;
  shortName: string;
  description: string;
  banks: CatalogBankEntry[];
}

export interface LimitedKeyView {
  id: string;
  label: string;
  maxUses: number;
  useCount: number;
  expiresAt: number | null;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  status: 'active' | 'exhausted' | 'expired' | 'revoked';
}

export interface ActivationView {
  id: number;
  createdAt: number;
  origin: 'key' | 'legacy-upgrade' | 'limited';
  limitedKeyId: string | null;
}

export interface SubjectKeyOverview {
  subjectId: string;
  name: string;
  hasKey: boolean;
  keyWeak: boolean;
  keyUpdatedAt: number | null;
  revokedAt: number;
  legacyRetired: boolean;
  activationCount: number;
  activations: ActivationView[];
  limitedKeys: LimitedKeyView[];
}

export interface SubjectActivation {
  activationId: number;
  subjectId: string;
  token: string;
}

export interface BankCatalog {
  version: number;
  subjects: CatalogSubject[];
  /** Optional server-provided default mock source overrides from admin_config. */
  defaultMockSources?: Record<string, MockSourceConfig>;
  /** Optional admin-configured fallback bank ID for P1 preloading when a visitor has no last_exam_id. */
  preloadBankId?: string | null;
  /** Published shared banks summary (isolated from official banks). */
  sharedBanks?: SharedBankSummary[];
  /** L3 static UI copy overrides (publicly cacheable with catalog). */
  siteCopyOverrides?: Record<string, string>;
}

export interface MockSourceConfig {
  /** Checked bank IDs for custom mock exam generation (undefined = default to primary blueprint bank). */
  enabledBankIds?: string[];
  /** Explicitly disabled topic names excluded from mock drawing. */
  disabledTopics?: string[];
}

/** 管理端编辑基线。正整数为覆盖版本，字符串为静态内容哈希，0 仅用于新库。 */
export type AdminBankBaseVersion = number | string;

export interface AdminGlobalConfig {
  hiddenSubjects: string[];
  hiddenBanks: string[];
  /** Hidden topics keyed by bankId (or '*' for global). */
  hiddenTopics: Record<string, string[]>;
  /** 单题隐藏（bankId -> qid[]）。不修改 ExamBank/Question JSON，零影响 fenlu/历史/静态哈希。 */
  hiddenQuestions?: Record<string, string[]>;
  /** 科目密钥仅用于解锁该科目内隐藏项（hiddenBanks/hiddenTopics/hiddenQuestions），公开题仍人人可见。 */
  partialKeySubjects?: string[];
  /** Per-subject default mock source toggles configured by admin. */
  defaultMockSources: Record<string, MockSourceConfig>;
  /** Fallback bank ID preloaded for visitors without a recent local last_exam_id. */
  preloadBankId?: string | null;
  /** 管理员改的科目显示名，key=subjectId；缺省用 catalog 原名。 */
  subjectNames?: Record<string, string>;
  /** L2 轻量覆盖：科目简介，不改动静态题库 JSON 也不降级静态直连。 */
  subjectDescriptions?: Record<string, string>;
  /** L2 轻量覆盖：题库标题，key=bankId，保持 static 通道。 */
  bankTitles?: Record<string, string>;
  /** L2 轻量覆盖：预设卷标题/说明，key=`${bankId}:${presetId}`。 */
  presetMeta?: Record<string, { title?: string; description?: string }>;
}

export type QuestionHiddenReason = 'question' | 'topic' | 'bank' | 'subject';
export type AdminVisibilityTarget = 'subject' | 'bank' | 'topic' | 'question';

export interface AdminVisibilityPayload {
  hiddenSubjects: string[];
  hiddenBanks: string[];
  hiddenTopics: Record<string, string[]>;
  hiddenQuestions?: Record<string, string[]>;
  partialKeySubjects?: string[];
  baseVersion?: number;
}

export interface AdminVisibilityTogglePayload {
  target: AdminVisibilityTarget;
  subjectId?: string;
  bankId?: string;
  topic?: string;
  qid?: string;
  qids?: string[];
  hidden: boolean;
}

export interface ExamBlueprintSection {
  id: string;
  title: string;
  type: QuestionType;
  examTag: string;
  count: number;
  scorePerQuestion: number;
  totalScore: number;
  keepOrder?: boolean;
}

export interface ExamBlueprint {
  title: string;
  totalScore: number;
  durationMinutes: number;
  description?: string;
  sections: ExamBlueprintSection[];
}

/** One fixed section of a preset paper: exact questions, exact order, fixed score each. */
export interface PresetPaperSection {
  id: string;
  title: string;
  scorePerQuestion: number;
  questionIds: string[];
}

/**
 * A fixed, teacher-issued paper shipped with the bank (e.g. the authoritative
 * mock exam). Unlike blueprint draws, every student gets the same questions in
 * the same order, so results stay comparable across the class.
 */
export interface PresetPaper {
  id: string;
  title: string;
  description?: string;
  durationMinutes: number;
  totalScore: number;
  sections: PresetPaperSection[];
}

export interface ExamBank {
  id: string;
  subjectId: string;
  title: string;
  version: number;
  examBlueprint?: ExamBlueprint;
  /** Fixed teacher-issued papers (exact questions in exact order), shown beside random mock generation. */
  presetPapers?: PresetPaper[];
  /** Optional bank-level reusable eh-widget template dictionary referenced via `{ "use": key }`. */
  widgets?: Record<string, unknown>;
  questions: Question[];
}

export interface QuestionStateRecord {
  examId: string;
  qid: string;
  /** 做完不保留作答过程，仅记录 'correct' 或 'other' */
  result: QuestionResult;
  isMistake: boolean;
  isMastered: boolean;
  updatedAt: number;
}

export interface FilterConfig {
  /** 仅包含的题型（为空表示不限） */
  includeTypes: FilterQuestionType[];
  /** 明确剔除的题型 */
  excludeTypes: FilterQuestionType[];
  /** 可选期末考点（examTag）过滤 */
  examTags?: string[];
  /** 可选专题过滤 */
  topics: string[];
  /** 遍复习时跳过已掌握 */
  skipMastered: boolean;
  /** 只看答案为「错」的判断题（题干埋假话的陷阱题）；随 filter_json 同步，默认关 */
  judgeFalseOnly?: boolean;
  /** 自动掌握与自动移出错题阈值：0=仅手动，1=对1次，2=连对2次（默认），3=连对3次；随 user_settings.filter_json 同步 */
  masteryThreshold?: MasteryThreshold;
  /** 刷题每组题量（0=全部，正整数=预设或自定义，默认 10）；随 user_settings.filter_json 同步 */
  batchSize?: number;
  /** 刷题顺序（'by-type'=随机抽题按题型划分（默认），'by-type-topic'=按题型与章节顺序，'random'=随机顺序）；随 user_settings.filter_json 同步 */
  practiceOrder?: PracticeOrder;
  /** 跨端进度提醒开关（默认 true）；随 user_settings.filter_json 同步 */
  crossDeviceResume?: boolean;
  /** 刷题模式客观题答对自动跳下一题（默认 true）；随 user_settings.filter_json 同步 */
  autoNextOnCorrect?: boolean;
  /** 单选/多选题作答时自动打乱选项顺序（默认 true）；随 user_settings.filter_json 同步 */
  shuffleOptions?: boolean;
  /** 控制答案后的题库解析，不影响标准答案、主观题自评和知识点本身。 */
  showAnalysis?: boolean;
  /** 题面的一键 AI 讲解入口，与抽屉内主动提问相互独立。 */
  showAiExplainButton?: boolean;
  /** 鼠标跟随微光开关（默认 true）；随 user_settings.filter_json 同步 */
  cursorGlow?: boolean;
  /** 可视化交互图（eh-widget）开关，默认开启，用户可在设置中关闭。 */
  widgetsEnabled?: boolean;
  /** 自定义快捷键覆盖映射；同时保存在 localStorage 并随 user_settings.filter_json 同步 */
  shortcuts?: Partial<ShortcutMap>;
  /** 首页书架排序方式（默认 recent 最近刷题在前）；随 user_settings.filter_json 同步 */
  shelfSortMode?: ShelfSortMode;
  /** 自定义书架顺序的科目 id 列表（未列出的科目按目录顺序补在后面）；随 filter_json 同步 */
  shelfOrder?: string[];
  /** 置顶科目 id 列表（recent/custom 下排最前，按置顶先后）；随 filter_json 同步 */
  shelfPinned?: string[];
}

export type SetQuestionOutcome = 'unanswered' | 'correct' | 'other';

export interface QuestionDraft {
  isAnswerVisible: boolean;
  hasPeeked: boolean;
  hasAnswered: boolean;
  lastSubmissionCorrect: boolean | null;
  selectedOptions: string[];
  blankInputs: string[];
  wrongBlankIndices: number[];
  shortDraft: string;
  isNextLocked: boolean;
  blankFailedOnce: boolean;
  markedMasteredOnVisit: boolean;
  /** Streak captured before the first graded submission in this set to prevent double-counting. */
  streakBase: number | null;
  setOutcome: SetQuestionOutcome;
}

export type CheckpointMode = Exclude<StudyMode, 'mock' | 'undone'>;
export type CheckpointSlot = 1 | 2 | 3;
export interface QuizSeeds {
  pool: string;
  order: string;
  options: string;
}

/** 只复原影响本组学习的配置，避免回滚另一设备的快捷键、主题与书架顺序。 */
export type CheckpointFilter = Required<Pick<FilterConfig,
  'includeTypes' | 'excludeTypes' | 'examTags' | 'topics' | 'skipMastered' |
  'batchSize' | 'practiceOrder' | 'shuffleOptions' | 'masteryThreshold' | 'autoNextOnCorrect'>>;

export interface RecitePosition {
  view: 'classic' | 'knowledge';
  cardOrder: string[];
  expanded: Record<string, boolean>;
  grades: Record<string, 'remember' | 'fuzzy' | 'forgot'>;
}

export interface CheckpointBatch {
  seeds: QuizSeeds;
  ordered: boolean;
  currentSetIds: string[];
  currentIndex: number;
  flaggedIds: string[];
  elapsedMs: number;
  paused: boolean;
}

export interface QuizCheckpoint extends CheckpointBatch {
  studyLabelId?: string;
  v: 2;
  algorithmVersion: 1;
  name: string;
  savedAt: number;
  subjectId: string;
  subjectName: string;
  bankId: string;
  bankTitle: string;
  bookType: FilterQuestionType | null;
  mode: CheckpointMode;
  filter: CheckpointFilter;
  seenInCycleIds: string[];
  cycleCount: number;
  /** 背题时临时挂起的刷题组。答案和选项顺序仍只存一份，旧 v2 没有此字段。 */
  practice?: CheckpointBatch;
  drafts: Record<string, QuestionDraft>;
  optionOrders: Record<string, string[]>;
  // 本组中没有记录的题在保存时未做过，不能沿用之后的错题/掌握标记。
  states: Record<string, Pick<QuestionStateRecord, 'result' | 'isMistake' | 'isMastered'>>;
  streaks: Record<string, number>;
  reciteAllRevealed: boolean;
  reciteRevealOverrides: Record<string, boolean>;
  recitePosition?: RecitePosition;
}

export interface CheckpointSummary extends Pick<QuizCheckpoint,
  'name' | 'savedAt' | 'subjectName' | 'bankTitle' | 'bookType' | 'mode' | 'currentIndex'> {
  slot: CheckpointSlot;
  total: number;
  answered: number;
  correct: number;
  other: number;
}

export interface DisplayNameStatus {
  userId: number;
  displayName: string;
  remaining: 0 | 1;
  /** 距离下一个上海零点的毫秒数，由服务端计算。 */
  resetInMs: number;
}

export interface UserSettingsRecord {
  answerFormat: AnswerFormat;
  theme: 'light' | 'dark' | 'eink';
  lastExamId: string | null;
  lastMode: StudyMode | null;
  lastQid: string | null;
  filter: FilterConfig;
  updatedAt: number;
}

export interface IncrementalSyncRequest {
  /** 旧版编辑时间游标。新版首次传 sinceVersion=0，绝不转换旧时间戳。 */
  since: number;
  sinceVersion?: number;
  resetGeneration?: number;
  /** 与 Cookie 所属用户核对，避免另一标签切换了账号。 */
  userId?: number;
  /** 最近一次读到的设置 updatedAt，0 表示尚未读到。缺省时兼容旧版整行 LWW。 */
  settingsBase?: number;
  settings?: Partial<UserSettingsRecord>;
  changes: QuestionStateRecord[];
}

export interface IncrementalSyncResponse {
  serverTime: number;
  settings: UserSettingsRecord | null;
  changes: (QuestionStateRecord & { version?: number })[];
  userId: number;
  resetGeneration: number;
  resetAt: number;
  /** 版本协议的整批处理回执，含 LWW 判为陈旧的行。跨代次未处理的请求为 0。 */
  processedChanges?: number;
  /** 带基版提交设置时必须返回，冲突时客户端仅重放本机改动。 */
  settingsApplied?: boolean;
  /** 仅版本协议有此字段，指向本页最后一条，不能直接返回分配器的上界。 */
  version?: number;
  hasMore?: boolean;
}

// ---------------------------------------------------------------------------
// Declarative Interactive Explanation Widgets (```eh-widget ... ```)
// ---------------------------------------------------------------------------

export type CfgNodeShape = 'rect' | 'diamond';
export type CfgEdgePort = 'auto' | 'top' | 'bottom' | 'left' | 'right';
export type CfgEdgeTone = 'default' | 'true' | 'false';

export interface CfgWidgetMetric {
  label: string;
  value: string;
  accent?: boolean;
}

export interface CfgWidgetNode {
  /** 唯一节点标识（通常对应源码行号，如 "2", "3", "15"） */
  id: string;
  /** 节点内展示的简短文案 */
  label: string;
  /** 节点形状：'diamond' 为菱形判定节点，默认 'rect' 为圆角矩形 */
  shape?: CfgNodeShape;
  /** 悬停或点击节点时展示的完整代码 / 详细说明 */
  code?: string;
  /** 可选节点尺寸覆盖 */
  width?: number;
  height?: number;
  /** 可选显式画布坐标；留空时支持 row/col 或自动拓扑布局 */
  x?: number;
  y?: number;
  /** 可选简化网格行/列坐标（方便 AI 生成而无需手算像素） */
  row?: number;
  col?: number;
}

export interface CfgWidgetEdge {
  from: string;
  to: string;
  /** 分支标签（如 "真" / "假"） */
  label?: string;
  /** 语义色调：'true' | 'false' | 'default' */
  tone?: CfgEdgeTone;
  /** 可选显式锚点方向 */
  fromPort?: CfgEdgePort;
  toPort?: CfgEdgePort;
  /** 可选经过的拐点 / 控制点坐标 */
  via?: [number, number][];
  /** 可选标签显式坐标 */
  labelPos?: [number, number];
}

export interface CfgWidgetPath {
  id: string;
  /** 切换按钮文案，如 "路径 1" */
  label: string;
  /** 简短摘要，如 "未出勤" */
  subtitle?: string;
  /** 路径触发条件说明 */
  condition?: string;
  /** 经过的节点 ID 序列（自动推导高亮边） */
  nodes: string[];
  /** 可选自定义序列展示文本（默认由 nodes 自动拼接） */
  sequence?: string;
}

export interface CfgWidgetSpec {
  kind: 'cfg';
  title?: string;
  /** 顶部指标栏（如 N / E / 判定节点 / V(G)） */
  metrics?: CfgWidgetMetric[];
  /** 可选自定义 SVG viewBox 宽高 [width, height] */
  viewBox?: [number, number];
  /** 底部代码检视栏语言标签，默认 "Java" */
  codeLang?: string;
  nodes: CfgWidgetNode[];
  edges: CfgWidgetEdge[];
  paths?: CfgWidgetPath[];
  /** 默认高亮路径 ID（优先于 defaultPath；'all' 表示全部显示） */
  activePath?: string;
  /** 兼容旧版：默认选中的路径 ID（'all' 表示全部显示） */
  defaultPath?: string;
}

export interface GridStepperCell {
  id: string;
  title: string;
  sub?: string;
}

export interface GridStepperColumn {
  id: string;
  title: string;
  cells: GridStepperCell[];
}

export interface GridStepperStep {
  /** 可选步骤 ID（支持 activeStep 按 ID 或按 label 定位） */
  id?: string;
  label: string;
  activeCol?: string;
  activeCells: string[];
  desc?: string;
}

export interface GridStepperMode {
  id: string;
  label: string;
  summary?: string;
  columns: GridStepperColumn[];
  steps: GridStepperStep[];
}

export interface GridStepperWidgetSpec {
  kind: 'grid-stepper';
  title?: string;
  modes: GridStepperMode[];
  /** 根级 widgets 复用时指定默认模式 ID */
  activeMode?: string;
  /** 根级 widgets 复用时指定初始步骤（支持 0-based 整数索引或匹配步骤 id / label 的字符串） */
  activeStep?: number | string;
}

export type EhWidgetSpec = CfgWidgetSpec | GridStepperWidgetSpec;

// ---------------------------------------------------------------------------
// Admin Announcements & Site Notifications
// ---------------------------------------------------------------------------

export type AnnouncementKind = 'banner' | 'modal';
export type AnnouncementLevel = 'info' | 'success' | 'warning' | 'urgent';
export type AnnouncementStatus = 'draft' | 'published' | 'archived';

export interface AnnouncementRecord {
  id: number;
  title: string;
  content: string;
  kind: AnnouncementKind;
  level: AnnouncementLevel;
  /** 投放范围：'all' | 'home' | 'subject:<subjectId>' */
  targetScope: string;
  status: AnnouncementStatus;
  pinned: boolean;
  dismissible: boolean;
  actionLabel: string | null;
  actionUrl: string | null;
  startsAt: number | null;
  expiresAt: number | null;
  /** 管理员“重新推送”时自增，前端据此判定是否再次展示给已读用户 */
  version: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

// ---------------------------------------------------------------------------
// Telemetry, Visitor Device Analytics & Bank Load Performance Metrics
// ---------------------------------------------------------------------------

export type TelemetryBeaconPayload =
  | {
      type: 'visit' | 'auth';
      clientId: string;
    }
  | {
      type: 'bank_load';
      clientId: string;
      bankId: string;
      loadSource: BankLoadSource;
      waitMs: number;
      preloadHit?: boolean;
    };

export interface AdminTelemetrySummary {
  days: number;
  uniqueDevices: number;
  anonymousOnlyDevices: number;
  loggedInUsers: number;
  totalVisits: number;
  totalLoads: number;
  cachePreloadHitRate: number;
  cacheHitCount: number;
  preloadHitCount: number;
  avgWaitMs: number;
  avgNetworkWaitMs: number;
  maxWaitMs: number;
  staticDirectRatio: number;
  sourceCounts: Record<BankLoadSource, number>;
}

export interface AdminMultiAccountAlertAccount {
  id: number;
  username: string;
  displayName: string;
}

export interface AdminMultiAccountAlert {
  kind: 'ip' | 'device';
  key: string;
  ip: string;
  accounts: AdminMultiAccountAlertAccount[];
  deviceCount: number;
  lastSeenAt: number;
  uaSummary?: string;
}

export interface AdminBankLoadMetricRow {
  bankId: string;
  bankTitle: string;
  totalLoads: number;
  avgWaitMs: number;
  maxWaitMs: number;
  preloadHitCount: number;
  cacheHitCount: number;
  sources: Record<BankLoadSource, number>;
  sourceAvgWaitMs: Record<BankLoadSource, number>;
}

export interface AdminApiRouteMetric {
  route: string;
  requests: number;
  errors4xx: number;
  errors5xx: number;
  avgDurationMs: number;
}

export interface AdminTelemetryResponse {
  serverTime: number;
  source?: 'analytics_engine' | 'do_hybrid' | 'd1_legacy';
  summary: AdminTelemetrySummary;
  multiAccountAlerts: AdminMultiAccountAlert[];
  bankMetrics: AdminBankLoadMetricRow[];
  apiMetrics?: AdminApiRouteMetric[];
}

// ---------------------------------------------------------------------------
// AI 功能（改卷 / 讲解 / 问答）
// ---------------------------------------------------------------------------

export interface AiGradeDeduction {
  /** 未覆盖的要点或错误之处 */
  point: string;
  /** 扣分原因 */
  reason: string;
}

export interface AiGradeResult {
  score: number;
  maxScore: number;
  deductions: AiGradeDeduction[];
  comment: string;
  /** 实际服务的上游（doubao-proxy / deepseek），仅用于调试展示 */
  provider: string;
}

export interface AiExplainResult {
  text: string;
  provider: string;
  cached: boolean;
}

export interface AiQuotaSlice {
  used: number;
  limit: number;
}

export interface AiQuotaInfo {
  ask: AiQuotaSlice;
  grade: AiQuotaSlice;
  explain: AiQuotaSlice;
}

export interface AiLimits {
  ask: number;
  grade: number;
  explain: number;
}

export interface AdminAiUserRow {
  id: number;
  username: string;
  displayName: string;
  used: AiLimits;
  /** Per-user overrides; null = follows the global default. */
  overrides: { ask: number | null; grade: number | null; explain: number | null };
  limits: AiLimits;
}

export interface AdminAiOverview {
  defaults: AiLimits;
  users: AdminAiUserRow[];
}

// ---------------------------------------------------------------------------
// 管理员功能开关（feature flags）：新功能上线时在这里登记一个 flag，
// 管理员后台「功能开关」Tab 自动出现对应开关；配置存 D1 feature_flags 表，
// 客户端启动拉 /api/features，服务端在对应接口再校验（关了就真关）。
// ---------------------------------------------------------------------------

export type FeatureFlagKey =
  | 'pk_enabled'
  | 'pk_lobby'
  | 'pk_duel'
  | 'pk_sfx'
  | 'pk_bgm'
  | 'feedback_enabled'
  | 'local_import_enabled'
  | 'shared_banks_enabled'
  | 'ai_bank_convert_enabled'
  | 'inline_edit_enabled';

export type FeatureFlags = Record<FeatureFlagKey, boolean>;

export interface FeatureFlagDef {
  key: FeatureFlagKey;
  label: string;
  description: string;
  /** D1 无记录时的默认值（未上线功能默认关，上线后改这里或后台打开） */
  defaultEnabled: boolean;
  /** 功能尚未接入时标注阶段，后台显示提示、开关先持久化 */
  pendingNote?: string;
}

export const FEATURE_FLAG_DEFS: readonly FeatureFlagDef[] = [
  {
    key: 'feedback_enabled',
    label: '用户反馈',
    description: '关闭后隐藏反馈入口，暂停提交、查看和后台处理',
    defaultEnabled: true,
  },
  {
    key: 'pk_enabled',
    label: 'PK 对战总开关',
    description: '关闭后隐藏 PK 入口，创建房间 / 加入房间接口一并拒绝',
    defaultEnabled: true,
  },
  {
    key: 'pk_lobby',
    label: 'PK 大厅 / 看台',
    description: '在线列表 + 默认房间申请加入（需房主同意）',
    defaultEnabled: true,
  },
  {
    // 新引擎默认关：验收后在后台打开；关闭时旧竞速房间不受影响，可随时回滚。
    key: 'pk_duel',
    label: 'PK 同步决斗',
    description: '2 人同步回合决斗（火柴小人擂台）；关闭后只能建竞速房',
    defaultEnabled: false,
  },
  {
    key: 'pk_sfx',
    label: 'PK 音效',
    description: '答对 / 答错 / 倒计时 / 结算音效（WebAudio 合成）',
    defaultEnabled: false,
  },
  {
    key: 'pk_bgm',
    label: 'PK 背景乐',
    description: '对战背景音乐总闸（用户自己也能关）',
    defaultEnabled: false,
    pendingNote: '三期接入后生效',
  },
  {
    key: 'local_import_enabled',
    label: '书架本地导入',
    description: '各级书架末尾显示虚框「+」书卡，支持本地导入题库',
    defaultEnabled: true,
  },
  {
    key: 'shared_banks_enabled',
    label: '共享题库文件夹',
    description: '允许用户将题库勾选共享并进入专门的「共享题库」文件夹',
    defaultEnabled: true,
  },
  {
    key: 'ai_bank_convert_enabled',
    label: '站内 AI 整理题库',
    description: '导入弹窗内调用站内已配置 AI 将原题文本分块转换为规范 JSON',
    defaultEnabled: true,
  },
  {
    key: 'inline_edit_enabled',
    label: '全站 Shift+左键 编辑',
    description: '允许授权角色及用户通过 Shift+左键 提交 L1/L2/L3 就地修改（超管不受关闭影响）',
    defaultEnabled: true,
  },
];

export const FEATURE_FLAG_KEYS: readonly FeatureFlagKey[] = FEATURE_FLAG_DEFS.map((d) => d.key);

export function defaultFeatureFlags(): FeatureFlags {
  const out = {} as FeatureFlags;
  for (const def of FEATURE_FLAG_DEFS) out[def.key] = def.defaultEnabled;
  return out;
}

export interface AdminFeatureFlagsResponse {
  flags: FeatureFlags;
  updatedAt: Partial<Record<FeatureFlagKey, number>>;
}

/** 本地队列始终开启。只有后台可读写额外的云端配置。 */
export const BACKUP_PROVIDER_LIMIT = 6;
export type BackupProvider = { name: string; enabled: boolean } & (
  | { type: 'kv' }
  | { type: 'http'; url: string; secretEnv: string }
);

export interface BackupConfig {
  providers: BackupProvider[];
  /** 旧版仅配置失败暂存。投递全库需要独立的目标授权。 */
  full?: FullBackupConfig;
}

export interface FullBackupConfig {
  intervalHours: number;
  keep: number;
  targets: string[];
}

export interface FullBackupFile {
  id: string;
  at: number;
  bytes: number;
}

export interface FullBackupStatus {
  lastFullBackupAt: number | null;
  running: FullBackupFile | null;
  last: (FullBackupFile & {
    trigger: 'manual' | 'cron';
    results: BackupProviderResult[];
  }) | null;
  files: FullBackupFile[];
  cleanupPending: boolean;
}

export interface BackupProviderResult {
  name: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface BackupReplayResult {
  at: number;
  succeeded: number;
  failed: number;
  /** 清空进度后作废的旧代次。 */
  obsolete: number;
}

export interface AdminBackupStatus {
  config: BackupConfig;
  kvBound: boolean;
  pendingCount: number;
  oldestAt: number | null;
  lastStash: { at: number; results: BackupProviderResult[] } | null;
  lastReplay: BackupReplayResult | null;
}

export const FEEDBACK_TYPES = {
  bug: '功能异常',
  feature: '功能建议',
  question_error: '题目纠错',
  other: '其他',
} as const;
export const FEEDBACK_STATUSES = {
  pending: '待处理',
  reviewing: '审核中',
  accepted: '已采纳',
  rejected: '未采纳',
  done: '已完成',
} as const;
export const FEEDBACK_LIMITS = { daily: 10, title: 80, content: 2000, supplement: 1000, reply: 2000 } as const;
export type FeedbackType = keyof typeof FEEDBACK_TYPES;
export type FeedbackStatus = keyof typeof FEEDBACK_STATUSES;

export interface FeedbackContext {
  page: string;
  subjectId?: string;
  bankId?: string;
  questionId?: string;
  mode?: StudyMode;
}

export interface FeedbackInput {
  type: FeedbackType;
  title: string;
  content: string;
  context: FeedbackContext;
  /** 缺省时检查信息，空字符串表示主动跳过补充。 */
  supplement?: string;
}

export type FeedbackResult =
  | { needsFollowUp: true; questions: string[] }
  | { needsFollowUp: false; id: number };

export interface FeedbackItem {
  id: number;
  type: FeedbackType;
  title: string;
  content: string;
  followUp: { questions: string[]; supplement: string } | null;
  status: FeedbackStatus;
  reply: string;
  createdAt: number;
  updatedAt: number;
}

export interface AdminFeedbackItem extends FeedbackItem {
  userId: number;
  nickname: string;
  context: FeedbackContext & { ua: string };
  aiType: FeedbackType | null;
  similarCount: number;
}

export type AdminFeedbackSummary = Pick<AdminFeedbackItem,
  'id' | 'title' | 'type' | 'status' | 'nickname' | 'createdAt' | 'similarCount'>;

export interface FeedbackPage<T = FeedbackItem> {
  items: T[];
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// Realtime PK Battle Rooms (Cloudflare Durable Object + WebSocket)
// ---------------------------------------------------------------------------

/** duel = 2 人同步回合决斗；race = 多人自由竞速（旧引擎，旧房间缺省按 race 兜底） */
export type PkMode = 'duel' | 'race';
/**
 * lobby → (duel) countdown → round → reveal → round … → finished
 * lobby → (race) playing → finished
 */
export type PkStatus = 'lobby' | 'countdown' | 'round' | 'reveal' | 'playing' | 'finished';
export type PkQuestionType = 'single' | 'multi' | 'judge';
export type PkQuestionCount = 5 | 10 | 20;

export interface PkPlayer {
  id: string;
  name: string;
  /** 竞速 = 累计得分；决斗 = 累计对对方造成的伤害 */
  score: number;
  answered: number;
  correct: number;
  connected: boolean;
  /** 本场累计答题用时（ms），用于同分排名（越短越靠前）；决斗超时按整题时限计 */
  totalTimeMs: number;
  /** 决斗当前血量（竞速恒为 0） */
  hp: number;
  /** 决斗当前连对数（竞速恒为 0） */
  streak: number;
}

export interface PkDuelPlayerState {
  id: string;
  hp: number;
  streak: number;
  /** 只暴露「已作答」不暴露对错：同步回合的紧张感与防抄来源 */
  answeredThisRound: boolean;
  /** 连续超时回合数；断线且 ≥2 判负 */
  missedRounds: number;
}

export interface PkRoundPlayerResult {
  playerId: string;
  correct: boolean;
  timedOut: boolean;
  /** 选项 key，口径同 PkRoomStatePayload 的 key 规则（见下） */
  choice: string[];
  /** 本回合对对方造成的伤害 */
  damage: number;
  hpAfter: number;
  streakAfter: number;
  elapsedMs: number;
}

export interface PkRoundResult {
  questionIndex: number;
  correctAnswer: string[];
  /** 顺序与 PkDuelState.players 一致（左、右） */
  results: PkRoundPlayerResult[];
  ko: boolean;
  /** 本回合已定胜负时为胜者；未定或平局为 null（以 status/duel.winnerId 为准） */
  winnerId: string | null;
}

export interface PkDuelState {
  roundIndex: number;
  /** 服务端权威的阶段截止时刻，客户端预测到点只锁答，不切阶段。 */
  phaseEndsAt: number;
  /** 生成快照时的服务端墙钟毫秒，供旧客户端和新客户端的未校时兜底使用。 */
  serverNow: number;
  /** 当前回合时限（判断 12s / 单选 20s / 多选 30s） */
  limitMs: number;
  maxHp: number;
  /** countdown / finished 为 null；round / reveal 为当前题（已按本玩家洗牌） */
  currentQuestion: PkPublicQuestion | null;
  /** 顺序即擂台左右站位；再来一局时互换 */
  players: PkDuelPlayerState[];
  lastResult: PkRoundResult | null;
  /** 结算定胜负时即写入（reveal 阶段就可读，finished 后为最终结果）；平局为 null */
  winnerId: string | null;
  ko: boolean;
  rematchRequestedBy: string | null;
}

/** 比赛进行中下发给客户端的脱敏题目（严禁含正确答案与解析） */
export interface PkPublicQuestion {
  index: number;
  id: string;
  type: PkQuestionType;
  topic: string;
  stem: string;
  options: { key: string; text: string }[];
}

/** 仅经管理员专用请求返回，不属于房间广播。选项为当前席位洗牌后的展示键。 */
export interface PkAnswerKey {
  startedAt: number;
  choices: Record<number, string[]>;
}

/** 仅比赛结算阶段下发的题目解析与标准答案 */
export interface PkReviewQuestion extends PkPublicQuestion {
  correctAnswer: string | string[];
  answerFormats: AnswerFormats;
}

export interface PkAnswerRecord {
  questionIndex: number;
  choice: string[];
  correct: boolean;
  points: number;
  elapsedMs: number;
  answeredAt: number;
}

/**
 * 选项 key 口径（洗牌后防抄字母）：服务端存储一律原始 key；下发时所有 key
 * （questions/currentQuestion 的 options、myAnswers.choice、result.choice、
 * lastResult.correctAnswer/choice）都与「该玩家此刻看到的题面」一致——
 * 比赛进行中 = 本玩家洗牌后的展示 key；finished = 原始 key（对应原始顺序的
 * reviewQuestions）。客户端因此可直接用 key 比对高亮，无需持有映射表。
 */
export interface PkRoomStatePayload {
  /** 增量竞速连接的快照基线，同一 startedAt 内每次有效提交加一。 */
  seq?: number;
  /** 本连接见到此标记后才可发 clock_ping。旧服务端会把未知消息回成 error。 */
  clockSync?: true;
  roomCode: string;
  hostId: string;
  bankId: string;
  bankTitle: string;
  questionCount: number;
  mode: PkMode;
  status: PkStatus;
  createdAt: number;
  startedAt: number | null;
  /** 竞速总时限截止（服务端权威）；到点按已有成绩结算。未开始或非竞速为 null，旧快照可缺省。 */
  raceEndsAt?: number | null;
  finishedAt: number | null;
  players: PkPlayer[];
  /** 当前连接玩家自己的作答记录（防刷新丢进度，不泄露他人选择）；决斗回合内不含本回合记录（未揭晓前不露对错） */
  myAnswers: PkAnswerRecord[];
  /** lobby 与决斗进行中为空（决斗逐题走 duel.currentQuestion）；竞速 playing / finished 下发脱敏题目 */
  questions: PkPublicQuestion[];
  /** 仅 finished 阶段下发，包含标准答案与解析（原始顺序，含决斗未打完的题） */
  reviewQuestions?: PkReviewQuestion[];
  /** 本连接对应的玩家 ID */
  youId: string;
  /** 决斗模式且已开局时有值；竞速 / lobby 为 null */
  duel: PkDuelState | null;
  /** finished 后发起「再来一局」的玩家 */
  rematchRequestedBy: string | null;
}

export interface PkCreateRoomRequest {
  bankId: string;
  count: PkQuestionCount;
  name: string;
  playerId?: string;
  /** 只抽这些题型（不传 = 题库全部客观题）；至少一种 */
  types?: PkQuestionType[];
  /** 缺省 race；duel 需管理员开启 pk_duel */
  mode?: PkMode;
}

export interface PkCreateRoomResponse {
  roomCode: string;
  bankId: string;
  bankTitle: string;
  questionCount: number;
  playerId: string;
  mode: PkMode;
  /** 房主会话凭证明文（服务端只存哈希）；重连 WS 须带 ?token= */
  sessionToken: string;
}

export const PK_WS_PROTOCOL = 'eh-pk-v1';

export interface PkRoomMetaResponse {
  roomCode: string;
  bankId: string;
  bankTitle: string;
  questionCount: number;
  mode: PkMode;
  status: PkStatus;
  playerCount: number;
  /** 仅 connect=1 时签发，30 秒内限本房间一次握手使用。 */
  ticket?: string;
}

export type PkClientMessage =
  | { type: 'resync' }
  /** t0 是客户端发送的墙钟纪元毫秒，id 用于匹配本连接的采样。 */
  | { type: 'clock_ping'; id: number; t0: number }
  | { type: 'start' }
  | { type: 'finish' }
  | { type: 'answer'; questionIndex: number; choice: string | string[] }
  | { type: 'rematch_request' }
  | { type: 'rematch_accept' }
  | { type: 'rematch_decline' };

/** 只传本次变化的席位，数值为提交后的累计值。rank 从 1 开始，含入座顺序决胜。 */
export interface PkRaceDelta {
  type: 'race_delta';
  startedAt: number;
  seq: number;
  playerId: string;
  rank: number;
  answered: number;
  correct: number;
  score: number;
  totalTimeMs: number;
  /** 仅答题本人收到，沿用其洗牌后的展示键，同时充当本题回执。 */
  myAnswer?: PkAnswerRecord;
}

export type PkServerMessage =
  | { type: 'state'; state: PkRoomStatePayload }
  /** 回显 id/t0，t1 是服务端收件，t2 是回包前。客户端以 t0 加单调耗时得到 t3；旧客户端忽略此帧。 */
  | { type: 'clock_pong'; id: number; t0: number; t1: number; t2: number }
  | PkRaceDelta
  | {
      type: 'result';
      questionIndex: number;
      choice: string[];
      correct: boolean;
      points: number;
      totalScore: number;
    }
  /** 首次进房（非房主）服务端签发的会话凭证明文，客户端存 localStorage 供重连 */
  | { type: 'session'; token: string }
  /** 决斗提交回执：只确认收到，不回对错（揭晓统一在 reveal） */
  | { type: 'answer_ack'; questionIndex: number }
  /** 旧席位验证失败且房间仍可入座时，允许用新 ID 重新申请一次。 */
  | { type: 'error'; message: string; canJoinAsNew?: boolean };


// ---------------------------------------------------------------------------
// PK 大厅 / 看台（二期）：全局 Lobby DO 管在线列表，每人默认房间申请加入。
// entry 不下发房间码（防绕过申请直接进房）；房主同意后服务端才把码
// 单独发给申请者。
// ---------------------------------------------------------------------------

export type PkLobbyStatus = 'idle' | 'waiting' | 'playing';

/** 看台行上的房间信息（不含房间码） */
export interface PkLobbyRoomInfo {
  /** 科目简称，如「软测」 */
  subject: string;
  questionCount: number;
  types: PkQuestionType[];
  /** 服务端认定的开始等待时刻（ms），用于显示「已等待 3 分钟」 */
  waitingSince: number;
}

export interface PkLobbyEntry {
  playerId: string;
  name: string;
  status: PkLobbyStatus;
  bankTitle: string | null;
  /** 仅 waiting 状态有值 */
  room: PkLobbyRoomInfo | null;
}

export type PkLobbyClientMessage =
  | { type: 'resync' }
  | {
      type: 'presence';
      name: string;
      status: PkLobbyStatus;
      bankTitle: string | null;
      roomCode: string | null;
      hidden: boolean;
      /** waiting 时的房间描述；waitingSince 由服务端填写，客户端传入会被忽略 */
      room?: Omit<PkLobbyRoomInfo, 'waitingSince'> | null;
    }
  | { type: 'join_request'; targetId: string }
  /** 申请人撤回尚未处理的申请 */
  | { type: 'join_cancel'; targetId: string }
  | {
      type: 'join_response';
      requestId: string;
      toId: string;
      approved: boolean;
      roomCode: string | null;
    };

export type PkLobbyDelta =
  | { type: 'lobby_delta'; seq: number; op: 'join' | 'update'; entry: PkLobbyEntry }
  | { type: 'lobby_delta'; seq: number; op: 'leave'; playerId: string };

export type PkLobbyServerMessage =
  // lobbyToken 仅认领 playerId 的首连快照携带一次，客户端保存后重连出示。
  | { type: 'lobby_state'; entries: PkLobbyEntry[]; youId: string; seq?: number; lobbyToken?: string }
  | PkLobbyDelta
  | { type: 'join_request'; requestId: string; fromId: string; fromName: string }
  /** 申请人撤回了申请，房主据此收起横幅 */
  | { type: 'join_cancelled'; requestId: string; fromId: string }
  | { type: 'join_approved'; roomCode: string; hostName: string }
  | { type: 'join_rejected'; hostName: string }
  | { type: 'error'; message: string };

// ---------------------------------------------------------------------------
// RBAC, Registration Policy & Unified Access Codes (Invite / Privilege)
// ---------------------------------------------------------------------------

export const ADMIN_PERMISSIONS = [
  'bank:edit',
  'bank:hide',
  'invite:create',
  'privilege:grant',
  'ops:refresh',
  'edit:review',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];
export type UserRole = 'super_admin' | 'admin' | 'user';
export type RegistrationMode = 'open' | 'invite_only' | 'closed';
export type AccessCodeKind = 'invite' | 'privilege';
export type AccessCodeStatus = 'active' | 'exhausted' | 'expired' | 'revoked';

export interface AdminRolePreset {
  id: string;
  label: string;
  description: string;
  permissions: readonly AdminPermission[];
}

export const ADMIN_ROLE_PRESETS: readonly AdminRolePreset[] = [
  {
    id: 'bank-editor',
    label: '题库维护员',
    description: '可上传、编辑、回滚题库与模拟卷蓝图，不含隐藏控制与密钥管理',
    permissions: ['bank:edit'],
  },
  {
    id: 'bank-visibility',
    label: '内容隐藏管理',
    description: '可隐藏/取消隐藏科目、题库、章节与单题，不含题库内容修改',
    permissions: ['bank:hide'],
  },
  {
    id: 'codes-manager',
    label: '招生与特权',
    description: '可生成/作废注册邀请码与一次性备用通道特权码并管理特权授权',
    permissions: ['invite:create', 'privilege:grant'],
  },
  {
    id: 'ops-refresher',
    label: '运维刷新',
    description: '可触发全站强制刷新并查看 D1 额度与暂存状态',
    permissions: ['ops:refresh'],
  },
  {
    id: 'content-reviewer',
    label: '共创审核员',
    description: '可审核非私有科目的共享题库与全民纠错，并支持单题精准回滚',
    permissions: ['edit:review'],
  },
];

export interface AuthPolicyConfig {
  registrationMode: RegistrationMode;
  privilegeMaxUsers: number;
  /** 开启后，未登录访客无法读取任何题库目录/题目/共享库，前端展示登录墙。 */
  requireLoginToAccess?: boolean;
  /** 登录墙与暂停注册公告文案。 */
  accessNotice?: string;
  updatedAt: number;
  updatedBy: string;
}

export interface PublicAuthPolicy {
  registrationMode: RegistrationMode;
  requireLoginToAccess?: boolean;
  accessNotice?: string;
}

export interface AccessCodeView {
  id: string;
  kind: AccessCodeKind;
  maxUses: number;
  useCount: number;
  expiresAt: number | null;
  revokedAt: number | null;
  note: string;
  createdById: number | null;
  createdBy: string;
  createdAt: number;
  lastUsedAt: number | null;
  status: AccessCodeStatus;
}

export interface AccessCodeRedemptionView {
  id: number;
  codeId: string;
  kind: AccessCodeKind;
  userId: number;
  username: string;
  redeemedAt: number;
}

export interface PrivilegeUserView {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  fallbackGrantedAt: number | null;
  fallbackCodeId: string | null;
}

export interface AdminUserRoleUpdatePayload {
  role: Exclude<UserRole, 'super_admin'>;
  permissions?: AdminPermission[];
}

// ---------------------------------------------------------------------------
// Ops Force Refresh, D1 Quota Inspection & Auto-Drain Telemetry
// ---------------------------------------------------------------------------

export type D1BudgetLevel = 0 | 1 | 2 | 3;
export type QuotaAlertLevel = 'normal' | 'elevated' | 'tight' | 'critical' | 'exhausted';
export type SyncStorageMode = 'bucket' | 'legacy';
export type D1DegradeMode = 'normal' | 'saver' | 'local_only';
export type D1DegradePolicyMode = 'auto' | D1DegradeMode;
export type D1UsageSource = 'graphql' | 'kv_external' | 'estimated' | 'none';

export interface D1DegradeState {
  effectiveMode: D1DegradeMode;
  manualOverride: D1DegradePolicyMode;
  reason: string;
  syncDebounceMs: number;
  quotaErrorTrippedAt: number | null;
  updatedAt: number | null;
  updatedBy: string;
}

export interface ForceRefreshCommand {
  commandId: string;
  issuedAt: number;
  expiresAt: number;
  issuedBy: string;
  reason?: string;
}

export interface OpsStatusResponse {
  serverTime: number;
  d1BudgetLevel: D1BudgetLevel;
  degradeMode?: D1DegradeMode;
  syncDebounceMs?: number;
  forceRefresh: ForceRefreshCommand | null;
}

export interface AdminForceRefreshStatusResponse {
  current: ForceRefreshCommand | null;
  history: ForceRefreshCommand[];
}

export interface D1QuotaMetric {
  used: number;
  limit: number;
  ratio: number;
  level: D1BudgetLevel;
  known: boolean;
}

export interface AutoDrainSummary {
  syncedUsers: number;
  syncedChanges: number;
  syncedCheckpoints: number;
  kvReplayed: number;
  kvObsolete: number;
  kvSkipped: number;
}

export interface AutoDrainStatus {
  pending: boolean;
  nextAlarmAt: number | null;
  backoffStep: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  lastSummary: AutoDrainSummary | null;
}

export interface AdminQuotaInspectionResponse {
  serverTime: number;
  alertLevel: QuotaAlertLevel;
  d1: {
    date: string;
    updatedAt: number | null;
    reachable: boolean | null;
    budgetLevel: D1BudgetLevel;
    read: D1QuotaMetric;
    write: D1QuotaMetric;
    source?: D1UsageSource;
    degrade?: D1DegradeState;
    storageMode?: SyncStorageMode;
    storageUpdatedAt?: number | null;
    storageUpdatedBy?: string;
    graphqlConfigured?: boolean;
  };
  staging: {
    kvBound: boolean;
    pendingCount: number;
    oldestAt: number | null;
    lastStash: AdminBackupStatus['lastStash'];
    lastReplay: BackupReplayResult | null;
  };
  fallback: {
    coordinatorBound: boolean;
    active: boolean;
    pendingSyncUsers: number;
    pendingSyncChanges: number;
    pendingCheckpoints: number;
    activeSessions: number;
    activeDevices: number;
    mirrorUsers?: number;
    privilegeUsersBound: number;
    privilegeMaxUsers: number;
    drain: AutoDrainStatus | null;
  };
}

// ---------------------------------------------------------------------------
// Local / Shared Banks, 4-Tier Inline Editing & Moderation Governance (0025)
// ---------------------------------------------------------------------------

export type SharedBankPlacement = 'home' | 'subject' | 'lowWeight';
export type SharedBankStatus = 'pending' | 'published' | 'rejected' | 'hidden';

export interface SharedBankSummary {
  id: string;
  sharedTitle: string;
  subjectId: string;
  placement: SharedBankPlacement;
  contributorUserId: number;
  contributorName: string;
  questionCount: number;
  typeCounts: Partial<Record<FilterQuestionType, number>>;
  status: SharedBankStatus;
  reviewNote: string;
  aiConfidence: number | null;
  reviewedBy: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface SharedBankItem extends SharedBankSummary {
  bank: ExamBank;
}

export type EditLevel = 'L1' | 'L2' | 'L3';
export type EditPermissionMode = 'off' | 'review' | 'direct';
export type EditTargetType = 'question' | 'shared_question' | 'subject' | 'bank' | 'preset' | 'shared_bank' | 'site_copy';
export type ContentEditStatus = 'pending' | 'applied' | 'rejected' | 'reverted';
export type ReviewRoutingMode = 'three_way' | 'binary_ai' | 'manual_only';
export type SharedReviewRoutingMode = 'three_way' | 'binary_ai' | 'manual_only' | 'sensitive_only';
export type EditTrustMode = 'default' | 'trusted_direct' | 'banned';

export interface RoleEditMatrix {
  admin: Record<EditLevel, EditPermissionMode>;
  user: Record<EditLevel, EditPermissionMode>;
}

export interface GovernanceConfig {
  sharedReviewMode: SharedReviewRoutingMode;
  editReviewMode: ReviewRoutingMode;
  aiAutoApproveThreshold: number;
  allowUserEditSharedBanks: boolean;
  allowUserEditPrivateSubjects: boolean;
  sharedBankMaxPerUser: number;
  sharedBankMaxQuestionsForAutoAi: number;
  dailySharedUploads: number;
  dailyAiConverts: number;
  dailyInlineEdits: number;
  roleMatrix: RoleEditMatrix;
  customSensitiveWords: string[];
  whitelistWords: string[];
  updatedAt: number;
  updatedBy: string;
}

export interface UserEditCapabilities {
  enabled: boolean;
  trustMode: EditTrustMode;
  L1: EditPermissionMode;
  L2: EditPermissionMode;
  L3: EditPermissionMode;
}

export interface ContentEditRecord {
  id: number;
  level: EditLevel;
  targetType: EditTargetType;
  targetKey: string;
  field: string;
  beforeJson: string;
  afterJson: string;
  reason: string;
  submitterUserId: number | null;
  submitterName: string;
  submitterRole: string;
  status: ContentEditStatus;
  moderationDecision: string;
  moderationReason: string;
  aiConfidence: number | null;
  baseVersion: string;
  reviewedBy: string;
  isPrivateSubject: boolean;
  createdAt: number;
  reviewedAt: number | null;
  revertedAt: number | null;
}

export interface SiteCopyOverrideRecord {
  copyKey: string;
  defaultText: string;
  overrideText: string;
  updatedBy: string;
  updatedAt: number;
}
