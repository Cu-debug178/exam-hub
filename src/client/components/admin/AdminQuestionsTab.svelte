<script lang="ts">
  import VersionConflictDialog from './VersionConflictDialog.svelte';
  import type {
    AdminBankBaseVersion,
    Question,
    QuestionHiddenReason,
    QuestionType,
  } from '../../../shared/types';
  import { getQuestionHiddenReason } from '../../../shared/visibility';
  import {
    bulkUpdateAdminQuestions,
    createAdminQuestion,
    deleteAdminQuestion,
    fetchAdminBankDetail,
    searchAdminQuestions,
    toggleAdminVisibility,
    updateAdminQuestion,
    type AdminCatalogResponse,
    type AdminQuestionHiddenFilter,
    type AdminQuestionSearchItem,
  } from '../../lib/admin-api';
  import {
    QUESTION_TYPE_RAW_ORDER,
    QUESTION_TYPE_FULL_LABELS,
    QUESTION_TYPE_LABELS,
  } from '../../lib/banks';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import { parseRichBlocks } from '../../lib/text-blocks';
  import {
    CFG_AI_PROMPT_SPEC,
    CFG_WIDGET_TEMPLATE,
    GRID_STEPPER_AI_PROMPT_SPEC,
    GRID_STEPPER_WIDGET_TEMPLATE,
  } from '../../lib/widgets';
  import RichText from '../RichText.svelte';
  import AdminIcon from './AdminIcon.svelte';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    canEdit?: boolean;
    canHide?: boolean;
    initialBankId?: string;
    initialHiddenFilter?: AdminQuestionHiddenFilter;
    jumpTarget?: {
      bankId: string;
      qid?: string;
      type?: string;
      examTag?: string;
      hidden?: AdminQuestionHiddenFilter;
      seq: number;
    } | null;
    onMutated: () => Promise<void>;
  }

  let {
    catalogData,
    canEdit = true,
    canHide = true,
    initialBankId = '',
    initialHiddenFilter = 'all',
    jumpTarget = null,
    onMutated,
  }: Props = $props();

  const PAGE_SIZE = 50;

  const HIDDEN_REASON_LABELS: Record<QuestionHiddenReason, string> = {
    question: '单题隐藏',
    topic: '章节隐藏',
    bank: '题库隐藏',
    subject: '科目隐藏',
  };

  let filterBankId = $state('');
  let filterTopic = $state('');
  let filterType = $state('');
  let filterExamTag = $state('');
  let filterTag = $state('');
  let filterHidden = $state<AdminQuestionHiddenFilter>('all');
  let filterKeyword = $state('');
  let page = $state(1);

  let togglingVisibilityKey = $state<string | null>(null);
  let bulkVisibilityBusy = $state(false);

  let results = $state<AdminQuestionSearchItem[]>([]);
  let totalCount = $state(0);
  let facetTopics = $state<string[]>([]);
  let facetExamTags = $state<string[]>([]);
  let facetTags = $state<string[]>([]);
  let searching = $state(false);
  let searchError = $state<string | null>(null);
  // 搜索代次：快速改筛选/翻页时慢的旧响应后到不能覆盖新结果，
  // 否则界面筛选与列表不一致，管理员可能对旧列表勾选批量删除。
  let searchSeq = 0;

  // Bulk selection state (key = `${bankId}\u001f${qid}`)
  let selectedKeys = $state<string[]>([]);
  // 选择时固定每个库的版本，避免异步搜索返回后用新版本提交旧选择。
  const selectionVersions = new Map<string, AdminBankBaseVersion>();
  function rememberSelection(item: AdminQuestionSearchItem) {
    if (!selectedKeys.some((key) => key.startsWith(item.bankId + '\u001f'))) {
      selectionVersions.set(item.bankId, item.baseVersion);
    }
  }
  let bulkPanel = $state<'none' | 'examTag' | 'topic'>('none');
  let bulkInputValue = $state('');
  let bulkBusy = $state(false);
  let bulkDeleteConfirmOpen = $state(false);

  // Editor modal state
  let editorOpen = $state(false);
  let editorMode = $state<'create' | 'edit'>('edit');
  let editorVersions = new Map<string, AdminBankBaseVersion>();
  let editorBankId = $state('');
  let editorOriginalQid = $state('');
  let saving = $state(false);
  let formErrors = $state<Record<string, string>>({});

  let formId = $state('');
  let formType = $state<QuestionType>('single');
  let formTopic = $state('');
  let formExamTag = $state('');
  let formSource = $state('');
  let formTagsText = $state('');
  let formStem = $state('');
  let formOptions = $state<Array<{ key: string; text: string }>>([]);
  let formCorrectAnswer = $state('');
  let formPointsText = $state('');
  let formBrief = $state('');
  let formDetail = $state('');

  let deleteTarget = $state<AdminQuestionSearchItem | null>(null);
  let deleting = $state(false);

  let editorDialogEl = $state<HTMLDialogElement | null>(null);
  let deleteDialogEl = $state<HTMLDialogElement | null>(null);
  let bulkDeleteDialogEl = $state<HTMLDialogElement | null>(null);

  // Cache each bank's root `widgets` map so Admin Live Preview resolves `{ "use": key }` templates.
  let bankWidgetsCache = $state<Record<string, Record<string, unknown> | undefined>>({});
  let fetchedWidgetBanks = new Set<string>();
  let editorBankWidgets = $derived(editorBankId ? bankWidgetsCache[editorBankId] : undefined);
  let editorBankWidgetKeys = $derived(editorBankWidgets ? Object.keys(editorBankWidgets) : []);
  let detailInlinePreviewManual = $state<boolean | null>(null);

  // Invalidate cached bank widgets whenever catalogData refreshes (e.g. after editing root widgets in Banks tab).
  $effect(() => {
    void catalogData;
    fetchedWidgetBanks = new Set<string>();
  });

  $effect(() => {
    if (!editorOpen || !editorBankId || fetchedWidgetBanks.has(editorBankId)) return;
    const targetBankId = editorBankId;
    fetchedWidgetBanks.add(targetBankId);
    void fetchAdminBankDetail(targetBankId)
      .then((detail) => {
        bankWidgetsCache = { ...bankWidgetsCache, [targetBankId]: detail.bank.widgets };
      })
      .catch(() => {
        fetchedWidgetBanks.delete(targetBankId);
      });
  });

  let detailWidgetStatus = $derived.by(() => {
    if (!formDetail.includes('eh-widget')) {
      return { total: 0, valid: 0, errors: 0 };
    }
    const blocks = parseRichBlocks(formDetail, editorBankWidgets);
    let total = 0;
    let valid = 0;
    let errors = 0;
    for (const b of blocks) {
      if (b.type !== 'widget') continue;
      total += 1;
      if (b.error) errors += 1;
      else if (b.spec) valid += 1;
    }
    return { total, valid, errors };
  });

  // Automatically reveal inline detail preview directly under the textarea when pasting `eh-widget`.
  let showDetailInlinePreview = $derived(
    detailInlinePreviewManual !== null
      ? detailInlinePreviewManual
      : detailWidgetStatus.total > 0
  );

  let allBanksList = $derived.by(() => {
    const out: Array<{ id: string; title: string; baseVersion: AdminBankBaseVersion; subjectId: string }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      for (const b of subj.banks) {
        out.push({ id: b.id, subjectId: subj.id, baseVersion: b.baseVersion, title: `${subj.shortName} · ${b.title}` });
      }
    }
    return out;
  });

  let editorSubjectId = $derived(allBanksList.find((b) => b.id === editorBankId)?.subjectId);

  let hasActiveFilters = $derived(
    Boolean(
      filterBankId ||
        filterTopic ||
        filterType ||
        filterExamTag ||
        filterTag ||
        filterHidden !== 'all' ||
        filterKeyword.trim()
    )
  );

  let totalPages = $derived(Math.max(1, Math.ceil(totalCount / PAGE_SIZE)));
  let rangeStart = $derived(totalCount === 0 ? 0 : (page - 1) * PAGE_SIZE + 1);
  let rangeEnd = $derived(Math.min(totalCount, (page - 1) * PAGE_SIZE + results.length));

  function rowKey(item: AdminQuestionSearchItem): string {
    return `${item.bankId}\u001f${item.question.id}`;
  }

  let selectedKeySet = $derived(new Set(selectedKeys));
  let allOnPageSelected = $derived(
    results.length > 0 && results.every((it) => selectedKeySet.has(rowKey(it)))
  );

  async function runSearch(targetPage = page) {
    const seq = ++searchSeq;
    searching = true;
    searchError = null;
    try {
      const res = await searchAdminQuestions({
        bankId: filterBankId || undefined,
        topic: filterTopic || undefined,
        type: filterType || undefined,
        examTag: filterExamTag || undefined,
        tag: filterTag || undefined,
        hidden: filterHidden,
        q: filterKeyword.trim() || undefined,
        limit: PAGE_SIZE,
        offset: (targetPage - 1) * PAGE_SIZE,
      });
      if (seq !== searchSeq) return;
      results = res.items;
      totalCount = res.total;
      facetTopics = res.facets.topics;
      facetExamTags = res.facets.examTags ?? [];
      facetTags = res.facets.tags;
    } catch (err) {
      if (seq !== searchSeq) return;
      searchError = err instanceof Error ? err.message : '检索题目失败';
    } finally {
      if (seq === searchSeq) searching = false;
    }
  }

  // Handle cross-tab deep jumps (Overview Top-10 Mistake / Banks hidden count / Blueprint pool inspect).
  // 声明在自动检索 effect 之前，确保首次挂载带 jumpTarget / initial* 时只发一次检索请求。
  let skipNextAutoSearch = false;
  let lastHandledJumpSeq = 0;
  let initialPropsApplied = false;

  $effect(() => {
    const target = jumpTarget;
    if (!target || target.seq === lastHandledJumpSeq) return;
    lastHandledJumpSeq = target.seq;
    initialPropsApplied = true;
    skipNextAutoSearch = true;
    filterBankId = target.bankId || '';
    filterTopic = '';
    filterType = target.type || '';
    filterExamTag = target.examTag || '';
    filterTag = '';
    filterHidden = target.hidden || 'all';
    filterKeyword = target.qid || '';
    page = 1;
    selectedKeys = [];

    const seq = ++searchSeq;
    searching = true;
    searchError = null;
    void searchAdminQuestions({
      bankId: filterBankId || undefined,
      type: filterType || undefined,
      examTag: filterExamTag || undefined,
      hidden: filterHidden,
      q: filterKeyword || undefined,
      limit: PAGE_SIZE,
      offset: 0,
    })
      .then((res) => {
        if (seq !== searchSeq) return;
        results = res.items;
        totalCount = res.total;
        facetTopics = res.facets.topics;
        facetExamTags = res.facets.examTags ?? [];
        facetTags = res.facets.tags;
        if (target.qid && canEdit) {
          const exact = res.items.find(
            (it) => it.bankId === target.bankId && it.question.id === target.qid
          );
          if (exact) openEditModal(exact);
        }
      })
      .catch((err) => {
        if (seq !== searchSeq) return;
        searchError = err instanceof Error ? err.message : '检索题目失败';
      })
      .finally(() => {
        if (seq === searchSeq) searching = false;
      });
  });

  // Trigger search whenever dropdown filters change; reset to page 1.
  $effect(() => {
    if (!initialPropsApplied) {
      initialPropsApplied = true;
      if (initialBankId) filterBankId = initialBankId;
      if (initialHiddenFilter && initialHiddenFilter !== 'all') {
        filterHidden = initialHiddenFilter;
      }
    }
    void filterBankId;
    void filterTopic;
    void filterType;
    void filterExamTag;
    void filterTag;
    void filterHidden;
    if (skipNextAutoSearch) {
      skipNextAutoSearch = false;
      return;
    }
    page = 1;
    selectedKeys = [];
    void runSearch(1);
  });

  $effect(() => {
    const dlg = editorDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (editorOpen && !dlg.open) openDialog(dlg);
    else if (!editorOpen && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = deleteDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (deleteTarget && !dlg.open) openDialog(dlg);
    else if (!deleteTarget && dlg.open) void closeDialog(dlg);
  });

  $effect(() => {
    const dlg = bulkDeleteDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (bulkDeleteConfirmOpen && !dlg.open) openDialog(dlg);
    else if (!bulkDeleteConfirmOpen && dlg.open) void closeDialog(dlg);
  });

  function resetAllFilters() {
    skipNextAutoSearch = true;
    filterBankId = '';
    filterTopic = '';
    filterType = '';
    filterExamTag = '';
    filterTag = '';
    filterHidden = 'all';
    filterKeyword = '';
    page = 1;
    selectedKeys = [];
    void runSearch(1);
  }

  function resolveHiddenReason(item: AdminQuestionSearchItem): QuestionHiddenReason | null {
    if (item.hiddenReason) return item.hiddenReason;
    const localReason = getQuestionHiddenReason(
      catalogData?.config,
      item.subjectId,
      item.bankId,
      item.question.topic,
      item.question.id
    );
    if (localReason) return localReason;
    return item.hidden ? 'question' : null;
  }

  function isDirectlyQuestionHidden(item: AdminQuestionSearchItem): boolean {
    return (
      item.hiddenReason === 'question' ||
      Boolean(catalogData?.config.hiddenQuestions?.[item.bankId]?.includes(item.question.id))
    );
  }

  async function handleToggleQuestionVisibility(item: AdminQuestionSearchItem, hide: boolean) {
    if (!canHide || togglingVisibilityKey) return;
    const key = rowKey(item);
    togglingVisibilityKey = key;
    try {
      await toggleAdminVisibility({
        target: 'question',
        bankId: item.bankId,
        qid: item.question.id,
        hidden: hide,
      });
      showToast(hide ? `已隐藏题目 ${item.question.id}` : `已取消隐藏题目 ${item.question.id}`);
      await Promise.all([runSearch(page), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新隐藏状态失败', 3400);
    } finally {
      togglingVisibilityKey = null;
    }
  }

  async function executeBulkVisibility(hide: boolean) {
    if (!canHide || bulkBusy || bulkVisibilityBusy || selectedKeys.length === 0) return;
    const grouped = groupSelectedByBank();
    if (grouped.size === 0) return;
    bulkVisibilityBusy = true;
    let totalAffected = 0;
    try {
      for (const [bId, qids] of grouped.entries()) {
        await toggleAdminVisibility({
          target: 'question',
          bankId: bId,
          qids,
          hidden: hide,
        });
        totalAffected += qids.length;
        selectedKeys = selectedKeys.filter((k) => !k.startsWith(bId + '\u001f'));
      }
      showToast(hide ? `已批量隐藏 ${totalAffected} 题` : `已批量取消隐藏 ${totalAffected} 题`, 3200);
      selectedKeys = [];
      bulkPanel = 'none';
      await Promise.all([runSearch(page), onMutated()]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '批量更新隐藏状态失败', 3400);
    } finally {
      bulkVisibilityBusy = false;
    }
  }

  function goToPage(nextPage: number) {
    const clamped = Math.max(1, Math.min(totalPages, nextPage));
    if (clamped === page) return;
    page = clamped;
    selectedKeys = [];
    void runSearch(clamped);
  }

  function toggleRowSelection(item: AdminQuestionSearchItem) {
    const k = rowKey(item);
    if (selectedKeySet.has(k)) {
      selectedKeys = selectedKeys.filter((x) => x !== k);
    } else {
      rememberSelection(item);
      selectedKeys = [...selectedKeys, k];
    }
  }

  function toggleSelectAllPage() {
    if (allOnPageSelected) {
      const pageKeys = new Set(results.map(rowKey));
      selectedKeys = selectedKeys.filter((k) => !pageKeys.has(k));
    } else {
      const merged = new Set(selectedKeys);
      for (const it of results) {
        rememberSelection(it);
        merged.add(rowKey(it));
      }
      selectedKeys = Array.from(merged);
    }
  }

  function groupSelectedByBank(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const k of selectedKeys) {
      const sep = k.indexOf('\u001f');
      if (sep <= 0) continue;
      const bId = k.slice(0, sep);
      const qid = k.slice(sep + 1);
      const arr = map.get(bId) ?? [];
      arr.push(qid);
      map.set(bId, arr);
    }
    return map;
  }

  async function executeBulkMutation(kind: 'delete' | 'set_exam_tag' | 'set_topic') {
    if (bulkBusy || selectedKeys.length === 0) return;
    if (kind === 'set_topic' && !bulkInputValue.trim()) {
      showToast('请输入目标章节名称');
      return;
    }
    const grouped = groupSelectedByBank();
    const versions = new Map(selectionVersions);
    if (grouped.size === 0) return;

    bulkBusy = true;
    let totalAffected = 0;
    try {
      for (const [bId, qids] of grouped.entries()) {
        const res =
          kind === 'delete'
            ? await bulkUpdateAdminQuestions(bId, versions.get(bId)!, { action: 'delete', qids })
            : kind === 'set_exam_tag'
              ? await bulkUpdateAdminQuestions(bId, versions.get(bId)!, {
                  action: 'set_exam_tag',
                  qids,
                  examTag: bulkInputValue.trim(),
                })
              : await bulkUpdateAdminQuestions(bId, versions.get(bId)!, {
                  action: 'set_topic',
                  qids,
                  topic: bulkInputValue.trim(),
                });
        totalAffected += res.affected;
        selectedKeys = selectedKeys.filter((key) => !key.startsWith(bId + '\u001f'));
      }

      const label =
        kind === 'delete'
          ? `已批量删除 ${totalAffected} 题`
          : kind === 'set_exam_tag'
            ? bulkInputValue.trim()
              ? `已为 ${totalAffected} 题设置考点「${bulkInputValue.trim()}」`
              : `已清空 ${totalAffected} 题的考点标签`
            : `已将 ${totalAffected} 题移动至章节「${bulkInputValue.trim()}」`;

      showToast(label, 3200);
      selectedKeys = [];
      bulkPanel = 'none';
      bulkInputValue = '';
      bulkDeleteConfirmOpen = false;
      await Promise.all([runSearch(page), onMutated()]);
    } catch (err) {
      if (conflictDialog.show(err, totalAffected)) return;
      showToast(err instanceof Error ? err.message : '批量操作失败', 3400);
    } finally {
      bulkBusy = false;
    }
  }

  function openCreateModal() {
    const defaultBank = filterBankId || allBanksList[0]?.id || '';
    if (!defaultBank) {
      showToast('请先在目录中确保至少存在一个题库');
      return;
    }
    formErrors = {};
    editorMode = 'create';
    editorVersions = new Map(allBanksList.map((b) => [b.id, b.baseVersion]));
    editorBankId = defaultBank;
    editorOriginalQid = '';
    formId = `${defaultBank}-${Date.now().toString(36).slice(-4)}`;
    formType = QUESTION_TYPE_RAW_ORDER.includes(filterType as QuestionType) &&
      (filterType !== 'fenlu' || allBanksList.find((b) => b.id === defaultBank)?.subjectId === 'javaee')
      ? filterType as QuestionType : 'single';
    formTopic = filterTopic || facetTopics[0] || '';
    formExamTag = filterExamTag || '';
    formSource = '';
    formTagsText = '';
    formStem = '';
    formOptions =
      formType === 'judge'
        ? [
            { key: 'T', text: '正确' },
            { key: 'F', text: '错误' },
          ]
        : [
            { key: 'A', text: '' },
            { key: 'B', text: '' },
            { key: 'C', text: '' },
            { key: 'D', text: '' },
          ];
    formCorrectAnswer = formType === 'judge' ? 'T' : formType === 'fenlu' ? '' : 'A';
    formPointsText = '';
    formBrief = '';
    formDetail = '';
    detailInlinePreviewManual = null;
    editorOpen = true;
  }

  function openEditModal(item: AdminQuestionSearchItem) {
    const q = item.question;
    formErrors = {};
    editorMode = 'edit';
    editorVersions = new Map(allBanksList.map((b) => [b.id, b.baseVersion]));
    editorVersions.set(item.bankId, item.baseVersion);
    editorBankId = item.bankId;
    editorOriginalQid = q.id;
    formId = q.id;
    formType = q.type;
    formTopic = q.topic ?? '';
    formExamTag = q.examTag ?? '';
    formSource = q.source ?? '';
    formTagsText = (q.tags ?? []).join(', ');
    formStem = q.stem ?? '';
    formOptions = (q.options ?? []).map((o) => ({ key: o.key, text: o.text }));
    formCorrectAnswer = Array.isArray(q.correctAnswer)
      ? q.correctAnswer.join(q.type === 'multi' ? ',' : '\n')
      : String(q.correctAnswer ?? '');
    formPointsText = (q.answerFormats?.points ?? []).join('\n');
    formBrief = q.answerFormats?.brief ?? '';
    formDetail = q.answerFormats?.detail ?? '';
    detailInlinePreviewManual = null;
    editorOpen = true;
  }

  function openDuplicateModal(item: AdminQuestionSearchItem) {
    openEditModal(item);
    editorMode = 'create';
    editorOriginalQid = '';
    formId = `${item.question.id}-copy-${Date.now().toString(36).slice(-3)}`;
  }

  function closeEditorModal() {
    editorOpen = false;
    if (editorDialogEl?.open) void closeDialog(editorDialogEl);
  }

  function addOptionRow() {
    const nextLetter = String.fromCharCode(65 + formOptions.length);
    formOptions = [...formOptions, { key: nextLetter, text: '' }];
  }

  function removeOptionRow(idx: number) {
    formOptions = formOptions.filter((_, i) => i !== idx);
  }

  function isOptionMarkedCorrect(optKey: string): boolean {
    const k = optKey.trim().toUpperCase();
    if (!k) return false;
    if (formType === 'multi') {
      const set = new Set(
        formCorrectAnswer
          .split(/[,，、\s]+/)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      );
      return set.has(k);
    }
    return formCorrectAnswer.trim().toUpperCase() === k;
  }

  function toggleOptionCorrect(optKey: string) {
    const k = optKey.trim().toUpperCase();
    if (!k) return;
    if (formType === 'multi') {
      const list = formCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const exists = list.includes(k);
      const next = exists ? list.filter((x) => x !== k) : [...list, k];
      // 按选项表顺序排列多选答案字母，避免顺序错乱
      const order = new Map(formOptions.map((o, i) => [o.key.trim().toUpperCase(), i]));
      next.sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
      formCorrectAnswer = next.join(',');
    } else {
      formCorrectAnswer = k;
    }
  }

  function handleTypeChange(nextType: QuestionType) {
    formType = nextType;
    if (nextType === 'judge' && formOptions.length === 0) {
      formOptions = [
        { key: 'T', text: '正确' },
        { key: 'F', text: '错误' },
      ];
    } else if ((nextType === 'single' || nextType === 'multi') && formOptions.length === 0) {
      formOptions = [
        { key: 'A', text: '' },
        { key: 'B', text: '' },
        { key: 'C', text: '' },
        { key: 'D', text: '' },
      ];
    }
  }

  function buildQuestionFromForm(): Question {
    const tags = formTagsText
      .split(/[,，、;；]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const points = formPointsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    let correctAnswer: string | string[];
    if (formType === 'multi') {
      correctAnswer = formCorrectAnswer
        .split(/[,，、\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    } else if (formType === 'fenlu') {
      // 保留中途空行，避免漏写一行后把后面的答案全部错配。
      correctAnswer = formCorrectAnswer.trimEnd().split(/\r?\n/).map((s) => s.trim());
    } else if (formType === 'blank') {
      correctAnswer = formCorrectAnswer
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      correctAnswer = formCorrectAnswer.trim();
    }

    const usesOptions = formType === 'single' || formType === 'multi' || formType === 'judge';
    const cleanOptions = usesOptions
      ? formOptions
          .map((o) => ({ key: o.key.trim(), text: o.text.trim() }))
          .filter((o) => o.key.length > 0)
      : [];

    return {
      id: formId.trim(),
      type: formType,
      topic: formTopic.trim(),
      ...(formExamTag.trim() ? { examTag: formExamTag.trim() } : {}),
      ...(formSource.trim() ? { source: formSource.trim() } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      stem: formStem.trim(),
      options: cleanOptions,
      correctAnswer,
      answerFormats: {
        points,
        brief: formBrief.trim(),
        detail: formDetail.trim(),
      },
    };
  }

  function validateForm(): boolean {
    const errs: Record<string, string> = {};
    if (!formId.trim()) errs.id = '请填写题目 ID';
    if (!formTopic.trim()) errs.topic = '请填写章节 / 专题';
    if (!formStem.trim()) errs.stem = '请填写题干内容';
    formErrors = errs;
    return Object.keys(errs).length === 0;
  }

  async function saveQuestionInternal() {
    if (saving || !editorBankId) return;
    const baseVersion = editorVersions.get(editorBankId);
    if (baseVersion === undefined) return showToast('请重新加载题库后再编辑');
    if (!validateForm()) return;
    const payload = buildQuestionFromForm();

    saving = true;
    try {
      if (editorMode === 'create') {
        await createAdminQuestion(editorBankId, baseVersion, payload);
        showToast(`已新增题目 ${payload.id} 并立即生效`);
      } else {
        await updateAdminQuestion(editorBankId, baseVersion, editorOriginalQid, payload);
        showToast(`已保存题目 ${payload.id} 并立即生效`);
      }
      closeEditorModal();
      await Promise.all([runSearch(page), onMutated()]);
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '保存题目失败', 3400);
    } finally {
      saving = false;
    }
  }

  async function handleSaveQuestion(e: SubmitEvent) {
    e.preventDefault();
    await saveQuestionInternal();
  }

  function handleEditorKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveQuestionInternal();
    }
  }

  async function confirmDeleteQuestion() {
    if (!deleteTarget || deleting) return;
    deleting = true;
    const target = deleteTarget;
    try {
      await deleteAdminQuestion(target.bankId, target.baseVersion, target.question.id);
      deleteTarget = null;
      if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
      showToast(`已删除题目 ${target.question.id}`);
      await Promise.all([runSearch(page), onMutated()]);
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '删除失败', 3200);
    } finally {
      deleting = false;
    }
  }

  function insertCfgWidgetTemplate() {
    const base = formDetail.trim();
    formDetail = base ? `${base}\n\n${CFG_WIDGET_TEMPLATE}` : CFG_WIDGET_TEMPLATE;
    showToast('已插入控制流图（cfg）模板，可实时交互预览');
  }

  function insertGridStepperTemplate() {
    const base = formDetail.trim();
    formDetail = base ? `${base}\n\n${GRID_STEPPER_WIDGET_TEMPLATE}` : GRID_STEPPER_WIDGET_TEMPLATE;
    showToast('已插入分步网格（grid-stepper）模板，可实时交互预览');
  }

  function insertWidgetUseRef(key: string) {
    const rawTemplate = editorBankWidgets?.[key] as Record<string, unknown> | undefined;
    const kind = typeof rawTemplate?.kind === 'string' ? rawTemplate.kind.toLowerCase() : '';
    const refPayload: Record<string, unknown> = { use: key };
    if (kind === 'grid-stepper' && Array.isArray(rawTemplate?.modes) && rawTemplate.modes.length > 0) {
      const firstMode = rawTemplate.modes[0] as Record<string, unknown> | undefined;
      if (typeof firstMode?.id === 'string' && firstMode.id.trim()) {
        refPayload.activeMode = firstMode.id.trim();
        refPayload.activeStep = 0;
      }
    } else if (kind === 'cfg' && Array.isArray(rawTemplate?.paths) && rawTemplate.paths.length > 0) {
      const firstPath = rawTemplate.paths[0] as Record<string, unknown> | undefined;
      if (typeof firstPath?.id === 'string' && firstPath.id.trim()) {
        refPayload.activePath = firstPath.id.trim();
      }
    }
    const block = `\`\`\`eh-widget\n${JSON.stringify(refPayload, null, 2)}\n\`\`\``;
    const base = formDetail.trim();
    formDetail = base ? `${base}\n\n${block}` : block;
    showToast(`已插入题库模板复用引用 "${key}"`);
  }

  async function copyWidgetAiSpec(kind: 'cfg' | 'grid-stepper') {
    const text = kind === 'cfg' ? CFG_AI_PROMPT_SPEC : GRID_STEPPER_AI_PROMPT_SPEC;
    try {
      await navigator.clipboard.writeText(text);
      showToast(
        kind === 'cfg'
          ? '已复制控制流图（cfg）AI 规范，可直接发给 AI 生成'
          : '已复制分步网格（grid-stepper）AI 规范，可直接发给 AI 生成',
        3200
      );
    } catch {
      showToast('复制失败，请检查浏览器剪贴板权限', 2800);
    }
  }

  let previewPoints = $derived(
    formPointsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  let previewTags = $derived(
    formTagsText
      .split(/[,，、;；]/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
  let conflictDialog: VersionConflictDialog;
</script>

<VersionConflictDialog bind:this={conflictDialog} />

<datalist id="adm-q-topics-list">
  {#each facetTopics as t (t)}
    <option value={t}></option>
  {/each}
</datalist>

<datalist id="adm-q-examtags-list">
  {#each facetExamTags as et (et)}
    <option value={et}></option>
  {/each}
</datalist>

<section class="adm-page" aria-labelledby="adm-questions-title">
  <header class="adm-page-head">
    <h1 id="adm-questions-title" class="adm-page-title">单题检索与在线纠错</h1>
    {#if canEdit}
      <div class="adm-head-actions">
        <button type="button" class="adm-btn adm-btn-primary" onclick={openCreateModal}>
          <AdminIcon name="plus" size={15} />
          <span>新增题目</span>
        </button>
      </div>
    {/if}
  </header>

  <!-- 多维度筛选栏 -->
  <form
    class="adm-filter-panel"
    onsubmit={(e) => {
      e.preventDefault();
      page = 1;
      void runSearch(1);
    }}
  >
    <div class="adm-filter-selects">
      <select class="adm-select" aria-label="选择题库" bind:value={filterBankId}>
        <option value="">全部题库</option>
        {#each allBanksList as b (b.id)}
          <option value={b.id}>{b.title}</option>
        {/each}
      </select>

      <select class="adm-select" aria-label="选择章节" bind:value={filterTopic}>
        <option value="">全部章节</option>
        {#each facetTopics as topic (topic)}
          <option value={topic}>{topic}</option>
        {/each}
      </select>

      <select class="adm-select" aria-label="选择题型" bind:value={filterType}>
        <option value="">全部题型</option>
        {#each QUESTION_TYPE_RAW_ORDER as t (t)}
          <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
        {/each}
      </select>

      <select class="adm-select" aria-label="选择期末考点" bind:value={filterExamTag}>
        <option value="">全部考点</option>
        {#each facetExamTags as et (et)}
          <option value={et}>{et}</option>
        {/each}
      </select>

      <select class="adm-select" aria-label="选择标签" bind:value={filterTag}>
        <option value="">全部标签</option>
        {#each facetTags as tag (tag)}
          <option value={tag}>{tag}</option>
        {/each}
      </select>

      <select class="adm-select" aria-label="筛选隐藏状态" bind:value={filterHidden}>
        <option value="all">全部可见性</option>
        <option value="only">仅隐藏</option>
        <option value="visible">仅公开</option>
      </select>
    </div>

    <div class="adm-filter-search-row">
      <div class="adm-input-wrap adm-flex-1">
        <span class="adm-input-lead" aria-hidden="true">
          <AdminIcon name="search" size={15} />
        </span>
        <input
          type="search"
          class="adm-input adm-input-has-lead"
          placeholder="按题号 / 题干 / 选项 / 解析 / 标签检索…"
          bind:value={filterKeyword}
        />
      </div>
      <button type="submit" class="adm-btn" disabled={searching}>
        {searching ? '检索中…' : '搜索'}
      </button>
      {#if hasActiveFilters}
        <button type="button" class="adm-btn adm-btn-ghost" onclick={resetAllFilters}>
          <AdminIcon name="x" size={14} />
          <span>重置</span>
        </button>
      {/if}
    </div>
  </form>

  {#if searchError}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>{searchError}</div>
    </div>
  {/if}

  <!-- 批量操作栏 -->
  {#if (canEdit || canHide) && selectedKeys.length > 0}
    <div class="adm-bulk-bar" role="region" aria-label="批量操作栏">
      <div class="adm-bulk-info">
        <strong>已选 {selectedKeys.length} 题</strong>
        <button
          type="button"
          class="adm-link-btn"
          onclick={() => {
            selectedKeys = [];
            bulkPanel = 'none';
          }}
        >
          取消选择
        </button>
      </div>

      {#if bulkPanel === 'none'}
        <div class="adm-row-actions">
          {#if canHide}
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              disabled={bulkVisibilityBusy || bulkBusy}
              onclick={() => void executeBulkVisibility(true)}
            >
              <AdminIcon name="eye-off" size={13} />
              <span>{bulkVisibilityBusy ? '处理中…' : '批量隐藏'}</span>
            </button>
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              disabled={bulkVisibilityBusy || bulkBusy}
              onclick={() => void executeBulkVisibility(false)}
            >
              <AdminIcon name="eye" size={13} />
              <span>批量取消隐藏</span>
            </button>
          {/if}
          {#if canEdit}
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              onclick={() => {
                bulkPanel = 'examTag';
                bulkInputValue = '';
              }}
            >
              <AdminIcon name="tag" size={13} />
              <span>批量设考点</span>
            </button>
            <button
              type="button"
              class="adm-btn adm-btn-xs"
              onclick={() => {
                bulkPanel = 'topic';
                bulkInputValue = '';
              }}
            >
              <AdminIcon name="layers" size={13} />
              <span>批量改章节</span>
            </button>
            <button
              type="button"
              class="adm-btn adm-btn-xs adm-btn-danger"
              onclick={() => (bulkDeleteConfirmOpen = true)}
            >
              <AdminIcon name="trash" size={13} />
              <span>批量删除</span>
            </button>
          {/if}
        </div>
      {:else if canEdit}
        <div class="adm-bulk-inline-form">
          <input
            type="text"
            class="adm-input adm-input-sm"
            list={bulkPanel === 'examTag' ? 'adm-q-examtags-list' : 'adm-q-topics-list'}
            placeholder={bulkPanel === 'examTag' ? '输入考点名（留空则清空考点）' : '输入目标章节名称'}
            bind:value={bulkInputValue}
          />
          <button
            type="button"
            class="adm-btn adm-btn-xs adm-btn-primary"
            disabled={bulkBusy}
            onclick={() =>
              void executeBulkMutation(bulkPanel === 'examTag' ? 'set_exam_tag' : 'set_topic')}
          >
            {bulkBusy ? '执行中…' : '应用'}
          </button>
          <button
            type="button"
            class="adm-btn adm-btn-xs"
            onclick={() => {
              bulkPanel = 'none';
              bulkInputValue = '';
            }}
          >
            取消
          </button>
        </div>
      {/if}
    </div>
  {/if}

  <div class="adm-section">
    <div class="adm-section-head">
      <span class="adm-muted">
        {#if totalCount > 0}
          显示第 <strong class="adm-num">{rangeStart}–{rangeEnd}</strong> 题，共
          <strong class="adm-num">{totalCount}</strong> 题
        {:else}
          共 <strong>0</strong> 题
        {/if}
      </span>

      {#if totalPages > 1}
        <div class="adm-pager">
          <button
            type="button"
            class="adm-btn adm-btn-xs"
            disabled={page <= 1 || searching}
            onclick={() => goToPage(page - 1)}
          >
            <AdminIcon name="chevron-left" size={14} />
            <span>上一页</span>
          </button>
          <span class="adm-pager-info adm-num">{page} / {totalPages}</span>
          <button
            type="button"
            class="adm-btn adm-btn-xs"
            disabled={page >= totalPages || searching}
            onclick={() => goToPage(page + 1)}
          >
            <span>下一页</span>
            <AdminIcon name="chevron-right" size={14} />
          </button>
        </div>
      {/if}
    </div>

    {#if results.length === 0}
      <p class="adm-empty">{searching ? '正在检索题库…' : '没有符合条件的题目'}</p>
    {:else}
      <div class="adm-table-wrap">
        <table class="adm-table">
          <thead>
            <tr>
              {#if canEdit || canHide}
                <th class="adm-col-check">
                  <input
                    type="checkbox"
                    aria-label="全选当前页题目"
                    checked={allOnPageSelected}
                    onchange={toggleSelectAllPage}
                  />
                </th>
              {/if}
              <th>题号 / 题库</th>
              <th>题型</th>
              <th>章节与考点</th>
              <th>题干</th>
              <th class="is-end">操作</th>
            </tr>
          </thead>
          <tbody>
            {#each results as item (`${item.bankId}:${item.question.id}`)}
              {@const checked = selectedKeySet.has(rowKey(item))}
              {@const hiddenReason = resolveHiddenReason(item)}
              {@const directlyHidden = isDirectlyQuestionHidden(item)}
              {@const rowToggling = togglingVisibilityKey === rowKey(item)}
              <tr class:is-row-selected={checked} class:is-row-muted={Boolean(hiddenReason)}>
                {#if canEdit || canHide}
                  <td class="adm-col-check">
                    <input
                      type="checkbox"
                      aria-label="选择题目 {item.question.id}"
                      {checked}
                      onchange={() => toggleRowSelection(item)}
                    />
                  </td>
                {/if}
                <td>
                  <div class="adm-cell-main">
                    <span class="adm-mono">{item.question.id}</span>
                    {#if hiddenReason}
                      <span class="adm-pill is-amber">
                        <AdminIcon name="eye-off" size={11} />
                        <span>{HIDDEN_REASON_LABELS[hiddenReason]}</span>
                      </span>
                    {/if}
                  </div>
                  <div class="adm-cell-sub">{item.bankId}</div>
                </td>
                <td>
                  <span class="adm-pill">{QUESTION_TYPE_LABELS[item.question.type]}</span>
                </td>
                <td class="adm-cell-topic">
                  <div class="adm-cell-main">{item.question.topic}</div>
                  {#if item.question.examTag}
                    <div class="adm-cell-sub">
                      <span class="adm-pill is-primary">{item.question.examTag}</span>
                    </div>
                  {/if}
                  {#if item.question.tags?.length}
                    <div class="adm-mini-tags">
                      {#each item.question.tags.slice(0, 4) as tg (tg)}
                        <span class="adm-mini-tag">{tg}</span>
                      {/each}
                    </div>
                  {/if}
                </td>
                <td class="adm-cell-stem">{item.question.stem.slice(0, 150)}</td>
                <td class="is-end">
                  <div class="adm-row-actions">
                    {#if canHide}
                      {#if directlyHidden}
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          disabled={rowToggling}
                          onclick={() => void handleToggleQuestionVisibility(item, false)}
                        >
                          <AdminIcon name="eye" size={13} />
                          <span>{rowToggling ? '处理中…' : '取消隐藏'}</span>
                        </button>
                      {:else if hiddenReason}
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          disabled
                          title={`由${HIDDEN_REASON_LABELS[hiddenReason]}控制，请前往题库与目录调整`}
                        >
                          上级隐藏
                        </button>
                      {:else}
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          disabled={rowToggling}
                          onclick={() => void handleToggleQuestionVisibility(item, true)}
                        >
                          <AdminIcon name="eye-off" size={13} />
                          <span>{rowToggling ? '处理中…' : '隐藏'}</span>
                        </button>
                      {/if}
                    {/if}
                    {#if canEdit}
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs"
                        onclick={() => openEditModal(item)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs"
                        title="复制为新题"
                        onclick={() => openDuplicateModal(item)}
                      >
                        <AdminIcon name="copy" size={13} />
                      </button>
                      <button
                        type="button"
                        class="adm-btn adm-btn-xs adm-btn-danger"
                        onclick={() => (deleteTarget = item)}
                      >
                        删除
                      </button>
                    {/if}
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      {#if totalPages > 1}
        <div class="adm-pager-foot">
          <button
            type="button"
            class="adm-btn adm-btn-xs"
            disabled={page <= 1 || searching}
            onclick={() => goToPage(page - 1)}
          >
            <AdminIcon name="chevron-left" size={14} />
            <span>上一页</span>
          </button>
          <span class="adm-pager-info adm-num">第 {page} / {totalPages} 页</span>
          <button
            type="button"
            class="adm-btn adm-btn-xs"
            disabled={page >= totalPages || searching}
            onclick={() => goToPage(page + 1)}
          >
            <span>下一页</span>
            <AdminIcon name="chevron-right" size={14} />
          </button>
        </div>
      {/if}
    {/if}
  </div>
</section>

<!-- 单题编辑 / 新增弹窗（左侧表单 + 右侧实时 RichText 预览） -->
<dialog
  bind:this={editorDialogEl}
  class="eh-dialog adm-dialog-editor"
  closedby="any"
  aria-labelledby="qEditorHeading"
  onclose={() => {
    if (editorOpen) editorOpen = false;
  }}
  onkeydown={handleEditorKeydown}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <div>
        <h2 id="qEditorHeading" class="eh-modal-title">
          {editorMode === 'create' ? '新增题目' : `在线纠错 · ${editorOriginalQid}`}
        </h2>
        <span class="adm-cell-sub">按 Ctrl / ⌘ + S 可快捷保存</span>
      </div>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={closeEditorModal}>
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <form class="adm-editor-split" onsubmit={(e) => void handleSaveQuestion(e)} novalidate>
      <div class="adm-editor-form">
        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">所属题库</span>
            <select
              class="adm-select"
              disabled={editorMode === 'edit'}
              bind:value={editorBankId}
            >
              {#each allBanksList as b (b.id)}
                <option value={b.id}>{b.title}</option>
              {/each}
            </select>
          </label>

          <label class="adm-field">
            <span class="adm-field-label">题目 ID</span>
            <input
              type="text"
              class="adm-input adm-mono"
              class:is-invalid={Boolean(formErrors.id)}
              aria-invalid={Boolean(formErrors.id)}
              aria-describedby={formErrors.id ? 'err-q-id' : undefined}
              required
              bind:value={formId}
              oninput={() => {
                if (formErrors.id) formErrors = { ...formErrors, id: '' };
              }}
            />
            {#if formErrors.id}
              <span id="err-q-id" class="adm-field-err">{formErrors.id}</span>
            {/if}
          </label>
        </div>

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">题型</span>
            <select
              class="adm-select"
              value={formType}
              onchange={(e) => handleTypeChange(e.currentTarget.value as QuestionType)}
            >
              {#each QUESTION_TYPE_RAW_ORDER.filter((t) => t !== 'fenlu' || editorSubjectId === 'javaee') as t (t)}
                <option value={t}>{QUESTION_TYPE_FULL_LABELS[t]}</option>
              {/each}
            </select>
          </label>

          <label class="adm-field">
            <span class="adm-field-label">期末考点 (examTag)</span>
            <input
              type="text"
              class="adm-input"
              list="adm-q-examtags-list"
              placeholder="如：单选 / 客观高频考点"
              bind:value={formExamTag}
            />
          </label>
        </div>

        <label class="adm-field">
          <span class="adm-field-label">章节 / 专题 (topic)</span>
          <input
            type="text"
            class="adm-input"
            list="adm-q-topics-list"
            class:is-invalid={Boolean(formErrors.topic)}
            aria-invalid={Boolean(formErrors.topic)}
            aria-describedby={formErrors.topic ? 'err-q-topic' : undefined}
            required
            bind:value={formTopic}
            oninput={() => {
              if (formErrors.topic) formErrors = { ...formErrors, topic: '' };
            }}
          />
          {#if formErrors.topic}
            <span id="err-q-topic" class="adm-field-err">{formErrors.topic}</span>
          {/if}
        </label>

        <div class="adm-form-2">
          <label class="adm-field">
            <span class="adm-field-label">知识点标签 (tags，逗号分隔)</span>
            <input type="text" class="adm-input" placeholder="缺陷管理, 边界值" bind:value={formTagsText} />
          </label>

          <label class="adm-field">
            <span class="adm-field-label">来源 (source，可选)</span>
            <input type="text" class="adm-input" placeholder="章节测验 / 教材原题" bind:value={formSource} />
          </label>
        </div>

        <label class="adm-field">
          <span class="adm-field-label">题干（支持 Markdown 图片与代码块）</span>
          <textarea
            class="adm-textarea"
            rows="4"
            class:is-invalid={Boolean(formErrors.stem)}
            aria-invalid={Boolean(formErrors.stem)}
            aria-describedby={formErrors.stem ? 'err-q-stem' : undefined}
            required
            bind:value={formStem}
            oninput={() => {
              if (formErrors.stem) formErrors = { ...formErrors, stem: '' };
            }}
          ></textarea>
          {#if formErrors.stem}
            <span id="err-q-stem" class="adm-field-err">{formErrors.stem}</span>
          {/if}
        </label>

        {#if formType === 'single' || formType === 'multi' || formType === 'judge'}
          <div class="adm-field">
            <div class="adm-field-head">
              <span class="adm-field-label">选项（点击左侧对勾可直选标准答案）</span>
              <button type="button" class="adm-link-btn" onclick={addOptionRow}>
                <AdminIcon name="plus" size={13} />
                <span>添加选项</span>
              </button>
            </div>
            <div class="adm-opt-list">
              {#each formOptions as opt, idx (idx)}
                {@const isCorrect = isOptionMarkedCorrect(opt.key)}
                <div class="adm-opt-row">
                  <button
                    type="button"
                    class="adm-opt-mark"
                    class:is-correct={isCorrect}
                    aria-label="将选项 {opt.key} 设为正确答案"
                    aria-pressed={isCorrect}
                    onclick={() => toggleOptionCorrect(opt.key)}
                  >
                    <AdminIcon name="check" size={13} />
                  </button>
                  <input
                    type="text"
                    class="adm-input adm-opt-key"
                    value={opt.key}
                    oninput={(e) => {
                      const next = [...formOptions];
                      next[idx] = { ...next[idx], key: e.currentTarget.value };
                      formOptions = next;
                    }}
                  />
                  <input
                    type="text"
                    class="adm-input"
                    value={opt.text}
                    placeholder="选项内容"
                    oninput={(e) => {
                      const next = [...formOptions];
                      next[idx] = { ...next[idx], text: e.currentTarget.value };
                      formOptions = next;
                    }}
                  />
                  <button
                    type="button"
                    class="adm-btn adm-btn-xs"
                    aria-label="删除选项"
                    onclick={() => removeOptionRow(idx)}
                  >
                    <AdminIcon name="trash" size={13} />
                  </button>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        <label class="adm-field">
          <span class="adm-field-label">
            标准答案
            {#if formType === 'multi'}（逗号分隔，如 A,C）{:else if formType === 'blank' || formType === 'fenlu'}（每空一行）{:else if formType === 'judge'}（T 或 F）{/if}
          </span>
          {#if formType === 'blank' || formType === 'fenlu'}
            <textarea class="adm-textarea" rows={formType === 'fenlu' ? 8 : 2} bind:value={formCorrectAnswer}></textarea>
          {:else}
            <input type="text" class="adm-input" bind:value={formCorrectAnswer} />
          {/if}
        </label>

        <label class="adm-field">
          <span class="adm-field-label">分点要点 (points，每行一条)</span>
          <textarea class="adm-textarea" rows="3" bind:value={formPointsText}></textarea>
        </label>

        <label class="adm-field">
          <span class="adm-field-label">核心速记 (brief)</span>
          <input type="text" class="adm-input" bind:value={formBrief} />
        </label>

        <div class="adm-field">
          <div class="adm-field-head adm-widget-field-head">
            <label for="adm-q-detail" class="adm-field-label">
              完整解析 (detail，支持图片、代码块与 eh-widget 交互图解)
            </label>
            <div class="adm-inline-gap adm-widget-toolbar">
              {#if detailWidgetStatus.total > 0}
                {#if detailWidgetStatus.errors > 0}
                  <span class="adm-pill is-warn">图解语法有误 ({detailWidgetStatus.errors})</span>
                {:else}
                  <span class="adm-pill is-ok">图解就绪 ({detailWidgetStatus.valid})</span>
                {/if}
              {/if}
              <button
                type="button"
                class="adm-link-btn"
                onclick={() => (detailInlinePreviewManual = !showDetailInlinePreview)}
              >
                <AdminIcon name={showDetailInlinePreview ? 'eye-off' : 'eye'} size={13} />
                <span>{showDetailInlinePreview ? '收起内联预览' : '解析实时预览'}</span>
              </button>
            </div>
          </div>

          <div class="adm-widget-insert-bar">
            <button type="button" class="adm-btn adm-btn-xs" onclick={insertCfgWidgetTemplate}>
              <AdminIcon name="plus" size={12} />
              <span>控制流图 (cfg)</span>
            </button>
            <button type="button" class="adm-btn adm-btn-xs" onclick={insertGridStepperTemplate}>
              <AdminIcon name="plus" size={12} />
              <span>分步网格 (grid-stepper)</span>
            </button>
            <button type="button" class="adm-btn adm-btn-xs adm-btn-ghost" onclick={() => void copyWidgetAiSpec('cfg')}>
              <AdminIcon name="copy" size={12} />
              <span>复制 cfg 规范</span>
            </button>
            <button type="button" class="adm-btn adm-btn-xs adm-btn-ghost" onclick={() => void copyWidgetAiSpec('grid-stepper')}>
              <AdminIcon name="copy" size={12} />
              <span>复制 grid-stepper 规范</span>
            </button>
          </div>

          {#if editorBankWidgetKeys.length > 0}
            <div class="adm-widget-key-bar" aria-label="复用本题库根级 widgets 模板">
              <span class="adm-muted">题库模板复用：</span>
              {#each editorBankWidgetKeys as wKey (wKey)}
                <button
                  type="button"
                  class="adm-pill adm-pill-btn adm-mono"
                  onclick={() => insertWidgetUseRef(wKey)}
                  title={`插入 { "use": "${wKey}" } 引用块`}
                >
                  + {wKey}
                </button>
              {/each}
            </div>
          {/if}

          <textarea
            id="adm-q-detail"
            class="adm-textarea adm-mono"
            rows="6"
            placeholder="输入解析正文，或粘贴 ```eh-widget ... ```（支持 cfg / grid-stepper / 根级 widgets 复用）…"
            bind:value={formDetail}
          ></textarea>

          {#if showDetailInlinePreview}
            <div class="adm-detail-inline-preview" aria-label="解析实时渲染预览">
              <div class="adm-detail-inline-head">
                <span>解析实时预览（含 eh-widget 交互图解）</span>
                {#if detailWidgetStatus.total > 0}
                  <span class="adm-muted">可直接在下方交互测试模式切换与步进后再保存</span>
                {/if}
              </div>
              {#if formDetail.trim()}
                <RichText text={formDetail} widgets={editorBankWidgets} />
              {:else}
                <p class="adm-muted">输入解析或粘贴 eh-widget 代码块后即时渲染…</p>
              {/if}
            </div>
          {/if}
        </div>

        <div class="eh-modal-foot">
          <button type="button" class="adm-btn" onclick={closeEditorModal}>取消</button>
          <button type="submit" class="adm-btn adm-btn-primary" disabled={saving}>
            {saving ? '保存中…' : '保存并立即生效'}
          </button>
        </div>
      </div>

      <!-- 右侧实时渲染预览 -->
      <aside class="adm-editor-preview" aria-label="实时预览">
        <div class="adm-preview-head">
          <span>实时预览</span>
          <span class="adm-pill">{QUESTION_TYPE_FULL_LABELS[formType]}</span>
        </div>

        <div class="adm-preview-block">
          <div class="adm-preview-sub">题干</div>
          {#if formStem.trim()}
            <RichText text={formStem} widgets={editorBankWidgets} />
          {:else}
            <p class="adm-muted">输入题干后在此实时预览图片与代码块…</p>
          {/if}
        </div>

        {#if (formType === 'single' || formType === 'multi' || formType === 'judge') && formOptions.length > 0}
          <div class="adm-preview-block">
            <div class="adm-preview-sub">选项与标准答案</div>
            <ul class="adm-preview-opts">
              {#each formOptions as opt, idx (idx)}
                {@const ok = isOptionMarkedCorrect(opt.key)}
                <li class:is-correct={ok}>
                  <span class="adm-mono adm-preview-opt-k">{opt.key}.</span>
                  <span>{opt.text || '（未填写）'}</span>
                </li>
              {/each}
            </ul>
          </div>
        {:else if formCorrectAnswer.trim()}
          <div class="adm-preview-block">
            <div class="adm-preview-sub">标准答案</div>
            <div class="adm-preview-ans">{formCorrectAnswer}</div>
          </div>
        {/if}

        {#if formBrief.trim()}
          <div class="adm-preview-block">
            <div class="adm-preview-sub">核心速记</div>
            <p class="adm-preview-brief">{formBrief}</p>
          </div>
        {/if}

        {#if previewPoints.length > 0}
          <div class="adm-preview-block">
            <div class="adm-preview-sub">分点要点</div>
            <ul class="eh-points-list">
              {#each previewPoints as pt, i (i)}
                <li class="eh-point-item">
                  <span class="eh-point-bullet" aria-hidden="true"></span>
                  <div class="min-w-0 flex-1"><RichText text={pt} widgets={editorBankWidgets} /></div>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if formDetail.trim()}
          <div class="adm-preview-block">
            <div class="adm-preview-sub">完整解析</div>
            <RichText text={formDetail} widgets={editorBankWidgets} />
          </div>
        {/if}

        {#if previewTags.length > 0}
          <div class="adm-preview-block">
            <div class="adm-mini-tags">
              {#each previewTags as tg (tg)}
                <span class="adm-mini-tag">{tg}</span>
              {/each}
            </div>
          </div>
        {/if}
      </aside>
    </form>
  </div>
</dialog>

<!-- 删除单题确认弹窗 -->
<dialog
  bind:this={deleteDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="delQHeading"
  onclose={() => {
    if (deleteTarget) deleteTarget = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="delQHeading" class="eh-modal-title">删除题目</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={() => {
          deleteTarget = null;
          if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
        }}
      >
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <p class="adm-dialog-lead">
      确定从题库 <code class="adm-mono">{deleteTarget?.bankId ?? ''}</code> 中删除题目 <strong class="adm-mono">{deleteTarget?.question.id ?? ''}</strong> 吗？删除前将自动保存一份历史版本快照。
    </p>

    <div class="eh-modal-foot">
      <button
        type="button"
        class="adm-btn"
        onclick={() => {
          deleteTarget = null;
          if (deleteDialogEl?.open) void closeDialog(deleteDialogEl);
        }}
      >
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        disabled={deleting}
        onclick={() => void confirmDeleteQuestion()}
      >
        {deleting ? '删除中…' : '确认删除'}
      </button>
    </div>
  </div>
</dialog>

<!-- 批量删除确认弹窗 -->
<dialog
  bind:this={bulkDeleteDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="bulkDelHeading"
  onclose={() => {
    if (bulkDeleteConfirmOpen) bulkDeleteConfirmOpen = false;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="bulkDelHeading" class="eh-modal-title">确认批量删除</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={() => (bulkDeleteConfirmOpen = false)}
      >
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <p class="adm-dialog-lead">
      即将永久删除已选中的 <strong>{selectedKeys.length}</strong> 道题目。每个涉及的题库会在删除前自动保存一份历史版本快照以支持回滚。
    </p>

    <div class="eh-modal-foot">
      <button type="button" class="adm-btn" onclick={() => (bulkDeleteConfirmOpen = false)}>
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        disabled={bulkBusy}
        onclick={() => void executeBulkMutation('delete')}
      >
        {bulkBusy ? '删除中…' : `删除 ${selectedKeys.length} 题`}
      </button>
    </div>
  </div>
</dialog>
