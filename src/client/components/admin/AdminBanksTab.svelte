<script lang="ts">
  import type { AdminGlobalConfig, ExamBank, QuestionType } from '../../../shared/types';
  import {
    fetchAdminBankDetail,
    restoreStaticAdminBank,
    rollbackAdminBank,
    saveAdminConfig,
    uploadAdminBank,
    type AdminBankHistoryItem,
    type AdminCatalogBankItem,
    type AdminCatalogResponse,
  } from '../../lib/admin-api';
  import { QUESTION_TYPE_BOOK_ORDER, QUESTION_TYPE_LABELS } from '../../lib/banks';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';
  import AdminIcon from './AdminIcon.svelte';
  import { formatDateTime, TYPE_BAR_CLASS } from './admin-utils';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    loading: boolean;
    onReload: () => Promise<void>;
    onJumpBlueprint: (bankId: string) => void;
    onJumpQuestions: (bankId: string) => void;
  }

  let { catalogData, loading, onReload, onJumpBlueprint, onJumpQuestions }: Props = $props();

  type StatusFilter = 'all' | 'overridden' | 'blueprint' | 'hidden';

  let draftConfig = $state<AdminGlobalConfig>({
    hiddenSubjects: [],
    hiddenBanks: [],
    hiddenTopics: {},
    defaultMockSources: {},
    preloadBankId: null,
  });
  let configDirty = $state(false);
  let savingConfig = $state(false);

  let keyword = $state('');
  let statusFilter = $state<StatusFilter>('all');

  let expandedTopicBankId = $state<string | null>(null);
  let topicSearch = $state('');
  let historyBankId = $state<string | null>(null);
  let historyList = $state<AdminBankHistoryItem[]>([]);
  let historyLoading = $state(false);
  let busyBankId = $state<string | null>(null);

  let uploadTargetBankId = $state<string>('');
  let uploadError = $state<string | null>(null);
  let uploading = $state(false);
  let fileInputEl = $state<HTMLInputElement | null>(null);

  let restoreConfirmBank = $state<AdminCatalogBankItem | null>(null);
  let restoreDialogEl = $state<HTMLDialogElement | null>(null);

  $effect(() => {
    if (catalogData?.config && !configDirty) {
      draftConfig = structuredClone($state.snapshot(catalogData.config));
    }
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
        if (statusFilter === 'overridden' && !b.isOverridden) return false;
        if (statusFilter === 'blueprint' && !b.hasExamBlueprint) return false;
        if (statusFilter === 'hidden' && !bankHidden) return false;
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
    draftConfig = structuredClone($state.snapshot(catalogData.config));
    configDirty = false;
    showToast('已恢复未保存的开关修改');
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

  function setPreloadBank(bankId: string) {
    draftConfig = { ...draftConfig, preloadBankId: bankId ? bankId : null };
    configDirty = true;
  }

  async function handleSaveConfig() {
    savingConfig = true;
    try {
      await saveAdminConfig(draftConfig);
      configDirty = false;
      await onReload();
      showToast('全局目录、模拟卷与预加载配置已生效');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存配置失败', 3200);
    } finally {
      savingConfig = false;
    }
  }

  function triggerUploadForBank(bankId: string) {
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
      const res = await uploadAdminBank(targetId, checked.bank, `上传文件 ${file.name}`);
      showToast(`题库 ${targetId} 已覆盖并生效（v${res.version}，共 ${checked.bank.questions.length} 题）`, 3200);
      await onReload();
      if (historyBankId === targetId) {
        historyList = res.history;
      }
    } catch (err) {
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
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${bankId}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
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
    historyBankId = bankId;
    historyLoading = true;
    try {
      const detail = await fetchAdminBankDetail(bankId);
      historyList = detail.history;
    } catch (err) {
      historyList = [];
      showToast(err instanceof Error ? err.message : '加载历史版本失败', 3200);
    } finally {
      historyLoading = false;
    }
  }

  async function handleRollback(bankId: string, item: AdminBankHistoryItem) {
    busyBankId = bankId;
    try {
      const res = await rollbackAdminBank(bankId, item.id);
      historyList = res.history;
      await onReload();
      showToast(`已回滚 ${bankId} 至 v${item.version}（现生效 v${res.version}）`, 3200);
    } catch (err) {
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
      await restoreStaticAdminBank(bank.id);
      if (historyBankId === bank.id) historyBankId = null;
      await onReload();
      showToast(`已清除 ${bank.id} 的 D1 覆盖，恢复静态默认`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '恢复静态默认失败', 3200);
    } finally {
      busyBankId = null;
    }
  }

  function getOrderedTypeEntries(typeCounts?: Partial<Record<QuestionType, number>>) {
    if (!typeCounts) return [] as Array<{ type: QuestionType; count: number }>;
    return QUESTION_TYPE_BOOK_ORDER.map((t) => ({ type: t, count: typeCounts[t] ?? 0 })).filter(
      (e) => e.count > 0
    );
  }
</script>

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
        <span>目录可见性、模拟卷默认勾选或预加载设置有未保存修改。</span>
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
    <!-- 入口预加载：选中的题库在打开网页后立即加载，其余空闲时依次加载或点开时按需加载 -->
    <div class="adm-section">
      <div class="adm-section-head">
        <div class="adm-section-title-group">
          <h2 class="adm-section-title">进入网页时预加载</h2>
          <span class="adm-muted">
            选中的题库在目录加载后立即预加载，其余题库在浏览器空闲时依次加载；直接点开未加载的题库时按需加载。省流量模式下自动跳过预加载。
          </span>
        </div>
        <label class="adm-switch-row">
          <span>预加载题库</span>
          <select
            class="adm-select"
            aria-label="选择进入网页时预加载的题库"
            value={draftConfig.preloadBankId ?? ''}
            onchange={(e) => setPreloadBank(e.currentTarget.value)}
          >
            <option value="">不预加载（全部按需加载）</option>
            {#each catalogData.subjects as subj (subj.id)}
              <optgroup label={subj.name}>
                {#each subj.banks as bank (bank.id)}
                  {@const bankHidden =
                    draftConfig.hiddenSubjects.includes(subj.id) ||
                    draftConfig.hiddenBanks.includes(bank.id)}
                  <option value={bank.id}>
                    {bank.title}（{bank.questionCount} 题）{bankHidden ? ' · 已隐藏' : ''}
                  </option>
                {/each}
              </optgroup>
            {/each}
          </select>
        </label>
      </div>
    </div>

    {#if filteredSubjects.length === 0}
      <p class="adm-empty">没有符合筛选条件的科目或题库</p>
    {:else}
      {#each filteredSubjects as entry (entry.subject.id)}
        {@const subj = entry.subject}
        {@const subjHidden = draftConfig.hiddenSubjects.includes(subj.id)}
        {@const defaultMockIds = getSubjectDefaultMockBanks(subj.id, subj.banks)}

        <div class="adm-section">
          <div class="adm-section-head">
            <div class="adm-section-title-group">
              <h2 class="adm-section-title">
                {subj.name}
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
              <span>前台显示该科目</span>
            </label>
          </div>

          <div class="adm-table-wrap">
            <table class="adm-table">
              <thead>
                <tr>
                  <th class="adm-col-bank-title">题库</th>
                  <th>生效来源</th>
                  <th>题数与题型分布</th>
                  <th>前台可见</th>
                  <th>默认模拟卷</th>
                  <th class="adm-col-bank-ops is-end">操作</th>
                </tr>
              </thead>
              <tbody>
                {#each entry.banks as bank (bank.id)}
                  {@const bankHidden = draftConfig.hiddenBanks.includes(bank.id)}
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
                      </div>
                      <div class="adm-cell-sub">
                        <span class="adm-mono">{bank.id}</span>
                        {#if hiddenTopicsForBank.length > 0}
                          · 隐藏 {hiddenTopicsForBank.length} / {bank.topics.length} 章
                        {/if}
                      </div>
                    </td>
                    <td>
                      {#if bank.isOverridden}
                        <span class="adm-pill is-primary">D1 v{bank.overrideVersion}</span>
                        <div class="adm-cell-sub">{formatDateTime(bank.overrideUpdatedAt)}</div>
                      {:else}
                        <span class="adm-pill">静态默认</span>
                      {/if}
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
                          onclick={() => triggerUploadForBank(bank.id)}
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
                      <td colspan="6">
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

                  {#if historyBankId === bank.id}
                    <tr class="adm-expand-row">
                      <td colspan="6">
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
