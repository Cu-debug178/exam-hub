<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { AnswerFormat, ExamBank, QuestionType } from '../../shared/types';
  import { questionFilterTags } from '../../shared/types';
  import {
    findSubjectForBank,
    getCachedExamBank,
    getSubjectPrimaryBankId,
    loadExamBankById,
    QUESTION_TYPE_RAW_ORDER,
    QUESTION_TYPE_LABELS,
  } from '../lib/banks';
  import { buildAnkiExport } from '../lib/export/adapters/anki-tsv';
  import { serializeMarkdown } from '../lib/export/adapters/markdown';
  import { printPaperElements } from '../lib/export/adapters/print-pdf';
  import { serializePlainText } from '../lib/export/adapters/txt';
  import {
    applyPresetToOptions,
    buildExportIR,
    buildPairedExportIRs,
    generateRandomSeed,
    listMockCandidates,
    PRESET_DESCRIPTIONS,
    PRESET_LABELS,
    resolveDefaultExportOptions,
    SCOPE_LABELS,
  } from '../lib/export/ir-builder';
  import {
    buildExportFileName,
    copyTextToClipboard,
    triggerBlobDownload,
  } from '../lib/export/text-utils';
  import type {
    ExportContext,
    ExportFontSize,
    ExportFormat,
    ExportGroupBy,
    ExportIR,
    ExportPaperOptions,
    ExportPreset,
    ExportScope,
  } from '../lib/export/types';
  import {
    closeDialog,
    openDialog,
    refreshSegmentedControls,
    wireDialog,
  } from '../lib/modern-ui';
  import { normalizeQuestionType } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AppleSwitch from './AppleSwitch.svelte';
  import ExportPaperView from './export/ExportPaperView.svelte';

  interface Props {
    open: boolean;
    context: ExportContext;
    onClose: () => void;
    onTriggerNativePrint?: () => void;
  }

  let { open, context, onClose, onTriggerNativePrint }: Props = $props();

  const REDUCED_TRANSPARENCY_KEY = 'exam_hub_v2_export_reduced_transparency';
  const PREVIEW_INITIAL_CAP = 12;
  const PREVIEW_SOFT_CAP = 50;

  function readReducedTransparency(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(REDUCED_TRANSPARENCY_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeReducedTransparency(next: boolean): void {
    if (typeof window === 'undefined') return;
    try {
      if (next) window.localStorage.setItem(REDUCED_TRANSPARENCY_KEY, '1');
      else window.localStorage.removeItem(REDUCED_TRANSPARENCY_KEY);
    } catch {
      // 忽略隐私模式存储限制
    }
  }

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let reducedTransparency = $state(readReducedTransparency());
  let mobilePane = $state<'config' | 'preview'>('config');

  // 题库加载与多题库切换状态
  let activeBank = $state<ExamBank | null>(null);
  let extraBanksMap = $state<Record<string, ExamBank>>({});
  let bankLoading = $state(false);
  let bankError = $state<string | null>(null);
  let selectedBankId = $state<string>('');

  // 核心导出配置状态
  let options = $state<ExportPaperOptions>(
    resolveDefaultExportOptions(
      {
        view: 'home',
        catalog: null,
        subject: null,
        bank: null,
        extraBanks: [],
        studyMode: null,
        currentSetIds: [],
        activeFilterTopics: [],
        activeFilterExamTags: [],
        activeMockPaper: null,
        savedMockPapers: [],
      },
      syncStore.answerFormat
    )
  );

  // 预览与导出执行状态
  let previewShowAll = $state(false);
  // 错帧渲染控制：弹窗打开首帧仅渲染壳层与配置栏，让 <dialog> 进场动画零卡顿；
  // 随后先挂载首屏 12 题（足够填满可见 A4 视口），空闲帧再增量补齐至 50 题。
  let previewReady = $state(false);
  let previewRenderCap = $state(PREVIEW_INITIAL_CAP);
  let pairPreviewTab = $state<'blank' | 'answer'>('blank');
  let ankiPreviewTab = $state<'table' | 'raw'>('table');
  let paperZoomMode = $state<'fit' | 'actual'>('fit');
  let exporting = $state(false);
  let exportProgressLabel = $state('');
  let exportError = $state<string | null>(null);
  let exportStatusNotice = $state<string | null>(null);
  let statusNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  function flashExportNotice(msg: string, durationMs = 2800) {
    exportStatusNotice = msg;
    if (statusNoticeTimer !== null) clearTimeout(statusNoticeTimer);
    statusNoticeTimer = setTimeout(() => {
      statusNoticeTimer = null;
      exportStatusNotice = null;
    }, durationMs);
  }

  // A4 纸面自适应缩放测量
  let previewViewportEl = $state<HTMLElement | null>(null);
  let previewPaperEl = $state<HTMLElement | null>(null);
  let viewportWidth = $state(520);
  let naturalPaperHeight = $state(1122);

  // 独立全量打印挂载（仅点击打印/导出 PDF 瞬间挂载，不拖累平时调参帧率）
  let printMountActive = $state(false);
  let printPrimaryEl = $state<HTMLElement | null>(null);
  let printSecondaryEl = $state<HTMLElement | null>(null);

  const FORMAT_ITEMS: Array<{ id: ExportFormat; label: string; hint: string }> = [
    { id: 'print-pdf', label: 'PDF / 打印', hint: '矢量打印' },
    { id: 'docx', label: 'Word (.docx)', hint: '原生公式' },
    { id: 'markdown', label: 'Markdown', hint: '.md 源码' },
    { id: 'txt', label: '纯文本', hint: '.txt 分享' },
    { id: 'anki-tsv', label: 'Anki TSV', hint: '5 列制表符' },
    { id: 'anki-apkg', label: 'Anki 牌组', hint: '.apkg 离线包' },
  ];

  const PRESET_LIST: ExportPreset[] = [
    'blank-exam',
    'answers-end',
    'inline-study',
    'mock-review',
  ];

  const ANSWER_PLACEMENT_ITEMS: Array<{ id: ExportPaperOptions['answerPlacement']; label: string }> = [
    { id: 'none', label: '不附' },
    { id: 'end', label: '卷尾' },
    { id: 'inline', label: '逐题' },
  ];

  const ANSWER_FORMAT_ITEMS: Array<{ id: AnswerFormat; label: string }> = [
    { id: 'points', label: '分点' },
    { id: 'brief', label: '速记' },
    { id: 'detail', label: '完整' },
  ];

  const FONT_SIZE_ITEMS: Array<{ id: ExportFontSize; label: string }> = [
    { id: 'compact', label: '紧凑' },
    { id: 'standard', label: '标准' },
    { id: 'large', label: '大号' },
  ];

  const GROUP_BY_ITEMS: Array<{ id: ExportGroupBy; label: string }> = [
    { id: 'type', label: '按题型' },
    { id: 'topic', label: '按章节' },
    { id: 'none', label: '原序' },
  ];

  // 目录内所有可选题库列表
  let allCatalogBanks = $derived.by(() => {
    const list: Array<{ id: string; title: string; subjectName: string; count: number }> = [];
    if (!context.catalog) return list;
    for (const subj of context.catalog.subjects) {
      for (const b of subj.banks) {
        list.push({
          id: b.id,
          title: b.title,
          subjectName: subj.name,
          count: b.questionCount,
        });
      }
    }
    return list;
  });

  async function loadBankForExport(bankId: string) {
    if (!bankId) return;
    selectedBankId = bankId;
    bankError = null;
    const cached =
      (context.bank?.id === bankId ? context.bank : null) ?? getCachedExamBank(bankId);
    if (cached) {
      activeBank = cached;
      bankLoading = false;
      return;
    }
    bankLoading = true;
    try {
      const loaded = await loadExamBankById(bankId);
      if (selectedBankId === bankId) {
        activeBank = loaded;
      }
    } catch (err) {
      if (selectedBankId === bankId) {
        bankError = err instanceof Error ? err.message : '加载题库失败';
      }
    } finally {
      if (selectedBankId === bankId) {
        bankLoading = false;
      }
    }
  }

  /** 用户在题库下拉框主动切换到其他题库时，重置范围与细化筛选为「整库」 */
  function switchBankForExport(bankId: string) {
    if (!bankId || bankId === selectedBankId) return;
    options = {
      ...options,
      scope: 'bank',
      selectedTopics: [],
      selectedExamTags: [],
      selectedTypes: [],
      mockPaperId: null,
      groupBy: options.groupBy === 'mock-section' ? 'type' : options.groupBy,
    };
    void loadBankForExport(bankId);
  }

  // 仅在弹窗由关闭 -> 打开时初始化题库与上下文感知默认配置，避免后台云同步或目录刷新覆盖用户正在调参的选项
  let wasOpen = false;
  $effect(() => {
    if (!open) {
      wasOpen = false;
      previewReady = false;
      previewRenderCap = PREVIEW_INITIAL_CAP;
      if (statusNoticeTimer !== null) {
        clearTimeout(statusNoticeTimer);
        statusNoticeTimer = null;
      }
      exportStatusNotice = null;
      return;
    }
    if (wasOpen) return;
    wasOpen = true;

    untrack(() => {
      exportError = null;
      exportStatusNotice = null;
      exportProgressLabel = '';
      previewShowAll = false;
      previewReady = false;
      previewRenderCap = PREVIEW_INITIAL_CAP;
      pairPreviewTab = 'blank';
      ankiPreviewTab = 'table';
      mobilePane = 'config';

      // 同步额外题库缓存（用于跨库模拟卷）
      const nextExtra: Record<string, ExamBank> = {};
      for (const eb of context.extraBanks) {
        nextExtra[eb.id] = eb;
      }
      extraBanksMap = nextExtra;

      // 决定初始题库 ID：显式指定 > 当前刷题题库 > 当前科目主库 > 最近学习题库 > 目录首个题库
      const targetBankId =
        context.initialBankId ||
        context.bank?.id ||
        (context.subject ? getSubjectPrimaryBankId(context.subject) : null) ||
        syncStore.settings.lastExamId ||
        allCatalogBanks[0]?.id ||
        '';

      options = resolveDefaultExportOptions(context, syncStore.answerFormat);

      if (targetBankId) {
        void loadBankForExport(targetBankId);
      } else {
        activeBank = context.bank;
      }
    });

    // 与 <dialog> 开窗动画错开两帧再挂载右侧重型 A4/源码预览，避免首帧同步布局阻塞进场过渡
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf1 = 0;
      raf2 = requestAnimationFrame(() => {
        raf2 = 0;
        previewReady = true;
      });
    });

    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  });

  // 预览增量扩容：每次参数或题库变化先快速渲染首屏 12 题（响应点击），再在空闲帧平滑补齐至 50 题
  $effect(() => {
    if (!open || !previewReady || previewShowAll) return;
    void activeBank;
    void options;
    void pairPreviewTab;

    previewRenderCap = PREVIEW_INITIAL_CAP;

    let rafId = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      timerId = setTimeout(() => {
        timerId = null;
        if (open && previewReady && !previewShowAll) {
          previewRenderCap = PREVIEW_SOFT_CAP;
        }
      }, 64);
    });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId !== null) clearTimeout(timerId);
    };
  });

  // 条件挂载的分段控件（答案位置 / 简答形式 / 大题分组 / 纸面字号 / 预览切换）切换出现后自动接管弹簧滑块
  $effect(() => {
    const dlg = dialogEl;
    if (!open || !dlg) return;
    void options.format;
    void options.pairExport;
    void options.scope;
    void options.answerPlacement;
    queueMicrotask(() => refreshSegmentedControls(dlg));
  });

  // 若打开时目录尚未就绪，目录抵达后自动补载首选题库
  $effect(() => {
    if (open && !activeBank && !bankLoading && !selectedBankId && allCatalogBanks.length > 0) {
      void loadBankForExport(allCatalogBanks[0].id);
    }
  });

  // 同步原生 <dialog> 状态
  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => refreshSegmentedControls(dlg));
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  // 监听右侧预览视口与纸面高度，rAF 合并测量以平滑计算 210mm A4 缩放比例，避免频繁同步重排
  $effect(() => {
    if (!open || !previewReady || typeof ResizeObserver !== 'function') return;
    const vp = previewViewportEl;
    const paper = previewPaperEl;
    if (!vp) return;

    let rafId = 0;
    const measureNow = () => {
      rafId = 0;
      const nextW = Math.max(240, vp.clientWidth - 28);
      if (nextW !== viewportWidth) viewportWidth = nextW;
      if (paper) {
        const nextH = Math.max(400, paper.scrollHeight);
        if (nextH !== naturalPaperHeight) naturalPaperHeight = nextH;
      }
    };
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(measureNow);
    };
    scheduleMeasure();

    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(vp);
    if (paper) ro.observe(paper);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  });

  // 当选中包含跨库题目的已保存模拟卷时，按需预加载其来源附加题库
  $effect(() => {
    if (!open || options.scope !== 'mock-paper' || !options.mockPaperId) return;
    const mp = context.savedMockPapers.find((p) => p.id === options.mockPaperId);
    if (!mp?.sourceBankIds?.length) return;
    const missing = mp.sourceBankIds.filter(
      (id) => id !== activeBank?.id && !extraBanksMap[id]
    );
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (id) => {
        const cached = getCachedExamBank(id);
        return cached ?? (await loadExamBankById(id).catch(() => null));
      })
    ).then((loaded) => {
      const next = { ...extraBanksMap };
      let changed = false;
      for (const b of loaded) {
        if (b && !next[b.id]) {
          next[b.id] = b;
          changed = true;
        }
      }
      if (changed) extraBanksMap = next;
    });
  });

  // 统计当前题库可用的章节、考点、错题、未掌握、已掌握、模拟卷候选
  let subjectName = $derived.by(() => {
    if (activeBank) {
      const found = findSubjectForBank(activeBank.id, context.catalog);
      if (found) return found.name;
    }
    return context.subject?.name ?? '';
  });

  let availableTopics = $derived.by(() => {
    if (!open || !activeBank) return [] as Array<{ name: string; count: number }>;
    const map = new Map<string, number>();
    for (const q of activeBank.questions) {
      const t = q.topic.trim();
      if (!t) continue;
      map.set(t, (map.get(t) ?? 0) + 1);
    }
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  });

  let availableExamTags = $derived.by(() => {
    if (!open || !activeBank) return [] as Array<{ name: string; count: number }>;
    const map = new Map<string, number>();
    for (const q of activeBank.questions) {
      for (const tag of questionFilterTags(q)) map.set(tag, (map.get(tag) ?? 0) + 1);
    }
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  });

  let availableTypes = $derived.by(() => {
    if (!open || !activeBank) return [] as Array<{ type: QuestionType; count: number }>;
    const counts: Record<QuestionType, number> = {
      single: 0,
      multi: 0,
      judge: 0,
      blank: 0,
      short: 0,
      application: 0,
    };
    for (const q of activeBank.questions) {
      counts[normalizeQuestionType(q.type)] += 1;
    }
    return QUESTION_TYPE_RAW_ORDER.filter((t) => counts[t] > 0).map((t) => ({
      type: t,
      count: counts[t],
    }));
  });

  let bankCounts = $derived.by(() => {
    if (!open || !activeBank) {
      return { total: 0, mistakes: 0, mastered: 0, unmastered: 0 };
    }
    let mistakes = 0;
    let mastered = 0;
    for (const q of activeBank.questions) {
      const st = syncStore.getQuestionState(activeBank.id, q.id);
      if (st?.isMistake) mistakes += 1;
      if (st?.isMastered) mastered += 1;
    }
    return {
      total: activeBank.questions.length,
      mistakes,
      mastered,
      unmastered: Math.max(0, activeBank.questions.length - mastered),
    };
  });

  let mockCandidates = $derived(
    open ? listMockCandidates(activeBank, context.savedMockPapers) : []
  );

  let hasCurrentSet = $derived(
    Boolean(
      activeBank &&
        context.bank?.id === activeBank.id &&
        context.currentSetIds.length > 0 &&
        context.studyMode !== 'mock'
    )
  );

  let isAnkiFormat = $derived(
    options.format === 'anki-tsv' || options.format === 'anki-apkg'
  );
  let isPaperFormat = $derived(
    options.format === 'print-pdf' || options.format === 'docx'
  );
  let isSourceTextFormat = $derived(
    options.format === 'markdown' || options.format === 'txt'
  );
  let supportsPairExport = $derived(!isAnkiFormat);

  // 构建核心 Export IR（与成对导出的空白卷/答案卷）
  let extraBanksList = $derived(Object.values(extraBanksMap));

  let irBuildParams = $derived.by(() => {
    if (!open || !previewReady || !activeBank) return null;
    return {
      bank: activeBank,
      extraBanks: extraBanksList,
      subjectName,
      options,
      currentSetIds: context.bank?.id === activeBank.id ? context.currentSetIds : [],
      currentOptionOrders: context.bank?.id === activeBank.id ? context.currentOptionOrders : undefined,
      savedMockPapers: context.savedMockPapers,
      getQuestionState: (examId: string, qid: string) =>
        syncStore.getQuestionState(examId, qid),
    };
  });

  let mainIR = $derived<ExportIR | null>(
    irBuildParams ? buildExportIR(irBuildParams) : null
  );

  let pairedIRs = $derived<{ blankIR: ExportIR; answerIR: ExportIR } | null>(
    irBuildParams && options.pairExport && supportsPairExport
      ? buildPairedExportIRs(irBuildParams)
      : null
  );

  let activePreviewIR = $derived<ExportIR | null>(
    pairedIRs
      ? pairPreviewTab === 'blank'
        ? pairedIRs.blankIR
        : pairedIRs.answerIR
      : mainIR
  );

  // 实时源码预览与 Anki 5 列校验结果（按格式惰性计算）
  let sourcePreviewText = $derived.by(() => {
    if (!activePreviewIR || !isSourceTextFormat) return '';
    return options.format === 'markdown'
      ? serializeMarkdown(activePreviewIR)
      : serializePlainText(activePreviewIR);
  });

  let ankiResult = $derived.by(() => {
    if (!mainIR || !isAnkiFormat) return null;
    return buildAnkiExport(mainIR);
  });

  // 210mm 在 96DPI 下约等于 793.7px
  const A4_WIDTH_PX = 794;
  let paperScale = $derived.by(() => {
    if (paperZoomMode === 'actual') return 1;
    return Math.min(1, Math.max(0.32, viewportWidth / A4_WIDTH_PX));
  });

  let estimatedPages = $derived.by(() => {
    const count = activePreviewIR?.flatItems.length ?? 0;
    if (count === 0) return 0;
    const perPage =
      options.answerPlacement === 'inline'
        ? options.fontSize === 'compact'
          ? 5.5
          : 4.2
        : options.fontSize === 'compact'
          ? 8
          : 6.2;
    const basePages = Math.max(1, Math.ceil(count / perPage));
    return options.answerPlacement === 'end' ? basePages + Math.max(1, Math.ceil(count / 12)) : basePages;
  });

  let previewFileName = $derived.by(() => {
    if (!mainIR) return '';
    const extMap: Record<ExportFormat, string> = {
      'print-pdf': 'pdf',
      docx: 'docx',
      markdown: 'md',
      txt: 'txt',
      'anki-tsv': 'tsv',
      'anki-apkg': 'apkg',
    };
    const ext = extMap[options.format];
    if (options.pairExport && supportsPairExport) {
      return `${buildExportFileName(mainIR.meta.fileBaseName, ext, '空白卷')} + 答案卷`;
    }
    return buildExportFileName(mainIR.meta.fileBaseName, ext);
  });

  let primaryCtaLabel = $derived.by(() => {
    if (exporting) return exportProgressLabel || '处理中…';
    if (options.format === 'print-pdf') {
      return options.pairExport ? '成对打印 / 另存 PDF' : '打印 / 另存为 PDF';
    }
    if (options.format === 'docx') {
      return options.pairExport ? '导出 2 份 Word (.docx)' : '导出 Word (.docx)';
    }
    if (options.format === 'markdown') {
      return options.pairExport ? '下载 2 份 Markdown' : '下载 Markdown (.md)';
    }
    if (options.format === 'txt') {
      return options.pairExport ? '下载 2 份纯文本' : '下载纯文本 (.txt)';
    }
    if (options.format === 'anki-tsv') return '下载 Anki TSV (.tsv)';
    return '生成并下载 .apkg';
  });

  function setScope(nextScope: ExportScope) {
    let next: ExportPaperOptions = { ...options, scope: nextScope };
    if (nextScope === 'mock-paper') {
      const firstMock = mockCandidates[0];
      if (!next.mockPaperId || !mockCandidates.some((c) => c.id === next.mockPaperId)) {
        next.mockPaperId = firstMock?.id ?? null;
      }
      next.groupBy = 'mock-section';
      const chosen = mockCandidates.find((c) => c.id === next.mockPaperId);
      if (chosen?.submitted) {
        next = applyPresetToOptions(next, 'mock-review');
      }
    } else if (next.groupBy === 'mock-section') {
      next.groupBy = 'type';
    }
    options = next;
  }

  function setPreset(preset: ExportPreset) {
    options = { ...applyPresetToOptions(options, preset), pairExport: false };
  }

  function toggleStringInList(list: readonly string[], item: string): string[] {
    return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  }

  function toggleTypeFilter(t: QuestionType) {
    const exists = options.selectedTypes.includes(t);
    options = {
      ...options,
      selectedTypes: exists
        ? options.selectedTypes.filter((x) => x !== t)
        : [...options.selectedTypes, t],
    };
  }

  function toggleReducedTransparency() {
    reducedTransparency = !reducedTransparency;
    writeReducedTransparency(reducedTransparency);
  }

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  async function handleCopySource() {
    const text = isAnkiFormat ? (ankiResult?.tsv ?? '') : sourcePreviewText;
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    flashExportNotice(ok ? '已复制到剪贴板' : '复制失败，请手动选中复制');
  }

  function handleNativeBrowserPrint() {
    requestClose();
    setTimeout(() => {
      if (onTriggerNativePrint) {
        onTriggerNativePrint();
      } else if (typeof window !== 'undefined') {
        window.print();
      }
    }, 220);
  }

  async function handleExecuteExport() {
    if (!mainIR || mainIR.flatItems.length === 0 || exporting) return;
    exportError = null;
    exporting = true;

    try {
      if (options.format === 'print-pdf') {
        exportProgressLabel = '正在排版全部题目…';
        printMountActive = true;
        await tick();
        await new Promise((r) => requestAnimationFrame(r));

        const els: HTMLElement[] = [];
        if (pairedIRs) {
          if (printPrimaryEl) els.push(printPrimaryEl);
          if (printSecondaryEl) els.push(printSecondaryEl);
        } else if (printPrimaryEl) {
          els.push(printPrimaryEl);
        }

        if (els.length === 0) {
          throw new Error('打印视图未就绪，请重试');
        }

        exportProgressLabel = '正在等待字体与配图就绪…';
        await printPaperElements(els, mainIR.meta.fileBaseName);
        printMountActive = false;
        flashExportNotice('已打开打印预览，可选择「另存为 PDF」', 3600);
        return;
      }

      if (options.format === 'markdown') {
        if (pairedIRs) {
          const blankMd = serializeMarkdown(pairedIRs.blankIR);
          const ansMd = serializeMarkdown(pairedIRs.answerIR);
          triggerBlobDownload(
            new Blob([blankMd], { type: 'text/markdown;charset=utf-8' }),
            buildExportFileName(mainIR.meta.fileBaseName, 'md', '空白卷')
          );
          await new Promise((r) => setTimeout(r, 240));
          triggerBlobDownload(
            new Blob([ansMd], { type: 'text/markdown;charset=utf-8' }),
            buildExportFileName(mainIR.meta.fileBaseName, 'md', '答案卷')
          );
          flashExportNotice('已下载空白卷与配套答案卷（2 份 Markdown）');
        } else {
          const md = serializeMarkdown(mainIR);
          triggerBlobDownload(
            new Blob([md], { type: 'text/markdown;charset=utf-8' }),
            buildExportFileName(mainIR.meta.fileBaseName, 'md')
          );
          flashExportNotice('已下载 Markdown 文件');
        }
        return;
      }

      if (options.format === 'txt') {
        if (pairedIRs) {
          const blankTxt = serializePlainText(pairedIRs.blankIR);
          const ansTxt = serializePlainText(pairedIRs.answerIR);
          triggerBlobDownload(
            new Blob([blankTxt], { type: 'text/plain;charset=utf-8' }),
            buildExportFileName(mainIR.meta.fileBaseName, 'txt', '空白卷')
          );
          await new Promise((r) => setTimeout(r, 240));
          triggerBlobDownload(
            new Blob([ansTxt], { type: 'text/plain;charset=utf-8' }),
            buildExportFileName(mainIR.meta.fileBaseName, 'txt', '答案卷')
          );
          flashExportNotice('已下载空白卷与配套答案卷（2 份纯文本）');
        } else {
          const txt = serializePlainText(mainIR);
          triggerBlobDownload(
            new Blob([txt], { type: 'text/plain;charset=utf-8' }),
            buildExportFileName(mainIR.meta.fileBaseName, 'txt')
          );
          flashExportNotice('已下载纯文本文件');
        }
        return;
      }

      if (options.format === 'anki-tsv') {
        const res = ankiResult ?? buildAnkiExport(mainIR);
        triggerBlobDownload(
          new Blob([res.tsv], { type: 'text/tab-separated-values;charset=utf-8' }),
          buildExportFileName(mainIR.meta.fileBaseName, 'tsv')
        );
        flashExportNotice(`已导出 ${res.rows.length} 张 Anki TSV 卡片`);
        return;
      }

      if (options.format === 'docx') {
        exportProgressLabel = '正在按需加载 Word 排版引擎…';
        const { buildDocxBlob } = await import('../lib/export/adapters/docx');
        if (pairedIRs) {
          exportProgressLabel = '正在生成空白作答卷…';
          const blankBlob = await buildDocxBlob(pairedIRs.blankIR);
          triggerBlobDownload(
            blankBlob,
            buildExportFileName(mainIR.meta.fileBaseName, 'docx', '空白卷')
          );
          exportProgressLabel = '正在生成配套答案卷…';
          const ansBlob = await buildDocxBlob(pairedIRs.answerIR);
          await new Promise((r) => setTimeout(r, 260));
          triggerBlobDownload(
            ansBlob,
            buildExportFileName(mainIR.meta.fileBaseName, 'docx', '答案卷')
          );
          flashExportNotice('已成对导出空白卷与答案卷（Word）');
        } else {
          exportProgressLabel = '正在生成 Word 文档…';
          const blob = await buildDocxBlob(mainIR);
          triggerBlobDownload(blob, buildExportFileName(mainIR.meta.fileBaseName, 'docx'));
          flashExportNotice('已导出 Word (.docx) 文档');
        }
        return;
      }

      if (options.format === 'anki-apkg') {
        exportProgressLabel = '正在按需加载 Anki 打包引擎…';
        const { buildAnkiApkgBlob } = await import('../lib/export/adapters/anki-apkg');
        exportProgressLabel = '正在打包卡片与本地配图…';
        const blob = await buildAnkiApkgBlob(mainIR, ankiResult ?? undefined);
        triggerBlobDownload(blob, buildExportFileName(mainIR.meta.fileBaseName, 'apkg'));
        flashExportNotice(`已导出 Anki 牌组（${ankiResult?.rows.length ?? mainIR.flatItems.length} 张卡片）`);
      }
    } catch (err) {
      printMountActive = false;
      exportError = err instanceof Error ? err.message : '导出失败，请重试';
    } finally {
      exporting = false;
      exportProgressLabel = '';
    }
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229 || e.repeat) return;
    // 在导出弹窗已处于 PDF/打印模式时再按 Cmd/Ctrl+P 直接执行导出打印
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
      if (options.format === 'print-pdf' && mainIR && mainIR.flatItems.length > 0 && !exporting) {
        e.preventDefault();
        e.stopPropagation();
        void handleExecuteExport();
      }
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-export-dialog"
  data-reduced-transparency={reducedTransparency ? 'on' : 'off'}
  closedby="any"
  aria-labelledby="ehExportTitle"
  onclose={() => open && onClose()}
  onkeydown={handleDialogKeydown}
