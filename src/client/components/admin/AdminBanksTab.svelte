<script lang="ts">
  import type { AdminGlobalConfig, ExamBank } from '../../../shared/types';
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
  import { QUESTION_TYPE_LABELS } from '../../lib/banks';
  import { closeDialog, openDialog, showToast, wireDialog } from '../../lib/modern-ui';

  interface Props {
    catalogData: AdminCatalogResponse | null;
    loading: boolean;
    onReload: () => Promise<void>;
  }

  let { catalogData, loading, onReload }: Props = $props();

  let draftConfig = $state<AdminGlobalConfig>({
    hiddenSubjects: [],
    hiddenBanks: [],
    hiddenTopics: {},
    defaultMockSources: {},
  });
  let configDirty = $state(false);
  let savingConfig = $state(false);

  let expandedTopicBankId = $state<string | null>(null);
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

  function formatTs(ts: number | null): string {
    if (!ts) return '—';
    try {
      const d = new Date(ts);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return `${y}-${m}-${day} ${hh}:${mm}`;
    } catch {
      return '—';
    }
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
      await saveAdminConfig(draftConfig);
      configDirty = false;
      await onReload();
      showToast('全局目录与默认模拟卷配置已生效');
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

  function validateBankJsonClient(raw: unknown, expectedBankId: string): { ok: true; bank: ExamBank } | { ok: false; error: string } {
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
</script>

<input
  bind:this={fileInputEl}
  type="file"
  accept=".json,application/json"
  class="visually-hidden"
  onchange={(e) => void handleFileSelected(e)}
/>

<section class="admin-section" aria-labelledby="admin-banks-title">
  <div class="admin-sec-head">
    <h1 id="admin-banks-title" class="admin-sec-title">题库与目录管理</h1>
    <div class="admin-head-actions">
      <button
        type="button"
        class="btn btn-sm"
        disabled={uploading}
        onclick={() => triggerUploadForBank('')}
      >
        {uploading ? '校验上传中…' : '上传新题库 JSON'}
      </button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={!configDirty || savingConfig}
        onclick={() => void handleSaveConfig()}
      >
        {savingConfig ? '保存中…' : configDirty ? '保存全局开关' : '全局开关已同步'}
      </button>
    </div>
  </div>

  {#if uploadError}
    <div class="admin-alert is-error" role="alert">校验未通过：{uploadError}</div>
  {/if}

  {#if catalogData}
    {#each catalogData.subjects as subj (subj.id)}
      {@const subjHidden = draftConfig.hiddenSubjects.includes(subj.id)}
      {@const defaultMockIds = getSubjectDefaultMockBanks(subj.id, subj.banks)}

      <div class="admin-block">
        <div class="admin-subj-head">
          <div>
            <h2 class="admin-block-title">
              {subj.name}
              <span class="admin-code-id">{subj.id}</span>
              {#if subjHidden}
                <span class="admin-pill is-warn">已全局隐藏</span>
              {/if}
            </h2>
            <p class="admin-muted">{subj.description}</p>
          </div>

          <label class="admin-switch-label">
            <input
              type="checkbox"
              checked={!subjHidden}
              onchange={() => toggleHiddenSubject(subj.id)}
            />
            <span>前台显示该科目</span>
          </label>
        </div>

        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>题库</th>
                <th>生效来源</th>
                <th class="is-num">题数与分布</th>
                <th>前台可见</th>
                <th>默认模拟卷勾选</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {#each subj.banks as bank (bank.id)}
                {@const bankHidden = draftConfig.hiddenBanks.includes(bank.id)}
                {@const hiddenTopicsForBank = draftConfig.hiddenTopics[bank.id] ?? []}
                {@const isMockDefault = defaultMockIds.includes(bank.id)}

                <tr>
                  <td>
                    <div class="admin-cell-strong">{bank.title}</div>
                    <div class="admin-cell-sub">
                      {bank.id}
                      {#if bank.hasExamBlueprint}
                        · 含模拟卷蓝图
                      {/if}
                      {#if hiddenTopicsForBank.length > 0}
                        · 隐藏 {hiddenTopicsForBank.length} 章
                      {/if}
                    </div>
                  </td>
                  <td>
                    {#if bank.isOverridden}
                      <span class="admin-pill is-primary">D1 覆盖 v{bank.overrideVersion}</span>
                      <div class="admin-cell-sub">{formatTs(bank.overrideUpdatedAt)}</div>
                    {:else}
                      <span class="admin-pill">静态默认</span>
                    {/if}
                  </td>
                  <td class="is-num">
                    <div class="admin-cell-strong">{bank.questionCount} 题</div>
                    <div class="admin-cell-sub">
                      {#if bank.typeCounts}
                        {Object.entries(bank.typeCounts)
                          .filter(([, c]) => (c ?? 0) > 0)
                          .map(([t, c]) => `${QUESTION_TYPE_LABELS[t as keyof typeof QUESTION_TYPE_LABELS] ?? t}${c}`)
                          .join(' / ')}
                      {/if}
                    </div>
                  </td>
                  <td>
                    <label class="admin-inline-check">
                      <input
                        type="checkbox"
                        checked={!bankHidden}
                        onchange={() => toggleHiddenBank(bank.id)}
                      />
                      <span>{bankHidden ? '已隐藏' : '启用'}</span>
                    </label>
                  </td>
                  <td>
                    <label class="admin-inline-check">
                      <input
                        type="checkbox"
                        checked={isMockDefault}
                        onchange={() => toggleDefaultMockBank(subj.id, bank.id, subj.banks)}
                      />
                      <span>{isMockDefault ? '默认勾选' : '默认不选'}</span>
                    </label>
                  </td>
                  <td>
                    <div class="admin-row-ops">
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={uploading || busyBankId === bank.id}
                        onclick={() => triggerUploadForBank(bank.id)}
                      >
                        覆盖 JSON
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={busyBankId === bank.id}
                        onclick={() => void handleExportBank(bank.id)}
                      >
                        导出
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onclick={() =>
                          (expandedTopicBankId = expandedTopicBankId === bank.id ? null : bank.id)}
                      >
                        章节 ({bank.topics.length})
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onclick={() => void handleToggleHistory(bank.id)}
                      >
                        历史 ({bank.historyCount})
                      </button>
                      {#if bank.isOverridden}
                        <button
                          type="button"
                          class="btn btn-sm btn-danger"
                          disabled={busyBankId === bank.id}
                          onclick={() => (restoreConfirmBank = bank)}
                        >
                          恢复静态
                        </button>
                      {/if}
                    </div>
                  </td>
                </tr>

                {#if expandedTopicBankId === bank.id}
                  <tr class="admin-expand-row">
                    <td colspan="6">
                      <div class="admin-expand-panel">
                        <div class="admin-expand-head">
                          <strong>{bank.title} · 章节可见性控制</strong>
                          <span class="admin-muted">取消勾选后保存全局开关，前台将隐藏该章节题目</span>
                        </div>
                        <div class="admin-topic-grid">
                          {#each bank.topics as topic (topic)}
                            {@const isTopicHidden = hiddenTopicsForBank.includes(topic)}
                            <label class="admin-topic-toggle" class:is-hidden={isTopicHidden}>
                              <input
                                type="checkbox"
                                checked={!isTopicHidden}
                                onchange={() => toggleHiddenTopic(bank.id, topic)}
                              />
                              <span class="truncate">{topic}</span>
                            </label>
                          {/each}
                        </div>
                      </div>
                    </td>
                  </tr>
                {/if}

                {#if historyBankId === bank.id}
                  <tr class="admin-expand-row">
                    <td colspan="6">
                      <div class="admin-expand-panel">
                        <div class="admin-expand-head">
                          <strong>{bank.title} · 最近历史版本（最多保留 3 个）</strong>
                        </div>
                        {#if historyLoading}
                          <p class="admin-muted">正在加载历史版本…</p>
                        {:else if historyList.length === 0}
                          <p class="admin-muted">暂无历史覆盖快照</p>
                        {:else}
                          <ul class="admin-history-list">
                            {#each historyList as hist (hist.id)}
                              <li>
                                <div>
                                  <strong>v{hist.version}</strong>
                                  <span> · {hist.questionCount} 题 · {hist.summary}</span>
                                  <span class="admin-muted"> ({formatTs(hist.createdAt)})</span>
                                </div>
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={busyBankId === bank.id}
                                  onclick={() => void handleRollback(bank.id, hist)}
                                >
                                  回滚此版本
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
  {:else if loading}
    <p class="admin-empty">正在加载题库与目录信息…</p>
  {/if}
</section>

<!-- 恢复静态默认二次确认弹窗 -->
<dialog
  bind:this={restoreDialogEl}
  class="eh-dialog"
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
        ✕
      </button>
    </div>

    <p class="gen-paper-lead">
      确定删除题库「<strong>{restoreConfirmBank?.title ?? ''}</strong>」在 D1 中的覆盖版本吗？
      {#if restoreConfirmBank?.hasStaticFallback}
        删除后前台将自动回退读取静态资源 <code>{restoreConfirmBank.file}</code>。
      {:else}
        注意：该题库无静态兜底文件，删除覆盖后将不再存在。
      {/if}
    </p>

    <div class="eh-modal-foot">
      <button
        type="button"
        class="btn"
        onclick={() => {
          restoreConfirmBank = null;
          if (restoreDialogEl?.open) void closeDialog(restoreDialogEl);
        }}
      >
        取消
      </button>
      <button type="button" class="btn btn-danger" onclick={() => void confirmRestoreStatic()}>
        确认恢复
      </button>
    </div>
  </div>
</dialog>
