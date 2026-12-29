<script lang="ts">
  import { onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { ANNOUNCEMENT_LEVEL_LABELS, formatAnnouncementExcerpt, isAnnouncementSeen, type SeenAnnouncementMap } from '../lib/announcements';
  import ShelfFilter from '../components/ShelfFilter.svelte';
  import { homeActivity } from '../lib/home-stats';
  import { isWindowsApp } from '../lib/platform-adapter';
  import VersionConflictDialog from '../components/admin/VersionConflictDialog.svelte';
  import {
    cancelSubjectIntentPrefetch,
    computeSubjectStats,
    findSubjectForBank,
    getSubjectPrimaryBankId,
    pickBookColor,
    prefetchSubjectOnIntent,
    type BankCatalog,
    type CatalogSubject,
  } from '../lib/banks';
  import {
    getModKeyLabel,
    shouldIgnoreCustomContextMenu,
    type ExportContextMenuRequest,
  } from '../lib/export/discoverability';
  import { syncStore } from '../stores/sync.svelte';
  import {
    dropShelfSubject,
    moveShelfSubject,
    sortShelfSubjects,
    toggleShelfPinned,
  } from '../lib/shelf-order';
  import type { AnnouncementLevel, AnnouncementRecord, FilterQuestionType, ShelfSortMode, StudyMode } from '../../shared/types';
  import { showToast } from '../lib/modern-ui';
  import { fetchAdminCatalog, saveAdminConfig } from '../lib/admin-api';

  // 管理员 Shift+点击科目名 inline 改显示名；普通用户无此入口，接口另有管理员校验。
  let editingSubjectId = $state<string | null>(null);
  let editingName = $state('');
  let renameBase: Awaited<ReturnType<typeof fetchAdminCatalog>> | null = null;
  async function startRename(subject: CatalogSubject) {
    if (renameSaving) return;
    try {
      renameBase = await fetchAdminCatalog();
      editingSubjectId = subject.id;
      editingName = renameBase.config.subjectNames?.[subject.id] ?? subject.name;
      renameError = '';
    } catch {
      showToast('读取配置失败，请稍后重试');
    }
  }
  let renameSaving = $state(false);
  let renameError = $state('');

  async function commitRename(subject: CatalogSubject) {
    const name = editingName.trim();
    if (!renameBase || editingSubjectId !== subject.id || renameSaving) return;
    if (!name || name === subject.name) { editingSubjectId = null; return; }
    renameSaving = true; renameError = '';
    try {
      const { config, configVersion } = renameBase;
      await saveAdminConfig({ ...config, subjectNames: { ...(config.subjectNames ?? {}), [subject.id]: name } }, configVersion);
      subject.name = name;
      editingSubjectId = null;
    } catch (e) {
      if (conflictDialog.show(e)) return;
      renameError = e instanceof Error ? e.message : '保存失败';
    } finally { renameSaving = false; }
  }

  interface Props {
    catalog: BankCatalog | null;
    catalogLoading: boolean;
    catalogError: string | null;
    scopedAnnouncements: AnnouncementRecord[];
    seenAnnouncements: SeenAnnouncementMap;
    openNoticeCenter: (focusId?: number | null) => void;
    markAnnouncementSeen: (item: AnnouncementRecord) => void;
    onRetryCatalog: () => void;
    onOpenSubject: (subjectId: string) => void;
    onOpenFullBank: (bankId: string, mode?: StudyMode) => void;
    onOpenTypeBook: (bankId: string, type: FilterQuestionType) => void;
    onOpenContextMenu?: (req: ExportContextMenuRequest) => void;
  }

  let {
    catalog,
    catalogLoading,
    catalogError,
    scopedAnnouncements,
    seenAnnouncements,
    openNoticeCenter,
    markAnnouncementSeen,
    onRetryCatalog,
    onOpenSubject,
    onOpenFullBank,
    onOpenTypeBook,
    onOpenContextMenu,
  }: Props = $props();

  const modKey = getModKeyLabel();
  const mobile = new MediaQuery('(width < 768px)');
  const windowsApp = isWindowsApp();
  let statsExpanded = $state(false);
  const announcementPriority: Record<AnnouncementLevel, number> = { urgent: 3, warning: 2, info: 1, success: 0 };
  const featuredAnnouncement = $derived(scopedAnnouncements
    .filter(item => !item.dismissible || !isAnnouncementSeen(item, seenAnnouncements))
    .sort((a, b) => Number(isAnnouncementSeen(a, seenAnnouncements)) - Number(isAnnouncementSeen(b, seenAnnouncements))
      || Number(b.pinned) - Number(a.pinned)
      || announcementPriority[b.level] - announcementPriority[a.level])[0]);

  // 书架动态排序：默认最近刷题在前；自定义/置顶随 filter_json 同步（登录跨设备）。
  const shelfMode = $derived<ShelfSortMode>(syncStore.settings.filter.shelfSortMode ?? 'recent');
  const shelfPinned = $derived(syncStore.settings.filter.shelfPinned ?? []);
  let editingOrder = $state(false);
  let dragSubjectId = $state<string | null>(null);
  // 管理员改名提示只在首次以管理员身份看到时出现一次，之后不再常驻。
  let showAdminHint = $state(
    typeof localStorage !== 'undefined' &&
      localStorage.getItem('eh-admin-rename-hint-seen') !== '1'
  );
  function dismissAdminHint() {
    showAdminHint = false;
    try { localStorage.setItem('eh-admin-rename-hint-seen', '1'); } catch { /* 本机存储不可用时静默 */ }
  }

  let now = $state(new Date());
  onMount(() => {
    const refresh = () => { now = new Date(); };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  });
  const hour = $derived(now.getHours());
  const greeting = $derived(hour < 6 ? '凌晨好' : hour < 12 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好');
  const name = $derived(syncStore.user?.displayName || syncStore.user?.username);
  const activity = $derived(homeActivity(catalog?.subjects ?? [], syncStore.questionStates, now));
  const statsById = $derived(new Map((catalog?.subjects ?? []).map(subject => [
    subject.id, computeSubjectStats(subject, id => syncStore.getExamStats(id)),
  ])));
  // 置顶和手动排序不应改变「继续刷题」的目标。
  const recentId = $derived(activity.recentId ?? findSubjectForBank(syncStore.settings.lastExamId, catalog)?.id);
  const recent = $derived(catalog?.subjects.find(s => s.id === recentId));
  const progress = $derived(recent && statsById.get(recent.id));
  const target = $derived(recent ?? catalog?.subjects[0]);
  const primaryId = $derived(target && getSubjectPrimaryBankId(target));
  const bank = $derived(target?.banks.find(b => b.id === primaryId && !b.lowWeight));
  const bankStats = $derived(bank && syncStore.getExamStats(bank.id));
  const undone = $derived(bank && bankStats ? Math.max(0, bank.questionCount - bankStats.answered) : 0);
  const mistakes = $derived(bank && bankStats ? Math.min(bank.questionCount, bankStats.mistakes) : 0);
  const mistakeTotal = $derived(Array.from(statsById.values()).reduce((sum, s) => sum + s.mistakes, 0));
  const segments = $derived.by(() => {
    const list = (catalog?.subjects ?? []).map(s => ({
      label: s.shortName || s.name, count: statsById.get(s.id)!.mistakes,
    })).filter(s => s.count > 0).sort((a, b) => b.count - a.count);
    if (list.length > 3) list.splice(2, list.length - 2, {
      label: '其他', count: mistakeTotal - list[0].count - list[1].count,
    });
    return list;
  });

  const orderedSubjects = $derived(
    catalog
      ? sortShelfSubjects(catalog.subjects, {
          mode: shelfMode,
          customOrder: syncStore.settings.filter.shelfOrder ?? [],
          pinned: shelfPinned,
          lastActivityAt: activity.lastActivityAt,
        })
      : []
  );
  const visibleOrder = $derived(orderedSubjects.map((s) => s.id));

  function applyCustomOrder(order: string[]) {
    // 手动排过即尊重手动顺序：切到 custom 并保存完整可见顺序。
    syncStore.updateFilter({ shelfSortMode: 'custom', shelfOrder: order });
  }
  function moveSubject(subjectId: string, delta: -1 | 1) {
    applyCustomOrder(moveShelfSubject(visibleOrder, subjectId, delta));
  }
  function togglePin(subjectId: string) {
    syncStore.updateFilter({ shelfPinned: toggleShelfPinned(shelfPinned, subjectId) });
  }
  function onDropSubject(e: DragEvent, targetId: string) {
    e.preventDefault();
    if (!dragSubjectId || dragSubjectId === targetId) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const after = e.clientX > rect.left + rect.width / 2;
    applyCustomOrder(dropShelfSubject(visibleOrder, dragSubjectId, targetId, after));
    dragSubjectId = null;
  }

  function handleSubjectContextMenu(
    e: MouseEvent,
    subject: CatalogSubject,
    mistakeCount: number
  ) {
    if (!onOpenContextMenu || shouldIgnoreCustomContextMenu(e)) return;
    e.preventDefault();
    onOpenContextMenu({
      x: e.clientX,
      y: e.clientY,
      label: subject.name,
      overrides: {
        initialBankId: getSubjectPrimaryBankId(subject),
        initialScope: 'bank',
      },
      mistakeCount,
    });
  }
  let conflictDialog: VersionConflictDialog;
</script>

<VersionConflictDialog bind:this={conflictDialog} />

{#snippet detailedStats()}
  <div class="stats-grid">
    <div class="accuracy">
      <svg viewBox="0 0 84 84" fill="none" stroke-width="10" stroke-linecap="round" aria-hidden="true">
        <circle cx="42" cy="42" r="34" stroke="var(--seg-track)" />
        {#if activity.accuracy > 0}
          <circle cx="42" cy="42" r="34" stroke="var(--green)" pathLength="100" stroke-dasharray={activity.accuracy + ' 100'} />
        {/if}
      </svg>
      <strong>{windowsApp && !activity.answered ? '—' : activity.accuracy + '%'}</strong><span>今日正确率</span>
    </div>
    <div class="trend">
      <h3>本周刷题趋势</h3>
      <div class="week">
        {#each activity.week as day (day.label)}
          <div class="weekday" class:today={day.today} aria-current={day.today ? 'date' : undefined}>
            <span>{day.count}</span>
            <i aria-hidden="true" style={"height: " + (day.count ? Math.max(8, day.count / activity.maximum * 100) : 0) + "%"}></i>
            <span>{day.label}</span>
          </div>
        {/each}
      </div>
    </div>
    <div class="mistakes">
      <h3>错题待清 <strong>{mistakeTotal}</strong></h3>
      <div class="stack" class:empty={segments.length === 0} aria-hidden="true">
        {#each segments as segment, i (i)}<i style:flex={segment.count}></i>{/each}
      </div>
      <div class="legend">
        {#each segments as segment, i (i)}<span>{segment.label} {segment.count}</span>
        {:else}暂无待清错题{/each}
      </div>
      <p>{recent && progress ? (recent.shortName || recent.name) + ' · 已做 ' + progress.answered + ' / ' + progress.total + ' 题' : '暂无学习记录'}</p>
      <progress class="eh-progress" aria-label="最近科目学习进度" max="100" value={progress?.pct ?? 0}></progress>
    </div>
  </div>
{/snippet}

<main class="page-container page-home" id="main-content">
  {#if windowsApp}
    <header class="desktop-head">
      <div class="greeting">
        <p>周{'日一二三四五六'[now.getDay()]} · {now.getMonth() + 1} 月 {now.getDate()} 日</p>
        <h1>{greeting}{name ? '，' + name : ''}</h1>
      </div>
      <button type="button" class="btn desktop-stats" aria-expanded={statsExpanded}
        aria-controls="desktop-study-details" onclick={() => (statsExpanded = !statsExpanded)}>
        <svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round">
          <path d="M4 16v-5m6 5V4m6 12V8" />
        </svg>
        <span>今日已答 <strong>{activity.answered}</strong></span>
        <span>正确 <strong>{activity.correct}</strong></span>
        <span>待清错题 <strong>{mistakeTotal}</strong></span>
        <span class="visually-hidden">{statsExpanded ? '收起' : '展开'}学习统计</span>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d={statsExpanded ? 'M3 10l5-5 5 5' : 'M3 6l5 5 5-5'} />
        </svg>
      </button>
      <button type="button" class="btn btn-primary" disabled={!target} onclick={() => target && onOpenSubject(target.id)}>继续刷题</button>
    </header>
    <section id="desktop-study-details" aria-label="学习统计" hidden={!statsExpanded} class="desktop-details">
      {#if statsExpanded}
        <h2>连续学习 {activity.streak} 天</h2>
        {@render detailedStats()}
      {/if}
    </section>
  {:else if !mobile.current}
  <header class="greeting">
    <p>周{'日一二三四五六'[now.getDay()]} · {now.getMonth() + 1} 月 {now.getDate()} 日</p>
    <h1>{greeting}{name ? '，' + name : ''}</h1>
  </header>
  {:else}
    <section class="home-quick-stats" aria-labelledby="home-quick-title">
      <div class="home-quick-head">
        <h2 id="home-quick-title">今日数据</h2>
        <!-- 小椭圆圆环放右上空位：环长=今日正确率，中心读数；纯展示，读数另有文本。 -->
        <div class="home-quick-ring" aria-hidden="true">
          <svg viewBox="0 0 72 44" fill="none" stroke-width="5" stroke-linecap="round">
            <ellipse cx="36" cy="22" rx="30" ry="16" stroke="var(--seg-track)" />
            {#if activity.accuracy >= 100}
              <ellipse cx="36" cy="22" rx="30" ry="16" stroke="var(--green)" />
            {:else if activity.accuracy > 0}
              {@const rad = (-90 + activity.accuracy * 3.6) * Math.PI / 180}
              <path stroke="var(--green)"
                d={`M 36 6 A 30 16 0 ${activity.accuracy > 50 ? 1 : 0} 1 ${36 + 30 * Math.cos(rad)} ${22 + 16 * Math.sin(rad)}`} />
            {/if}
          </svg>
          <strong>{activity.accuracy}%</strong>
        </div>
      </div>
      <span class="visually-hidden">今日正确率 {activity.accuracy}%</span>
      <dl>
        <div><dt>今日已刷</dt><dd>{activity.answered}</dd></div>
        <div><dt>连续天数</dt><dd>{activity.streak}</dd></div>
        <div><dt>错题待清</dt><dd>{mistakeTotal}</dd></div>
      </dl>
    </section>
  {/if}

  {#if (mobile.current && !windowsApp) || scopedAnnouncements.length > 0}
    <section class="home-notices" aria-labelledby="home-notices-title">
      <div class="home-notice-heading">
        <h2 id="home-notices-title">通知公告</h2>
        {#if scopedAnnouncements.length > (featuredAnnouncement ? 1 : 0)}
          <button type="button" class="btn btn-sm btn-ghost" onclick={() => openNoticeCenter()}>全部 ({scopedAnnouncements.length})</button>
        {/if}
      </div>
      {#if featuredAnnouncement}
        {@const item = featuredAnnouncement}
        <div class="eh-ann-banner is-level-{item.level} home-notice-banner">
          <button type="button" class="eh-ann-banner-trigger home-notice-trigger" onclick={() => openNoticeCenter(item.id)}>
            <span class="eh-ann-level-tag is-level-{item.level}">{ANNOUNCEMENT_LEVEL_LABELS[item.level]}</span>
            <span class="eh-ann-banner-title">{item.title}</span>
            <span class="eh-ann-banner-excerpt">{formatAnnouncementExcerpt(item.content)}</span>
          </button>
          {#if item.dismissible}
            <button type="button" class="btn btn-ghost eh-ann-dismiss-btn home-notice-dismiss" aria-label="关闭公告：{item.title}" onclick={() => markAnnouncementSeen(item)}>×</button>
          {/if}
        </div>
      {:else}
        <p class="home-notice-empty">暂无通知公告</p>
      {/if}
    </section>
  {/if}

  {#if catalogLoading && !catalog}
    <div class="bookshelf-grid home-shelf-grid" aria-busy="true" aria-label="正在加载书架">
      {#each Array(6) as _, i (i)}
        <div class="book-slot book-skeleton">
          <div class="book-cover-skeleton"></div>
          <div class="book-prog-skeleton"></div>
        </div>
      {/each}
    </div>
    <p class="bookshelf-loading-eink-note" role="status">正在加载书架…</p>
  {:else if catalogError && !catalog}
    <div class="empty-state">
      <div class="empty-state-icon is-error" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      </div>
      <p class="empty-state-title">书架加载失败</p>
      <p class="empty-state-hint">{catalogError}</p>
      <button type="button" class="btn btn-primary btn-sm" onclick={onRetryCatalog}>
        重新加载
      </button>
    </div>
  {:else if catalog}
    {#if !mobile.current && !windowsApp}
    <section class="stats-panel" aria-labelledby="today-title">
      <div class="stats-head">
        <div>
          <h2 id="today-title">今日数据</h2>
          <span>已刷 {activity.answered} 题 · 连续学习 {activity.streak} 天</span>
        </div>
        <button type="button" class="btn btn-primary" disabled={!target} onclick={() => target && onOpenSubject(target.id)}>继续刷题</button>
      </div>
      {@render detailedStats()}
    </section>
    {/if}

    <section class="home-shelf-section" aria-label="考试科目书架">
      <ShelfFilter subjectName={target?.shortName || target?.name || ''} {bank} {undone} {mistakes} {onOpenFullBank} {onOpenTypeBook}>
        <h2>书架</h2>
        <span class="shelf-sub">{shelfMode === 'recent' ? '最近学习优先' : shelfMode === 'custom' ? '自定义顺序' : '默认顺序'}</span>
      </ShelfFilter>
      {#if syncStore.isAdmin && showAdminHint}
        <p class="home-admin-hint">管理员：Shift+点击科目可改名；隐藏题库在后台「题库」页开关。
          <button type="button" class="shelf-hint-close" onclick={dismissAdminHint}>知道了</button>
        </p>
      {/if}
      {#if shelfMode === 'custom'}
        <div class="shelf-sort-bar">
          <button type="button" class="shelf-edit-btn" aria-pressed={editingOrder} onclick={() => (editingOrder = !editingOrder)}>
            {editingOrder ? '完成' : '编辑顺序'}
          </button>
        </div>
      {/if}
      <div class="bookshelf-grid home-shelf-grid">
        {#each orderedSubjects as subject, idx (subject.id)}
          {@const stats = statsById.get(subject.id)!}
          {@const colorName = pickBookColor(idx)}
          <div
            class={`book-slot book-stagger book-c-${colorName}`}
            role="listitem"
            class:is-dragging={dragSubjectId === subject.id}
            style={`--stagger-i: ${idx};`}
            draggable={editingOrder}
            ondragstart={() => (dragSubjectId = subject.id)}
            ondragend={() => (dragSubjectId = null)}
            ondragover={(e) => { if (editingOrder) e.preventDefault(); }}
            ondrop={(e) => onDropSubject(e, subject.id)}
          >
            <button
              type="button"
              class="book-cover book-cover-subject"
              onpointerenter={(e) => {
                if (e.pointerType === 'mouse') prefetchSubjectOnIntent(subject, 'hover');
              }}
              onpointerleave={() => cancelSubjectIntentPrefetch(subject)}
              onpointerdown={() => prefetchSubjectOnIntent(subject, 'press')}
              onfocus={() => prefetchSubjectOnIntent(subject, 'hover')}
              onblur={() => cancelSubjectIntentPrefetch(subject)}
              onclick={(e) => {
                if (e.shiftKey && syncStore.isAdmin) {
                  e.preventDefault();
                  void startRename(subject);
                  return;
                }
                onOpenSubject(subject.id);
              }}
              oncontextmenu={(e) => handleSubjectContextMenu(e, subject, stats.mistakes)}
            >
              <span class="book-cover-rule" aria-hidden="true"></span>
              {#if editingSubjectId === subject.id}
                <!-- svelte-ignore a11y_autofocus -->
                <input
                  class="book-cover-rename"
                  bind:value={editingName}
                  maxlength="60"
                  autofocus
                  disabled={renameSaving}
                  onclick={(e) => e.stopPropagation()}
                  onkeydown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') commitRename(subject);
                    if (e.key === 'Escape') editingSubjectId = null;
                  }}
                  onblur={() => commitRename(subject)}
                  aria-label="科目显示名"
                />
                {#if renameError}<span class="book-cover-meta">{renameError}</span>{/if}
              {:else}
                <span class="book-cover-title">{subject.name}</span>
              {/if}
              <span class="book-cover-meta">
                {stats.total} 题
              </span>
              <span class="visually-hidden">，学习进度 {stats.pct}%</span>
            </button>

            <div class="book-prog" title={`已做 ${stats.answered}/${stats.total}（${stats.pct}%）`}>
              <progress
                class="eh-progress"
                max="100"
                value={stats.pct}
                aria-label={`${subject.name} 学习进度 ${stats.pct}%`}
              ></progress>
              <span class="book-prog-pct">{stats.pct}%</span>
            </div>
            {#if editingOrder}
              <div class="shelf-edit-row">
                <button type="button" aria-label={`${subject.name} 前移`} disabled={idx === 0} onclick={() => moveSubject(subject.id, -1)}>←</button>
                <button type="button" aria-label={`${subject.name} ${shelfPinned.includes(subject.id) ? '取消置顶' : '置顶'}`} aria-pressed={shelfPinned.includes(subject.id)} onclick={() => togglePin(subject.id)}>
                  {shelfPinned.includes(subject.id) ? '已置顶' : '置顶'}
                </button>
                <button type="button" aria-label={`${subject.name} 后移`} disabled={idx === orderedSubjects.length - 1} onclick={() => moveSubject(subject.id, 1)}>→</button>
              </div>
            {:else if shelfPinned.includes(subject.id) && shelfMode !== 'default'}
              <span class="shelf-pinned-badge" aria-label="已置顶">置顶</span>
            {/if}
          </div>
        {/each}
        {#if !mobile.current && target && bank && !editingOrder}
          {@const bankId = bank.id}
          {#each ['undone', 'wrong'] as mode (mode)}
            <div class="book-slot" class:book-c-teal={mode === 'undone'} class:book-c-terracotta={mode === 'wrong'}>
              <button class="book-cover book-cover-subject" type="button" onclick={() => onOpenFullBank(bankId, mode === 'undone' ? 'undone' : 'wrong')}>
                <span class="book-cover-rule" aria-hidden="true"></span>
                <span class="book-cover-title">{mode === 'undone' ? '未做过的题' : '错题本'}</span>
                <span class="book-cover-meta">{mode === 'undone' ? undone : mistakes} 题</span>
                <span class="visually-hidden">{target.name}</span>
              </button>
              <span class="collection-label">{target.shortName || target.name}</span>
            </div>
          {/each}
        {/if}
      </div>
    </section>

    {#if mobile.current}
      {#if !windowsApp}
      <section class="stats-panel home-detail-stats" aria-labelledby="home-detail-title">
        <h2 id="home-detail-title">详细统计</h2>
        {@render detailedStats()}
      </section>
      {/if}
      <section class="home-study" aria-labelledby="home-study-title">
        <h2 id="home-study-title">继续刷题 / 模式入口</h2>
        {#if !windowsApp}
          <button type="button" class="btn btn-primary" disabled={!target} onclick={() => target && onOpenSubject(target.id)}>继续刷题</button>
        {/if}
        {#if bank}
          {@const bankId = bank.id}
          <div class="home-study-modes" aria-label={target?.name} role="group">
            <button type="button" class="btn" onclick={() => onOpenFullBank(bankId, 'undone')}>未做过的题</button>
            <button type="button" class="btn" onclick={() => onOpenFullBank(bankId, 'wrong')}>错题本</button>
            <button type="button" class="btn" onclick={() => onOpenFullBank(bankId)}>全量题库</button>
          </div>
        {/if}
      </section>
    {:else}
    <footer class="eh-subtle-footer" aria-label="快捷操作提示">
      <span>按 <kbd>Shift</kbd>+<kbd>E</kbd> 或 <kbd>{modKey}</kbd>+<kbd>K</kbd> 导出试卷 · 右键书本快速导出 · <kbd>?</kbd> 快捷键</span>
    </footer>
    {/if}
  {/if}
</main>

<style>
  .page-home { padding-block-start: 24px; font-variant-numeric: tabular-nums; }
  .desktop-head { display: flex; align-items: center; flex-wrap: wrap; gap: 14px; margin-block-end: 24px; }
  .desktop-head .greeting { flex: 1; min-width: 0; }
  .desktop-head h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .desktop-stats {
    color: var(--text-2); background: var(--surface); font-size: 13px; font-weight: 500;
    gap: 12px; padding-inline: 16px; min-height: 40px; border: 1px solid var(--border);
  }
  .desktop-stats svg:first-child { color: var(--primary); }
  .desktop-stats strong { color: var(--text); font-weight: 700; }
  .desktop-stats span + span:not(.visually-hidden) { border-inline-start: 1px solid var(--border); padding-inline-start: 12px; }
  .desktop-stats[aria-expanded="true"] { border-color: var(--primary); }
  .desktop-details { padding-block: 0 22px; margin-block-end: 20px; border-block-end: 1px solid var(--border); font-size: 12.5px; color: var(--text-2); }
  .desktop-details h2 { margin-block-end: 14px; color: var(--text); }
  @media (width < 768px) {
    .desktop-stats { order: 1; width: 100%; gap: 8px; padding-inline: 10px; font-size: 12px; }
    .desktop-stats span + span:not(.visually-hidden) { padding-inline-start: 8px; }
    .desktop-head { margin-block-end: 16px; }
  }
  @media (width < 430px) {
    .desktop-stats svg:first-child { display: none; }
    .desktop-stats { flex-wrap: wrap; row-gap: 2px; }
  }
  :global(html[data-eink="on"]) .desktop-stats { background: #fff; color: #000; border-color: #000; }
  @media (forced-colors: active) { .desktop-stats { border: 1px solid ButtonText; } }
  .greeting p { color: var(--accent); font-size: 12px; font-weight: 700; letter-spacing: .08em; }
  h1 { font-size: 28px; margin-top: 4px; letter-spacing: -.02em; overflow-wrap: anywhere; }
  h2 { font-size: 17px; }
  h1, h2 { font-weight: 700; line-height: 1.3; }
  .home-notices { margin-block: 16px; }
  .home-notice-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .home-notice-heading h2 { margin-block: 4px 8px; }
  .home-notice-heading .btn { min-block-size: 36px; }
  .home-notice-banner {
    display: flex; align-items: center; gap: 4px; border-width: 1px; border-radius: 13px;
  }
  .home-notice-trigger { min-block-size: 44px; padding: 6px 10px; align-items: center; }
  .home-notice-trigger .eh-ann-banner-title { min-inline-size: 0; }
  .home-notice-dismiss { min-inline-size: 44px; min-block-size: 44px; flex-shrink: 0; }
  .home-notice-empty { font-size: 13px; color: var(--text-2); }
  .stats-panel {
    margin: 20px 0 26px; padding: 22px 24px; border-radius: 20px;
    background: var(--surface); box-shadow: var(--shadow-sm);
    font-size: 12.5px; color: var(--text-2);
  }
  .stats-head, .stats-head > div { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; }
  .stats-head { align-items: center; justify-content: space-between; margin-bottom: 18px; }
  .stats-head h2, .accuracy strong { color: var(--text); }
  .stats-head .btn { min-height: 44px; border-radius: 999px; }
  .stats-grid {
    display: grid; grid-template-columns: 150px minmax(0, 1.5fr) minmax(200px, 1fr);
    gap: 28px; align-items: center;
  }
  .accuracy, .weekday { display: flex; flex-direction: column; align-items: center; }
  .accuracy {
    width: 132px; aspect-ratio: 1; position: relative; margin: auto; justify-content: center;
    font-size: 11.5px; line-height: 1.25; gap: 1px;
  }
  .accuracy svg { position: absolute; inset: 0; transform: rotate(-90deg); width: 100%; }
  .accuracy strong { font-size: 30px; letter-spacing: -.02em; }
  h3 { margin-bottom: 12px; font-size: 12.5px; font-weight: 600; }
  .week { display: flex; gap: 10px; height: 118px; }
  .weekday { flex: 1; min-width: 0; height: 100%; gap: 6px; justify-content: end; font-size: 11px; }
  .weekday i { width: 100%; max-width: 30px; min-height: 6px; background: var(--seg-track); border-radius: 7px 7px 3px 3px; }
  .today { color: var(--primary); font-weight: 700; }
  .today i { background: var(--primary); }
  .mistakes { overflow-wrap: anywhere; }
  .mistakes strong { color: var(--red); font-size: 16px; }
  .stack { display: flex; height: 12px; gap: 2px; border-radius: 999px; overflow: hidden; }
  .stack.empty, .stack i, .legend span::before { background: var(--seg-track); }
  .stack i:first-child, .legend span:first-child::before { background: var(--red); }
  .stack i:nth-child(2), .legend span:nth-child(2)::before { background: var(--accent); }
  .legend { display: flex; flex-wrap: wrap; margin: 9px 0 18px; font-size: 11.5px; gap: 5px 12px; }
  .legend span::before { content: ''; display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; }
  .mistakes progress { margin-top: 8px; --prog-height: 8px; }
  .home-shelf-grid { grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 22px; }
  .book-cover { aspect-ratio: 3 / 4.1; min-block-size: 0; border-radius: 6px 14px 14px 6px; }
  .collection-label { font-size: 12px; color: var(--text-2); text-align: center; margin-top: 10px; }
  @media (max-width: 1100px) {
    .stats-grid { grid-template-columns: 140px minmax(0, 1.4fr) minmax(190px, 1fr); gap: 22px; }
    .accuracy { width: 120px; }
  }
  @media (max-width: 959px) {
    h1 { font-size: 25px; }
    .stats-panel { padding: 20px; }
    .stats-grid { grid-template-columns: 132px minmax(0, 1fr); gap: 20px 24px; }
    .accuracy { width: 132px; }
    .mistakes { grid-column: 1 / -1; }
    .home-shelf-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
  }
  @media (max-width: 600px) {
    .page-home { padding: 14px 16px 96px; }
    h1 { font-size: 23px; }
    .home-shelf-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px 12px; }
    .book-cover { padding: 10px 6px 10px 22px; }
    .book-cover-title { font-size: 13.5px; }
    .book-cover-meta { font-size: 11px; }
    .book-cover-rule { margin-bottom: 6px; }
  }
  @media (width < 768px) {
    .page-home { padding-block-start: 14px; }
    .home-quick-stats {
      padding: 8px 12px 10px; border: 1px solid var(--border); border-radius: 16px;
      background: var(--surface);
    }
    .home-quick-head {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
    }
    .home-quick-stats h2, .home-detail-stats h2, .home-study h2 { margin-block-end: 8px; }
    .home-quick-head h2 { margin-block-end: 2px; }
    .home-quick-ring {
      position: relative; inline-size: 72px; block-size: 44px; flex-shrink: 0;
      display: grid; place-items: center;
    }
    .home-quick-ring svg { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; }
    .home-quick-ring strong { font-size: 13px; font-weight: 700; color: var(--text); }
    .home-quick-stats dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
    .home-quick-stats dt { font-size: 11.5px; color: var(--text-2); }
    .home-quick-stats dd { margin: 0; font-size: 16px; font-weight: 700; }
    .home-notices { margin-block: 12px 20px; }
    .home-notice-trigger .eh-ann-banner-excerpt { display: none; }
    .home-detail-stats { margin: 20px 0; padding: 12px; border: 1px solid var(--border); box-shadow: none; }
    .home-detail-stats h2 { color: var(--text); }
    .stats-grid { grid-template-columns: 84px minmax(0, 1fr); gap: 10px 12px; }
    .accuracy { width: 84px; font-size: 10px; }
    .accuracy strong { font-size: 20px; }
    .week { height: 64px; gap: 4px; }
    .weekday { gap: 2px; font-size: 10px; }
    .trend h3, .mistakes h3 { margin-block-end: 5px; }
    .legend { margin-block: 6px 8px; }
    .home-study { display: grid; gap: 8px; }
    .home-study h2 { margin: 0; }
    .home-study .btn { min-block-size: 44px; }
    .home-study-modes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
    .home-study-modes .btn { padding-inline: 4px; font-size: 13px; }
  }
  :global(html[data-eink="on"]) .home-quick-stats { background: #fff; border-color: #000; }
  :global(html[data-eink="on"]) .stats-panel { border: 1px solid; box-shadow: none; }
  :global(html[data-eink="on"]) :is(.stack, .weekday i, .legend span::before) { border: 1px solid; }
  :global(html[data-eink="on"]) .accuracy circle:first-child { stroke: currentColor; stroke-width: 1; }
  @media (forced-colors: active) {
    .stats-panel, .stack, .weekday i { border: 1px solid; }
    .today i, .stack i:first-child { background: Highlight; }
    .accuracy circle { stroke: CanvasText; }
    .accuracy circle:first-child { stroke-width: 1; }
  }
</style>