>
  <div class="eh-export-shell">
    <!-- 顶部栏：标题 + 减弱透明无障碍开关 + 移动端视图切换 + 关闭 -->
    <header class="eh-export-head">
      <div class="eh-export-head-left">
        <h2 id="ehExportTitle" class="eh-modal-title">导出试题与复习资料</h2>
        {#if mainIR}
          <span class="eh-export-count-pill">
            {mainIR.flatItems.length} 题
          </span>
        {/if}
      </div>

      <div class="eh-export-head-right">
        <div class="eh-export-mobile-tabs" role="tablist" aria-label="切换配置与预览">
          <button
            type="button"
            role="tab"
            class="btn btn-sm"
            class:btn-primary={mobilePane === 'config'}
            aria-selected={mobilePane === 'config'}
            onclick={() => (mobilePane = 'config')}
          >
            配置
          </button>
          <button
            type="button"
            role="tab"
            class="btn btn-sm"
            class:btn-primary={mobilePane === 'preview'}
            aria-selected={mobilePane === 'preview'}
            onclick={() => (mobilePane = 'preview')}
          >
            预览
          </button>
        </div>

        <button
          type="button"
          class="btn btn-sm btn-ghost eh-export-trans-btn"
          aria-pressed={reducedTransparency}
          title="切换毛玻璃透明度，提升复杂背景下阅读清晰度"
          onclick={toggleReducedTransparency}
        >
          {reducedTransparency ? '恢复玻璃' : '减弱透明'}
        </button>

        <button
          type="button"
          class="eh-icon-close"
          aria-label="关闭导出窗口"
          onclick={requestClose}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              d="M6 6l12 12M18 6L6 18"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            />
          </svg>
        </button>
      </div>
    </header>

    <!-- 主工作区：左侧配置面板 + 右侧实时预览区 -->
    <div class="eh-export-body">
      <aside class="eh-export-config" class:is-mobile-hidden={mobilePane !== 'config'}>
        <!-- 1. 题库来源（多题库时可快速切换） -->
        {#if allCatalogBanks.length > 1}
          <section class="eh-exp-sec">
            <label class="eh-exp-label" for="ehExportBankSelect">题库</label>
            <select
              id="ehExportBankSelect"
              class="eh-input eh-exp-select"
              value={selectedBankId}
              onchange={(e) => switchBankForExport(e.currentTarget.value)}
            >
              {#each allCatalogBanks as b (b.id)}
                <option value={b.id}>
                  {b.subjectName} · {b.title} ({b.count} 题)
                </option>
              {/each}
            </select>
          </section>
        {/if}

        <!-- 2. 导出格式 -->
        <section class="eh-exp-sec">
          <div class="eh-exp-label">导出格式</div>
          <div class="eh-exp-format-grid" role="radiogroup" aria-label="选择导出格式">
            {#each FORMAT_ITEMS as f (f.id)}
              <button
                type="button"
                role="radio"
                class="eh-exp-format-btn"
                class:is-active={options.format === f.id}
                aria-checked={options.format === f.id}
                onclick={() => (options = { ...options, format: f.id })}
              >
                <span class="eh-exp-format-name">{f.label}</span>
                <span class="eh-exp-format-hint">{f.hint}</span>
              </button>
            {/each}
          </div>
        </section>

        <!-- 3. 题目范围 -->
        <section class="eh-exp-sec">
          <div class="eh-exp-label">题目范围</div>
          <div class="eh-exp-chip-row" role="group" aria-label="选择题目范围">
            <button
              type="button"
              class="eh-exp-chip"
              class:is-active={options.scope === 'bank'}
              onclick={() => setScope('bank')}
            >
              {SCOPE_LABELS.bank} ({bankCounts.total})
            </button>
            {#if hasCurrentSet}
              <button
                type="button"
                class="eh-exp-chip"
                class:is-active={options.scope === 'current-set'}
                onclick={() => setScope('current-set')}
              >
                {SCOPE_LABELS['current-set']} ({context.currentSetIds.length})
              </button>
            {/if}
            {#if availableTopics.length > 0}
              <button
                type="button"
                class="eh-exp-chip"
                class:is-active={options.scope === 'topic'}
                onclick={() => setScope('topic')}
              >
                {SCOPE_LABELS.topic}
              </button>
            {/if}
            {#if availableExamTags.length > 0}
              <button
                type="button"
                class="eh-exp-chip"
                class:is-active={options.scope === 'exam-tag'}
                onclick={() => setScope('exam-tag')}
              >
                {SCOPE_LABELS['exam-tag']}
              </button>
            {/if}
            <button
              type="button"
              class="eh-exp-chip"
              class:is-active={options.scope === 'mistakes'}
              onclick={() => setScope('mistakes')}
            >
              {SCOPE_LABELS.mistakes} ({bankCounts.mistakes})
            </button>
            <button
              type="button"
              class="eh-exp-chip"
              class:is-active={options.scope === 'unmastered'}
              onclick={() => setScope('unmastered')}
            >
              {SCOPE_LABELS.unmastered} ({bankCounts.unmastered})
            </button>
            {#if bankCounts.mastered > 0}
              <button
                type="button"
                class="eh-exp-chip"
                class:is-active={options.scope === 'mastered'}
                onclick={() => setScope('mastered')}
              >
                {SCOPE_LABELS.mastered} ({bankCounts.mastered})
              </button>
            {/if}
            {#if mockCandidates.length > 0}
              <button
                type="button"
                class="eh-exp-chip"
                class:is-active={options.scope === 'mock-paper'}
                onclick={() => setScope('mock-paper')}
              >
                {SCOPE_LABELS['mock-paper']} ({mockCandidates.length})
              </button>
            {/if}
          </div>

          {#if options.scope === 'topic' && availableTopics.length > 0}
            <div class="eh-exp-subbox">
              <div class="eh-exp-subhead">
                <span>选择章节（不选默认全部）</span>
                <div class="flex gap-2">
                  <button
                    type="button"
                    class="eh-exp-link"
                    onclick={() =>
                      (options = {
                        ...options,
                        selectedTopics: availableTopics.map((t) => t.name),
                      })}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    class="eh-exp-link"
                    onclick={() => (options = { ...options, selectedTopics: [] })}
                  >
                    清空
                  </button>
                </div>
              </div>
              <div class="eh-exp-scroll-chips">
                {#each availableTopics as t (t.name)}
                  {@const picked = options.selectedTopics.includes(t.name)}
                  <button
                    type="button"
                    class="eh-exp-chip is-sm"
                    class:is-active={picked}
                    aria-pressed={picked}
                    onclick={() =>
                      (options = {
                        ...options,
                        selectedTopics: toggleStringInList(options.selectedTopics, t.name),
                      })}
                  >
                    {t.name} ({t.count})
                  </button>
                {/each}
              </div>
            </div>
          {:else if options.scope === 'exam-tag' && availableExamTags.length > 0}
            <div class="eh-exp-subbox">
              <div class="eh-exp-subhead">
                <span>选择期末考点（不选默认全部）</span>
                <button
                  type="button"
                  class="eh-exp-link"
                  onclick={() => (options = { ...options, selectedExamTags: [] })}
                >
                  清空
                </button>
              </div>
              <div class="eh-exp-scroll-chips">
                {#each availableExamTags as tag (tag.name)}
                  {@const picked = options.selectedExamTags.includes(tag.name)}
                  <button
                    type="button"
                    class="eh-exp-chip is-sm"
                    class:is-active={picked}
                    aria-pressed={picked}
                    onclick={() =>
                      (options = {
                        ...options,
                        selectedExamTags: toggleStringInList(options.selectedExamTags, tag.name),
                      })}
                  >
                    {tag.name} ({tag.count})
                  </button>
                {/each}
              </div>
            </div>
          {:else if options.scope === 'mock-paper' && mockCandidates.length > 0}
            <div class="eh-exp-subbox">
              <label class="eh-exp-sublabel" for="ehExportMockSelect">选择模拟卷</label>
              <select
                id="ehExportMockSelect"
                class="eh-input eh-exp-select"
                value={options.mockPaperId ?? mockCandidates[0]?.id ?? ''}
                onchange={(e) => {
                  const id = e.currentTarget.value;
                  const chosen = mockCandidates.find((c) => c.id === id);
                  let next: ExportPaperOptions = { ...options, mockPaperId: id };
                  if (chosen?.submitted) {
                    next = applyPresetToOptions(next, 'mock-review');
                  }
                  options = next;
                }}
              >
                {#each mockCandidates as c (c.id)}
                  <option value={c.id}>{c.title} · {c.subtitle}</option>
                {/each}
              </select>
            </div>
          {/if}

          <!-- 可选题型细化筛选 -->
          {#if availableTypes.length > 1}
            <div class="eh-exp-type-filter">
              <span class="eh-exp-sublabel">限定题型（不选为全部）</span>
              <div class="eh-exp-chip-row">
                {#each availableTypes as item (item.type)}
                  {@const picked = options.selectedTypes.includes(item.type)}
                  <button
                    type="button"
                    class="eh-exp-chip is-sm"
                    class:is-active={picked}
                    aria-pressed={picked}
                    onclick={() => toggleTypeFilter(item.type)}
                  >
                    {QUESTION_TYPE_LABELS[item.type]}
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        </section>

        <!-- 4. 四大预设（仅非 Anki 格式显示） -->
        {#if !isAnkiFormat}
          <section class="eh-exp-sec">
            <div class="eh-exp-label">试卷版本预设</div>
            <div class="eh-exp-preset-grid" role="radiogroup" aria-label="试卷版式预设">
              {#each PRESET_LIST as p (p)}
                <button
                  type="button"
                  role="radio"
                  class="eh-exp-preset-btn"
                  class:is-active={options.preset === p && !options.pairExport}
                  aria-checked={options.preset === p && !options.pairExport}
                  onclick={() => setPreset(p)}
                >
                  {PRESET_LABELS[p]}
                </button>
              {/each}
            </div>
            <p class="eh-exp-desc">
              {options.pairExport
                ? '同一种子成对输出「空白作答卷」+「配套答案解析卷」，题号与选项严格对应'
                : PRESET_DESCRIPTIONS[options.preset]}
            </p>
          </section>

          <!-- 5. 内容与排版微调 -->
          <section class="eh-exp-sec">
            <div class="eh-exp-label">内容与排版</div>

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpPairSwitch">成对导出（空白卷 + 答案卷）</label>
              <AppleSwitch
                id="ehExpPairSwitch"
                checked={options.pairExport}
                onChange={(next) => {
                  options = {
                    ...options,
                    pairExport: next,
                    includeAnalysis: next ? true : options.includeAnalysis,
                  };
                  pairPreviewTab = 'blank';
                }}
              />
            </div>

            {#if !options.pairExport}
              <div class="eh-exp-row">
                <span>答案位置</span>
                <div class="eh-exp-seg">
                  {#each ANSWER_PLACEMENT_ITEMS as item (item.id)}
                    <button
                      type="button"
                      class="eh-exp-seg-btn"
                      class:is-active={options.answerPlacement === item.id}
                      onclick={() => (options = { ...options, answerPlacement: item.id })}
                    >
                      {item.label}
                    </button>
                  {/each}
                </div>
              </div>
            {/if}

            {#if options.pairExport || options.answerPlacement !== 'none'}
              <div class="eh-exp-row">
                <label class="eh-exp-row-label" for="ehExpAnalysis">附带解析</label>
                <AppleSwitch
                  id="ehExpAnalysis"
                  checked={options.includeAnalysis}
                  onChange={(next) => (options = { ...options, includeAnalysis: next })}
                />
              </div>

              <div class="eh-exp-row">
                <span>简答 / 应用形式</span>
                <div class="eh-exp-seg">
                  {#each ANSWER_FORMAT_ITEMS as item (item.id)}
                    <button
                      type="button"
                      class="eh-exp-seg-btn"
                      class:is-active={options.answerFormat === item.id}
                      onclick={() => (options = { ...options, answerFormat: item.id })}
                    >
                      {item.label}
                    </button>
                  {/each}
                </div>
              </div>
            {/if}

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpMeta">显示考点 / 章节 / 来源</label>
              <AppleSwitch
                id="ehExpMeta"
                checked={options.includeMeta}
                onChange={(next) => (options = { ...options, includeMeta: next })}
              />
            </div>

            {#if options.scope === 'mock-paper' || options.preset === 'mock-review'}
              <div class="eh-exp-row">
                <label class="eh-exp-row-label" for="ehExpUserRec">附带作答与得分记录</label>
                <AppleSwitch
                  id="ehExpUserRec"
                  checked={options.includeUserRecord}
                  onChange={(next) => (options = { ...options, includeUserRecord: next })}
                />
              </div>
            {/if}

            {#if !options.pairExport}
              <div class="eh-exp-row">
                <label class="eh-exp-row-label" for="ehExpHeaderInfo">卷首姓名 / 学号 / 得分栏</label>
                <AppleSwitch
                  id="ehExpHeaderInfo"
                  checked={options.showHeaderInfoLine}
                  onChange={(next) => (options = { ...options, showHeaderInfoLine: next })}
                />
              </div>
            {/if}

            {#if options.scope !== 'mock-paper'}
              <div class="eh-exp-row">
                <span>大题分组</span>
                <div class="eh-exp-seg">
                  {#each GROUP_BY_ITEMS as g (g.id)}
                    <button
                      type="button"
                      class="eh-exp-seg-btn"
                      class:is-active={options.groupBy === g.id}
                      onclick={() => (options = { ...options, groupBy: g.id })}
                    >
                      {g.label}
                    </button>
                  {/each}
                </div>
              </div>
            {/if}

            {#if isPaperFormat}
              <div class="eh-exp-row">
                <span>纸面字号</span>
                <div class="eh-exp-seg">
                  {#each FONT_SIZE_ITEMS as fs (fs.id)}
                    <button
                      type="button"
                      class="eh-exp-seg-btn"
                      class:is-active={options.fontSize === fs.id}
                      onclick={() => (options = { ...options, fontSize: fs.id })}
                    >
                      {fs.label}
                    </button>
                  {/each}
                </div>
              </div>
            {/if}
          </section>

          <!-- 6. 打乱与种子（带答案自动重映射） -->
          <section class="eh-exp-sec">
            <div class="eh-exp-label">随机打乱与种子</div>

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpShuffleQ">打乱题目顺序</label>
              <AppleSwitch
                id="ehExpShuffleQ"
                checked={options.shuffleQuestions}
                onChange={(next) => (options = { ...options, shuffleQuestions: next })}
              />
            </div>

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpShuffleOpt">打乱选项（答案自动重映射）</label>
              <AppleSwitch
                id="ehExpShuffleOpt"
                checked={options.shuffleOptions}
                onChange={(next) => (options = { ...options, shuffleOptions: next })}
              />
            </div>

            {#if options.shuffleQuestions || options.shuffleOptions}
              <div class="eh-exp-seed-row">
                <label class="eh-exp-sublabel" for="ehExportSeed">随机种子</label>
                <div class="flex items-center gap-1.5">
                  <input
                    id="ehExportSeed"
                    type="text"
                    class="eh-input eh-exp-seed-input"
                    maxlength={16}
                    value={options.seed}
                    oninput={(e) =>
                      (options = {
                        ...options,
                        seed: e.currentTarget.value.trim().toUpperCase() || 'A1B2C3',
                      })}
                  />
                  <button
                    type="button"
                    class="btn btn-sm"
                    onclick={() => (options = { ...options, seed: generateRandomSeed() })}
                  >
                    换一个
                  </button>
                </div>
              </div>
            {/if}
          </section>
        {:else}
          <!-- Anki 专属选项 -->
          <section class="eh-exp-sec">
            <div class="eh-exp-label">Anki 卡片设置</div>

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpAnkiCloze">填空题转 Cloze 挖空卡</label>
              <AppleSwitch
                id="ehExpAnkiCloze"
                checked={options.ankiClozeForBlank}
                onChange={(next) => (options = { ...options, ankiClozeForBlank: next })}
              />
            </div>

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpAnkiAnalysis">背面附带完整解析</label>
              <AppleSwitch
                id="ehExpAnkiAnalysis"
                checked={options.ankiIncludeAnalysis}
                onChange={(next) => (options = { ...options, ankiIncludeAnalysis: next })}
              />
            </div>

            <div class="eh-exp-row">
              <span>简答 / 应用形式</span>
              <div class="eh-exp-seg">
                {#each ANSWER_FORMAT_ITEMS as item (item.id)}
                  <button
                    type="button"
                    class="eh-exp-seg-btn"
                    class:is-active={options.answerFormat === item.id}
                    onclick={() => (options = { ...options, answerFormat: item.id })}
                  >
                    {item.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="eh-exp-row">
              <label class="eh-exp-row-label" for="ehExpAnkiShuffleOpt">打乱选项顺序</label>
              <AppleSwitch
                id="ehExpAnkiShuffleOpt"
                checked={options.shuffleOptions}
                onChange={(next) => (options = { ...options, shuffleOptions: next })}
              />
            </div>

            <p class="eh-exp-desc">
              每张卡片自动写入固定 GUID（绑定题号防重）、MathJax 公式定界符 <code>\(…\)</code> 与分层标签。
            </p>
          </section>
        {/if}
      </aside>

      <!-- 右侧实时预览区（PDF/Word 纯白 A4 纸 / Markdown & TXT 源码 / Anki 5 列校验表） -->
      <section
        class="eh-export-preview"
        class:is-mobile-hidden={mobilePane !== 'preview'}
        aria-label="导出内容实时预览"
      >
        <div class="eh-exp-preview-bar">
          <div class="eh-exp-filename" title={previewFileName}>
            {previewFileName || '未选择题库'}
          </div>

          <div class="eh-exp-preview-tools">
            {#if pairedIRs}
              <div class="eh-exp-seg">
                <button
                  type="button"
                  class="eh-exp-seg-btn"
                  class:is-active={pairPreviewTab === 'blank'}
                  onclick={() => (pairPreviewTab = 'blank')}
                >
                  空白卷
                </button>
                <button
                  type="button"
                  class="eh-exp-seg-btn"
                  class:is-active={pairPreviewTab === 'answer'}
                  onclick={() => (pairPreviewTab = 'answer')}
                >
                  答案卷
                </button>
              </div>
            {/if}

            {#if isPaperFormat && activePreviewIR && activePreviewIR.flatItems.length > 0}
              <span class="eh-exp-stat-note">约 {estimatedPages} 页</span>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                onclick={() => (paperZoomMode = paperZoomMode === 'fit' ? 'actual' : 'fit')}
              >
                {paperZoomMode === 'fit' ? `${Math.round(paperScale * 100)}%` : '100%'}
              </button>
              {#if activePreviewIR.flatItems.length > PREVIEW_SOFT_CAP}
                <button
                  type="button"
                  class="btn btn-sm btn-ghost"
                  onclick={() => (previewShowAll = !previewShowAll)}
                >
                  {previewShowAll ? `仅看前 ${PREVIEW_SOFT_CAP} 题` : `展开全部 ${activePreviewIR.flatItems.length} 题`}
                </button>
              {/if}
            {:else if isSourceTextFormat && sourcePreviewText}
              <span class="eh-exp-stat-note">
                {sourcePreviewText.length.toLocaleString()} 字
              </span>
              <button type="button" class="btn btn-sm" onclick={() => void handleCopySource()}>
                复制全文
              </button>
            {:else if isAnkiFormat && ankiResult}
              <span class="eh-exp-stat-note">
                Basic {ankiResult.basicCount} · Cloze {ankiResult.clozeCount}
                {#if ankiResult.imageCount > 0} · 图 {ankiResult.imageCount}{/if}
              </span>
              <div class="eh-exp-seg">
                <button
                  type="button"
                  class="eh-exp-seg-btn"
                  class:is-active={ankiPreviewTab === 'table'}
                  onclick={() => (ankiPreviewTab = 'table')}
                >
                  校验表
                </button>
                <button
                  type="button"
                  class="eh-exp-seg-btn"
                  class:is-active={ankiPreviewTab === 'raw'}
                  onclick={() => (ankiPreviewTab = 'raw')}
                >
                  TSV
                </button>
              </div>
            {/if}
          </div>
        </div>

        <div class="eh-exp-preview-stage" bind:this={previewViewportEl}>
          {#if bankLoading || (open && !previewReady)}
            <div class="eh-exp-empty">{bankLoading ? '正在加载题库内容…' : '正在准备预览…'}</div>
          {:else if bankError}
            <div class="eh-exp-empty is-error">{bankError}</div>
          {:else if !activePreviewIR || activePreviewIR.flatItems.length === 0}
            <div class="eh-exp-empty">
              <p class="font-semibold">当前范围内暂无可导出的题目</p>
              <p class="text-xs" style="color: var(--text-3);">
                请切换范围（例如「整库」）或放宽章节、考点与题型限制。
              </p>
            </div>
          {:else if isPaperFormat}
            <!-- 纯白不透明 A4 预览纸面（与打印同 DOM） -->
            <div
              class="eh-exp-a4-frame"
              style={`width: ${Math.round(A4_WIDTH_PX * paperScale)}px; height: ${Math.round(naturalPaperHeight * paperScale)}px;`}
            >
              <div
                class="eh-exp-a4-sheet"
                style={`transform: scale(${paperScale});`}
              >
                <ExportPaperView
                  ir={activePreviewIR}
                  maxPreviewItems={previewShowAll ? undefined : previewRenderCap}
                  bind:paperEl={previewPaperEl}
                />
              </div>
            </div>
          {:else if isSourceTextFormat}
            <pre class="eh-exp-source-pre"><code>{sourcePreviewText}</code></pre>
          {:else if isAnkiFormat && ankiResult}
            {#if ankiResult.warnings.length > 0}
              <div class="eh-exp-anki-warn" role="status">
                {ankiResult.warnings[0]}
              </div>
            {/if}
            {#if ankiPreviewTab === 'raw'}
              <pre class="eh-exp-source-pre"><code>{ankiResult.tsv}</code></pre>
            {:else}
              <div class="eh-exp-anki-table-wrap">
                <table class="eh-exp-anki-table">
                  <thead>
                    <tr>
                      <th>GUID</th>
                      <th>牌型</th>
                      <th>正面 (Front / Text)</th>
                      <th>背面 (Back / Extra)</th>
                      <th>标签 (Tags)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each ankiResult.rows.slice(0, previewShowAll ? ankiResult.rows.length : 80) as row (row.guid)}
                      <tr class:has-warn={Boolean(row.warning)}>
                        <td class="is-mono">{row.guid}</td>
                        <td>
                          <span class="eh-exp-anki-badge" class:is-cloze={row.noteType === 'Cloze'}>
                            {row.noteType}
                          </span>
                        </td>
                        <td class="is-clip" title={row.frontPreview}>{row.frontPreview}</td>
                        <td class="is-clip" title={row.backPreview}>{row.backPreview}</td>
                        <td class="is-tags" title={row.tags}>{row.tags}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
                {#if !previewShowAll && ankiResult.rows.length > 80}
                  <div class="eh-exp-anki-more">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onclick={() => (previewShowAll = true)}
                    >
                      展开其余 {ankiResult.rows.length - 80} 行校验记录
                    </button>
                  </div>
                {/if}
              </div>
            {/if}
          {/if}
        </div>
      </section>
    </div>

    <!-- 底部操作栏 -->
    <footer class="eh-export-foot">
      <div class="eh-export-foot-left">
        {#if exportError}
          <span class="eh-exp-error" role="alert">{exportError}</span>
        {:else if exportStatusNotice}
          <span class="eh-exp-status-ok" role="status" aria-live="polite">{exportStatusNotice}</span>
        {:else if options.format === 'print-pdf' || context.triggeredByPrintShortcut}
          <button
            type="button"
            class="eh-exp-native-print-link"
            onclick={handleNativeBrowserPrint}
          >
            仍需直接打印当前网页？调用浏览器原生打印
          </button>
        {:else if mainIR}
          <span class="eh-exp-foot-hint">
            {options.format === 'docx'
              ? '含原生 Word 公式与规范中英字体'
              : options.format === 'anki-apkg'
                ? '本地打包 .apkg（含图片媒体，零外部 CDN）'
                : '纯本地生成，零上传'}
          </span>
        {/if}
      </div>

      <div class="eh-export-foot-actions">
        <button type="button" class="btn" onclick={requestClose}>取消</button>
        {#if isSourceTextFormat || options.format === 'anki-tsv'}
          <button
            type="button"
            class="btn"
            disabled={!mainIR || mainIR.flatItems.length === 0}
            onclick={() => void handleCopySource()}
          >
            复制
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-primary"
          disabled={exporting || bankLoading || !mainIR || mainIR.flatItems.length === 0}
          onclick={() => void handleExecuteExport()}
        >
          {primaryCtaLabel}
        </button>
      </div>
    </footer>
  </div>
</dialog>

<!-- 仅点击打印/PDF 时瞬间挂载的全量无截断纸面节点，避免大题库平时预览卡顿 -->
{#if printMountActive && mainIR}
  <div class="eh-exp-print-staging" aria-hidden="true">
    {#if pairedIRs}
      <ExportPaperView ir={pairedIRs.blankIR} bind:paperEl={printPrimaryEl} />
      <ExportPaperView ir={pairedIRs.answerIR} bind:paperEl={printSecondaryEl} />
    {:else}
      <ExportPaperView ir={mainIR} bind:paperEl={printPrimaryEl} />
    {/if}
  </div>
{/if}
