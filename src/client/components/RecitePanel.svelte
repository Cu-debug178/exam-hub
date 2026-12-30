<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import type { Question, RecitePosition } from '../../shared/types';
  import { correctOptionKeys } from '../../shared/judge';
  import { normalizeOptionKey } from '../../shared/option-mapping';
  import { QUESTION_TYPE_FULL_LABELS, QUESTION_TYPE_LABELS } from '../lib/banks';
  import { questionFilterType } from '../lib/question-types';
  import { buildRecallDeck, type KnowledgeSelfGrade } from '../lib/knowledge-cards';
  import { formatShortcutKey } from '../lib/shortcuts';
  import {
    quizStore, readReciteViewPreference, writeReciteViewPreference,
    RECITE_VIEW_CHANGE_EVENT, type ReciteView,
  } from '../stores/quiz.svelte';
  import { syncStore } from '../stores/sync.svelte';
  import AiMathText from './AiMathText.svelte';
  import AnswerBox from './AnswerBox.svelte';
  import RecallCard from './RecallCard.svelte';
  import StudyLabelButton from './StudyLabelButton.svelte';
  import ReciteIcon from './ReciteIcon.svelte';
  import QuestionStem from './QuestionStem.svelte';

  interface Props {
    adminBankId?: string;
    topbarHeight: number;
    aiActions: Snippet<[Question]>;
    onLabels: (qid: string) => void;
    onMistake: (qid: string) => void;
    onMastered: (qid: string) => void;
    onMarkShortcut: (action: 'toggleMistake' | 'toggleMastered', qid: string) => void;
    onGradeNotice: (outcome: { notifyAutoClearedMistake?: boolean }) => void;
    isOverlayOpen: () => boolean;
  }
  let { adminBankId = '', topbarHeight, aiActions, onLabels, onMistake, onMastered, onMarkShortcut, onGradeNotice, isOverlayOpen }: Props = $props();

  // 6 同时是两列和三列的完整行。向前补页时旧卡片不会左右换列。
  const PAGE_SIZE = 18;
  const narrow = typeof window !== 'undefined' ? window.matchMedia('(max-width: 699px)') : null;
  let compact = $state(narrow?.matches ?? false);
  let view = $state<ReciteView>(readReciteViewPreference());
  let toolbar = $state<HTMLElement>();
  let items = $state<HTMLElement>();
  let sentinel = $state<HTMLElement>();
  let start = $state(0);
  let limit = $state(6);
  let grades = $state<Record<string, KnowledgeSelfGrade>>({});
  let cardAllRevealed = $state(false);
  let cardFaceOverrides = $state<Record<string, boolean>>({});
  let allRevealed = $derived(view === 'knowledge' ? cardAllRevealed : quizStore.reciteAllRevealed);
  let savedOrder = $state.raw<string[]>([]);
  let summaryOpen = $state(false);
  let keys = $derived(syncStore.shortcuts);
  let questions = $derived(quizStore.currentSet);
  let qid = $derived(quizStore.currentQuestion?.id);
  let stacked = $derived(view === 'knowledge' && compact);

  // 定序只读取一次掌握情况。自评改变掌握状态后，桌面网格和手指下的卡都不应重新排序。
  let orderedDeck = $derived.by(() => {
    const list = questions;
    const order = savedOrder;
    return untrack(() => buildRecallDeck(list, (id) => syncStore.isMastered(quizStore.getOwnerBankId(id), id), order, quizStore.bank?.subjectId));
  });
  // 查看原题再返回时保留既有卡序。原版首次打开时不会触发知识点提炼。
  let deck = $derived(view === 'knowledge' ? orderedDeck : null);
  let index = $derived(deck?.indexById.get(qid ?? '') ?? quizStore.currentIndex);
  let currentGroup = $derived(deck?.cards[index]?.group);
  let counts = $derived.by(() => {
    let remember = 0, forgot = 0;
    for (const q of questions) {
      if (grades[q.id] === 'remember') remember++;
      if (grades[q.id] === 'forgot') forgot++;
    }
    return { remember, forgot };
  });
  let cards = $derived(stacked ? deck?.cards.slice(index, index + 1) : deck?.cards.slice(start, limit));
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  let navigation = 0;
  let locatedQid: string | undefined;
  let pendingAlignment = false;

  onMount(() => {
    const onResize = () => { compact = narrow?.matches ?? false; };
    const onPreference = (e: Event) => {
      const next = (e as CustomEvent<ReciteView>).detail;
      if (next === 'classic' || next === 'knowledge') view = next;
    };
    narrow?.addEventListener('change', onResize);
    window.addEventListener(RECITE_VIEW_CHANGE_EVENT, onPreference);
    return () => {
      narrow?.removeEventListener('change', onResize);
      window.removeEventListener(RECITE_VIEW_CHANGE_EVENT, onPreference);
      clearTimeout(scrollTimer);
      cancelAnimationFrame(frame);
      navigation++;
    };
  });

  function chooseView(next: ReciteView) {
    if (view === next) return;
    view = next;
    writeReciteViewPreference(next);
  }

  function activate(id: string) {
    const source = quizStore.currentSetIds.indexOf(id);
    if (source >= 0 && quizStore.goToIndex(source)) locatedQid = id;
  }

  // 原版允许任意纵向滚动。只在停手时同步锚点，避免每一帧都触发本地保存与云同步。
  function visibleItem(): HTMLElement | null {
    if (!items || !toolbar || stacked) return null;
    const line = toolbar.getBoundingClientRect().bottom + 20;
    const rows = items.children;
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].getBoundingClientRect().bottom <= line) lo = mid + 1;
      else hi = mid;
    }
    return rows.item(lo) as HTMLElement | null;
  }

  function syncManualScroll() {
    if (stacked || !toolbar || !items || summaryOpen || pendingAlignment || isOverlayOpen()) return;
    const active = items.querySelector<HTMLElement>('[aria-current="step"]');
    if (deck && active) {
      const bounds = active.getBoundingClientRect();
      if (bounds.top < window.innerHeight && bounds.bottom > toolbar.getBoundingClientRect().bottom + 20) return;
    }
    const id = visibleItem()?.dataset.qid;
    if (id && id !== qid) activate(id);
  }

  function onScroll() {
    if (stacked) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(syncManualScroll, 140);
  }

  export function visibleQuestionId() {
    return (!deck && !pendingAlignment && !isOverlayOpen() && visibleItem()?.dataset.qid) || qid || null;
  }

  // 题库顺序和知识点顺序可能完全不同。只在答题卡打开时为它提供当前排序。
  export function sheetCards() {
    return deck?.cards.map(({ question, sourceIndex }) => ({
      id: question.id, sourceIndex, grade: grades[question.id],
    }));
  }

  // 所有入口共用题目 ID。先扩展渲染窗口，再定位，快速连按时只有最后一个请求能滚动。
  async function align(id: string, force = false) {
    locatedQid = id;
    const seq = ++navigation;
    clearTimeout(scrollTimer);
    cancelAnimationFrame(frame);
    pendingAlignment = true;
    const followFocus = items?.contains(document.activeElement);
    // 搜索/恢复到第几百题时，首屏只挂载目标附近的几行。
    if (!stacked && (index < start - 1 || index > limit + PAGE_SIZE)) {
      start = Math.max(0, Math.floor(index / 6) * 6 - 6);
      limit = Math.min(questions.length, start + PAGE_SIZE);
    } else if (!stacked && index < start) {
      start = Math.max(0, start - PAGE_SIZE);
    } else if (!stacked && index >= limit) {
      limit = Math.min(questions.length, index + PAGE_SIZE);
    }
    await tick();
    if (seq !== navigation) return;
    pendingAlignment = false;
    if (qid !== id || !items || !toolbar) return;
    const target = items.children[stacked ? 0 : index - start];
    if (!target) return;
    // 键盘在卡面或操作区时，切题后 Enter 也必须作用于新题；工具栏的焦点原地保留。
    if (followFocus && !target.contains(document.activeElement) && !isOverlayOpen()) {
      target.querySelector<HTMLElement>('.recall-face[tabindex], .recall-flip, .q-actions .recite-icon')?.focus({ preventScroll: true });
    }
    const place = () => {
      if (!target.isConnected || !toolbar || navigation !== seq) return;
      const rect = target.getBoundingClientRect();
      const top = topbarHeight + toolbar.offsetHeight + (deck ? 16 : 0);
      if (stacked) {
        if (items && items.getBoundingClientRect().top < top - 2) window.scrollBy({ top: items.getBoundingClientRect().top - top, behavior: 'instant' });
      } else if (force || !deck || rect.top < top - 1 || rect.bottom > window.innerHeight - 12) {
        window.scrollBy({ top: rect.top - top, behavior: 'instant' });
      }
    };
    place();
    // content-visibility 解开远处题目的占位高度后，补偿一次实际排版的偏移。
    // 在补偿完成前，连按方向键必须以已选题为准，不能再按旧页面的位置倒推题号。
    if (!stacked && (force || !deck)) {
      pendingAlignment = true;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (seq !== navigation) return;
          place();
          pendingAlignment = false;
        });
      });
    }
  }

  function goTo(at: number, force = false) {
    if (at < 0 || at >= questions.length) return;
    summaryOpen = false;
    const source = deck?.cards[at]?.sourceIndex ?? at;
    if (quizStore.goToIndex(source)) void align(questions[source].id, force);
  }

  export function move(step: -1 | 1) {
    if (!stacked) syncManualScroll();
    goTo(index + step);
  }

  export function dragCard(dx: number) {
    const card = items?.firstElementChild;
    if (!stacked || !(card instanceof HTMLElement)) return;
    // 只拉动最上面的纸张，首尾加阻力。松手时原卡回弹或由下一张卡接替。
    const atEdge = dx > 0 ? index === 0 : index === questions.length - 1;
    const shift = (atEdge ? 14 : 78) * Math.tanh(dx / 104);
    card.style.transition = dx ? 'none' : '';
    card.style.transform = dx ? `translateX(${shift}px) rotate(${shift / 29}deg)` : '';
  }

  export function jumpTo(id: string) {
    activate(id);
    summaryOpen = false;
    void align(id, true);
  }

  export function capture(): RecitePosition {
    return {
      view, cardOrder: deck?.groups.map((group) => group.id) ?? [],
      expanded: currentGroup && summaryOpen ? { [currentGroup.id]: true } : {},
      grades: Object.fromEntries(questions.filter((q) => grades[q.id]).map((q) => [q.id, grades[q.id]])),
    };
  }

  export async function restore(position?: RecitePosition) {
    savedOrder = position?.cardOrder ?? [];
    grades = { ...position?.grades };
    if (position) chooseView(position.view);
    await tick();
    summaryOpen = Boolean(currentGroup && position?.expanded[currentGroup.id]);
    if (qid) void align(qid, true);
  }

  // 防重复自评只限本轮。切换视图保留记录，换题集时清除上一轮的评分和卡序。
  let setSignature = $derived(JSON.stringify(quizStore.currentSetIds));
  $effect(() => {
    void setSignature;
    grades = {};
    savedOrder = [];
    cardAllRevealed = false;
    cardFaceOverrides = {};
  });

  $effect(() => {
    const list = questions;
    const isStack = stacked;
    void view;
    untrack(() => {
      start = 0;
      limit = Math.min(6, list.length);
      summaryOpen = false;
      if (deck?.cards.length && !quizStore.reciteHasAnchor) quizStore.goToIndex(deck.cards[0].sourceIndex);
      if (qid) void align(qid, true);
    });
    if (isStack || list.length <= 6) return;
    const timer = setTimeout(() => { limit = Math.max(limit, Math.min(list.length, PAGE_SIZE)); }, 60);
    return () => clearTimeout(timer);
  });

  // 同一页接收另一设备的继续学习请求时，题集不变，只有当前题 ID 改变。
  $effect(() => {
    const id = qid;
    if (id && id !== locatedQid) untrack(() => jumpTo(id));
  });

  // 在列表中途切换解析或答案形式会同时改变上方所有题的高度。按题目重新定位，
  // 防止浏览器把旧答案内容当成滚动锚点，将当前题干藏进吸顶工具栏。
  $effect(() => {
    if (view !== 'classic') return;
    void syncStore.showAnalysis;
    void syncStore.showAiExplainButton;
    void syncStore.answerFormat;
    void syncStore.widgetsEnabled;
    untrack(() => { if (qid && !pendingAlignment) void align(qid, true); });
  });

  $effect(() => {
    if (!sentinel || stacked || limit >= questions.length || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: '500px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  });

  function loadMore() { limit = Math.min(questions.length, limit + PAGE_SIZE); }

  function cardRevealed(id: string) {
    return cardFaceOverrides[id] ?? cardAllRevealed;
  }

  function toggleAll() {
    summaryOpen = false;
    if (view === 'knowledge') {
      cardAllRevealed = !cardAllRevealed;
      cardFaceOverrides = {};
    } else quizStore.toggleReciteAllRevealed();
    if (qid) void align(qid);
  }

  function flip(id: string) {
    activate(id);
    if (view === 'knowledge') cardFaceOverrides[id] = !cardRevealed(id);
    else quizStore.toggleReciteAnswerVisible(id);
  }

  function grade(id: string, value: 'remember' | 'forgot', advance: boolean) {
    if (!deck) return;
    activate(id);
    // 同一轮重复点击不能刷连对。允许改判，阈值和错题更新统一由 store 处理。
    if (grades[id] !== value) {
      const result = quizStore.knowledgeSelfGrade([id], value);
      if (!result.ok) return;
      grades[id] = value;
      if (result.notifyAutoClearedMistake) onGradeNotice(result);
    }
    cardFaceOverrides[id] = true;
    if (advance && index + 1 < questions.length) goTo(index + 1);
  }

  function revisitForgotten() {
    if (!deck) return;
    for (let offset = 1; offset <= deck.cards.length; offset++) {
      const at = (index + offset) % deck.cards.length;
      if (grades[deck.cards[at].question.id] === 'forgot') { goTo(at, true); return; }
    }
  }

  export function handleShortcut(key: string): boolean {
    if (!qid) return false;
    if (key === keys.prev || key === keys.next) move(key === keys.prev ? -1 : 1);
    else if (key === keys.toggleAnswer) flip(visibleQuestionId() ?? qid);
    else if (deck && (key === keys.selfCorrect || key === keys.selfWrong)) {
      grade(qid, key === keys.selfCorrect ? 'remember' : 'forgot', true);
    } else if (!deck && key === keys.toggleMistake) onMarkShortcut('toggleMistake', visibleQuestionId() ?? qid);
    else if (!deck && key === keys.toggleMastered) onMarkShortcut('toggleMastered', visibleQuestionId() ?? qid);
    else return false;
    return true;
  }
</script>

<svelte:window onscroll={onScroll} />
<section class="recite-container" class:is-knowledge={view === 'knowledge'} aria-label="背题"
  style:--recite-top={topbarHeight + 'px'}>
  <div class="recite-toolbar" bind:this={toolbar}>
    <div class="recite-row">
      <div class="recite-view-switch" role="group" aria-label="背题方式">
        <button type="button" class:active={view === 'classic'} aria-pressed={view === 'classic'} onclick={() => chooseView('classic')}>原版</button>
        <button type="button" class:active={view === 'knowledge'} aria-pressed={view === 'knowledge'} onclick={() => chooseView('knowledge')}>知识卡</button>
      </div>
      {#if questions.length}
        <div class="recite-nav" role="group" aria-label="逐题浏览">
          <button type="button" class="recite-icon" aria-label="上一题" title={'上一题 (' + formatShortcutKey(keys.prev) + ')'}
            disabled={index === 0} onclick={() => move(-1)}><ReciteIcon name="prev" /></button>
          <span aria-live="polite" aria-atomic="true" class="recite-counter"><b>{index + 1}</b> / {questions.length}</span>
          <button type="button" class="recite-icon" aria-label="下一题" title={'下一题 (' + formatShortcutKey(keys.next) + ')'}
            disabled={index >= questions.length - 1} onclick={() => move(1)}><ReciteIcon name="next" /></button>
        </div>
        <button type="button" class="recite-icon recite-all" aria-pressed={allRevealed}
          aria-label={allRevealed ? '隐藏全部答案' : '显示全部答案'}
          title={allRevealed ? '隐藏全部答案' : '显示全部答案'}
          onclick={toggleAll}>
          <ReciteIcon name={allRevealed ? 'eye' : 'hidden'} size={21} />
        </button>
      {/if}
    </div>
    {#if deck && currentGroup}
      <div class="recite-group-row">
        <label class="recite-topic-picker">
          <span>{currentGroup.title}</span><ReciteIcon name="down" size={16} />
          <select aria-label="跳转知识点" value={currentGroup.id} onchange={(e) => {
            const group = deck?.groups.find((item) => item.id === e.currentTarget.value);
            if (group) jumpTo(group.questions[0].id);
          }}>
            {#each deck.groups as group (group.id)}
              <option value={group.id}>{group.title} · {group.questions.length}</option>
            {/each}
          </select>
        </label>
        {#if currentGroup.points.length || currentGroup.pitfalls.length}
          <button type="button" class="recite-icon recite-summary-toggle" aria-label="本组要点" title="本组要点" aria-expanded={summaryOpen}
            onclick={() => { summaryOpen = !summaryOpen; }}>
            <ReciteIcon name="book" size={18} />
          </button>
        {/if}
        <div class="recite-tally">
          <button type="button" class="recite-icon" title="回看没记住的题" disabled={!counts.forgot}
            aria-label={'回看没记住的题，共 ' + counts.forgot + ' 题'} onclick={revisitForgotten}>
            <ReciteIcon name="cross" size={16} />{counts.forgot}
          </button>
          <span title="本轮记住"><ReciteIcon name="check" size={17} /><span class="visually-hidden">本轮记住</span>{counts.remember}</span>
        </div>
      </div>
    {/if}
    {#if summaryOpen && currentGroup}
      <aside class="recite-summary" aria-label="本组要点">
        <ul>{#each currentGroup.points as point}<li>{point}</li>{/each}</ul>
        {#if currentGroup.pitfalls.length}
          <ul class="recite-pitfalls" aria-label="易错点">{#each currentGroup.pitfalls as pitfall}<li>{pitfall}</li>{/each}</ul>
        {/if}
      </aside>
    {/if}
  </div>

  {#if !stacked && start > 0}
    <div class="recite-load-more">
      <button type="button" class="recite-icon" aria-label="加载前面的题" title="加载前面的题" onclick={() => goTo(start - 1, true)}><ReciteIcon name="up" /></button>
    </div>
  {/if}
  {#if questions.length === 0}
    <div class="empty-state">
      <p class="empty-state-title">当前筛选下暂无题目</p>
      <button type="button" class="btn btn-primary" onclick={() => quizStore.resetFilter()}>重置筛选</button>
    </div>
  {:else if deck && cards}
    <div class="recall-deck" class:is-stacked={stacked} data-depth={Math.min(2, questions.length - index - 1)}>
      <div class="recall-grid" bind:this={items}>
        {#each cards as card, offset (card.question.id)}
          {@const id = card.question.id}
          <RecallCard {card} onLabels={() => { activate(id); onLabels(id); }} ordinal={(stacked ? index : start + offset) + 1} active={id === qid} grade={grades[id]} revealed={cardRevealed(id)}
            onActivate={() => activate(id)} onFlip={() => flip(id)}
            onOpen={() => { activate(id); chooseView('classic'); }}
            onGrade={(value) => grade(id, value, stacked)} />
        {/each}
      </div>
    </div>
  {:else}
    <div class="recite-list" bind:this={items}>
      {#each questions.slice(start, limit) as q, idx (q.id)}
        {@const visible = quizStore.isReciteAnswerVisible(q.id)}
        {@const owner = quizStore.getOwnerBankId(q.id) || adminBankId}
        {@const mistake = syncStore.isMistake(owner, q.id)}
        {@const mastered = syncStore.isMastered(owner, q.id)}
        {@const topic = q.topic?.trim() || q.examTag?.trim()}
        {@const type = questionFilterType(q, quizStore.bank?.subjectId)}
        {@const widgets = quizStore.getWidgetsForQuestion(q.id)}
        {@const correct = visible ? correctOptionKeys(q) : []}
        <article id={'q-' + q.id} class="q-item" data-qid={q.id} aria-current={qid === q.id ? 'step' : undefined}>
          <div class="q-head">
            <div
              class="q-meta"
              data-admin-edit="question"
              data-admin-bank={owner}
              data-admin-qid={q.id}
              data-admin-field="meta"
            >
              <span class="q-num">{start + idx + 1}.</span>
              <span class="q-type-pill">{QUESTION_TYPE_FULL_LABELS[type]}</span>
              {#if topic && topic !== QUESTION_TYPE_LABELS[type] && topic !== QUESTION_TYPE_FULL_LABELS[type]}
                <span class="q-topic-tag">{topic}</span>
              {/if}
            </div>
            <div class="q-actions">
              <StudyLabelButton bankId={owner} qid={q.id} onclick={() => { activate(q.id); onLabels(q.id); }} />
              {@render aiActions(q)}
              <button type="button" class="recite-icon" aria-pressed={visible}
                aria-label={visible ? '隐藏本题答案' : '显示本题答案'} title={visible ? '隐藏本题答案' : '显示本题答案'}
                onclick={() => flip(q.id)}>
                <ReciteIcon name={visible ? 'eye' : 'hidden'} />
              </button>
              <button type="button" class="recite-icon is-forgot" aria-pressed={mistake}
                aria-label={mistake ? '移出错题' : '加入错题'} title={mistake ? '移出错题' : '加入错题'}
                onclick={() => onMistake(q.id)}><ReciteIcon name="cross" /></button>
              <button type="button" class="recite-icon is-remember" aria-pressed={mastered}
                aria-label={mastered ? '取消掌握' : '标为掌握'} title={mastered ? '取消掌握' : '标为掌握'}
                onclick={() => onMastered(q.id)}><ReciteIcon name="check" /></button>
            </div>
          </div>
          <div class="quiz-question-content" data-ai-qid={q.id}>
            <div
              data-admin-edit="question"
              data-admin-bank={owner}
              data-admin-qid={q.id}
              data-admin-field="stem"
            >
              <QuestionStem question={q} view="recite" reveal={visible} />
            </div>
            {#if q.options?.length}
              <div class="opt-list" class:is-multi={q.type === 'multi'} class:tf-grid={q.type === 'judge'}>
                {#each q.options as opt (opt.key)}
                  {@const hit = correct.includes(normalizeOptionKey(opt.key))}
                  <div
                    class="opt-item is-readonly"
                    class:opt-correct={visible && hit}
                    class:opt-dim={visible && !hit}
                    data-admin-edit="question"
                    data-admin-bank={owner}
                    data-admin-qid={q.id}
                    data-admin-field="option"
                    data-admin-opt-key={opt.key}
                  >
                    <span class="opt-key">{opt.key}</span>
                    <span class="opt-text"><AiMathText text={opt.text} /></span>
                  </div>
                {/each}
              </div>
            {/if}
            <AnswerBox question={q} mode="recite" {visible} showPeekToggle={false} {widgets} adminBankId={owner} />
          </div>
        </article>
      {/each}
    </div>
  {/if}
  {#if !stacked && limit < questions.length}
    <div class="recite-load-more" bind:this={sentinel}>
      <button type="button" class="recite-icon" aria-label="继续加载" title="继续加载" onclick={loadMore}><ReciteIcon name="down" /></button>
    </div>
  {/if}
</section>
