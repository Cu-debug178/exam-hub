<script lang="ts">
  import type { ExamBank } from '../../shared/types';
  import { QUESTION_TYPE_LABELS } from '../lib/banks';
  import {
    getModKeyLabel,
    type ExportOpenOverrides,
  } from '../lib/export/discoverability';
  import { closeDialog, openDialog, wireDialog } from '../lib/modern-ui';
  import { normalizeQuestionType } from '../stores/quiz.svelte';
  import type { SettingsSection } from './SettingsModal.svelte';

  interface Props {
    open: boolean;
    view: 'home' | 'subject' | 'quiz';
    bank: ExamBank | null;
    subjectName?: string;
    themeLabel: string;
    mistakeCount?: number;
    onClose: () => void;
    onOpenExport: (overrides?: ExportOpenOverrides) => void;
    onCycleTheme: () => void;
    onOpenSettings: (section?: SettingsSection) => void;
    onOpenKeyboardHelp: () => void;
    onSelectQuestion?: (qid: string) => void;
  }

  let {
    open,
    view,
    bank,
    subjectName = '',
    themeLabel,
    mistakeCount = 0,
    onClose,
    onOpenExport,
    onCycleTheme,
    onOpenSettings,
    onOpenKeyboardHelp,
    onSelectQuestion,
  }: Props = $props();

  const modKey = getModKeyLabel();

  let dialogEl = $state<HTMLDialogElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let query = $state('');
  const stemLowerCache = new WeakMap<ExamBank, string[]>();
  let listEl = $state<HTMLDivElement | null>(null);
  let activeIndex = $state(0);

  interface PaletteEntry {
    id: string;
    group: 'export' | 'action' | 'question';
    title: string;
    subtitle: string;
    kbd?: string;
    badge?: string;
    keywords: string;
    run: () => void;
  }

  $effect(() => {
    if (open) {
      query = '';
      activeIndex = 0;
    }
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    wireDialog(dlg);
    if (open && !dlg.open) {
      openDialog(dlg);
      queueMicrotask(() => inputEl?.focus());
    } else if (!open && dlg.open) {
      void closeDialog(dlg);
    }
  });

  function requestClose() {
    if (dialogEl?.open) {
      void closeDialog(dialogEl);
    } else {
      onClose();
    }
  }

  function runAfterClose(fn: () => void) {
    requestClose();
    // 等待当前顶层 dialog 关闭后再打开目标弹窗，避免双 dialog 叠层
    setTimeout(fn, 180);
  }

  let contextLabel = $derived.by(() => {
    if (view === 'quiz' && bank) return bank.title;
    if (view === 'subject' && subjectName) return subjectName;
    return '全部题库';
  });

  let commandEntries = $derived.by<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [
      {
        id: 'exp-default',
        group: 'export',
        title: `导出试题与复习资料（${contextLabel}）`,
        subtitle: 'PDF/打印 · Word · Markdown · 纯文本 · Anki，含实时预览',
        kbd: 'Shift+E',
        keywords: '导出 export daochu 试卷 题库 资料 备份 下载',
        run: () => runAfterClose(() => onOpenExport()),
      },
      {
        id: 'exp-pdf',
        group: 'export',
        title: '导出为 PDF / 矢量打印',
        subtitle: '原生 A4 排版打印，支持成对导出空白卷 + 答案卷',
        kbd: `${modKey}+P`,
        keywords: '导出 pdf 打印 print dayin a4 试卷 空白卷',
        run: () => runAfterClose(() => onOpenExport({ initialFormat: 'print-pdf' })),
      },
      {
        id: 'exp-docx',
        group: 'export',
        title: '导出为 Word 文档 (.docx)',
        subtitle: '含原生可编辑公式 (OMML)、表格与中英文字体规范',
        keywords: '导出 word docx doc 办公 文档 公式',
        run: () => runAfterClose(() => onOpenExport({ initialFormat: 'docx' })),
      },
      {
        id: 'exp-md',
        group: 'export',
        title: '导出为 Markdown (.md)',
        subtitle: '适合导入 Typora / Obsidian / Notion，支持一键复制源码',
        keywords: '导出 markdown md 笔记 obsidian typora notion',
        run: () => runAfterClose(() => onOpenExport({ initialFormat: 'markdown' })),
      },
      {
        id: 'exp-txt',
        group: 'export',
        title: '导出为纯文本 (.txt)',
        subtitle: '适合微信/QQ 转发或电纸书纯文本阅读',
        keywords: '导出 txt 纯文本 text 文本 分享',
        run: () => runAfterClose(() => onOpenExport({ initialFormat: 'txt' })),
      },
      {
        id: 'exp-anki-apkg',
        group: 'export',
        title: '导出为 Anki 牌组 (.apkg)',
        subtitle: '本地打包离线牌组，含填空 Cloze 卡、MathJax 公式与配图',
        keywords: '导出 anki apkg 牌组 记忆卡 闪卡 cloze 挖空',
        run: () => runAfterClose(() => onOpenExport({ initialFormat: 'anki-apkg' })),
      },
      {
        id: 'exp-anki-tsv',
        group: 'export',
        title: '导出为 Anki TSV (.tsv)',
        subtitle: '5 列制表符文本，含固定 GUID 防重复导入与字段校验表',
        keywords: '导出 anki tsv csv 制表符 卡片',
        run: () => runAfterClose(() => onOpenExport({ initialFormat: 'anki-tsv' })),
      },
    ];

    if (mistakeCount > 0 || view === 'quiz') {
      list.push({
        id: 'exp-mistakes',
        group: 'export',
        title: mistakeCount > 0 ? `导出错题本（${mistakeCount} 题）` : '导出错题本',
        subtitle: '默认「逐题背诵版」，直出答案、解析与考点标签',
        keywords: '导出 错题 错题本 wrong mistake cuoti 复习',
        run: () => runAfterClose(() => onOpenExport({ initialScope: 'mistakes' })),
      });
    }

    list.push(
      {
        id: 'act-theme',
        group: 'action',
        title: `切换外观主题（当前：${themeLabel}）`,
        subtitle: '浅色 · 深色 · 水墨屏循环切换',
        keywords: '主题 外观 深色 浅色 水墨屏 theme dark light eink',
        run: () => {
          requestClose();
          onCycleTheme();
        },
      },
      {
        id: 'act-kbd',
        group: 'action',
        title: '查看桌面快捷键速查',
        subtitle: '查看刷题、搜索与导出快捷键清单',
        kbd: '?',
        keywords: '快捷键 help shortcut key 键盘 帮助',
        run: () => runAfterClose(() => onOpenKeyboardHelp()),
      },
      {
        id: 'act-settings',
        group: 'action',
        title: '打开偏好设置',
        subtitle: '账号同步、刷题偏好、自定义快捷键与数据管理',
        keywords: '设置 settings 配置 账号 同步',
        run: () => runAfterClose(() => onOpenSettings('practice')),
      }
    );

    return list;
  });

  let filteredResults = $derived.by<PaletteEntry[]>(() => {
    // Cap matching work even if a huge paste bypasses maxlength (IME/programmatic).
    const q = query.slice(0, 200).trim().toLowerCase();
    const matchedCommands = q
      ? commandEntries.filter(
          (c) =>
            c.title.toLowerCase().includes(q) ||
            c.subtitle.toLowerCase().includes(q) ||
            c.keywords.toLowerCase().includes(q)
        )
      : commandEntries;

    if (!q || !bank || !onSelectQuestion) {
      return matchedCommands;
    }

    // 在刷题页输入关键词时，同时附带当前题库命中题目，兼容原 Cmd/Ctrl+K 搜题习惯
    // Lowercase stems are cached per bank: re-lowercasing every stem per
    // keystroke is wasteful, and embedded data-URI images (计组图题) must not
    // be searchable text or leak base64 into result titles.
    let stems = stemLowerCache.get(bank);
    if (!stems) {
      stems = bank.questions.map((item) =>
        item.stem.replace(/data:[^)\s]+/gi, ' ').toLowerCase()
      );
      stemLowerCache.set(bank, stems);
    }
    const qHits: PaletteEntry[] = [];
    for (let qi = 0; qi < bank.questions.length; qi++) {
      const item = bank.questions[qi];
      if (qHits.length >= 12) break;
      const hitStem = stems[qi].includes(q);
      const hitTopic = item.topic?.toLowerCase().includes(q);
      const hitTag = item.examTag?.toLowerCase().includes(q);
      if (hitStem || hitTopic || hitTag) {
        const qType = normalizeQuestionType(item.type);
        const cleanStem = item.stem.replace(/data:[^)\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
        qHits.push({
          id: `q-${item.id}`,
          group: 'question',
          title: cleanStem.length > 72 ? `${cleanStem.slice(0, 72)}…` : cleanStem,
          subtitle: [item.topic, item.examTag].filter(Boolean).join(' · ') || bank.title,
          badge: QUESTION_TYPE_LABELS[qType],
          keywords: '',
          run: () => {
            requestClose();
            onSelectQuestion(item.id);
          },
        });
      }
    }

    return [...matchedCommands, ...qHits];
  });

  // Typing a new query must not keep a stale highlight from the previous
  // result list: Enter would otherwise run an entry the user never picked.
  let lastQuery = '';
  $effect(() => {
    if (query !== lastQuery) {
      lastQuery = query;
      activeIndex = 0;
    }
  });

  $effect(() => {
    const len = filteredResults.length;
    if (activeIndex >= len) {
      activeIndex = Math.max(0, len - 1);
    }
  });

  function scrollActiveIntoView() {
    queueMicrotask(() => {
      listEl
        ?.querySelector('.eh-cmd-item.is-active')
        ?.scrollIntoView({ block: 'nearest' });
    });
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      // type=search inputs natively clear their value on first Esc instead of
      // closing; the palette should close on Esc like every other dialog.
      e.preventDefault();
      requestClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredResults.length > 0) {
        activeIndex = (activeIndex + 1) % filteredResults.length;
        scrollActiveIntoView();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredResults.length > 0) {
        activeIndex = (activeIndex - 1 + filteredResults.length) % filteredResults.length;
        scrollActiveIntoView();
      }
    } else if (e.key === 'Enter') {
      const target = filteredResults[activeIndex];
      if (target) {
        e.preventDefault();
        target.run();
      }
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  class="eh-dialog eh-dialog-wide eh-cmd-dialog"
  closedby="any"
  aria-labelledby="ehCmdPaletteTitle"
  onclose={() => open && onClose()}
  onkeydown={handleKeydown}
>
  <div class="eh-cmd-shell">
    <div class="eh-cmd-input-row">
      <svg
        class="eh-cmd-search-icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2" />
        <path
          d="M16 16l4 4"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>
      <h2 id="ehCmdPaletteTitle" class="visually-hidden">命令面板</h2>
      <input
        bind:this={inputEl}
        bind:value={query}
        type="search"
        autocapitalize="none"
        autocorrect="off"
        spellcheck="false"
        class="eh-cmd-input"
        placeholder={bank
          ? '输入「导出 / PDF / Word / Anki」或搜索题目关键词…'
          : '输入命令，例如「导出 / PDF / Word / Anki / 主题」…'}
        maxlength="200"
        aria-label="搜索命令或题目"
        role="combobox"
        aria-expanded="true"
        aria-controls="ehCmdPaletteList"
        aria-activedescendant={filteredResults[activeIndex]
          ? `eh-cmd-opt-${filteredResults[activeIndex].id}`
          : undefined}
      />
      <kbd class="eh-cmd-esc">Esc</kbd>
    </div>

    <div bind:this={listEl} id="ehCmdPaletteList" class="eh-cmd-list" role="listbox" aria-label="可用命令与结果">
      {#if filteredResults.length === 0}
        <div class="eh-cmd-empty">
          未找到与「{query.trim().slice(0, 40)}{query.trim().length > 40 ? '…' : ''}」匹配的命令{bank
            ? '或题目'
            : ''}
        </div>
      {:else}
        {#each filteredResults as entry, idx (entry.id)}
          {@const prevGroup = idx > 0 ? filteredResults[idx - 1].group : null}
          {#if entry.group !== prevGroup}
            <div class="eh-cmd-group-label">
              {entry.group === 'export'
                ? '导出'
                : entry.group === 'action'
                  ? '快捷操作'
                  : `题目匹配 · ${bank?.title ?? ''}`}
            </div>
          {/if}
          <button
            type="button"
            id={`eh-cmd-opt-${entry.id}`}
            tabindex="-1"
            role="option"
            class="eh-cmd-item"
            class:is-active={idx === activeIndex}
            aria-selected={idx === activeIndex}
            onpointerenter={() => (activeIndex = idx)}
            onclick={() => entry.run()}
          >
            <div class="eh-cmd-item-main">
              <div class="eh-cmd-item-title">
                {#if entry.badge}
                  <span class="q-type-pill">{entry.badge}</span>
                {/if}
                <span class="truncate">{entry.title}</span>
              </div>
              <div class="eh-cmd-item-sub truncate">{entry.subtitle}</div>
            </div>
            {#if entry.kbd}
              <kbd class="eh-ctx-kbd">{entry.kbd}</kbd>
            {/if}
          </button>
        {/each}
      {/if}
    </div>

    <div class="eh-cmd-foot">
      <span><kbd>↑</kbd> <kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 执行</span>
      <span>导出快捷键 <kbd>Shift+E</kbd></span>
    </div>
  </div>
</dialog>
