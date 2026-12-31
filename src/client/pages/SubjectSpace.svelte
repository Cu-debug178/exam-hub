<script lang="ts">
  import type {
    ExamBank,
    FilterQuestionType,
    MockSourceConfig,
    StudyMode,
  } from '../../shared/types';
  import {
    AUTHORITATIVE_MOCK_ID,
    cancelBankIntentPrefetch,
    capCountToBank,
    computeBankTypeStats,
    computeSubjectStats,
    getCachedExamBank,
    loadExamBankById,
    pickBookColor,
    prefetchBankOnIntent,
    QUESTION_TYPE_BOOK_COLORS,
    QUESTION_TYPE_BOOK_ORDER,
    QUESTION_TYPE_RAW_ORDER,
    QUESTION_TYPE_FULL_LABELS,
    QUESTION_TYPE_LABELS,
    scheduleIdleSubjectPreload,
    type CatalogBankEntry,
    type CatalogSubject,
    type ProgressStats,
  } from '../lib/banks';
  import {
    collectTopicsFromBanks,
    evaluateMockPool,
    getDefaultMockSourcePref,
    loadSubjectMockSourcePref,
    saveSubjectMockSourcePref,
  } from '../lib/mock-sources';
  import {
    getModKeyLabel,
    shouldIgnoreCustomContextMenu,
    type ExportContextMenuRequest,
    type ExportOpenOverrides,
  } from '../lib/export/discoverability';
  import { exportSelectionType } from '../lib/question-types';
  import { closeDialog, openDialog, showToast, wireDialog } from '../lib/modern-ui';
  import {
    getMockPaperAnsweredCount,
    getMockPaperProgressPct,
    mockPaperStore,
    type SavedMockPaper,
  } from '../stores/mock-papers.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import { studyLabelStore } from '../stores/study-labels.svelte';
  import { localLibraryStore } from '../stores/local-library.svelte';
  import { featureStore } from '../lib/features.svelte';
  import type { SharedBankSummary } from '../../shared/types';
  import type { LocalBook } from '../lib/local-library';
  import { onMount } from 'svelte';

  export interface GenerateMockPayload {
    blueprintBankId: string;
    sourceBanks: ExamBank[];
    disabledTopics: string[];
  }

  interface Props {
    subject: CatalogSubject;
    serverDefaultMockSource?: MockSourceConfig | null;
    sharedBanks?: SharedBankSummary[];
    onOpenFullBank: (bankId: string, mode?: StudyMode) => void;
    onOpenTypeBook: (bankId: string, type: FilterQuestionType) => void;
    onOpenStudyLabel: (bankId: string, labelId: string) => void;
    onOpenLocalBank?: (localExamId: string, title: string) => void;
    onOpenSharedBank?: (bankId: string, subjectId: string) => void;
    onOpenImport?: (placement: 'subject' | 'lowWeight', subjectId: string) => void;
    onGenerateMockPaper: (payload: GenerateMockPayload) => void;
    onOpenSavedMockPaper: (paper: SavedMockPaper) => void;
    onStartPresetPaper: (bankId: string, presetId: string) => void;
    onResumeLast: (examId: string, mode: StudyMode, qid: string | null) => void;
    onOpenPk?: (bankId: string | null) => void;
    onOpenContextMenu?: (req: ExportContextMenuRequest) => void;
  }

  let {
    subject,
    serverDefaultMockSource = null,
    sharedBanks = [],
    onOpenFullBank,
    onOpenTypeBook,
    onOpenStudyLabel,
    onOpenLocalBank,
    onOpenSharedBank,
    onOpenImport,
    onGenerateMockPaper,
    onOpenSavedMockPaper,
    onStartPresetPaper,
    onResumeLast,
    onOpenPk,
    onOpenContextMenu,
  }: Props = $props();

  const subjectLocalBooks = $derived(localLibraryStore.forPlacement('subject', subject.id));
  const lowWeightLocalBooks = $derived(localLibraryStore.forPlacement('lowWeight', subject.id));
  const subjectSharedBanks = $derived(sharedBanks.filter((b) => b.subjectId === subject.id));
  async function removeSubjectLocal(book: LocalBook) {
    if (!confirm(`确定从本机移除「${book.title}」吗？`)) return;
    await localLibraryStore.remove(book.key);
    showToast(`已移除本地题库「${book.title}」`);
  }
  onMount(() => {
    if (!localLibraryStore.loaded) void localLibraryStore.refresh();
  });

  const modKey = getModKeyLabel();

  function openBookContextMenu(
    e: MouseEvent,
    label: string,
    overrides: ExportOpenOverrides,
    mistakeCount = 0
  ) {
    if (!onOpenContextMenu || shouldIgnoreCustomContextMenu(e)) return;
    e.preventDefault();
    onOpenContextMenu({
      x: e.clientX,
      y: e.clientY,
      label,
      overrides,
      mistakeCount,
    });
  }

  let loadedBanks = $state<Record<string, ExamBank>>({});
  let selectedBankId = $state<string | null>(null);
  let generating = $state(false);
  let previewOpen = $state(false);
  let topicsExpanded = $state(false);
  let mockBanksLoading = $state(false);
  let mockBankLoadError = $state<string | null>(null);
  let deleteTarget = $state<SavedMockPaper | null>(null);

  let mockEnabledBankIds = $state<string[]>([]);
  let mockDisabledTopics = $state<string[]>([]);

  let previewDialogEl = $state<HTMLDialogElement | null>(null);
  let deleteDialogEl = $state<HTMLDialogElement | null>(null);

  // Authoritative mock bank (if present) stays #1 per product rules.
  let authoritativeMockBank = $derived<CatalogBankEntry | null>(
    subject.banks.find((b) => b.id === AUTHORITATIVE_MOCK_ID) ?? null
  );
  // 低权重题库（可能考可能不考）不进主书架，统一放页面最下方栏目；考完再清理。
  let lowWeightBanks = $derived<CatalogBankEntry[]>(
    subject.banks.filter((b) => b.lowWeight && b.id !== AUTHORITATIVE_MOCK_ID)
  );
  let regularBanks = $derived<CatalogBankEntry[]>(
    subject.banks.filter((b) => b.id !== AUTHORITATIVE_MOCK_ID && !b.lowWeight)
  );
  // Official blueprint holder (defaults to the first `hasExamBlueprint` bank in this subject).
  let blueprintBankEntry = $derived<CatalogBankEntry | null>(
    subject.banks.find((b) => b.hasExamBlueprint) ?? regularBanks[0] ?? subject.banks[0] ?? null
  );
  // Currently active bank shown on the 题库书架 (allows switching between e.g. sqt-401 & sqt-chapter-supp).
  let activeBankEntry = $derived<CatalogBankEntry | null>(
    (selectedBankId ? regularBanks.find((b) => b.id === selectedBankId) : null) ??
      blueprintBankEntry ??
      regularBanks[0] ??
      subject.banks[0] ??
      null
  );

  let loadedActiveBank = $derived<ExamBank | null>(
    activeBankEntry ? (loadedBanks[activeBankEntry.id] ?? null) : null
  );
  let loadedBlueprintBank = $derived<ExamBank | null>(
    blueprintBankEntry ? (loadedBanks[blueprintBankEntry.id] ?? null) : null
  );

  let labelBooks = $derived.by(() => {
    const bank = loadedActiveBank;
    if (!bank) return [];
    const qids = new Set(bank.questions.map((q) => q.id));
    return [...studyLabelStore.booksFor(bank.id)].flatMap(([labelId, linkedIds]) => {
      const label = studyLabelStore.byId.get(labelId);
      if (!label) return [];
      let count = 0;
      let answered = 0;
      for (const qid of linkedIds) {
        if (!qids.has(qid)) continue;
        count++;
        if (syncStore.getQuestionState(bank.id, qid)) answered++;
      }
      // 标签继续留在选择列表。没有现存题目时，书架不显示空书。
      return count ? [{ ...label, count, answered, pct: Math.round(answered * 100 / count) }] : [];
    }).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
  });

  async function ensureBanksLoaded(bankIds: readonly string[]): Promise<void> {
    const missing = bankIds.filter((id) => !loadedBanks[id]);
    if (missing.length === 0) return;
    mockBanksLoading = true;
    mockBankLoadError = null;
    try {
      const results = await Promise.all(
        missing.map(async (id) => {
          const cached = getCachedExamBank(id);
          return cached ?? (await loadExamBankById(id));
        })
      );
      const next = { ...loadedBanks };
      for (const b of results) {
        next[b.id] = b;
      }
      loadedBanks = next;
    } catch (err) {
      mockBankLoadError = err instanceof Error ? err.message : '题库加载失败，请重试';
    } finally {
      mockBanksLoading = false;
    }
  }

  // Hydrate persisted mock source toggles whenever the active subject changes.
  $effect(() => {
    const subj = subject;
    const pref = loadSubjectMockSourcePref(subj, serverDefaultMockSource);
    mockEnabledBankIds = pref.enabledBankIds;
    mockDisabledTopics = pref.disabledTopics;
    if (selectedBankId && !subj.banks.some((b) => b.id === selectedBankId)) {
      selectedBankId = null;
    }
  });

  // Lazily load active bank + blueprint bank so per-type books & blueprint metadata stay accurate,
  // then schedule P3 idle serial preloading for remaining sibling banks in this subject.
  $effect(() => {
    const subj = subject;
    const idsToLoad = new Set<string>();
    if (activeBankEntry) idsToLoad.add(activeBankEntry.id);
    if (blueprintBankEntry) idsToLoad.add(blueprintBankEntry.id);
    if (idsToLoad.size === 0) return;

    let cancelled = false;
    const targets = Array.from(idsToLoad).filter((id) => !loadedBanks[id]);
    if (targets.length === 0) {
      scheduleIdleSubjectPreload(subj, Array.from(idsToLoad));
      return;
    }

    void Promise.all(
      targets.map(async (id) => {
        const cached = getCachedExamBank(id);
        return cached ?? (await loadExamBankById(id, undefined, { isPreload: true }));
      })
    )
      .then((banks) => {
        if (cancelled) return;
        const next = { ...loadedBanks };
        for (const bank of banks) {
          next[bank.id] = bank;
        }
        loadedBanks = next;
        scheduleIdleSubjectPreload(subj, Array.from(idsToLoad));
      })
      .catch(() => {
        // Catalog metadata still renders all type books without layout shift even if offline.
      });

    return () => {
      cancelled = true;
    };
  });

  // Wire & sync Blueprint Preview native <dialog>
  $effect(() => {
    const dlg = previewDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (previewOpen && !dlg.open) {
      openDialog(dlg);
    } else if (!previewOpen && dlg.open) {
      void closeDialog(dlg);
    }
  });

  // Wire & sync Delete Confirmation native <dialog>
  $effect(() => {
    const dlg = deleteDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (deleteTarget && !dlg.open) {
      openDialog(dlg);
    } else if (!deleteTarget && dlg.open) {
      void closeDialog(dlg);
    }
  });

  let subjectStats = $derived(
    computeSubjectStats(subject, (id) => syncStore.getExamStats(id))
  );

  let activeBankStats = $derived.by<ProgressStats>(() => {
    const entry = activeBankEntry;
    if (!entry) return { total: 0, answered: 0, correct: 0, mistakes: 0, mastered: 0, pct: 0 };
    const s = syncStore.getExamStats(entry.id);
    const total = Math.max(1, entry.questionCount);
    const answered = capCountToBank(s.answered, entry.questionCount);
    return {
      total: entry.questionCount,
      answered,
      // 与 computeSubjectStats 同口径封顶，孤儿状态记录不让计数超总数。
      correct: Math.min(answered, s.correct),
      mistakes: capCountToBank(s.mistakes, entry.questionCount),
      mastered: capCountToBank(s.mastered, entry.questionCount),
      pct: Math.min(100, Math.round((answered / total) * 100)),
    };
  });

  let perTypeStats = $derived.by(() => {
    if (!loadedActiveBank || loadedActiveBank.id !== activeBankEntry?.id) return null;
    return computeBankTypeStats(loadedActiveBank, (examId, qid) =>
      syncStore.getQuestionState(examId, qid)
    );
  });

  // Build ordered per-type book descriptors from catalog metadata (immediate, zero CLS) + live stats.
  let typeBooks = $derived.by(() => {
    const entry = activeBankEntry;
    if (!entry)
      return [] as Array<{
        type: FilterQuestionType;
        title: string;
        count: number;
        answered: number;
        pct: number;
        color: string;
      }>;
    const list: Array<{
      type: FilterQuestionType;
      title: string;
      count: number;
      answered: number;
      pct: number;
      color: string;
    }> = [];

    for (const qType of QUESTION_TYPE_BOOK_ORDER) {
      const live = perTypeStats?.[qType];
      const count = live ? live.total : (entry.typeCounts?.[qType] ?? 0);
      if (count <= 0) continue;
      list.push({
        type: qType,
        title: QUESTION_TYPE_FULL_LABELS[qType],
        count,
        answered: live?.answered ?? 0,
        pct: live?.pct ?? 0,
        color: QUESTION_TYPE_BOOK_COLORS[qType],
      });
    }
    return list;
  });

  let hasBlueprint = $derived(
    Boolean(
      blueprintBankEntry?.hasExamBlueprint ||
        (loadedBlueprintBank?.examBlueprint && loadedBlueprintBank.examBlueprint.sections.length > 0)
    )
  );

  let blueprint = $derived(loadedBlueprintBank?.examBlueprint ?? null);

  let blueprintQuestionCount = $derived.by(() => {
    if (!blueprint) return 0;
    return blueprint.sections.reduce((acc, s) => acc + s.count, 0);
  });

  // Preserve catalog bank order (blueprint bank first) so `keepOrder` linked items stay stable.
  let checkedLoadedBanks = $derived.by(() => {
    const enabledSet = new Set(mockEnabledBankIds);
    const out: ExamBank[] = [];
    for (const entry of subject.banks) {
      if (!enabledSet.has(entry.id)) continue;
      const loaded = loadedBanks[entry.id];
      if (loaded) out.push(loaded);
    }
    return out;
  });

  let hasUnloadedCheckedBank = $derived(
    mockEnabledBankIds.some((id) => !loadedBanks[id])
  );

  let availableTopics = $derived(collectTopicsFromBanks(checkedLoadedBanks));

  let disabledTopicSet = $derived(new Set(mockDisabledTopics));

  let enabledTopicCount = $derived(
    availableTopics.filter((t) => !disabledTopicSet.has(t.topic)).length
  );

  let poolEvaluation = $derived(
    evaluateMockPool(blueprint, checkedLoadedBanks, mockDisabledTopics)
  );

  let typeCountChips = $derived.by(() => {
    const list: Array<{ type: FilterQuestionType; label: string; count: number }> = [];
    // 模拟卷蓝图按原始题型组卷，连线归 blank，不单列 chip。
    for (const qType of QUESTION_TYPE_RAW_ORDER) {
      const c = poolEvaluation.typeCounts[qType];
      const neededInBlueprint = blueprint?.sections.some((s) => s.type === qType) ?? false;
      if (c > 0 || neededInBlueprint) {
        list.push({ type: qType, label: QUESTION_TYPE_LABELS[qType], count: c });
      }
    }
    return list;
  });

  let savedPapers = $derived(mockPaperStore.listBySubject(subject.id));
  // Fixed teacher-issued papers shipped with the blueprint bank (exact order for everyone).
  let presetPapers = $derived(loadedBlueprintBank?.presetPapers ?? []);
  function presetAttempt(presetId: string): SavedMockPaper | null {
    return (
      savedPapers.find((p) => p.presetId === presetId && !p.submitted) ??
      savedPapers.find((p) => p.presetId === presetId) ??
      null
    );
  }
  // Preset attempts live on their preset card, not in the generated-papers shelf.
  let generatedPapers = $derived(savedPapers.filter((p) => !p.presetId));

  let subjectResumeAnchor = $derived.by(() => {
    const { lastExamId, lastMode, lastQid } = syncStore.settings;
    if (!lastExamId) return null;
    const belongs = subject.banks.some((b) => b.id === lastExamId);
    if (!belongs) return null;
    return {
      examId: lastExamId,
      mode: lastMode ?? 'practice',
      qid: lastQid,
    };
  });


  function formatShortTime(ts: number): string {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const min = String(d.getMinutes()).padStart(2, '0');
      return `${mm}/${dd} ${hh}:${min}`;
    } catch {
      return '';
    }
  }

  function persistMockPrefs(nextBankIds: string[], nextDisabledTopics: string[]) {
    mockEnabledBankIds = nextBankIds;
    mockDisabledTopics = nextDisabledTopics;
    saveSubjectMockSourcePref(subject.id, {
      enabledBankIds: nextBankIds,
      disabledTopics: nextDisabledTopics,
    });
  }

  function toggleMockBank(bankId: string) {
    const exists = mockEnabledBankIds.includes(bankId);
    const nextIds = exists
      ? mockEnabledBankIds.filter((id) => id !== bankId)
      : [...mockEnabledBankIds, bankId];
    persistMockPrefs(nextIds, mockDisabledTopics);
    if (!exists && !loadedBanks[bankId]) {
      void ensureBanksLoaded([bankId]);
    }
  }

  function toggleMockTopic(topic: string) {
    const isDisabled = disabledTopicSet.has(topic);
    const nextDisabled = isDisabled
      ? mockDisabledTopics.filter((t) => t !== topic)
      : [...mockDisabledTopics, topic];
    persistMockPrefs(mockEnabledBankIds, nextDisabled);
  }

  function selectAllMockTopics() {
    persistMockPrefs(mockEnabledBankIds, []);
  }

  function clearAllMockTopics() {
    persistMockPrefs(
      mockEnabledBankIds,
      availableTopics.map((t) => t.topic)
    );
  }

  function resetMockSourcesToDefault() {
    const def = getDefaultMockSourcePref(subject, serverDefaultMockSource);
    persistMockPrefs(def.enabledBankIds, def.disabledTopics);
    void ensureBanksLoaded(def.enabledBankIds);
  }

  async function handleOpenMockPreview() {
    if (!blueprintBankEntry) return;
    const toLoad = Array.from(new Set([blueprintBankEntry.id, ...mockEnabledBankIds]));
    await ensureBanksLoaded(toLoad);
    if (!loadedBanks[blueprintBankEntry.id]?.examBlueprint?.sections.length) {
      showToast('当前题库暂未配置模拟卷蓝图');
      return;
    }
    previewOpen = true;
  }

  function handleConfirmGenerate() {
    if (!blueprintBankEntry || generating || mockBanksLoading || hasUnloadedCheckedBank) return;
    if (!poolEvaluation.canGenerate) {
      showToast('当前题池数量不足，请勾选更多题库或章节');
      return;
    }
    generating = true;
    previewOpen = false;
    if (previewDialogEl?.open) {
      void closeDialog(previewDialogEl);
    }
    onGenerateMockPaper({
      blueprintBankId: blueprintBankEntry.id,
      sourceBanks: checkedLoadedBanks,
      disabledTopics: [...mockDisabledTopics],
    });
    generating = false;
  }

  function confirmDeletePaper() {
    if (!deleteTarget) return;
    const title = deleteTarget.title;
    const removed = mockPaperStore.remove(deleteTarget.id);
    deleteTarget = null;
    if (deleteDialogEl?.open) {
      void closeDialog(deleteDialogEl);
    }
    if (removed) showToast(`已删除「${title}」`);
  }

  function requestClosePreview() {
    if (previewDialogEl?.open) void closeDialog(previewDialogEl);
    else previewOpen = false;
  }

  function requestCloseDelete() {
    if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
    else deleteTarget = null;
  }
