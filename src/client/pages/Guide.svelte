<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { AnnouncementRecord } from '../../shared/types';
  import RichText from '../components/RichText.svelte';
  import type { SettingsSection } from '../components/SettingsModal.svelte';
  import { isAnnouncementSeen, type SeenAnnouncementMap } from '../lib/announcements';
  import { formatOptionShortcutRange, formatShortcutKey } from '../lib/shortcuts';
  import { syncStore } from '../stores/sync.svelte';

  interface Props {
    topbarHeight: number;
    announcements: AnnouncementRecord[];
    seenMap: SeenAnnouncementMap;
    onOpenPk?: () => void;
    onOpenFeedback?: () => void;
    onOpenSettings: (section: SettingsSection) => void;
  }

  let { topbarHeight, announcements, seenMap, onOpenPk, onOpenFeedback, onOpenSettings }: Props = $props();

  const sections = [
    {
      id: 'intro', title: '开始使用',
      intro: '个人学习图书馆把各科题库、错题本和模拟卷放在一起，方便你按科目复习。',
      points: [
        '在首页选一门科目，进入这门课的「题库书架」。',
        '想混合练习就选「全量题库」。想专攻一种题型，就翻开单选、填空等对应的书。',
        '书架下方是「期末模拟卷」。有预设卷时可以直接做，支持组卷的科目还可以生成新卷。',
      ],
      video: 'guide-intro', parts: 37, poster: '/videos/guide-intro.jpg',
    },
    {
      id: 'practice', title: '刷题',
      intro: '单选和判断选完就能看结果。多选题点「提交多选」，填空题点「核对填空」。',
      points: [
        '打开「筛选」，按题型、考点和每组题量安排练习。',
        '手机上左滑到下一题，右滑回上一题。打开「答题卡」，点题号就能跳题。',
        '熟悉的题可以标记为「掌握」，下次练习时可在筛选里跳过已掌握的题。',
        '回到科目页点「继续上次」。同一浏览器保留了上次记录时，会恢复整组题序、答题位置和已答记录。',
      ],
    },
    {
      id: 'recite', title: '背题',
      intro: '切到「背题」后，无需输入答案，直接对照题目、答案和解析复习。',
      points: [
        '想先默背，点「隐藏全部」收起答案，再点每道题旁的眼睛图标逐题核对。',
        '想快速通读，点「显示全部」一次展开整组答案。',
        '背题页顶部可切到「知识点」：题目按知识点归成卡片，先在心里回忆要点，再点「展开要点」核对关联题与答案，未掌握的知识点排在前面。',
        '展开后按「记得 / 模糊 / 忘了」自评：「记得」计入掌握进度，「忘了」记为错题，「模糊」不改变状态。',
        '不习惯新版时，可在设置里切回「原版」，也能用背题页顶部的「原版 / 知识点」随时切换；选择只记在本机。',
      ],
    },
    {
      id: 'wrong', title: '错题',
      intro: '刷题时答错的题会自动进错题本。还没作答就点「看答案」，也会记为错题。',
      points: [
        '在科目页打开「错题本」，或在做题页切到「错题」模式，集中重练。',
        '在「刷题与掌握」里设置连对次数。达到次数后，系统会自动标记掌握并移出错题本。',
      ],
    },
    {
      id: 'ai', title: 'AI 辅导',
      intro: '登录后，在做题页打开「AI 辅导」抽屉，可以围绕当前题目连续追问。',
      points: [
        '点题目旁的「AI讲解」，查看这道题的解题思路。',
        '只对某句话有疑问时，选中那段文字，点「问 AI」就能引用原文提问。',
        '提问和讲解各有每日额度，剩余次数见抽屉顶部的「今日余量」。',
      ],
    },
    {
      id: 'pk', title: 'PK 对战',
      intro: 'PK 是做题娱乐模块。约上同学玩一局「多人竞速」，大家各自作答同一组题。',
      points: [
        '在 PK 大厅选好科目、题型和题量，点「开房间等人」创建房间。',
        '把 6 位房间码发给同学，对方在「房间码加入」里输入即可。也可以在看台等人申请加入。',
        '人到齐后，由房主开始对战。服务器统一判分，同分时再比较答对的题数和用时。',
        '2 人同步决斗里，双方的像素小人会随答题出招：答对攻击并扣对方血条，连对触发连击特效，血条打空即 K.O.。特效只是表现层，不影响服务器判分；墨水屏或开启「减少动态效果」时会自动定格。',
      ],
      video: 'guide-pk', parts: 24, poster: '/videos/guide-pk.jpg',
    },
    {
      id: 'friends', title: '好友与看台',
      intro: '想找同学一起练习，可以去 PK 大厅的「看台」看看谁在线、哪些房间还在等人。',
      points: [
        '看台不公开房间码。点「申请加入」后，房主同意了你才能拿到房间码并进房。',
        '加锁科目的房间不会出现在看台上，只有已激活该科目的同学才能凭房间码加入。',
      ],
    },
    {
      id: 'feedback', title: '反馈共创',
      intro: '在更新共创环节，你可以提交题目纠错、报告功能异常，也可以提出新功能建议。',
      points: [
        '登录后在「反馈问题」里选类型、写标题和内容。报错时写清操作步骤、实际结果和预期结果。',
        '信息不足时，AI 会追问细节。你可以补充或跳过，系统会自动分类。',
        '打开反馈区后切到「我的反馈」，查看处理进度和回复。站长核实问题后安排修复，采纳的建议也会进入后续更新。',
      ],
      video: 'guide-feedback', parts: 24, poster: '/videos/guide-feedback.jpg',
    },
    { id: 'announcements', title: '公告' },
    { id: 'changelog', title: '功能更新' },
    {
      id: 'rename', title: '修改名字',
      intro: '登录后，打开「设置」→「账号与同步」，在「修改名字」里输入新昵称并保存。',
      points: [
        '每个账号每天可改名 1 次，北京时间零点重置。保存成功才扣次数。',
        '昵称最多 24 个字符，不能含屏蔽词或冒充站长。改名后登录用户名不变，本机 PK 昵称同步更新。',
      ],
    },
    { id: 'settings', title: '设置', intro: '从右上角的「设置」或账号名进入，也可以在这里直接打开对应设置。' },
  ];

  const changes = [
    ['2026-12-26', '继续上次', '在原浏览器继续练习时，可以恢复整组题序和已答记录。'],
    ['2026-12-26', '新反馈即时通知', '提交反馈后，系统会立即通知站长跟进处理。'],
    ['2026-12-25', '云计算技术题库', '新增 206 道云计算技术练习题。'],
    ['2026-12-25', 'PK 大厅与多人竞速', '可以在看台找房间，和同学一起挑战同一组题。'],
    ['2026-12-24', '中国近现代史时间长卷', '从毛概的「复习资料」入口可以按时间顺序回顾历史事件。'],
    ['2026-12-23', '反馈系统上线', '支持 AI 追问、自动分类和处理进度查询。'],
    ['2026-12-23', 'JavaEE 题库扩充', 'JavaEE 题库已扩至 683 题。'],
    ['更早', '滑动切题', '在手机上左右滑动就能切换题目。'],
    ['更早', 'AI 辅导抽屉', '练习时可以逐题查看 AI 讲解，对不理解的地方继续追问。'],
  ];

  const settings: { id: SettingsSection; label: string; detail: string }[] = [
    { id: 'account', label: '账号与同步', detail: '登录后同步错题、掌握状态和学习进度，管理跨端进度提醒。' },
    { id: 'practice', label: '刷题与掌握', detail: '调整每组题量、刷题顺序、自动切题和自动掌握条件。' },
    { id: 'shortcuts', label: '快捷键', detail: '自定义选项、切题和标记按键，也可以恢复默认。' },
    { id: 'appearance', label: '外观与阅读', detail: '切换浅色、深色主题，或为墨水屏选择「水墨屏」。' },
    { id: 'data', label: '数据与帮助', detail: '清空本组临时草稿，或重新查看首次使用引导。' },
  ];

  let current = $state(0);
  let toc: HTMLElement;
  const blocks: HTMLElement[] = [];
  let failedVideos = $state<Record<string, boolean>>({});
  let videoUrls = $state<Record<string, string>>({});
  let loadingVideos = $state<Record<string, boolean>>({});

  function releaseVideoUrl(id: string) {
    const url = videoUrls[id];
    if (!url) return;
    URL.revokeObjectURL(url);
    delete videoUrls[id];
  }

  // 每条视频只自动播放尝试一次：canplay 在缓冲/拖动后也会触发，不能把用户暂停的视频又播起来。
  const autoplayAttempted = new Set<string>();

  function handleVideoError(id: string) {
    // 解码失败回到封面重试，而不是把整个视频区藏掉。
    autoplayAttempted.delete(id);
    releaseVideoUrl(id);
    failedVideos[id] = true;
  }

  function attemptVideoAutoplay(id: string, event: Event) {
    if (autoplayAttempted.has(id)) return;
    autoplayAttempted.add(id);
    const video = event.currentTarget as HTMLVideoElement;
    // 分片拼装是异步的，点击的用户激活可能已过期；显式试播，被策略拒绝时还有原生控件。
    void video.play().catch(() => undefined);
  }

  onDestroy(() => {
    for (const url of Object.values(videoUrls)) URL.revokeObjectURL(url);
  });

  // 视频以 base64 分片文本随仓库部署（连接器无法推送二进制），点击时拼装成 Blob 播放，
  // 这样 Cloudflare 按 main 部署不会丢视频，也不用外部托管。
  async function loadVideo(section: { id: string; video?: string; parts?: number }) {
    if (!section.video || !section.parts || loadingVideos[section.id] || videoUrls[section.id]) return;
    loadingVideos[section.id] = true;
    failedVideos[section.id] = false;
    try {
      const chunks = await Promise.all(
        Array.from({ length: section.parts }, (_, i) =>
          fetch(`/videos/parts/${section.video}.${String(i).padStart(2, '0')}.txt`).then((r) => {
            if (!r.ok) throw new Error(String(r.status));
            return r.text();
          })
        )
      );
      const bin = atob(chunks.join('').replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      videoUrls[section.id] = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
    } catch {
      failedVideos[section.id] = true;
    } finally {
      loadingVideos[section.id] = false;
    }
  }
  let shortcuts = $derived(syncStore.shortcuts);

  function jumpToSection(index: number) {
    // 大屏上最后几节可能共用同一个滚动终点，点击时未必会触发 scroll。
    current = index;
    blocks[index].scrollIntoView({ block: 'start' });
  }

  function trackSection() {
    const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
    let index = sections.length - 1;
    if (atEnd) {
      if (blocks[current].getBoundingClientRect().top >= topbarHeight) return;
    } else {
      // 手机顶部有 56px 目录，标题进入其下方一行内时切换高亮。
      const line = topbarHeight + 88;
      while (index > 0 && blocks[index].getBoundingClientRect().top > line) index--;
    }
    current = index;
  }

  $effect(() => {
    // 只滚目录自身，避免对当前按钮调用 scrollIntoView 时把正文也拉回去。
    const button = toc.querySelectorAll('button')[current];
    toc.scrollLeft = button.offsetLeft - (toc.clientWidth - button.offsetWidth) / 2;
    toc.scrollTop = button.offsetTop - (toc.clientHeight - button.offsetHeight) / 2;
  });
</script>

<svelte:window onscroll={trackSection} onresize={trackSection} />

<main class="page-container guide" id="main-content" style:--guide-header="{topbarHeight}px">
  <nav class="guide-toc" aria-label="使用指南目录" bind:this={toc}>
    <h2>目录</h2>
    {#each sections as section, i (section.id)}
      <button
        type="button"
        class="btn btn-ghost"
        aria-controls={section.id}
        aria-current={current === i ? 'location' : undefined}
        onclick={() => jumpToSection(i)}
      >
        <span aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
        {section.title}
      </button>
    {/each}
  </nav>

  <div class="guide-content">
    {#each sections as section, i (section.id)}
      {@const showVideo = Boolean(section.video)}
      <section id={section.id} bind:this={blocks[i]} class:with-video={showVideo}>
        <div class="guide-text">
          <h2><span aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>{section.title}</h2>
          {#if section.intro}<p>{section.intro}</p>{/if}
          {#if section.points}
            <ul class="guide-points">
              {#each section.points as point (point)}
                <li>{point}</li>
              {/each}
              {#if section.id === 'practice'}
                <li>
                  用键盘时，按 <kbd>{formatOptionShortcutRange(shortcuts)}</kbd> 选前四项，
                  按 <kbd>{formatShortcutKey(shortcuts.submitOrNext)}</kbd> 提交或进入下一题。
                </li>
              {/if}
            </ul>
          {/if}

          {#if section.id === 'pk' && onOpenPk}
            <div class="guide-actions">
              <button type="button" class="btn btn-primary" onclick={onOpenPk}>去 PK 大厅</button>
            </div>
          {:else if section.id === 'feedback' && onOpenFeedback}
            <div class="guide-actions">
              <button type="button" class="btn btn-primary" onclick={onOpenFeedback}>提交反馈</button>
              <button type="button" class="btn" onclick={onOpenFeedback}>查看我的反馈进度</button>
            </div>
          {:else if section.id === 'announcements'}
            {#each announcements as item (item.id)}
              {@const date = new Date(item.updatedAt)}
              <article>
                <div class="notice-meta">
                  <time datetime={date.toISOString()}>{date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}</time>
                  {#if !isAnnouncementSeen(item, seenMap)}<strong>未读</strong>{/if}
                </div>
                <h3>{item.title}</h3>
                <RichText text={item.content} />
              </article>
            {:else}
              <p>当前暂无公告。</p>
            {/each}
          {:else if section.id === 'changelog'}
            <ul class="guide-rows">
              {#each changes as [date, title, detail] (title)}
                <li>
                  <span class="change-date">{date}</span>
                  <div><h3>{title}</h3><p>{detail}</p></div>
                </li>
              {/each}
            </ul>
          {:else if section.id === 'settings'}
            <ul class="guide-rows guide-settings">
              {#each settings as item (item.id)}
                <li>
                  <button type="button" class="btn" onclick={() => onOpenSettings(item.id)}>{item.label}</button>
                  <p>{item.detail}</p>
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        {#if showVideo}
          {#if videoUrls[section.id]}
            <!-- svelte-ignore a11y_media_has_caption (视频已内嵌中文字幕，正文也列出操作步骤。) -->
            <video
              controls playsinline autoplay preload="metadata"
              src={videoUrls[section.id]} poster={section.poster}
              aria-label={section.title + '视频'}
              oncanplay={(event) => attemptVideoAutoplay(section.id, event)}
              onerror={() => handleVideoError(section.id)}
            ></video>
          {:else}
            {@const isLoading = Boolean(loadingVideos[section.id])}
            {@const hasFailed = Boolean(failedVideos[section.id])}
            <button
              type="button"
              class="guide-video-cover"
              onclick={() => void loadVideo(section)}
              aria-disabled={isLoading}
              aria-busy={isLoading}
              aria-label={isLoading ? '正在加载' + section.title + '视频' : hasFailed ? '重新加载' + section.title + '视频' : '播放' + section.title + '视频'}
            >
              <img src={section.poster} alt="" width="1920" height="1080" />
              <span role="status" aria-live="polite" aria-atomic="true">{isLoading ? '加载中…' : hasFailed ? '加载失败，点击重试' : '▶ 播放视频'}</span>
            </button>
          {/if}
        {/if}
      </section>
    {/each}
  </div>
</main>

<style>
  @layer pages {
    .guide {
      --chips-height: 0px;
      display: grid;
      grid-template-columns: 180px minmax(0, 1fr);
      gap: clamp(20px, 3vw, 40px);
      align-items: start;
    }

    .guide-toc {
      position: sticky;
      top: calc(var(--guide-header) + 18px);
      max-height: calc(100dvh - var(--guide-header) - 36px);
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 6px;
      overflow: auto;
      overscroll-behavior: contain;
    }

    .guide-toc h2 {
      padding: 6px 12px 10px;
      font-size: 0.8125rem;
      color: var(--text-3);
      font-weight: 600;
    }

    .guide-toc button {
      flex: none;
      justify-content: start;
      gap: 12px;
      padding-block: 9px;
      border-radius: var(--radius-sm);
      font-size: 0.875rem;
      font-weight: 500;
    }

    .guide-toc span, .guide-text h2 span, .notice-meta, .change-date {
      font-variant-numeric: tabular-nums;
      font-size: 0.8125rem;
      color: var(--text-3);
    }

    .guide-toc [aria-current] {
      color: var(--primary-hover);
      background: var(--primary-surface);
      font-weight: 700;
    }

    .guide-toc [aria-current] span, .guide-text h2 span, .notice-meta strong {
      color: var(--primary-hover);
    }

    .guide-content {
      --inset: clamp(24px, 3.5vw, 44px);
      padding: var(--inset);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }

    section {
      /* 根节点已预留默认顶栏高度和 18px 间距，只补足换行、墨水屏和手机目录带来的高度差。 */
      scroll-margin-top: calc(var(--guide-header) + var(--chips-height) - var(--header-height) - env(safe-area-inset-top, 0px));
    }

    section:not(:last-child) {
      padding-bottom: var(--inset);
      border-bottom: 1px solid var(--border);
      margin-bottom: var(--inset);
    }

    .guide-text {
      min-width: 0;
      overflow-wrap: anywhere;
      color: var(--text-2);
      line-height: 1.8;
    }

    .guide-text h2 {
      display: flex;
      align-items: baseline;
      gap: 12px;
      margin-bottom: 14px;
      font-size: clamp(1.25rem, 2.2vw, 1.625rem);
      font-weight: 700;
      line-height: 1.35;
      color: var(--text);
    }

    .guide-text h3 {
      color: var(--text);
      font-weight: 650;
    }

    .guide-points {
      list-style: disc;
      padding-inline-start: 1.2em;
      margin-top: 14px;
    }

    .guide-points li + li { margin-top: 8px; }
    .guide-points li::marker { color: var(--primary); }
    kbd { color: var(--text); font-weight: 600; }

    .guide-actions, .notice-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }

    .guide-actions { margin-top: 22px; }

    .guide-video-cover {
      position: relative; display: block; width: 100%; max-width: 100%; min-width: 0;
      margin: 22px auto 0; padding: 0;
      border: 1px solid var(--border); border-radius: 17px; overflow: hidden;
      background: var(--surface); cursor: pointer;
    }
    .guide-video-cover img { display: block; width: 100%; height: auto; aspect-ratio: 16 / 9; object-fit: cover; }
    .guide-video-cover span {
      position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
      padding: 10px 22px; border-radius: 999px; background: var(--primary);
      color: #fff; font-weight: 600;
    }
    .guide-video-cover[aria-disabled="true"] { cursor: wait; }
    .guide-video-cover:not([aria-disabled="true"]):active { transform: scale(0.985); }
    @media (hover: hover) and (pointer: fine) {
      .guide-video-cover:hover span { filter: brightness(1.08); }
    }
    video {
      display: block;
      width: 100%; max-width: 100%; min-width: 0;
      margin: 22px auto 0;
      aspect-ratio: 16 / 9;
      object-fit: cover;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg);
    }

    @media (min-width: 960px) {
      .guide-video-cover, video { max-width: 880px; }
    }

    article + article {
      border-top: 1px solid var(--border);
      margin-top: 20px;
      padding-top: 20px;
    }

    article h3 { margin: 4px 0 8px; }

    .guide-rows {
      display: grid;
      gap: 18px;
      margin-top: 20px;
    }

    .guide-rows li {
      display: grid;
      grid-template-columns: 7rem minmax(0, 1fr);
      gap: 16px;
    }

    .change-date { padding-top: 2px; }
    .guide-settings li { align-items: center; }

    @media (max-width: 760px) {
      .guide {
        --chips-height: 56px;
        grid-template-columns: minmax(0, 1fr);
        padding-top: 0;
        gap: 8px;
      }

      .guide-toc {
        top: var(--guide-header);
        z-index: 2;
        height: var(--chips-height);
        max-height: none;
        margin-inline: calc(-1 * var(--gutter-inline));
        padding-inline: var(--gutter-inline);
        flex-direction: row;
        align-items: center;
        background: var(--bg);
        scrollbar-width: none;
      }

      .guide-toc h2, .guide-toc span { display: none; }
      .guide-toc button { border-radius: var(--radius-pill); }
      .guide-content { --inset: clamp(16px, 5vw, 28px); }
    }

    @media (max-width: 520px) {
      .guide-rows li { grid-template-columns: 1fr; gap: 4px; }
      .guide-settings button { justify-self: start; }
      .guide-video-cover, video { max-width: 100%; }
    }
  }

  @layer overrides {
    :global(html[data-eink="on"]) .guide { --text-3: #000; }
    :global(html[data-eink="on"]) .guide-video-cover:active { transform: none; }
    :global(html[data-eink="on"]) .guide-video-cover:hover span { filter: none; }
    :global(html[data-eink="on"]) .guide-video-cover span { background: #000; color: #fff; }
    :global(html[data-eink="on"]) .guide-toc [aria-current] { border-color: currentColor; }

    @media (forced-colors: active) {
      .guide-content, .guide-toc button, .guide-video-cover, video { border: 1px solid CanvasText; }
      .guide-video-cover span {
        forced-color-adjust: none;
        background: Highlight;
        color: HighlightText;
        border: 1px solid CanvasText;
      }
      .guide-toc [aria-current] { text-decoration: underline; }
    }
  }
</style>
