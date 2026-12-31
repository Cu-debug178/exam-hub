<script lang="ts">
  import type { CatalogSubject, Question, SharedBankPlacement } from '../../shared/types';
  import AppleSwitch from './AppleSwitch.svelte';
  import { QUESTION_TYPE_LABELS } from '../lib/banks';
  import { featureStore } from '../lib/features.svelte';
  import {
    buildLocalBankTypeCounts,
    ImportError,
    LOCAL_BANK_PROMPT_TEMPLATE,
    parseLocalBank,
    readLocalFile,
    SHARED_MAX_BYTES,
    SHARED_MAX_QUESTIONS,
  } from '../lib/local-bank';
  import { closeDialog, openDialog, showToast, wireDialog } from '../lib/modern-ui';
  import { requestJson } from '../lib/request-json';
  import { localLibraryStore } from '../stores/local-library.svelte';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    open: boolean;
    placement: SharedBankPlacement;
    subjectId: string | null;
    subjects: CatalogSubject[];
    defaultShare?: boolean;
    onClose: () => void;
    onImported: (result: { localKey?: number; sharedId?: string; sharedStatus?: string; title: string }) => void;
  }

  let {
    open,
    placement,
    subjectId,
    subjects,
    defaultShare = false,
    onClose,
    onImported,
  }: Props = $props();

  const WIZARD_SEEN_KEY = 'eh-import-wizard-seen-v1';

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);
  let aiFileInput = $state<HTMLInputElement | null>(null);

  let tab = $state<'json' | 'prompt' | 'ai'>('json');
  let showGuide = $state(
    typeof localStorage !== 'undefined' && localStorage.getItem(WIZARD_SEEN_KEY) !== '1'
  );
  let jsonPaste = $state('');
  let aiRawText = $state('');
  let aiSubjectHint = $state('');
  let aiBusy = $state(false);
  let aiProgress = $state<{ done: number; total: number; warnings: string[] } | null>(null);
  let aiAbort: AbortController | null = null;

  let previewTitle = $state('');
  let previewQuestions = $state<Question[]>([]);
  let shareEnabled = $state(false);
  let sharedTitle = $state('');
  let targetSubjectId = $state('');
  let error = $state('');
  let submitting = $state(false);
  let promptCopied = $state(false);

  $effect(() => {
    if (open) {
      shareEnabled = defaultShare && featureStore.flags.shared_banks_enabled;
      targetSubjectId = subjectId ?? '';
      aiSubjectHint = subjects.find((s) => s.id === subjectId)?.name ?? '';
      error = '';
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) openDialog(dlg);
    else if (!open && dlg.open) void closeDialog(dlg);
  });

  const typeCounts = $derived(buildLocalBankTypeCounts(previewQuestions));
  const sharedBytes = $derived(
    previewQuestions.length
      ? new TextEncoder().encode(JSON.stringify({ questions: previewQuestions })).byteLength
      : 0
  );
  const canShareCurrent = $derived(
    previewQuestions.length > 0 &&
      previewQuestions.length <= SHARED_MAX_QUESTIONS &&
      sharedBytes <= SHARED_MAX_BYTES
  );

  function dismissGuide() {
    showGuide = false;
    try { localStorage.setItem(WIZARD_SEEN_KEY, '1'); } catch { /* ignore */ }
  }

  function applyParsed(title: string, questions: Question[]) {
    previewTitle = title;
    previewQuestions = questions;
    if (!sharedTitle.trim()) sharedTitle = title.slice(0, 40);
    error = '';
  }

  async function handleJsonFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const bank = await readLocalFile(file);
      applyParsed(bank.title, bank.questions);
      showToast(`已解析 ${bank.questions.length} 道题，请确认后入库`);
    } catch (err) {
      error = err instanceof ImportError ? err.message : '解析文件失败';
    }
  }

  function handleJsonPasteParse() {
    const raw = jsonPaste.trim();
    if (!raw) { error = '请先粘贴 JSON 内容'; return; }
    try {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned) as unknown;
      const bank = Array.isArray(parsed)
        ? parseLocalBank({ title: previewTitle.trim() || '导入题库', questions: parsed })
        : parseLocalBank(parsed);
      applyParsed(bank.title, bank.questions);
      showToast(`已解析 ${bank.questions.length} 道题`);
    } catch (err) {
      error = err instanceof ImportError ? err.message : 'JSON 格式不正确，请检查逗号、引号与括号';
    }
  }

  async function handleCopyPrompt() {
    try {
      await navigator.clipboard.writeText(LOCAL_BANK_PROMPT_TEMPLATE);
      promptCopied = true;
      showToast('已复制题库清洗提示词');
      setTimeout(() => (promptCopied = false), 2000);
    } catch {
      error = '复制失败，请手动全选下方提示词';
    }
  }

  async function handleAiFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 512 * 1024) {
      error = '文本文件请控制在 512 KB 以内';
      return;
    }
    aiRawText = await file.text();
  }

  function splitIntoChunks(raw: string, chunkSize = 3000): string[] {
    const text = raw.trim();
    if (text.length <= chunkSize) return [text];
    const parts = text.split(/\n{2,}/);
    const chunks: string[] = [];
    let buf = '';
    for (const part of parts) {
      if ((buf ? buf.length + 2 : 0) + part.length <= chunkSize) {
        buf = buf ? `${buf}\n\n${part}` : part;
      } else {
        if (buf) chunks.push(buf);
        if (part.length > chunkSize) {
          for (let i = 0; i < part.length; i += chunkSize) {
            chunks.push(part.slice(i, i + chunkSize));
          }
          buf = '';
        } else {
          buf = part;
        }
      }
    }
    if (buf) chunks.push(buf);
    return chunks;
  }

  async function handleAiConvert() {
    if (!syncStore.isAuthenticated) {
      error = '请先登录后再使用站内 AI 自动整理功能（或切换到「复制提示词」免费使用外部 AI）';
      return;
    }
    const text = aiRawText.trim();
    if (!text) { error = '请粘贴需要整理的题目文本'; return; }
    const chunks = splitIntoChunks(text, 3000);
    aiBusy = true;
    error = '';
    aiAbort = new AbortController();
    const collected: Question[] = [];
    const warnings: string[] = [];
    aiProgress = { done: 0, total: chunks.length, warnings };
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (aiAbort.signal.aborted) break;
        const res = await requestJson<{ questions: Question[]; warnings: string[]; remaining: number }>(
          '/api/ai/convert-bank-chunk',
          {
            method: 'POST',
            body: JSON.stringify({
              text: chunks[i],
              chunkIndex: i,
              subjectHint: aiSubjectHint.trim() || undefined,
            }),
            signal: aiAbort.signal,
          }
        );
        collected.push(...res.questions);
        if (res.warnings?.length) warnings.push(...res.warnings);
        aiProgress = { done: i + 1, total: chunks.length, warnings: [...warnings] };
      }
      if (!collected.length) {
        error = '未能识别出有效题目，请补充题干和答案后重试';
      } else {
        applyParsed(previewTitle.trim() || aiSubjectHint.trim() || 'AI 整理题库', collected);
        showToast(`AI 已整理出 ${collected.length} 道题，请预览确认`);
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        error = err instanceof Error ? err.message : 'AI 整理失败，请稍后重试';
      }
    } finally {
      aiBusy = false;
      aiAbort = null;
    }
  }

  function removePreviewQuestion(idx: number) {
    previewQuestions = previewQuestions.filter((_, i) => i !== idx);
  }

  async function handleConfirmImport() {
    if (submitting || previewQuestions.length === 0) return;
    const title = previewTitle.trim();
    if (!title) { error = '请填写题库名称'; return; }
    if (shareEnabled) {
      if (!syncStore.isAuthenticated) {
        error = '共享题库需要先登录账号';
        return;
      }
      const st = sharedTitle.trim();
      if (st.length < 2 || st.length > 40) {
        error = '请填写 2–40 字的共享书名';
        return;
      }
      if (!canShareCurrent) {
        error = '当前题库超过共享上限（800 KiB / 1,000 题），请关闭共享仅保存到本地';
        return;
      }
    }

    submitting = true;
    error = '';
    let sharedId: string | null = null;
    let sharedStatus: string | undefined;
    try {
      if (shareEnabled) {
        const res = await requestJson<{ ok: boolean; id: string; status: string; reason: string }>(
          '/api/shared-banks',
          {
            method: 'POST',
            body: JSON.stringify({
              sharedTitle: sharedTitle.trim(),
              subjectId: targetSubjectId,
              placement,
              questions: previewQuestions,
            }),
          }
        );
        sharedId = res.id;
        sharedStatus = res.status;
        showToast(
          res.status === 'published'
            ? `已共享「${sharedTitle.trim()}」并上架共享题库文件夹`
            : `已提交「${sharedTitle.trim()}」，${res.reason || '进入后台待审核'}`,
          3800
        );
      }

      const localKey = await localLibraryStore.add(
        { title, questions: previewQuestions },
        { subjectId: placement === 'home' ? null : targetSubjectId || subjectId, placement, sharedBankId: sharedId }
      );
      if (!shareEnabled) {
        showToast(`已导入本地「${title}」（共 ${previewQuestions.length} 题，仅本机可见）`);
      }
      onImported({ localKey, sharedId: sharedId ?? undefined, sharedStatus, title });
      handleClose();
    } catch (err) {
      error = err instanceof Error ? err.message : '导入失败，请稍后重试';
    } finally {
      submitting = false;
    }
  }

  function handleClose() {
    if (aiAbort) aiAbort.abort();
    previewQuestions = [];
    previewTitle = '';
    sharedTitle = '';
    jsonPaste = '';
    error = '';
    aiProgress = null;
    onClose();
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-dialog-wide imp-dialog"
  closedby="any"
  aria-labelledby="imp-dialog-title"
  onclose={() => { if (open) handleClose(); }}
>
  <div class="eh-dialog-inner imp-inner">
    <div class="eh-modal-head">
      <h2 id="imp-dialog-title" class="eh-modal-title">导入本地题库</h2>
      <button type="button" class="eh-icon-close" aria-label="关闭" onclick={handleClose}>
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
      </button>
    </div>

    {#if showGuide}
      <div class="imp-guide">
        <ol class="imp-steps">
          <li>准备题目（现成 JSON 或任意文字版资料）</li>
          <li>用提示词让外部 AI 洗成 JSON，或直接点站内 AI 整理</li>
          <li>预览确认，选择仅本机保存或共享到「共享题库」文件夹</li>
        </ol>
        <button type="button" class="imp-guide-dismiss" onclick={dismissGuide}>不再提示</button>
      </div>
    {/if}

    <div class="imp-tabs" role="tablist" aria-label="导入方式">
      <button type="button" role="tab" class="imp-tab" class:is-active={tab === 'json'} aria-selected={tab === 'json'} onclick={() => (tab = 'json')}>
        上传 / 粘贴 JSON
      </button>
      <button type="button" role="tab" class="imp-tab" class:is-active={tab === 'prompt'} aria-selected={tab === 'prompt'} onclick={() => (tab = 'prompt')}>
        复制规范提示词
      </button>
      {#if featureStore.flags.ai_bank_convert_enabled}
        <button type="button" role="tab" class="imp-tab" class:is-active={tab === 'ai'} aria-selected={tab === 'ai'} onclick={() => (tab = 'ai')}>
          站内 AI 自动整理
        </button>
      {/if}
    </div>

    {#if tab === 'json'}
      <div class="imp-pane">
        <div class="imp-row">
          <input hidden type="file" accept=".json,application/json" bind:this={fileInput} onchange={handleJsonFile} />
          <button type="button" class="btn btn-primary btn-sm" onclick={() => fileInput?.click()}>选择 JSON 文件</button>
          <a class="btn btn-ghost btn-sm" href="/local-bank-example.json" download>下载示例 JSON</a>
          <span class="imp-muted">本地上限 5 MiB / 3,000 题</span>
        </div>
        <textarea
          class="imp-textarea"
          rows="6"
          placeholder={'或直接粘贴 JSON：{ "title": "我的题库", "questions": [...] }'}
          bind:value={jsonPaste}
        ></textarea>
        <div class="imp-row">
          <button type="button" class="btn btn-sm" onclick={handleJsonPasteParse}>解析粘贴内容</button>
        </div>
      </div>
    {:else if tab === 'prompt'}
      <div class="imp-pane">
        <div class="imp-row">
          <button type="button" class="btn btn-primary btn-sm" onclick={() => void handleCopyPrompt()}>
            {promptCopied ? '已复制 ✓' : '一键复制提示词'}
          </button>
          <a class="btn btn-ghost btn-sm" href="/local-bank-example.json" download>下载参考示例</a>
        </div>
        <pre class="imp-prompt-box">{LOCAL_BANK_PROMPT_TEMPLATE}</pre>
        <p class="imp-muted">把提示词发给任意 AI 工具洗完后，切回「上传 / 粘贴 JSON」粘贴结果即可。</p>
      </div>
    {:else}
      <div class="imp-pane">
        <div class="imp-row">
          <input hidden type="file" accept=".txt,.md,text/plain,text/markdown" bind:this={aiFileInput} onchange={handleAiFile} />
          <button type="button" class="btn btn-sm" onclick={() => aiFileInput?.click()}>导入 .txt / .md</button>
          <input type="text" class="imp-input" placeholder="科目提示（可选，如：高数/JavaWeb）" bind:value={aiSubjectHint} />
        </div>
        <textarea
          class="imp-textarea"
          rows="7"
          placeholder="粘贴任意原始题目文本，站内 AI 会自动按块转换为规范 JSON（受每日额度管控）…"
          bind:value={aiRawText}
          disabled={aiBusy}
        ></textarea>
        <div class="imp-row">
          <button type="button" class="btn btn-primary btn-sm" disabled={aiBusy} onclick={() => void handleAiConvert()}>
            {aiBusy ? '正在整理…' : '调用站内 AI 整理'}
          </button>
          {#if aiBusy}
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => aiAbort?.abort()}>取消</button>
          {/if}
          {#if aiProgress}
            <span class="imp-muted">进度：{aiProgress.done} / {aiProgress.total} 块</span>
          {/if}
        </div>
        {#if aiProgress?.warnings.length}
          <p class="imp-warn">部分题目跳过：{aiProgress.warnings.slice(0, 3).join('；')}</p>
        {/if}
      </div>
    {/if}

    {#if previewQuestions.length > 0}
      <div class="imp-preview">
        <div class="imp-preview-head">
          <label class="imp-field">
            <span>本地书名</span>
            <input type="text" class="imp-input" maxlength="80" bind:value={previewTitle} />
          </label>
          <div class="imp-chips">
            <span class="imp-chip">共 {previewQuestions.length} 题</span>
            {#each Object.entries(typeCounts) as [type, count] (type)}
              <span class="imp-chip">{QUESTION_TYPE_LABELS[type as keyof typeof QUESTION_TYPE_LABELS] ?? type} {count}</span>
            {/each}
          </div>
        </div>

        <ul class="imp-q-list">
          {#each previewQuestions.slice(0, 12) as q, idx (q.id + '-' + idx)}
            <li class="imp-q-item">
              <span class="imp-q-type">{QUESTION_TYPE_LABELS[q.type] ?? q.type}</span>
              <span class="imp-q-stem">{q.stem.slice(0, 90)}</span>
              <button type="button" class="imp-q-del" aria-label="移除该题" onclick={() => removePreviewQuestion(idx)}>×</button>
            </li>
          {/each}
          {#if previewQuestions.length > 12}
            <li class="imp-muted">… 其余 {previewQuestions.length - 12} 道题已就绪</li>
          {/if}
        </ul>

        {#if featureStore.flags.shared_banks_enabled}
          <div class="imp-share-box">
            <div class="imp-share-toggle">
              <div>
                <strong>共享到全站「共享题库」文件夹</strong>
                <span class="imp-muted">默认关闭，仅保存在当前浏览器；开启后需登录并经敏感词与 AI 核验</span>
              </div>
              <AppleSwitch checked={shareEnabled} onChange={(v) => (shareEnabled = v)} ariaLabel="是否共享题库" />
            </div>
            {#if shareEnabled}
              <div class="imp-share-fields">
                <label class="imp-field">
                  <span>共享书名（2–40 字，必填）</span>
                  <input type="text" class="imp-input" maxlength="40" placeholder="如：软测期末重点整理" bind:value={sharedTitle} />
                </label>
                <label class="imp-field">
                  <span>归属科目（可选）</span>
                  <select class="imp-input" bind:value={targetSubjectId}>
                    <option value="">通用 / 仅在共享文件夹展示</option>
                    {#each subjects as s (s.id)}
                      <option value={s.id}>{s.name}</option>
                    {/each}
                  </select>
                </label>
              </div>
              {#if !canShareCurrent}
                <p class="imp-error">当前题库超过共享上限（800 KiB / 1,000 题），请关闭共享仅保存到本地。</p>
              {/if}
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if error}
      <p class="imp-error" role="alert">{error}</p>
    {/if}

    <div class="eh-modal-foot">
      <button type="button" class="btn" onclick={handleClose} disabled={submitting}>取消</button>
      <button
        type="button"
        class="btn btn-primary"
        disabled={submitting || previewQuestions.length === 0 || (shareEnabled && !canShareCurrent)}
        onclick={() => void handleConfirmImport()}
      >
        {submitting ? '正在保存…' : shareEnabled ? '保存并提交共享' : '保存到本地书架'}
      </button>
    </div>
  </div>
</dialog>

<style>
  @layer pages {
    .imp-inner { display: flex; flex-direction: column; gap: 14px; }
    .imp-guide {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      padding: 10px 14px;
      background: var(--primary-surface);
      border: 1px solid var(--primary-border);
      border-radius: 13px;
      font-size: 0.84rem;
    }
    .imp-steps { margin: 0; padding-inline-start: 18px; display: flex; flex-direction: column; gap: 2px; }
    .imp-guide-dismiss { border: 0; background: transparent; color: var(--primary); font: inherit; font-size: 0.8rem; cursor: pointer; white-space: nowrap; }
    .imp-tabs { display: flex; gap: 4px; padding: 4px; background: var(--surface-2); border-radius: 13px; flex-wrap: wrap; }
    .imp-tab { border: 0; background: transparent; color: var(--text-2); font: inherit; font-size: 0.84rem; font-weight: 600; padding: 7px 12px; border-radius: 9px; cursor: pointer; }
    .imp-tab.is-active { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
    .imp-pane { display: flex; flex-direction: column; gap: 10px; }
    .imp-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .imp-textarea, .imp-input {
      inline-size: 100%;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 0.88rem;
    }
    .imp-row .imp-input { inline-size: auto; flex: 1; min-inline-size: 180px; }
    .imp-prompt-box {
      margin: 0;
      padding: 12px;
      max-block-size: 200px;
      overflow: auto;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      font-size: 0.78rem;
      line-height: 1.5;
      white-space: pre-wrap;
    }
    .imp-preview { display: flex; flex-direction: column; gap: 10px; border-block-start: 1px solid var(--border); padding-block-start: 12px; }
    .imp-preview-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 10px; }
    .imp-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.82rem; color: var(--text-2); flex: 1; min-inline-size: 200px; }
    .imp-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .imp-chip { font-size: 0.76rem; padding: 3px 9px; border-radius: 999px; background: var(--surface-2); color: var(--text-2); }
    .imp-q-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-block-size: 180px; overflow: auto; }
    .imp-q-item { display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: var(--surface-2); border-radius: 10px; font-size: 0.82rem; }
    .imp-q-type { font-size: 0.72rem; padding: 2px 6px; border-radius: 6px; background: var(--surface); color: var(--text-2); white-space: nowrap; }
    .imp-q-stem { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .imp-q-del { border: 0; background: transparent; color: var(--text-3); cursor: pointer; font-size: 1rem; padding: 0 4px; }
    .imp-share-box { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--border); border-radius: 14px; background: var(--surface); }
    .imp-share-toggle { display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 0.86rem; }
    .imp-share-toggle strong { display: block; margin-block-end: 2px; }
    .imp-share-fields { display: flex; flex-wrap: wrap; gap: 10px; }
    .imp-muted { font-size: 0.78rem; color: var(--text-2); }
    .imp-warn { font-size: 0.8rem; color: var(--amber); margin: 0; }
    .imp-error { font-size: 0.84rem; color: var(--red); margin: 0; }
  }
</style>
