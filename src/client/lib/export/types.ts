import type {
  AnswerFormat,
  BankCatalog,
  CatalogSubject,
  DisplayOption,
  ExamBank,
  FilterQuestionType,
  Question,
  QuestionType,
  StudyMode,
} from '../../../shared/types';
import type { SavedMockPaper } from '../../stores/mock-papers.svelte';

/** 支持的 6 种导出格式（前 4 种零首屏依赖，Word 与 .apkg 独立按需懒加载） */
export type ExportFormat =
  | 'print-pdf'
  | 'docx'
  | 'markdown'
  | 'txt'
  | 'anki-tsv'
  | 'anki-apkg';

/** 导出题目范围 */
export type ExportScope =
  | 'bank'
  | 'current-set'
  | 'topic'
  | 'exam-tag'
  | 'mistakes'
  | 'unmastered'
  | 'mastered'
  | 'mock-paper';

/** 四大快捷版式预设 */
export type ExportPreset =
  | 'blank-exam'
  | 'answers-end'
  | 'inline-study'
  | 'mock-review';

/** 答案排布位置 */
export type AnswerPlacement = 'none' | 'end' | 'inline';

/** 试卷分组方式 */
export type ExportGroupBy = 'type' | 'topic' | 'none' | 'mock-section';

/** 纸面字号密度 */
export type ExportFontSize = 'compact' | 'standard' | 'large';

export type ExportOptionItem = DisplayOption;

export interface ExportUserRecord {
  answered: boolean;
  userAnswerText: string;
  isCorrect: boolean | null;
  earnedScore?: number;
  maxScore?: number;
  isMistake: boolean;
  isMastered: boolean;
}

export interface ExportQuestionItem {
  /** 卷内全局 1-based 题号 */
  index: number;
  /** 大题内 1-based 题号 */
  sectionIndex: number;
  id: string;
  ownerBankId: string;
  type: QuestionType;
  typeLabel: string;
  topic: string;
  examTag: string;
  tags: string[];
  source: string;
  score?: number;
  stem: string;
  displayOptions: ExportOptionItem[];
  /** 与当前 displayOptions 对齐的标准答案（选项打乱后已自动重映射） */
  answerText: string;
  /** 题库原始标准答案（用于核对与提示） */
  originalAnswerText: string;
  isAnswerRemapped: boolean;
  /** 是否为字母匹配型填空题（连线题） */
  isLetterBlank: boolean;
  blankCount: number;
  expectedBlanks: string[];
  points: string[];
  brief: string;
  detail: string;
  /** 客观题解析或主观题去重后的完整/补充解析 */
  analysis: string;
  /** 所属题库根级 widgets 字典（解析 eh-widget 复用模板） */
  widgets?: Record<string, unknown>;
  userRecord?: ExportUserRecord;
  question: Question;
}

export interface ExportSection {
  id: string;
  title: string;
  scorePerQuestion?: number;
  totalScore?: number;
  items: ExportQuestionItem[];
}

export interface ExportUserScoreSummary {
  submitted: boolean;
  objectiveScore: number;
  subjectiveScore: number;
  totalScore: number;
  totalMax: number;
  answeredCount: number;
}

export interface ExportMeta {
  title: string;
  subtitle: string;
  bankId: string;
  bankTitle: string;
  subjectName: string;
  scopeLabel: string;
  presetLabel: string;
  generatedAt: number;
  dateStamp: string;
  seed: string;
  shuffled: boolean;
  shuffledOptions: boolean;
  totalQuestions: number;
  totalScore?: number;
  durationMinutes?: number;
  userScoreSummary?: ExportUserScoreSummary;
  /** 符合模板 `{题库名}_{范围}_{版本}_{YYYYMMDD}` 的无后缀文件基名 */
  fileBaseName: string;
}

/**
 * 统一导出中间表示（Export IR）：
 * 所有导出适配器（Print/PDF、Word、Markdown、纯文本、Anki TSV、Anki .apkg）
 * 均消费同一份 IR，确保预览与导出内容、题序、打乱重映射答案 100% 一致。
 */
export interface ExportIR {
  meta: ExportMeta;
  options: ExportPaperOptions;
  sections: ExportSection[];
  flatItems: ExportQuestionItem[];
}

export interface ExportPaperOptions {
  format: ExportFormat;
  scope: ExportScope;
  selectedTopics: string[];
  selectedExamTags: string[];
  selectedTypes: FilterQuestionType[];
  /** 选中模拟卷 ID（saved mock paper ID 或 `preset:<presetId>`） */
  mockPaperId: string | null;
  preset: ExportPreset;
  answerPlacement: AnswerPlacement;
  includeAnalysis: boolean;
  includeMeta: boolean;
  includeUserRecord: boolean;
  answerFormat: AnswerFormat;
  groupBy: ExportGroupBy;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  seed: string;
  /** 成对导出：同一种子同时生成「空白作答卷」+「配套答案卷」 */
  pairExport: boolean;
  fontSize: ExportFontSize;
  showHeaderInfoLine: boolean;
  ankiClozeForBlank: boolean;
  ankiIncludeAnalysis: boolean;
}

export interface ExportContext {
  view: 'home' | 'subject' | 'quiz';
  catalog: BankCatalog | null;
  subject: CatalogSubject | null;
  bank: ExamBank | null;
  extraBanks: ExamBank[];
  studyMode: StudyMode | null;
  currentSetIds: string[];
  currentOptionOrders?: Record<string, string[]>;
  activeFilterTopics: string[];
  activeFilterExamTags: string[];
  activeMockPaper: SavedMockPaper | null;
  savedMockPapers: SavedMockPaper[];
  /** 若由 Cmd/Ctrl+P 温和拦截或右键指定格式触发，传入初始格式 */
  initialFormat?: ExportFormat;
  /** 若由右键特定范围触发（例如模拟卷书本或题型书本），覆盖初始范围 */
  initialScope?: ExportScope;
  initialTypes?: FilterQuestionType[];
  initialMockPaperId?: string | null;
  initialBankId?: string | null;
  /** 标记是否由 Cmd/Ctrl+P 拦截呼出，以便展示「保留原生浏览器打印」入口 */
  triggeredByPrintShortcut?: boolean;
}

export interface AnkiRow {
  guid: string;
  noteType: 'Basic' | 'Cloze';
  front: string;
  back: string;
  tags: string;
  /** 纯文本摘要供预览表阅读 */
  frontPreview: string;
  backPreview: string;
  /** 该卡片引用的图片路径列表（用于 .apkg 打包本地媒体） */
  imageSrcs: string[];
  warning?: string;
}

export interface AnkiBuildResult {
  rows: AnkiRow[];
  tsv: string;
  basicCount: number;
  clozeCount: number;
  imageCount: number;
  warnings: string[];
}
