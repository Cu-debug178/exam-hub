// 前后端共享的核心数据契约，避免字段命名不一致

export type QuestionType = 'single' | 'multi' | 'judge' | 'blank' | 'short';
export type AnswerFormat = 'points' | 'brief' | 'detail';
export type StudyMode = 'practice' | 'recite' | 'wrong';
export type QuestionResult = 'correct' | 'other';

export interface AnswerFormats {
  /** 分点答案（默认展示，彻底告别整段糊成一团） */
  points: string[];
  /** 一句话核心速记 / 关键词 */
  brief: string;
  /** 完整原题解析 */
  detail: string;
}

export interface Question {
  id: string;
  /** 第一筛选层级：统一题型（原各任务分类简答题全部归入 'short'） */
  type: QuestionType;
  /** 第二筛选层级：原任务/章节/专题名称 */
  topic: string;
  stem: string;
  options?: { key: string; text: string }[];
  /** 客观题/填空题标准答案（填空题多空按数组顺序校验） */
  correctAnswer: string | string[];
  answerFormats: AnswerFormats;
}

export interface ExamBank {
  id: string;
  subjectId: string;
  title: string;
  version: number;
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
  includeTypes: QuestionType[];
  /** 明确剔除的题型 */
  excludeTypes: QuestionType[];
  /** 可选专题过滤 */
  topics: string[];
  /** 遍复习时跳过已掌握 */
  skipMastered: boolean;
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
  since: number;
  settings?: Partial<UserSettingsRecord>;
  changes: QuestionStateRecord[];
}

export interface IncrementalSyncResponse {
  serverTime: number;
  settings: UserSettingsRecord | null;
  changes: QuestionStateRecord[];
}
