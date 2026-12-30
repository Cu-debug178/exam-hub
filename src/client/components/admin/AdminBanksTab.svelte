<script lang="ts">
  import VersionConflictDialog from './VersionConflictDialog.svelte';
  import {
    secretScopeIdForSubject,
    type AdminBankBaseVersion,
    type AdminGlobalConfig,
    type ExamBank,
    type FilterQuestionType,
  } from '../../../shared/types';
  import {
    fetchAdminBankDetail,
    restoreStaticAdminBank,
    rollbackAdminBank,
    saveAdminBankWidgets,
    saveAdminConfig,
    uploadAdminBank,
    type AdminBankHistoryItem,
    type AdminCatalogBankItem,
    type AdminCatalogResponse,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_BOOK_ORDER, QUESTION_TYPE_LABELS } from '../../lib/banks';
  import { triggerBlobDownload } from '../../lib/export/text-utils';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import {
    CFG_WIDGET_TEMPLATE,
    GRID_STEPPER_WIDGET_TEMPLATE,
    parseWidgetSpec,
  } from '../../lib/widgets';
  import WidgetRenderer from '../WidgetRenderer.svelte';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime, TYPE_BAR_CLASS } from './admin-utils';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    loading: boolean;
    onReload: () => Promise<void>;
    onManageKeys: (id: string) => void;
    onJumpBlueprint: (bankId: string) => void;
    onJumpQuestions: (bankId: string) => void;
  }

  let { catalogData, loading, onReload, onManageKeys, onJumpBlueprint, onJumpQuestions }: Props = $props();

  type StatusFilter = 'all' | 'overridden' | 'blueprint' | 'hidden';

  let draftConfig = $state<AdminGlobalConfig>({
    hiddenSubjects: [],
    hiddenBanks: [],
    hiddenTopics: {},
    defaultMockSources: {},
    preloadBankId: null,
    keyHiddenBanks: [],
    keyHiddenBooks: {},
    keyHiddenQuestions: {},
  });
  // 草稿与基线一起冻结，其他操作刷新目录时不能顺带升级本地编辑的版本。
  let configVersion = $state(0);
  let widgetsVersion = $state<AdminBankBaseVersion | null>(null);
  let historyVersion = $state<AdminBankBaseVersion | null>(null);
  let uploadVersion: AdminBankBaseVersion = 0;
  let configDirty = $state(false);
  let savingConfig = $state(false);

  let keyword = $state('');
  let statusFilter = $state<StatusFilter>('all');

  let expandedTopicBankId = $state<string | null>(null);
  let topicSearch = $state('');
  let historyBankId = $state<string | null>(null);
  let historyList = $state<AdminBankHistoryItem[]>([]);
  let historyLoading = $state(false);
  let widgetsBankId = $state<string | null>(null);
  let widgetsJsonDraft = $state('');
  let widgetsLoading = $state(false);
  let widgetsSaving = $state(false);
  let busyBankId = $state<string | null>(null);
  let renamingSubjectId = $state<string | null>(null);
  let renamingName = $state('');

  function commitSubjectRename(subjectId: string) {
    const name = renamingName.trim().slice(0, 60);
    if (name) {
      draftConfig = { ...draftConfig, subjectNames: { ...(draftConfig.subjectNames ?? {}), [subjectId]: name } };
      configDirty = true;
      showToast('已改名，点「保存全局开关」生效');
    }
    renamingSubjectId = null;
  }

  let uploadTargetBankId = $state<string>('');
  let uploadError = $state<string | null>(null);
  let uploading = $state(false);
  let fileInputEl = $state<HTMLInputElement | null>(null);

  let restoreConfirmBank = $state<AdminCatalogBankItem | null>(null);
  let restoreDialogEl = $state<HTMLDialogElement | null>(null);

  $effect(() => {
    if (catalogData?.config && !configDirty) {
      configVersion = catalogData.configVersion;
      const snap = structuredClone($state.snapshot(catalogData.config));
      draftConfig = {
        ...snap,
        preloadBankId: snap.preloadBankId ?? null,
        keyHiddenBanks: snap.keyHiddenBanks ?? [],
        keyHiddenBooks: snap.keyHiddenBooks ?? {},
        keyHiddenQuestions: snap.keyHiddenQuestions ?? {},
      };
    }
  });

  let preloadBankOptions = $derived.by(() => {
    const out: Array<{ id: string; label: string }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      for (const b of subj.banks) {
        out.push({ id: b.id, label: `${subj.shortName} · ${b.title} (${b.id})` });
      }
    }
    return out;
  });

  $effect(() => {
    const dlg = restoreDialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (restoreConfirmBank && !dlg.open) openDialog(dlg);
    else if (!restoreConfirmBank && dlg.open) void closeDialog(dlg);
  });

  let filteredSubjects = $derived.by(() => {
    const kw = keyword.trim().toLowerCase();
    const out: Array<{
      subject: AdminCatalogResponse['subjects'][number];
      banks: AdminCatalogBankItem[];
    }> = [];
    for (const subj of catalogData?.subjects ?? []) {
      const subjHidden = draftConfig.hiddenSubjects.includes(subj.id);
      const subjMatchesKw =
        !kw ||
        subj.name.toLowerCase().includes(kw) ||
        subj.shortName.toLowerCase().includes(kw) ||
        subj.id.toLowerCase().includes(kw);

      const banks = subj.banks.filter((b) => {
        const bankHidden = subjHidden || draftConfig.hiddenBanks.includes(b.id);
        const bankSecretHidden =
          (draftConfig.keyHiddenBanks ?? []).includes(b.id) ||
          (draftConfig.keyHiddenBooks?.[b.id]?.length ?? 0) > 0 ||
          (draftConfig.keyHiddenQuestions?.[b.id]?.length ?? 0) > 0;
        if (statusFilter === 'overridden' && !b.isOverridden) return false;
        if (statusFilter === 'blueprint' && !b.hasExamBlueprint) return false;
        if (statusFilter === 'hidden' && !bankHidden && !bankSecretHidden) return false;
        if (kw && !subjMatchesKw) {
          return (
            b.title.toLowerCase().includes(kw) ||
            b.id.toLowerCase().includes(kw)
          );
        }
        return true;
      });

      if (banks.length > 0 || (statusFilter === 'hidden' && subjHidden && subjMatchesKw)) {
        out.push({ subject: subj, banks });
      }
    }
    return out;
  });

  function discardConfigChanges() {
    if (!catalogData?.config) return;
    const snap = structuredClone($state.snapshot(catalogData.config));
    draftConfig = {
      ...snap,
      preloadBankId: snap.preloadBankId ?? null,
      keyHiddenBanks: snap.keyHiddenBanks ?? [],
      keyHiddenBooks: snap.keyHiddenBooks ?? {},
      keyHiddenQuestions: snap.keyHiddenQuestions ?? {},
    };
    configDirty = false;
    showToast('已恢复未保存的开关修改');
  }

  function handlePreloadBankChange(nextId: string) {
    draftConfig = {
      ...draftConfig,
      preloadBankId: nextId.trim() || null,
    };
    configDirty = true;
  }

  function toggleHiddenSubject(subjectId: string) {
    const exists = draftConfig.hiddenSubjects.includes(subjectId);
    draftConfig = {
      ...draftConfig,
      hiddenSubjects: exists
        ? draftConfig.hiddenSubjects.filter((id) => id !== subjectId)
        : [...draftConfig.hiddenSubjects, subjectId],
    };
    configDirty = true;
  }

  function toggleHiddenBank(bankId: string) {
    const exists = draftConfig.hiddenBanks.includes(bankId);
    draftConfig = {
      ...draftConfig,
      hiddenBanks: exists
        ? draftConfig.hiddenBanks.filter((id) => id !== bankId)
        : [...draftConfig.hiddenBanks, bankId],
    };
    configDirty = true;
  }

  function toggleKeyHiddenBank(bankId: string) {
    const current = draftConfig.keyHiddenBanks ?? [];
    const exists = current.includes(bankId);
    draftConfig = {
      ...draftConfig,
      keyHiddenBanks: exists ? current.filter((id) => id !== bankId) : [...current, bankId],
    };
    configDirty = true;
  }

  function toggleKeyHiddenBook(bankId: string, type: FilterQuestionType) {
    const current = draftConfig.keyHiddenBooks?.[bankId] ?? [];
    const exists = current.includes(type);
    const nextList = exists ? current.filter((t) => t !== type) : [...current, type];
    const nextMap = { ...(draftConfig.keyHiddenBooks ?? {}) };
    if (nextList.length > 0) nextMap[bankId] = nextList;
    else delete nextMap[bankId];
    draftConfig = { ...draftConfig, keyHiddenBooks: nextMap };
    configDirty = true;
  }

  function countSubjectSecretItems(banks: AdminCatalogBankItem[]): number {
    let count = 0;
    for (const b of banks) {
      if ((draftConfig.keyHiddenBanks ?? []).includes(b.id)) count += 1;
      count += draftConfig.keyHiddenBooks?.[b.id]?.length ?? 0;
      count += draftConfig.keyHiddenQuestions?.[b.id]?.length ?? 0;
    }
    return count;
  }

  function toggleHiddenTopic(bankId: string, topic: string) {
    const current = draftConfig.hiddenTopics[bankId] ?? [];
    const exists = current.includes(topic);
    const nextList = exists ? current.filter((t) => t !== topic) : [...current, topic];
    const nextMap = { ...draftConfig.hiddenTopics };
    if (nextList.length > 0) nextMap[bankId] = nextList;
    else delete nextMap[bankId];
    draftConfig = { ...draftConfig, hiddenTopics: nextMap };
    configDirty = true;
  }

  function setAllTopicsHidden(bankId: string, topics: string[], hide: boolean) {
    const nextMap = { ...draftConfig.hiddenTopics };
    if (hide && topics.length > 0) nextMap[bankId] = [...topics];
    else delete nextMap[bankId];
    draftConfig = { ...draftConfig, hiddenTopics: nextMap };
    configDirty = true;
  }

  function getSubjectDefaultMockBanks(subjectId: string, banks: AdminCatalogBankItem[]): string[] {
    const configured = draftConfig.defaultMockSources[subjectId]?.enabledBankIds;
    if (configured && configured.length > 0) return configured;
    const bpIds = banks.filter((b) => b.hasExamBlueprint).map((b) => b.id);
    return bpIds.length > 0 ? bpIds : banks[0] ? [banks[0].id] : [];
  }

  function toggleDefaultMockBank(subjectId: string, bankId: string, banks: AdminCatalogBankItem[]) {
    const cur = getSubjectDefaultMockBanks(subjectId, banks);
    const exists = cur.includes(bankId);
    const next = exists ? cur.filter((id) => id !== bankId) : [...cur, bankId];
    const nextMap = { ...draftConfig.defaultMockSources };
    if (next.length > 0) {
      nextMap[subjectId] = {
        ...nextMap[subjectId],
        enabledBankIds: next,
      };
    } else {
      delete nextMap[subjectId];
    }
    draftConfig = { ...draftConfig, defaultMockSources: nextMap };
    configDirty = true;
  }

  async function handleSaveConfig() {
    savingConfig = true;
    try {
      await saveAdminConfig(draftConfig, configVersion);
      configDirty = false;
      await onReload();
      showToast('全局目录与默认模拟卷配置已生效');
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '保存配置失败', 3200);
    } finally {
      savingConfig = false;
    }
  }

  function triggerUploadForBank(bankId: string, baseVersion: AdminBankBaseVersion = 0) {
    uploadVersion = baseVersion;
    uploadTargetBankId = bankId;
    uploadError = null;
    if (fileInputEl) {
      fileInputEl.value = '';
      fileInputEl.click();
    }
  }

  function validateBankJsonClient(
    raw: unknown,
    expectedBankId: string
  ): { ok: true; bank: ExamBank } | { ok: false; error: string } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'JSON 根节点必须是对象' };
    }
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const subjectId = typeof obj.subjectId === 'string' ? obj.subjectId.trim() : '';
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!id) return { ok: false, error: '缺少题库字段 id' };
    if (expectedBankId && id !== expectedBankId) {
      return { ok: false, error: `文件 id ("${id}") 与目标题库 ("${expectedBankId}") 不匹配` };
    }
    if (!subjectId) return { ok: false, error: '缺少科目字段 subjectId' };
    if (!title) return { ok: false, error: '缺少题库标题 title' };
    if (!Array.isArray(obj.questions)) return { ok: false, error: '缺少题目数组 questions' };

    const seen = new Set<string>();
    const dups: string[] = [];
    for (let i = 0; i < obj.questions.length; i++) {
      const q = obj.questions[i] as Record<string, unknown> | null;
      if (!q || typeof q !== 'object') {
        return { ok: false, error: `第 ${i + 1} 题格式无效` };
      }
      const qid = typeof q.id === 'string' ? q.id.trim() : '';
      if (!qid) return { ok: false, error: `第 ${i + 1} 题缺少 id` };
      if (seen.has(qid)) dups.push(qid);
      seen.add(qid);
      if (typeof q.stem !== 'string' || !q.stem.trim()) {
        return { ok: false, error: `题目 ${qid} 缺少题干 stem` };
      }
      if (typeof q.topic !== 'string' || !q.topic.trim()) {
        return { ok: false, error: `题目 ${qid} 缺少章节 topic` };
      }
    }
    if (dups.length > 0) {
      return { ok: false, error: `发现重复题目 ID：${Array.from(new Set(dups)).slice(0, 6).join(', ')}` };
    }
    if (
      obj.widgets !== undefined &&
      obj.widgets !== null &&
      (typeof obj.widgets !== 'object' || Array.isArray(obj.widgets))
    ) {
      return { ok: false, error: '根级 widgets 字段必须是 JSON 对象' };
    }
    return { ok: true, bank: raw as ExamBank };
  }

  async function handleFileSelected(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    uploadError = null;
    uploading = true;

    try {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('JSON 解析失败，请检查文件语法');
      }

      const checked = validateBankJsonClient(parsed, uploadTargetBankId);
      if (!checked.ok) {
        throw new Error(checked.error);
      }

      const targetId = uploadTargetBankId || checked.bank.id;
      const res = await uploadAdminBank(targetId, uploadVersion, checked.bank, `上传文件 ${file.name}`);
      showToast(`题库 ${targetId} 已覆盖并生效（v${res.version}，共 ${checked.bank.questions.length} 题）`, 3200);
      await onReload();
      if (historyBankId === targetId) {
        historyVersion = res.version;
        historyList = res.history;
      }
    } catch (err) {
      if (conflictDialog.show(err)) return;
      uploadError = err instanceof Error ? err.message : '上传失败';
      showToast(uploadError, 3600);
    } finally {
      uploading = false;
    }
  }

  async function handleExportBank(bankId: string) {
    busyBankId = bankId;
    try {
      const detail = await fetchAdminBankDetail(bankId);
      const blob = new Blob([JSON.stringify(detail.bank, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      // 与导出适配器共用 triggerBlobDownload：延迟 4 秒再 revoke，
      // 同步 revoke 在个别浏览器（旧 Safari/Firefox）会取消下载。
      triggerBlobDownload(blob, `${bankId}.json`);
      showToast(`已导出 ${bankId}.json`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出失败', 3200);
    } finally {
      busyBankId = null;
    }
  }

  function handleToggleTopics(bankId: string) {
    if (expandedTopicBankId === bankId) {
      expandedTopicBankId = null;
      return;
    }
    expandedTopicBankId = bankId;
    topicSearch = '';
  }

  async function handleToggleHistory(bankId: string) {
    if (historyBankId === bankId) {
      historyBankId = null;
      return;
    }
    widgetsBankId = null;
    historyBankId = bankId;
    historyLoading = true;
    historyVersion = null;
    try {
      const detail = await fetchAdminBankDetail(bankId);
      if (historyBankId !== bankId) return;
      historyVersion = detail.baseVersion;
      historyList = detail.history;
    } catch (err) {
      if (historyBankId !== bankId) return;
      historyList = [];
      showToast(err instanceof Error ? err.message : '加载历史版本失败', 3200);
    } finally {
      if (historyBankId === bankId) historyLoading = false;
    }
  }

  function extractJsonFromFencedTemplate(fenced: string): Record<string, unknown> {
    const inner = fenced.replace(/^```eh-widget\s*/i, '').replace(/\s*```$/, '').trim();
    return JSON.parse(inner) as Record<string, unknown>;
  }

  async function handleToggleWidgets(bankId: string) {
    if (widgetsBankId === bankId) {
      widgetsBankId = null;
      return;
    }
    historyBankId = null;
    widgetsBankId = bankId;
    widgetsLoading = true;
    widgetsVersion = null;
    widgetsJsonDraft = '{}';
    try {
      const detail = await fetchAdminBankDetail(bankId);
      if (widgetsBankId !== bankId) return;
      widgetsVersion = detail.baseVersion;
      widgetsJsonDraft = detail.bank.widgets
        ? JSON.stringify(detail.bank.widgets, null, 2)
        : '{}';
    } catch (err) {
      if (widgetsBankId !== bankId) return;
      widgetsBankId = null;
      showToast(err instanceof Error ? err.message : '加载图解模板失败', 3200);
    } finally {
      if (!widgetsBankId || widgetsBankId === bankId) widgetsLoading = false;
    }
  }

  let parsedWidgetsPreview = $derived.by(() => {
    const raw = widgetsJsonDraft.trim();
    if (!raw || raw === '{}') {
      return {
        parseError: null as string | null,
        entries: [] as Array<{
          key: string;
          spec: import('../../../shared/types').EhWidgetSpec | null;
          error: string | null;
          raw: string;
        }>,
        value: null as Record<string, unknown> | null,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        parseError: `JSON 语法错误：${err instanceof Error ? err.message : '无效 JSON'}`,
        entries: [],
        value: null,
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        parseError: '根节点必须是 JSON 对象（形如 { "template-key": { "kind": ... } }）',
        entries: [],
        value: null,
      };
    }
    const obj = parsed as Record<string, unknown>;
    const entries = Object.entries(obj).map(([key, val]) => {
      const rawEntry = JSON.stringify(val, null, 2);
      const checked = parseWidgetSpec(rawEntry);
      return checked.ok
        ? { key, spec: checked.spec, error: null, raw: rawEntry }
        : { key, spec: null, error: checked.error, raw: rawEntry };
    });
    return { parseError: null, entries, value: obj };
  });

  function appendRootWidgetExample(kind: 'cfg' | 'grid-stepper') {
    const baseObj =
      parsedWidgetsPreview.value && !parsedWidgetsPreview.parseError
        ? { ...parsedWidgetsPreview.value }
        : {};
    const prefix = kind === 'cfg' ? 'cfg-demo' : 'grid-demo';
    let key = prefix;
    let suffix = 2;
    while (Object.prototype.hasOwnProperty.call(baseObj, key)) {
      key = `${prefix}-${suffix++}`;
    }
    baseObj[key] = extractJsonFromFencedTemplate(
      kind === 'cfg' ? CFG_WIDGET_TEMPLATE : GRID_STEPPER_WIDGET_TEMPLATE
    );
    widgetsJsonDraft = JSON.stringify(baseObj, null, 2);
    showToast(`已追加根级模板 "${key}"，可在下方实时预览`);
  }

  async function handleSaveBankWidgets(bankId: string) {
    if (widgetsSaving || widgetsVersion === null) return;
    if (parsedWidgetsPreview.parseError) {
      showToast(parsedWidgetsPreview.parseError, 3400);
      return;
    }
    const firstErr = parsedWidgetsPreview.entries.find((e) => e.error);
    if (firstErr) {
      showToast(`模板 "${firstErr.key}" 校验未通过：${firstErr.error}`, 3600);
      return;
    }
    widgetsSaving = true;
    try {
      const payload =
        parsedWidgetsPreview.value && Object.keys(parsedWidgetsPreview.value).length > 0
          ? parsedWidgetsPreview.value
          : null;
      const res = await saveAdminBankWidgets(bankId, widgetsVersion, payload);
      if (widgetsBankId === bankId) widgetsVersion = res.version;
      await onReload();
      showToast(
        payload
          ? `已保存 ${bankId} 的图解模板字典（${Object.keys(payload).length} 项，v${res.version}）`
          : `已清空 ${bankId} 的图解模板字典（v${res.version}）`,
        3200
      );
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '保存图解模板失败', 3400);
    } finally {
      widgetsSaving = false;
    }
  }

  async function handleRollback(bankId: string, item: AdminBankHistoryItem) {
    busyBankId = bankId;
    try {
      if (historyVersion === null) return;
      const res = await rollbackAdminBank(bankId, historyVersion, item.id);
      if (historyBankId === bankId) {
        historyVersion = res.version;
        historyList = res.history;
      }
      await onReload();
      showToast(`已回滚 ${bankId} 至 v${item.version}（现生效 v${res.version}）`, 3200);
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '回滚失败', 3200);
    } finally {
      busyBankId = null;
    }
  }

  async function confirmRestoreStatic() {
    if (!restoreConfirmBank) return;
    const bank = restoreConfirmBank;
    restoreConfirmBank = null;
    if (restoreDialogEl?.open) void closeDialog(restoreDialogEl);
    busyBankId = bank.id;
    try {
      await restoreStaticAdminBank(bank.id, bank.baseVersion);
      if (historyBankId === bank.id) historyBankId = null;
      await onReload();
      showToast(`已清除 ${bank.id} 的 D1 覆盖，恢复静态默认`);
    } catch (err) {
      if (conflictDialog.show(err)) return;
      showToast(err instanceof Error ? err.message : '恢复静态默认失败', 3200);
    } finally {
      busyBankId = null;
    }
  }

  function getOrderedTypeEntries(typeCounts?: Partial<Record<FilterQuestionType, number>>) {
    if (!typeCounts) return [] as Array<{ type: FilterQuestionType; count: number }>;
    return QUESTION_TYPE_BOOK_ORDER.map((t) => ({ type: t, count: typeCounts[t] ?? 0 })).filter(
      (e) => e.count > 0
    );
  }
  let conflictDialog: VersionConflictDialog;
</script>

<VersionConflictDialog bind:this={conflictDialog} />

<input
  bind:this={fileInputEl}
  type="file"
  accept=".json,application/json"
  class="visually-hidden"
  onchange={(e) => void handleFileSelected(e)}
/>

<section class="adm-page" aria-labelledby="adm-banks-title">
  <header class="adm-page-head">
    <h1 id="adm-banks-title" class="adm-page-title">题库与目录管理</h1>
    <div class="adm-head-actions">
      <button
        type="button"
        class="adm-btn"
        disabled={uploading}
        onclick={() => triggerUploadForBank('')}
      >
        <AdminIcon name="upload" size={14} />
        <span>{uploading ? '校验上传中…' : '上传新题库 JSON'}</span>
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-primary"
        disabled={!configDirty || savingConfig}
        onclick={() => void handleSaveConfig()}
      >
        <AdminIcon name="check" size={14} />
        <span>{savingConfig ? '保存中…' : configDirty ? '保存全局开关' : '全局开关已同步'}</span>
      </button>
    </div>
  </header>

  {#if configDirty}
    <div class="adm-banner is-warn adm-dirty-bar" role="status">
      <div class="adm-inline-gap">
        <AdminIcon name="alert" size={16} />
        <span>目录可见性、密钥隐藏或模拟卷默认勾选有未保存修改。</span>
      </div>
      <div class="adm-row-actions">
        <button type="button" class="adm-btn adm-btn-xs" onclick={discardConfigChanges}>
          放弃更改
        </button>
        <button
          type="button"
          class="adm-btn adm-btn-xs adm-btn-primary"
          disabled={savingConfig}
          onclick={() => void handleSaveConfig()}
        >
          {savingConfig ? '保存中…' : '立即保存'}
        </button>
      </div>
    </div>
  {/if}

  {#if uploadError}
    <div class="adm-banner is-error" role="alert">
      <AdminIcon name="alert" size={16} />
      <div>校验未通过：{uploadError}</div>
    </div>
  {/if}

  <!-- 筛选条 -->
  <div class="adm-toolbar">
    <div class="adm-input-wrap adm-toolbar-search">
      <span class="adm-input-lead" aria-hidden="true">
        <AdminIcon name="search" size={15} />
      </span>
      <input
        type="search"
        class="adm-input adm-input-has-lead"
        aria-label="搜索科目或题库"
        placeholder="按科目、题库名称或 ID 筛选…"
        bind:value={keyword}
      />
    </div>

    <div class="adm-seg" role="group" aria-label="题库状态筛选">
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={statusFilter === 'all'}
        onclick={() => (statusFilter = 'all')}
      >
        全部
      </button>
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={statusFilter === 'overridden'}
        onclick={() => (statusFilter = 'overridden')}
      >
        D1 覆盖
      </button>
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={statusFilter === 'blueprint'}
        onclick={() => (statusFilter = 'blueprint')}
      >
        含蓝图
      </button>
      <button
        type="button"
        class="adm-seg-btn"
        class:is-active={statusFilter === 'hidden'}
        onclick={() => (statusFilter = 'hidden')}
      >
        已隐藏
      </button>
    </div>
  </div>

  {#if catalogData}
    <!-- 全局默认预加载题库配置（单行平铺，零卡片嵌套） -->
    <div class="adm-preload-row">
      <label class="adm-preload-field" for="adm-preload-bank-select">
        <span class="adm-field-label">默认预加载题库</span>
        <select
          id="adm-preload-bank-select"
          class="adm-select adm-preload-select"
          value={draftConfig.preloadBankId ?? ''}
          onchange={(e) => handlePreloadBankChange(e.currentTarget.value)}
        >
          <option value="">不指定（仅按访客最近记录）</option>
          {#each preloadBankOptions as opt (opt.id)}
            <option value={opt.id}>{opt.label}</option>
          {/each}
        </select>
      </label>
      <span class="adm-muted">访客无最近刷题记录时的默认预加载兜底</span>
    </div>

    {#if filteredSubjects.length === 0}
      <p class="adm-empty">没有符合筛选条件的科目或题库</p>
    {:else}
      {#each filteredSubjects as entry (entry.subject.id)}
        {@const subj = entry.subject}
        {@const subjHidden = draftConfig.hiddenSubjects.includes(subj.id)}
        {@const defaultMockIds = getSubjectDefaultMockBanks(subj.id, subj.banks)}
        {@const subjSecretCount = countSubjectSecretItems(subj.banks)}

        <div class="adm-section">
          <div class="adm-section-head">
            <div class="adm-section-title-group">
              <h2 class="adm-section-title">
                {#if renamingSubjectId === subj.id}
                  <!-- svelte-ignore a11y_autofocus -->
                  <input class="adm-input" bind:value={renamingName} maxlength="60" autofocus aria-label="科目显示名"
                    onkeydown={(e) => { if (e.key === 'Enter') commitSubjectRename(subj.id); if (e.key === 'Escape') renamingSubjectId = null; }} />
                  <button type="button" class="adm-btn adm-btn-sm" onclick={() => commitSubjectRename(subj.id)}>确定</button>
                  <button type="button" class="adm-btn adm-btn-sm" onclick={() => (renamingSubjectId = null)}>取消</button>
                {:else}
                  {draftConfig.subjectNames?.[subj.id] || subj.name}
                  <button type="button" class="adm-btn adm-btn-sm" title="修改科目显示名" onclick={() => { renamingSubjectId = subj.id; renamingName = draftConfig.subjectNames?.[subj.id] || subj.name; }}>改名</button>
                {/if}
                <span class="adm-mono adm-code-tag">{subj.id}</span>
                {#if subjHidden}
                  <span class="adm-pill is-warn">已全局隐藏</span>
                {/if}
              </h2>
              {#if subj.description}
                <span class="adm-muted">{subj.description}</span>
              {/if}
            </div>

            <label class="adm-switch-row">
              <input
                type="checkbox"
                class="adm-switch"
                checked={!subjHidden}
                onchange={() => toggleHiddenSubject(subj.id)}
              />
              <span>{subjHidden ? '题库已隐藏（点开恢复显示）' : '隐藏题库（关掉后同学看不见）'}</span>
            </label>
          </div>

          <div class="adm-key-row">
            <span class="adm-pill" class:is-primary={subj.hasKey} class:is-warn={subj.keyWeak}>
              {subj.keyWeak ? '密钥保护 · 建议更换' : subj.hasKey ? '密钥保护' : '未上锁'}
            </span>
            <button type="button" class="adm-btn adm-btn-sm" onclick={() => {
              if (!configDirty || confirm('离开此页将放弃未保存的全局开关，继续吗？')) onManageKeys(subj.id);
            }}>管理密钥</button>
            {#if subjSecretCount > 0}
              <span class="adm-pill is-amber">单独隐藏 {subjSecretCount} 项</span>
              <button type="button" class="adm-btn adm-btn-sm" onclick={() => {
                if (!configDirty || confirm('离开此页将放弃未保存的全局开关，继续吗？')) {
                  onManageKeys(secretScopeIdForSubject(subj.id));
                }
              }}>管理隐藏密钥</button>
            {/if}
          </div>

          <div class="adm-table-wrap">
            <table class="adm-table">
              <thead>
                <tr>
                  <th class="adm-col-bank-title">题库</th>
                  <th>加载通道 / 版本</th>
                  <th>题数与题型分布</th>
                  <th>前台可见</th>
                  <th>密钥隐藏</th>
                  <th>默认模拟卷</th>
                  <th class="adm-col-bank-ops is-end">操作</th>
                </tr>
              </thead>
              <tbody>
                {#each entry.banks as bank (bank.id)}
                  {@const bankHidden = draftConfig.hiddenBanks.includes(bank.id)}
                  {@const isKeyHiddenBank = (draftConfig.keyHiddenBanks ?? []).includes(bank.id)}
                  {@const hiddenBooksForBank = draftConfig.keyHiddenBooks?.[bank.id] ?? []}
                  {@const hiddenQuestionsCount = draftConfig.keyHiddenQuestions?.[bank.id]?.length ?? 0}
                  {@const hiddenTopicsForBank = draftConfig.hiddenTopics[bank.id] ?? []}
                  {@const isMockDefault = defaultMockIds.includes(bank.id)}
                  {@const typeEntries = getOrderedTypeEntries(bank.typeCounts)}

                  <tr class:is-row-muted={subjHidden || bankHidden}>
                    <td>
                      <div class="adm-cell-main">
                        <span>{bank.title}</span>
                        {#if bank.hasExamBlueprint}
                          <span class="adm-pill is-ok">蓝图</span>
                        {/if}
                        {#if isKeyHiddenBank}
                          <span class="adm-pill is-amber">密钥隐藏整库</span>
                        {:else if hiddenBooksForBank.length > 0 || hiddenQuestionsCount > 0}
                          <span class="adm-pill is-amber">含单独隐藏</span>
                        {/if}
                        {#if (bank.widgetKeys?.length ?? 0) > 0}
                          <span class="adm-pill">模板 ×{bank.widgetKeys?.length}</span>
                        {/if}
                      </div>
                      <div class="adm-cell-sub">
                        <span class="adm-mono">{bank.id}</span>
                        {#if hiddenTopicsForBank.length > 0}
                          · 隐藏 {hiddenTopicsForBank.length} / {bank.topics.length} 章
                        {/if}
                        {#if hiddenBooksForBank.length > 0}
                          · 隐藏 {hiddenBooksForBank.length} 书
                        {/if}
                        {#if hiddenQuestionsCount > 0}
                          · 单独隐藏 {hiddenQuestionsCount} 题
                        {/if}
                      </div>
                    </td>
                    <td>
                      <div class="adm-cell-main">
                        {#if bank.isOverridden}
                          <span class="adm-pill is-primary">D1 覆盖</span>
                          <span class="adm-pill">v{bank.overrideVersion}</span>
                        {:else if bank.loadMode === 'api'}
                          <span class="adm-pill is-amber">D1 覆盖 / 章节过滤</span>
                        {:else}
                          <span class="adm-pill is-ok">静态直连</span>
                        {/if}
                      </div>
                      <div class="adm-cell-sub">
                        <span class="adm-mono" title="contentVersion">{bank.contentVersion || '—'}</span>
                        {#if bank.isOverridden && bank.overrideUpdatedAt}
                          · {formatDateTime(bank.overrideUpdatedAt)}
                        {/if}
                      </div>
                    </td>
                    <td>
                      <div class="adm-dist-cell">
                        <div class="adm-cell-main adm-num">{bank.questionCount} 题</div>
                        {#if typeEntries.length > 0 && bank.questionCount > 0}
                          <div class="adm-stack-bar" aria-hidden="true">
                            {#each typeEntries as te (te.type)}
                              <span
                                class="adm-stack-seg {TYPE_BAR_CLASS[te.type]}"
                                style="inline-size: {(te.count / bank.questionCount) * 100}%;"
                                title="{QUESTION_TYPE_LABELS[te.type]}：{te.count} 题"
                              ></span>
                            {/each}
                          </div>
                          <div class="adm-cell-sub">
                            {typeEntries
                              .map((te) => `${QUESTION_TYPE_LABELS[te.type]}${te.count}`)
                              .join(' · ')}
                          </div>
                        {/if}
                      </div>
                    </td>
                    <td>
                      <label class="adm-switch-row">
                        <input
                          type="checkbox"
                          class="adm-switch"
                          checked={!bankHidden}
                          onchange={() => toggleHiddenBank(bank.id)}
                        />
                        <span>{bankHidden ? '隐藏' : '启用'}</span>
                      </label>
                    </td>
                    <td>
                      <div class="adm-secret-cell">
                        <label class="adm-switch-row">
                          <input
                            type="checkbox"
                            class="adm-switch"
                            checked={isKeyHiddenBank}
                            onchange={() => toggleKeyHiddenBank(bank.id)}
                          />
                          <span>密钥隐藏整库</span>
                        </label>
                        {#if typeEntries.length > 0}
                          <div class="adm-secret-books" role="group" aria-label="密钥隐藏题型书">
                            <span class="adm-cell-sub">密钥隐藏题型书</span>
                            <div class="adm-secret-pills">
                              {#each typeEntries as te (te.type)}
                                {@const bookHidden = hiddenBooksForBank.includes(te.type)}
                                <button
                                  type="button"
                                  class="adm-pill adm-pill-btn adm-secret-book-pill"
                                  class:is-amber={bookHidden}
                                  aria-pressed={bookHidden}
                                  disabled={isKeyHiddenBank}
                                  title={isKeyHiddenBank
                                    ? '整库已密钥隐藏'
                                    : bookHidden
                                      ? `取消密钥隐藏「${QUESTION_TYPE_LABELS[te.type]}」书`
                                      : `密钥隐藏「${QUESTION_TYPE_LABELS[te.type]}」书`}
                                  onclick={() => toggleKeyHiddenBook(bank.id, te.type)}
                                >
                                  {QUESTION_TYPE_LABELS[te.type]}
                                </button>
                              {/each}
                            </div>
                          </div>
                        {/if}
                      </div>
                    </td>
                    <td>
                      <label class="adm-switch-row">
                        <input
                          type="checkbox"
                          class="adm-switch"
                          checked={isMockDefault}
                          onchange={() => toggleDefaultMockBank(subj.id, bank.id, subj.banks)}
                        />
                        <span>{isMockDefault ? '默认勾选' : '不选'}</span>
                      </label>
                    </td>
                    <td class="is-end">
                      <div class="adm-row-actions">
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          onclick={() => onJumpQuestions(bank.id)}
                        >
                          题目
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          onclick={() => onJumpBlueprint(bank.id)}
                        >
                          蓝图
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          class:is-active={expandedTopicBankId === bank.id}
                          onclick={() => handleToggleTopics(bank.id)}
                        >
                          <AdminIcon name="layers" size={13} />
                          <span>章节 ({bank.topics.length})</span>
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          class:is-active={widgetsBankId === bank.id}
                          onclick={() => void handleToggleWidgets(bank.id)}
                          title="管理本题库根级 widgets 复用字典（支持 cfg / grid-stepper）"
                        >
                          <AdminIcon name="edit" size={13} />
                          <span>模板 ({bank.widgetKeys?.length ?? 0})</span>
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          class:is-active={historyBankId === bank.id}
                          onclick={() => void handleToggleHistory(bank.id)}
                        >
                          <AdminIcon name="history" size={13} />
                          <span>历史 ({bank.historyCount})</span>
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          disabled={uploading || busyBankId === bank.id}
                          onclick={() => triggerUploadForBank(bank.id, bank.baseVersion)}
                          title="上传 JSON 覆盖此题库"
                        >
                          <AdminIcon name="upload" size={13} />
                          <span>覆盖</span>
                        </button>
                        <button
                          type="button"
                          class="adm-btn adm-btn-xs"
                          disabled={busyBankId === bank.id}
                          onclick={() => void handleExportBank(bank.id)}
                          title="导出完整题库 JSON"
                        >
                          <AdminIcon name="download" size={13} />
                          <span>导出</span>
                        </button>
                        {#if bank.isOverridden}
                          <button
                            type="button"
                            class="adm-btn adm-btn-xs adm-btn-danger"
                            disabled={busyBankId === bank.id}
                            onclick={() => (restoreConfirmBank = bank)}
                          >
                            <AdminIcon name="rotate-ccw" size={13} />
                            <span>恢复静态</span>
                          </button>
                        {/if}
                      </div>
                    </td>
                  </tr>

                  {#if expandedTopicBankId === bank.id}
                    {@const visibleTopicList = topicSearch.trim()
                      ? bank.topics.filter((t) =>
                          t.toLowerCase().includes(topicSearch.trim().toLowerCase())
                        )
                      : bank.topics}
                    <tr class="adm-expand-row">
                      <td colspan="7">
                        <div class="adm-expand-body">
                          <div class="adm-expand-head">
                            <div>
                              <strong>{bank.title} · 章节可见性控制</strong>
                              <span class="adm-muted">
                                已显示 {bank.topics.length - hiddenTopicsForBank.length} / {bank.topics.length} 章
                              </span>
                            </div>
                            <div class="adm-row-actions">
                              {#if bank.topics.length > 8}
                                <input
                                  type="search"
                                  class="adm-input adm-input-sm"
                                  style="inline-size: 180px;"
                                  placeholder="筛选章节名…"
                                  bind:value={topicSearch}
                                />
                              {/if}
                              <button
                                type="button"
                                class="adm-btn adm-btn-xs"
                                onclick={() => setAllTopicsHidden(bank.id, bank.topics, false)}
                              >
                                全部显示
                              </button>
                              <button
                                type="button"
                                class="adm-btn adm-btn-xs"
                                onclick={() => setAllTopicsHidden(bank.id, bank.topics, true)}
                              >
                                全部隐藏
                              </button>
                            </div>
                          </div>

                          <div class="adm-topic-grid">
                            {#each visibleTopicList as topic (topic)}
                              {@const isTopicHidden = hiddenTopicsForBank.includes(topic)}
                              <label class="adm-topic-item" class:is-hidden={isTopicHidden}>
                                <input
                                  type="checkbox"
                                  checked={!isTopicHidden}
                                  onchange={() => toggleHiddenTopic(bank.id, topic)}
                                />
                                <span class="truncate" title={topic}>{topic}</span>
                              </label>
                            {/each}
                          </div>
                        </div>
                      </td>
                    </tr>
                  {/if}

                  {#if widgetsBankId === bank.id}
                    <tr class="adm-expand-row">
                      <td colspan="7">
                        <div class="adm-expand-body">
                          <div class="adm-expand-head">
                            <div>
                              <strong>{bank.title} · 根级图解模板字典 (widgets)</strong>
                              <span class="adm-muted">
                                支持 cfg 与 grid-stepper，题目中可通过 &#123; "use": "模板键" &#125; 复用
                              </span>
                            </div>
                            <div class="adm-row-actions">
                              <button
                                type="button"
                                class="adm-btn adm-btn-xs"
                                onclick={() => appendRootWidgetExample('cfg')}
                              >
                                <AdminIcon name="plus" size={12} />
                                <span>追加 cfg 示例</span>
                              </button>
                              <button
                                type="button"
                                class="adm-btn adm-btn-xs"
                                onclick={() => appendRootWidgetExample('grid-stepper')}
                              >
                                <AdminIcon name="plus" size={12} />
                                <span>追加 grid-stepper 示例</span>
                              </button>
                              <button
                                type="button"
                                class="adm-btn adm-btn-xs adm-btn-primary"
                                disabled={widgetsLoading || widgetsSaving}
                                onclick={() => void handleSaveBankWidgets(bank.id)}
                              >
                                {widgetsSaving ? '保存中…' : '保存图解模板'}
                              </button>
                            </div>
                          </div>

                          {#if widgetsLoading}
                            <p class="adm-muted">正在加载图解模板字典…</p>
                          {:else}
                            <textarea
                              class="adm-textarea adm-mono"
                              rows="9"
                              aria-label="根级 widgets JSON 字典"
                              bind:value={widgetsJsonDraft}
                            ></textarea>

                            {#if parsedWidgetsPreview.parseError}
                              <div class="adm-banner is-error" role="alert">
                                <AdminIcon name="alert" size={15} />
                                <div>{parsedWidgetsPreview.parseError}</div>
                              </div>
                            {:else if parsedWidgetsPreview.entries.length > 0}
                              <div class="adm-widgets-preview-list">
                                {#each parsedWidgetsPreview.entries as item (item.key)}
                                  <div class="adm-widgets-preview-item">
                                    <div class="adm-widgets-preview-key">
                                      <span class="adm-mono">{item.key}</span>
                                      {#if item.spec}
                                        <span class="adm-pill is-ok">{item.spec.kind}</span>
                                      {:else}
                                        <span class="adm-pill is-warn">校验失败</span>
                                      {/if}
                                    </div>
                                    <WidgetRenderer spec={item.spec} error={item.error} raw={item.raw} />
                                  </div>
                                {/each}
                              </div>
                            {:else}
                              <p class="adm-muted">当前无根级模板（点击上方按钮可追加 cfg 或 grid-stepper 示例）</p>
                            {/if}
                          {/if}
                        </div>
                      </td>
                    </tr>
                  {/if}

                  {#if historyBankId === bank.id}
                    <tr class="adm-expand-row">
                      <td colspan="7">
                        <div class="adm-expand-body">
                          <div class="adm-expand-head">
                            <strong>{bank.title} · 历史覆盖版本（最多保留 3 个快照）</strong>
                          </div>
                          {#if historyLoading}
                            <p class="adm-muted">正在加载历史版本…</p>
                          {:else if historyList.length === 0}
                            <p class="adm-muted">暂无历史覆盖快照</p>
                          {:else}
                            <ul class="adm-history-list">
                              {#each historyList as hist (hist.id)}
                                <li>
                                  <div class="adm-history-meta">
                                    <span class="adm-pill">v{hist.version}</span>
                                    <strong>{hist.summary || '历史备份'}</strong>
                                    <span class="adm-muted">
                                      {hist.questionCount} 题 · {formatDateTime(hist.createdAt)}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    class="adm-btn adm-btn-xs"
                                    disabled={busyBankId === bank.id}
                                    onclick={() => void handleRollback(bank.id, hist)}
                                  >
                                    <AdminIcon name="rotate-ccw" size={13} />
                                    <span>回滚此版本</span>
                                  </button>
                                </li>
                              {/each}
                            </ul>
                          {/if}
                        </div>
                      </td>
                    </tr>
                  {/if}
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      {/each}
    {/if}
  {:else if loading}
    <p class="adm-empty">正在加载题库与目录信息…</p>
  {/if}
</section>

<!-- 恢复静态默认二次确认弹窗 -->
<dialog
  bind:this={restoreDialogEl}
  class="eh-dialog adm-dialog"
  closedby="any"
  aria-labelledby="restoreStaticTitle"
  onclose={() => {
    if (restoreConfirmBank) restoreConfirmBank = null;
  }}
>
  <div class="eh-dialog-inner">
    <div class="eh-modal-head">
      <h2 id="restoreStaticTitle" class="eh-modal-title">恢复静态默认题库</h2>
      <button
        type="button"
        class="eh-icon-close"
        aria-label="关闭"
        onclick={() => {
          restoreConfirmBank = null;
          if (restoreDialogEl?.open) void closeDialog(restoreDialogEl);
        }}
      >
        <AdminIcon name="x" size={16} />
      </button>
    </div>

    <p class="adm-dialog-lead">
      确定删除题库「<strong>{restoreConfirmBank?.title ?? ''}</strong>」在 D1 中的覆盖版本吗？
      {#if restoreConfirmBank?.hasStaticFallback}
        删除后前台将自动回退读取静态资源 <code class="adm-mono">{restoreConfirmBank.file}</code>。
      {:else}
        注意：该题库无静态兜底文件，删除覆盖后将不再存在。
      {/if}
    </p>

    <div class="eh-modal-foot">
      <button
        type="button"
        class="adm-btn"
        onclick={() => {
          restoreConfirmBank = null;
          if (restoreDialogEl?.open) void closeDialog(restoreDialogEl);
        }}
      >
        取消
      </button>
      <button
        type="button"
        class="adm-btn adm-btn-danger-solid"
        onclick={() => void confirmRestoreStatic()}
      >
        确认恢复
      </button>
    </div>
  </div>
</dialog>

<style>
  .adm-secret-cell {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-inline-size: 168px;
  }

  .adm-secret-books {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .adm-secret-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .adm-secret-book-pill:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  :global(html[data-eink='on']) .adm-secret-book-pill.is-amber {
    background: #000000;
    color: #ffffff;
    border-color: #000000;
  }
</style>