</script>

<main class="page-container page-subject" id="main-content">
  <!-- 科目顶部精炼信息头（零嵌套卡片，纯粹排版层级与留白） -->
  <header class="subject-hero">
    <div class="subject-hero-top">
      <h1
        class="subject-hero-title"
        data-eh-edit="L2"
        data-eh-target-type="subject"
        data-eh-target-key={subject.id}
        data-eh-field="name"
        data-eh-label="修改科目名称"
        data-eh-default={subject.name}
      >{subject.name}</h1>

      <div class="subject-hero-actions">
        {#if subjectResumeAnchor && subjectResumeAnchor.mode !== 'mock'}
          <button
            type="button"
            class="btn btn-sm"
            onpointerenter={(e) => {
              if (e.pointerType === 'mouse') prefetchBankOnIntent(subjectResumeAnchor.examId, 'hover');
            }}
            onpointerleave={() => cancelBankIntentPrefetch(subjectResumeAnchor.examId)}
            onpointerdown={() => prefetchBankOnIntent(subjectResumeAnchor.examId, 'press')}
            onclick={() =>
              onResumeLast(
                subjectResumeAnchor.examId,
                subjectResumeAnchor.mode,
                subjectResumeAnchor.qid
              )}
          >
            继续上次 →
          </button>
        {/if}
        {#if onOpenPk && activeBankEntry}
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => onOpenPk(activeBankEntry.id)}
          >
            联机 PK
          </button>
        {/if}
      </div>
    </div>

    <div class="subject-metrics" aria-label="科目学习概览">
      <span class="subject-metric">
        总进度 <strong>{subjectStats.pct}%</strong>
      </span>
      <span class="subject-metric">
        已做 <strong>{subjectStats.answered}</strong> / {subjectStats.total}
      </span>
      <span class="subject-metric">
        已掌握 <strong class="is-green">{subjectStats.mastered}</strong>
      </span>
    </div>
  </header>

  <!-- 书架一：全量题库（首位） + 每个题型独立成书；多题库科目支持切换 -->
  <section class="shelf-group" aria-labelledby="shelf-banks-heading">
    <div class="shelf-group-head">
      <h2 id="shelf-banks-heading" class="shelf-group-title">题库书架</h2>
      <span class="shelf-sub">{(activeBankEntry ? 3 + typeBooks.length + labelBooks.length : 0) + (authoritativeMockBank ? 1 : 0)} 本</span>
    </div>

    {#if regularBanks.length > 1}
      <div class="bank-switcher-bar" role="tablist" aria-label="切换当前题库">
        {#each regularBanks as b (b.id)}
          {@const isSelected = activeBankEntry?.id === b.id}
          <button
            type="button"
            role="tab"
            class="bank-switch-pill"
            class:is-active={isSelected}
            aria-selected={isSelected}
            onpointerenter={(e) => {
              if (e.pointerType === 'mouse') prefetchBankOnIntent(b.id, 'hover');
            }}
            onpointerleave={() => cancelBankIntentPrefetch(b.id)}
            onpointerdown={() => prefetchBankOnIntent(b.id, 'press')}
            onclick={() => (selectedBankId = b.id)}
          >
            <span class="truncate">{b.title}</span>
            <span class="bank-switch-count">{b.questionCount} 题</span>
          </button>
        {/each}
      </div>
    {/if}

    <div class="bookshelf-grid">
      {#if authoritativeMockBank}
        {@const authStats = syncStore.getExamStats(authoritativeMockBank.id)}
        {@const authPct = Math.min(
          100,
          Math.round((authStats.answered / Math.max(1, authoritativeMockBank.questionCount)) * 100)
        )}
        <div class="book-slot book-stagger book-c-ochre" style="--stagger-i: 0;">
          <button
            type="button"
            class="book-cover"
            onpointerenter={(e) => {
              if (e.pointerType === 'mouse') prefetchBankOnIntent(authoritativeMockBank.id, 'hover');
            }}
            onpointerleave={() => cancelBankIntentPrefetch(authoritativeMockBank.id)}
            onpointerdown={() => prefetchBankOnIntent(authoritativeMockBank.id, 'press')}
            onclick={() => onOpenFullBank(authoritativeMockBank.id, 'practice')}
            oncontextmenu={(e) =>
              openBookContextMenu(
                e,
                authoritativeMockBank.title,
                { initialBankId: authoritativeMockBank.id, initialScope: 'bank' },
                capCountToBank(authStats.mistakes, authoritativeMockBank.questionCount)
              )}
          >
            <span class="book-ribbon">权威模拟</span>
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">{authoritativeMockBank.title}</span>
            <span class="book-cover-meta">{authoritativeMockBank.questionCount} 题</span>
            <span class="visually-hidden">，进度 {authPct}%</span>
          </button>
          <div class="book-prog" title={`已做 ${capCountToBank(authStats.answered, authoritativeMockBank.questionCount)}/${authoritativeMockBank.questionCount}`}>
            <progress
              class="eh-progress"
              max="100"
              value={authPct}
              aria-label={`${authoritativeMockBank.title} 进度 ${authPct}%`}
            ></progress>
            <span class="book-prog-pct">{authPct}%</span>
          </div>
        </div>
      {/if}

      {#if activeBankEntry}
        <!-- 第一本：当前所选题库全量入口 -->
        <div
          class="book-slot book-stagger book-c-sage"
          style={`--stagger-i: ${authoritativeMockBank ? 1 : 0};`}
        >
          <button
            type="button"
            class="book-cover"
            onpointerenter={(e) => {
              if (e.pointerType === 'mouse') prefetchBankOnIntent(activeBankEntry.id, 'hover');
            }}
            onpointerleave={() => cancelBankIntentPrefetch(activeBankEntry.id)}
            onpointerdown={() => prefetchBankOnIntent(activeBankEntry.id, 'press')}
            onclick={() => onOpenFullBank(activeBankEntry.id, 'practice')}
            oncontextmenu={(e) =>
              openBookContextMenu(
                e,
                activeBankEntry.title,
                { initialBankId: activeBankEntry.id, initialScope: 'bank' },
                activeBankStats.mistakes
              )}
          >
            <span class="book-ribbon">{activeBankEntry.hasExamBlueprint ? '主库全量' : '补充全量'}</span>
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">
              {regularBanks.length > 1 ? activeBankEntry.title : '全量题库'}
            </span>
            <span class="book-cover-meta">
              {activeBankEntry.questionCount} 题 · 已掌握 {activeBankStats.mastered}
            </span>
            <span class="visually-hidden">，进度 {activeBankStats.pct}%</span>
          </button>
          <div class="book-prog" title={`已做 ${activeBankStats.answered}/${activeBankStats.total}`}>
            <progress
              class="eh-progress"
              max="100"
              value={activeBankStats.pct}
              aria-label={`${activeBankEntry.title} 进度 ${activeBankStats.pct}%`}
            ></progress>
            <span class="book-prog-pct">{activeBankStats.pct}%</span>
          </div>
        </div>

        {#each labelBooks as book, idx (book.id)}
          <div class="book-slot book-stagger book-c-teal" style={'--stagger-i:' + Math.min(idx + (authoritativeMockBank ? 2 : 1), 12)}>
            <button type="button" class="book-cover" onclick={() => onOpenStudyLabel(activeBankEntry.id, book.id)}>
              <span class="book-ribbon">标签</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title" title={book.name}>{book.name}</span>
              <span class="book-cover-meta">{book.count} 题</span>
            </button>
            <div class="book-prog" title={'已做 ' + book.answered + '/' + book.count}>
              <progress class="eh-progress" max="100" value={book.pct} aria-label={book.name + ' 进度 ' + book.pct + '%'}></progress>
              <span class="book-prog-pct">{book.pct}%</span>
            </div>
          </div>
        {/each}

        <!-- 每个题型单独成书 -->
        {#each typeBooks as tb, idx (tb.type)}
          <div
            class={`book-slot book-stagger book-c-${tb.color}`}
            style={`--stagger-i: ${idx + (authoritativeMockBank ? 2 : 1)};`}
          >
            <button
              type="button"
              class="book-cover"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchBankOnIntent(activeBankEntry.id, 'hover');
              }}
              onpointerleave={() => cancelBankIntentPrefetch(activeBankEntry.id)}
              onpointerdown={() => prefetchBankOnIntent(activeBankEntry.id, 'press')}
              onclick={() => onOpenTypeBook(activeBankEntry.id, tb.type)}
              oncontextmenu={(e) =>
                openBookContextMenu(e, `${activeBankEntry.title} · ${tb.title}`, {
                  initialBankId: activeBankEntry.id,
                  initialScope: 'bank',
                  initialTypes: [exportSelectionType(tb.type)],
                })}
            >
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{tb.title}</span>
              <span class="book-cover-meta">{tb.count} 题</span>
              <span class="visually-hidden">，进度 {tb.pct}%</span>
            </button>
            <div class="book-prog" title={`已做 ${tb.answered}/${tb.count}`}>
              <progress
                class="eh-progress"
                max="100"
                value={tb.pct}
                aria-label={`${tb.title} 进度 ${tb.pct}%`}
              ></progress>
              <span class="book-prog-pct">{tb.pct}%</span>
            </div>
          </div>
        {/each}

        <!-- 未做过的题：一本书，只含一次也没有做过的题，做完自动减少 -->
        {@const undoneCount = Math.max(0, activeBankEntry.questionCount - activeBankStats.answered)}
        <div
          class="book-slot book-stagger book-c-teal"
          style={`--stagger-i: ${typeBooks.length + (authoritativeMockBank ? 2 : 1)};`}
        >
          <button
            type="button"
            class="book-cover"
            onpointerenter={(e) => {
              if (e.pointerType === 'mouse') prefetchBankOnIntent(activeBankEntry.id, 'hover');
            }}
            onpointerleave={() => cancelBankIntentPrefetch(activeBankEntry.id)}
            onpointerdown={() => prefetchBankOnIntent(activeBankEntry.id, 'press')}
            onclick={() => onOpenFullBank(activeBankEntry.id, 'undone')}
          >
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">未做过的题</span>
            <span class="book-cover-meta">{undoneCount} 题</span>
          </button>
          <div class="book-prog" title={`未做过 ${undoneCount}/${activeBankEntry.questionCount}`}>
            <progress
              class="eh-progress"
              max="100"
              value={activeBankStats.pct}
              aria-label={`未做过的题剩余 ${undoneCount} 题`}
            ></progress>
            <span class="book-prog-pct">{undoneCount}</span>
          </div>
        </div>

        <!-- 错题本：一本书，只含做过的所有错题（原顶部按钮已移除） -->
        <div
          class="book-slot book-stagger book-c-terracotta"
          style={`--stagger-i: ${typeBooks.length + (authoritativeMockBank ? 3 : 2)};`}
        >
          <button
            type="button"
            class="book-cover"
            onpointerenter={(e) => {
              if (e.pointerType === 'mouse') prefetchBankOnIntent(activeBankEntry.id, 'hover');
            }}
            onpointerleave={() => cancelBankIntentPrefetch(activeBankEntry.id)}
            onpointerdown={() => prefetchBankOnIntent(activeBankEntry.id, 'press')}
            onclick={() => onOpenFullBank(activeBankEntry.id, 'wrong')}
            oncontextmenu={(e) =>
              openBookContextMenu(
                e,
                `${activeBankEntry.title} · 错题本`,
                { initialBankId: activeBankEntry.id, initialScope: 'mistakes' },
                activeBankStats.mistakes
              )}
          >
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">错题本</span>
            <span class="book-cover-meta">{activeBankStats.mistakes} 题</span>
          </button>
          <div class="book-prog" title={`错题 ${activeBankStats.mistakes} 题`}>
            <progress
              class="eh-progress"
              max="100"
              value={activeBankEntry.questionCount > 0
                ? Math.min(100, Math.round((activeBankStats.mistakes / activeBankEntry.questionCount) * 100))
                : 0}
              aria-label={`错题本 ${activeBankStats.mistakes} 题`}
            ></progress>
            <span class="book-prog-pct">{activeBankStats.mistakes}</span>
          </div>
        </div>
      {/if}

      {#each subjectLocalBooks as lbook, lIdx (lbook.key)}
        <div class={`book-slot book-stagger book-c-${pickBookColor(lIdx)}`} style={`--stagger-i: ${Math.min(lIdx + 4, 12)};`}>
          <button type="button" class="book-cover" onclick={() => onOpenLocalBank?.(localLibraryStore.examIdFor(lbook), lbook.title)}>
            <span class="book-ribbon">{lbook.sharedBankId ? '本地 · 已共享' : '本地'}</span>
            <span class="book-cover-rule" aria-hidden="true"></span>
            <span class="book-cover-title">{lbook.title}</span>
            <span class="book-cover-meta">{lbook.count} 题</span>
          </button>
          <button type="button" class="book-delete-btn" aria-label={`移除 ${lbook.title}`} title="移除" onclick={() => void removeSubjectLocal(lbook)}>×</button>
        </div>
      {/each}

      {#if featureStore.flags.local_import_enabled && onOpenImport}
        <div class="book-slot book-stagger" style="--stagger-i: 8;">
          <button type="button" class="book-cover book-cover-create eh-glow-surface" onclick={() => onOpenImport('subject', subject.id)}>
            <span class="book-create-plus" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22">
                <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
              </svg>
            </span>
            <span class="book-cover-title">添加题库</span>
            <span class="book-cover-meta">本地导入到本科目</span>
          </button>
        </div>
      {/if}
    </div>
  </section>

  {#if featureStore.flags.shared_banks_enabled && subjectSharedBanks.length > 0}
    <section class="shelf-group" aria-labelledby="shelf-shared-heading">
      <div class="shelf-group-head">
        <h2 id="shelf-shared-heading" class="shelf-group-title">共享题库</h2>
        <span class="shelf-sub">{subjectSharedBanks.length} 本</span>
      </div>
      <div class="bookshelf-grid">
        {#each subjectSharedBanks as sb, sIdx (sb.id)}
          <div class={`book-slot book-stagger book-c-${pickBookColor(sIdx + 2)}`} style={`--stagger-i: ${sIdx};`}>
            <button
              type="button"
              class="book-cover"
              data-eh-edit="L2"
              data-eh-target-type="shared_bank"
              data-eh-target-key={sb.id}
              data-eh-field="sharedTitle"
              data-eh-label="修改共享书名"
              data-eh-default={sb.sharedTitle}
              onclick={() => onOpenSharedBank?.(sb.id, subject.id)}
            >
              <span class="book-ribbon">共享</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{sb.sharedTitle}</span>
              <span class="book-cover-meta">{sb.questionCount} 题 · {sb.contributorName}</span>
            </button>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  {#if subject.id === 'maogai'}
    <section class="shelf-group" aria-labelledby="shelf-resource-heading">
      <div class="shelf-group-head">
        <h2 id="shelf-resource-heading" class="shelf-group-title">复习资料</h2>
        <span class="shelf-sub">时间轴长卷</span>
      </div>
      <a class="resource-link" href="/history-atlas.html" target="_blank" rel="noopener">
        <span class="resource-link-main">
          <strong>中国近现代史</strong>
          <small>1840—2026 时间轴、会议制度与届次矩阵</small>
        </span>
        <span class="resource-link-arrow" aria-hidden="true">↗</span>
      </a>
    </section>
  {/if}

  <!-- 固定卷自带题序和分值，只有随机组卷需要蓝图。 -->
  {#if blueprintBankEntry && (hasBlueprint || presetPapers.length > 0)}
    <section class="shelf-group" aria-labelledby="shelf-mock-heading">
      <div class="shelf-group-head">
        <h2 id="shelf-mock-heading" class="shelf-group-title">期末模拟卷</h2>
        <span class="shelf-sub">
          {#if generatedPapers.length > 0}
            已生成 {generatedPapers.length} 套
          {:else if blueprint}
            {blueprint.totalScore} 分 · {blueprint.durationMinutes} 分钟
          {:else if !hasBlueprint}
            固定卷 {presetPapers.length} 套
          {:else}
            按期末配比随机组卷
          {/if}
        </span>
      </div>

      <div class="bookshelf-grid">
        <!-- 首位：老师原卷（固定题序，人人同一套） -->
        {#each presetPapers as preset, pIdx (preset.id)}
          {@const attempt = presetAttempt(preset.id)}
          {@const questionTotal = preset.sections.reduce((n, s) => n + s.questionIds.length, 0)}
          <div
            class="book-slot book-slot-mock book-stagger book-c-teal"
            style={`--stagger-i: ${pIdx};`}
          >
            <button
              type="button"
              class="book-cover"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchBankOnIntent(blueprintBankEntry.id, 'hover');
              }}
              onpointerleave={() => cancelBankIntentPrefetch(blueprintBankEntry.id)}
              onpointerdown={() => prefetchBankOnIntent(blueprintBankEntry.id, 'press')}
              onclick={() => onStartPresetPaper(blueprintBankEntry.id, preset.id)}
              oncontextmenu={(e) =>
                openBookContextMenu(e, preset.title, {
                  initialBankId: blueprintBankEntry.id,
                  initialScope: 'mock-paper',
                  initialMockPaperId: attempt?.id ?? `preset:${preset.id}`,
                })}
            >
              <span class="book-ribbon">
                {#if attempt?.submitted}
                  {attempt.totalScore} 分
                {:else if attempt}
                  进行中
                {:else}
                  {hasBlueprint ? '老师原卷' : '固定卷'}
                {/if}
              </span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{preset.title}</span>
              <span class="book-cover-meta">
                {questionTotal} 题 · 满分 {preset.totalScore} 分 · {preset.durationMinutes} 分钟
              </span>
            </button>
            <div class="book-create-caption">
              {preset.description ?? '固定题序，全体同一套卷'}
            </div>
          </div>
        {/each}

        {#if hasBlueprint}
          <!-- 生成模拟卷书本槽 -->
          <div class="book-slot book-stagger" style="--stagger-i: 0;">
            <button
              type="button"
              class="book-cover book-cover-create eh-glow-surface"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchBankOnIntent(blueprintBankEntry.id, 'hover');
              }}
              onpointerleave={() => cancelBankIntentPrefetch(blueprintBankEntry.id)}
              onpointerdown={() => prefetchBankOnIntent(blueprintBankEntry.id, 'press')}
              onclick={() => void handleOpenMockPreview()}
            >
              <span class="book-create-plus" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="22" height="22">
                  <path
                    d="M12 5v14M5 12h14"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                  />
                </svg>
              </span>
              <span class="book-cover-title">生成模拟卷</span>
              <span class="book-cover-meta">
                {#if blueprint}
                  {blueprintQuestionCount} 题 · 满分 {blueprint.totalScore} 分
                {:else}
                  按真题配比随机组卷
                {/if}
              </span>
            </button>
            <div class="book-create-caption">自定义题库与章节来源并组卷</div>
          </div>
        {/if}

        <!-- 每次生成的模拟卷均以独立书本呈现 -->
        {#each generatedPapers as paper, idx (paper.id)}
          {@const answered = getMockPaperAnsweredCount(paper)}
          {@const pct = getMockPaperProgressPct(paper)}
          {@const colorName = pickBookColor(idx + 1, idx % 2 === 0 ? 'ochre' : 'plum')}
          <div
            class={`book-slot book-slot-mock book-stagger book-c-${colorName}`}
            style={`--stagger-i: ${idx + 1};`}
          >
            <button
              type="button"
              class="book-cover"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchBankOnIntent(paper.bankId, 'hover');
              }}
              onpointerleave={() => cancelBankIntentPrefetch(paper.bankId)}
              onpointerdown={() => {
                prefetchBankOnIntent(paper.bankId, 'press');
                for (const sid of paper.sourceBankIds ?? []) {
                  if (sid !== paper.bankId) prefetchBankOnIntent(sid, 'press');
                }
              }}
              onclick={() => onOpenSavedMockPaper(paper)}
              oncontextmenu={(e) =>
                openBookContextMenu(e, paper.title, {
                  initialBankId: paper.bankId,
                  initialScope: 'mock-paper',
                  initialMockPaperId: paper.id,
                })}
            >
              <span class="book-ribbon">
                {#if paper.submitted}
                  {paper.totalScore} 分
                {:else if answered > 0}
                  进行中
                {:else}
                  新试卷
                {/if}
              </span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{paper.title}</span>
              <span class="book-cover-meta">
                {formatShortTime(paper.createdAt)} · {paper.items.length} 题
              </span>
              <span class="visually-hidden">
                ，{paper.submitted ? `已交卷 ${paper.totalScore} 分` : `已答 ${answered}/${paper.items.length} 题`}
              </span>
            </button>

            <button
              type="button"
              class="book-delete-btn"
              aria-label={`删除 ${paper.title}`}
              title={`删除 ${paper.title}`}
              onclick={() => (deleteTarget = paper)}
            >
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path
                  d="M6 6l12 12M18 6L6 18"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                />
              </svg>
            </button>

            <div
              class="book-prog"
              title={paper.submitted
                ? `得分 ${paper.totalScore}/${paper.totalMax}`
                : `已答 ${answered}/${paper.items.length}`}
            >
              <progress
                class="eh-progress"
                max="100"
                value={pct}
                aria-label={`${paper.title} ${paper.submitted ? `得分率 ${pct}%` : `作答进度 ${pct}%`}`}
              ></progress>
              <span class="book-prog-pct">
                {paper.submitted ? `${paper.totalScore}分` : `${pct}%`}
              </span>
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  <!-- 书架三（最下方）：低权重题库，可能考可能不考；考完后按实际情况清理 -->
  <section class="shelf-group shelf-group-low" aria-labelledby="shelf-low-heading">
    <div class="shelf-group-head">
      <h2 id="shelf-low-heading" class="shelf-group-title">低权重题库</h2>
      <span class="shelf-sub">可能考 · 可能不考</span>
    </div>

    {#if lowWeightBanks.length > 0 || lowWeightLocalBooks.length > 0 || (featureStore.flags.local_import_enabled && onOpenImport)}
      <div class="bookshelf-grid">
        {#each lowWeightBanks as b, idx (b.id)}
          {@const stats = syncStore.getExamStats(b.id)}
          {@const answered = capCountToBank(stats.answered, b.questionCount)}
          {@const pct = Math.min(100, Math.round((answered / Math.max(1, b.questionCount)) * 100))}
          <div
            class={`book-slot book-stagger book-c-${pickBookColor(idx, 'plum')}`}
            style={`--stagger-i: ${idx};`}
          >
            <button
              type="button"
              class="book-cover"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchBankOnIntent(b.id, 'hover');
              }}
              onpointerleave={() => cancelBankIntentPrefetch(b.id)}
              onpointerdown={() => prefetchBankOnIntent(b.id, 'press')}
              onclick={() => onOpenFullBank(b.id, 'practice')}
              oncontextmenu={(e) =>
                openBookContextMenu(
                  e,
                  b.title,
                  { initialBankId: b.id, initialScope: 'bank' },
                  capCountToBank(stats.mistakes, b.questionCount)
                )}
            >
              <span class="book-ribbon">低权重</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{b.title}</span>
              <span class="book-cover-meta">{b.questionCount} 题 · 已掌握 {capCountToBank(stats.mastered, b.questionCount)}</span>
              <span class="visually-hidden">，进度 {pct}%</span>
            </button>
            <div class="book-prog" title={`已做 ${answered}/${b.questionCount}`}>
              <progress
                class="eh-progress"
                max="100"
                value={pct}
                aria-label={`${b.title} 进度 ${pct}%`}
              ></progress>
              <span class="book-prog-pct">{pct}%</span>
            </div>
          </div>
        {/each}
        {#each lowWeightLocalBooks as lbook, lIdx (lbook.key)}
          <div class={`book-slot book-stagger book-c-${pickBookColor(lIdx, 'plum')}`} style={`--stagger-i: ${lowWeightBanks.length + lIdx};`}>
            <button type="button" class="book-cover" onclick={() => onOpenLocalBank?.(localLibraryStore.examIdFor(lbook), lbook.title)}>
              <span class="book-ribbon">本地 · 低权重</span>
              <span class="book-cover-rule" aria-hidden="true"></span>
              <span class="book-cover-title">{lbook.title}</span>
              <span class="book-cover-meta">{lbook.count} 题</span>
            </button>
            <button type="button" class="book-delete-btn" aria-label={`移除 ${lbook.title}`} title="移除" onclick={() => void removeSubjectLocal(lbook)}>×</button>
          </div>
        {/each}
        {#if featureStore.flags.local_import_enabled && onOpenImport}
          <div class="book-slot book-stagger" style={`--stagger-i: ${lowWeightBanks.length + lowWeightLocalBooks.length};`}>
            <button type="button" class="book-cover book-cover-create eh-glow-surface" onclick={() => onOpenImport('lowWeight', subject.id)}>
              <span class="book-create-plus" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="22" height="22">
                  <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
                </svg>
              </span>
              <span class="book-cover-title">添加题库</span>
              <span class="book-cover-meta">放入低权重栏目</span>
            </button>
          </div>
        {/if}
      </div>
    {:else}
      <p class="shelf-low-empty">暂无低权重题库，可能考可能不考的内容以后放这里，考完再清理。</p>
    {/if}
  </section>

  <footer class="eh-subtle-footer" aria-label="快捷操作提示">
    <span>按 <kbd>Shift</kbd>+<kbd>E</kbd> 或 <kbd>{modKey}</kbd>+<kbd>K</kbd> 导出本科目题库与模拟卷 · 右键书本快速导出 · <kbd>?</kbd> 快捷键</span>
  </footer>
</main>

<!-- 生成模拟卷自定义来源与蓝图校验弹窗 -->
<dialog
  bind:this={previewDialogEl}
  class="eh-dialog eh-dialog-mock-gen"
  closedby="any"
  aria-labelledby="genMockHeading"
  onclose={() => {
    if (previewOpen) previewOpen = false;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="genMockHeading" class="eh-modal-title">生成期末模拟卷</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={requestClosePreview}
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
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

    {#if blueprint}
      <p class="gen-paper-lead">
        {blueprint.title} · 满分 {blueprint.totalScore} 分 · 限时 {blueprint.durationMinutes} 分钟
      </p>

      <!-- 1. 题库级开关 -->
      <div class="mock-src-block">
        <div class="mock-src-head">
          <span class="mock-src-title">题库来源</span>
          <button
            type="button"
            class="mock-src-link"
            onclick={resetMockSourcesToDefault}
          >
            恢复默认
          </button>
        </div>

        <div class="mock-src-bank-list" role="group" aria-label="模拟卷题库来源">
          {#each subject.banks.filter((b) => !b.lowWeight) as b (b.id)}
            {@const checked = mockEnabledBankIds.includes(b.id)}
            <label class="mock-src-check-row" class:is-checked={checked}>
              <input
                type="checkbox"
                checked={checked}
                onchange={() => toggleMockBank(b.id)}
              />
              <span class="mock-src-check-label">
                <span class="truncate">{b.title}</span>
                {#if b.hasExamBlueprint}
                  <span class="mock-src-badge">主库</span>
                {:else}
                  <span class="mock-src-badge is-muted">补充</span>
                {/if}
              </span>
              <span class="mock-src-check-count">{b.questionCount} 题</span>
            </label>
          {/each}
        </div>
      </div>

      <!-- 2. 章节级开关（按 topic 勾选或屏蔽） -->
      <div class="mock-src-block">
        <div class="mock-src-head">
          <button
            type="button"
            class="mock-src-collapse-btn"
            aria-expanded={topicsExpanded}
            onclick={() => (topicsExpanded = !topicsExpanded)}
          >
            <span class="mock-src-title">
              章节范围（已选 {enabledTopicCount}/{availableTopics.length}）
            </span>
            <span class="mock-src-chevron" aria-hidden="true">{topicsExpanded ? '收起' : '展开'}</span>
          </button>

          {#if availableTopics.length > 0}
            <div class="mock-src-quick-ops">
              <button type="button" class="mock-src-link" onclick={selectAllMockTopics}>全选</button>
              <button type="button" class="mock-src-link" onclick={clearAllMockTopics}>清空</button>
            </div>
          {/if}
        </div>

        {#if topicsExpanded}
          {#if availableTopics.length === 0}
            <p class="mock-src-empty">请先勾选至少一个题库以选择章节</p>
          {:else}
            <div class="mock-src-topic-list" role="group" aria-label="章节筛选">
              {#each availableTopics as item (item.topic)}
                {@const isIncluded = !disabledTopicSet.has(item.topic)}
                <label class="mock-src-topic-item" class:is-off={!isIncluded}>
                  <input
                    type="checkbox"
                    checked={isIncluded}
                    onchange={() => toggleMockTopic(item.topic)}
                  />
                  <span class="truncate">{item.topic}</span>
                  <span class="mock-src-check-count">{item.count}</span>
                </label>
              {/each}
            </div>
          {/if}
        {/if}
      </div>

      <!-- 3. 实时各题型可用题数 + 蓝图配比校验 -->
      <div class="mock-src-block">
        <div class="mock-src-head">
          <span class="mock-src-title">当前可用题池（共 {poolEvaluation.totalAvailable} 题）</span>
        </div>

        <div class="mock-src-type-strip" aria-label="各题型可用题数">
          {#each typeCountChips as chip (chip.type)}
            <span class="mock-src-type-pill">
              <span>{chip.label}</span>
              <strong>{chip.count}</strong>
            </span>
          {/each}
        </div>

        <ul class="gen-paper-sections">
          {#each poolEvaluation.sections as sec (sec.sectionId)}
            {@const bpSec = blueprint.sections.find((s) => s.id === sec.sectionId)}
            <li class:is-shortage={!sec.ok}>
              <span class="truncate">{sec.title}</span>
              <span class="gen-paper-sec-score">
                {sec.required} 题 × {bpSec?.scorePerQuestion ?? 0} 分
                <span class="mock-pool-status" class:is-shortage={!sec.ok}>
                  （可用 {sec.effectiveAvailable}）
                </span>
              </span>
            </li>
          {/each}
        </ul>
      </div>

      {#if mockBanksLoading || hasUnloadedCheckedBank}
        <p class="gen-paper-meta">正在同步所选题库数据…</p>
      {:else if mockBankLoadError}
        <p class="mock-shortage-alert" role="alert">{mockBankLoadError}</p>
      {:else if !poolEvaluation.canGenerate}
        <div class="mock-shortage-alert" role="alert">
          {#if mockEnabledBankIds.length === 0}
            请至少勾选一个题库后再生成模拟卷。
          {:else if poolEvaluation.shortages.length > 0}
            题池不足，禁止空抽：
            {poolEvaluation.shortages
              .map((s) => `「${s.title}」需 ${s.required} 题，当前仅 ${s.effectiveAvailable} 题`)
              .join('；')}。请勾选更多题库或章节。
          {:else}
            当前筛选条件下暂无可用题目，请调整题库或章节范围。
          {/if}
        </div>
      {:else}
        <p class="gen-paper-meta">
          共抽取 {blueprintQuestionCount} 题，配置已按科目自动记住；生成后保存在科目书架中，随时可继续作答或估分。
        </p>
      {/if}
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="btn" onclick={requestClosePreview}>取消</button>
      <button
        type="button"
        class="btn btn-primary"
        disabled={generating || !blueprint || mockBanksLoading || hasUnloadedCheckedBank || !poolEvaluation.canGenerate}
        onclick={handleConfirmGenerate}
      >
        {generating ? '生成中…' : '生成并开始'}
      </button>
    </div>
  </div>
</dialog>

<!-- 删除已生成模拟卷确认弹窗 -->
<dialog
  bind:this={deleteDialogEl}
  class="eh-dialog"
  closedby="any"
  aria-labelledby="deleteMockHeading"
  onclose={() => {
    if (deleteTarget) deleteTarget = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="deleteMockHeading" class="eh-modal-title">删除模拟卷</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={requestCloseDelete}
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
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

    <p class="gen-paper-lead">
      确定删除「<strong>{deleteTarget?.title ?? ''}</strong>」吗？该试卷的本地作答记录将被移除，已同步的错题与掌握记录不受影响。
    </p>

    <div class="eh-modal-foot">
      <button type="button" class="btn" onclick={requestCloseDelete}>取消</button>
      <button type="button" class="btn btn-danger" onclick={confirmDeletePaper}>删除</button>
    </div>
  </div>
</dialog>
