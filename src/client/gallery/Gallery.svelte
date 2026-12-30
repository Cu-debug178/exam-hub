<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { applyThemeToDom, isMotionSuppressed, type AppTheme } from '../lib/eink';
  import { attachCursorGlow } from '../lib/modern-ui';
  import { volumes, folio, type Volume } from './collection';
  import Cover from './Cover.svelte';
  import Reader from './Reader.svelte';
  import LaunchArt from './LaunchArt.svelte';
  import './gallery.css';
  import './launch.css';

  let { initialTheme }: { initialTheme: AppTheme } = $props();
  let dark = $state(false);
  let intro = $state(true);
  let reading = $state(false);
  let cursor = $state(0);
  let drag = $state(0);
  let pointer: { id: number; x: number; y: number } | null = null;
  let suppressClick = false;
  let openButton = $state<HTMLButtonElement>();
  let desktop = $state(false);
  let opening = $state(false);
  let wheelTravel = 0;
  let wheelTime = -Infinity;
  let wheelStep = -Infinity;
  const wrap = (n: number) => ((n % volumes.length) + volumes.length) % volumes.length;
  const index = $derived(wrap(cursor));
  const volume = $derived(volumes[index]);
  // 用连续序号做 key，首尾循环时只替换远端一本，避免整排书横穿视口。
  const shelf = $derived([-2, -1, 0, 1, 2].map(offset => ({
    key: cursor + offset, offset, index: wrap(cursor + offset),
  })));
  const colors = (v: Volume) =>
    '--cloth:' + v.cloth + ';--ink:' + v.ink + ';--foil:' + v.foil + ';--spot:' + v.spot;

  onMount(() => {
    dark = initialTheme === 'dark';
    const glow = attachCursorGlow();
    const widescreen = matchMedia('(min-width: 1000px) and (min-height: 620px) and (hover: hover) and (pointer: fine)');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    function syncOpeningSupport() {
      desktop = widescreen.matches && !isMotionSuppressed();
      if (!desktop) opening = false;
    }
    syncOpeningSupport();
    opening = desktop;
    widescreen.addEventListener('change', syncOpeningSupport);
    reduce.addEventListener('change', syncOpeningSupport);
    return () => {
      glow();
      widescreen.removeEventListener('change', syncOpeningSupport);
      reduce.removeEventListener('change', syncOpeningSupport);
    };
  });

  function step(n: number) {
    opening = false;
    intro = false;
    cursor += n;
  }

  async function read(open: boolean) {
    opening = false;
    intro = false;
    reading = open;
    await tick();
    if (!open) openButton?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  function keys(e: KeyboardEvent) {
    if (e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
    if (opening && e.key === 'Escape') finishOpening();
    if (reading) {
      if (e.key === 'Escape') void read(false);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      step(e.key === 'ArrowRight' ? 1 : -1);
    } else if (e.key === 'Enter' && e.target === document.body) {
      void read(true);
    }
  }

  function finishOpening() {
    opening = false;
    intro = false;
  }

  function onShelfWheel(e: WheelEvent) {
    if (!e.cancelable || e.ctrlKey || e.metaKey || e.altKey || pointer !== null) return;
    // 滚轮和触控板都支持；保留缩放手势，并压住触控板的惯性尾段。
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 64 : 1;
    const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
    if (!delta) return;
    e.preventDefault();
    const now = performance.now();
    if (now - wheelTime > 200 || Math.sign(wheelTravel) !== Math.sign(delta)) wheelTravel = 0;
    wheelTime = now;
    if (now - wheelStep < 260) return;
    wheelTravel += delta;
    if (Math.abs(wheelTravel) < 28) return;
    step(Math.sign(wheelTravel));
    wheelStep = now;
    wheelTravel = 0;
  }

  function begin(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0) return;
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (pointer?.id !== e.pointerId) return;
    const distance = e.clientX - pointer.x;
    if (Math.abs(distance) > 9) suppressClick = true;
    if (suppressClick && !isMotionSuppressed()) drag = Math.max(-125, Math.min(125, distance * 0.65));
  }
  function select(offset: number) {
    if (offset === 0) void read(true);
    else step(offset);
  }
  function end(e: PointerEvent, offset: number) {
    if (pointer?.id !== e.pointerId) return;
    const distance = e.clientX - pointer.x;
    const vertical = Math.abs(e.clientY - pointer.y);
    drag = 0;
    pointer = null;
    if (e.type !== 'pointerup') return;
    if (Math.abs(distance) > Math.max(34, vertical)) {
      suppressClick = true;
      step(distance < 0 ? 1 : -1);
    } else if (e.pointerType === 'touch' && !suppressClick && Math.abs(distance) <= 9 && vertical <= 9) {
      // 快速滑动后的第一次轻触可能只有 pointerup。合成的 click 可能落在新打开的题目上。
      suppressClick = true;
      select(offset);
    }
  }

  function guardClick(e: MouseEvent) {
    // 只拦截这次手势的合成点击，下一次按下即解除，保留键盘和辅助技术的激活事件。
    if (suppressClick && e.detail > 0) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
</script>

<svelte:window onkeydown={keys} onpointerdowncapture={() => suppressClick = false} onclickcapture={guardClick} />

{#snippet arrow(reverse = false)}
  <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={reverse ? 'M20 12H4m7-7-7 7 7 7' : 'M4 12h16m-7-7 7 7-7 7'} />
  </svg>
{/snippet}

<div class="exhibition" class:opening>
  <header>
    <h1>
      <svg width="34" height="34" viewBox="0 0 34 34" fill="currentColor" aria-hidden="true">
        <path d="M2 7Q10 7 16 13V30Q10 24 2 24ZM32 7Q24 7 18 13V30Q24 24 32 24Z" />
        <path fill="var(--rust)" d="M17 0q0 6-6 6 6 0 6 6 0-6 6-6-6 0-6-6Z" />
      </svg>
      Exam Hub <span>互动展厅</span>
    </h1>
    <nav aria-label="展厅导航">
      {#if initialTheme !== 'eink'}
        <button class="lamp" type="button" aria-label={dark ? '切换至浅色' : '切换至深色'} onclick={() => {
          dark = !dark;
          applyThemeToDom(dark ? 'dark' : 'light');
        }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            {#if dark}
              <circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
            {:else}
              <path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z" />
            {/if}
          </svg>
        </button>
      {/if}
      <a class="return" href="/">{@render arrow(true)} 返回书架</a>
    </nav>
  </header>
  {#if reading}
    <main class="desk" style={colors(volume)}>
      <Reader {volume} {index} close={() => read(false)} />
    </main>
  {:else}
    <main class="collection" aria-label="科目典藏">
      <div class="masthead">
        <h2>纸上万象</h2>
        <p>THE COLLECTION</p>
      </div>
      <div class="display" class:intro onwheel={onShelfWheel}>
        {#if opening}<LaunchArt done={finishOpening} />{/if}
        <div class="rail" class:dragging={drag !== 0} style:--drag={drag + 'px'}>
          {#each shelf as item (item.key)}
            {@const book = volumes[item.index]}
            <button type="button" class="volume" data-slot={item.offset}
              style={colors(book)}
              aria-label={item.offset === 0 ? '试读' + book.title : '选择' + book.title}
              aria-current={item.offset === 0 ? 'true' : undefined}
              onpointerdown={begin} onpointermove={move}
              onpointerup={(e) => end(e, item.offset)} onpointercancel={(e) => end(e, item.offset)}
              onclick={() => select(item.offset)}>
              <span class="hardback">
                <span class="pages"></span>
                <span class="spine"></span>
                <Cover volume={book} index={item.index} />
              </span>
            </button>
          {/each}
        </div>
      </div>
      <div class="controls">
        <button type="button" class="turn" aria-label="上一本" onclick={() => step(-1)}>{@render arrow(true)}</button>
        <button type="button" class="sample" bind:this={openButton} onclick={() => read(true)}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
            <path d="M2 5q5-2 10 2 5-4 10-2v14q-5-2-10 2-5-4-10-2zM12 7v14" />
          </svg>
          试读一题
        </button>
        <button type="button" class="turn" aria-label="下一本" onclick={() => step(1)}>{@render arrow()}</button>
      </div>
    </main>
    <footer>
      <div class="position" aria-live="polite" aria-atomic="true">
        <strong>{folio(index)}</strong><span>/</span>{folio(volumes.length - 1)}
        <span class="visually-hidden">{volume.title}</span>
      </div>
      <nav aria-label="科目索引">
        {#each volumes as book, i}
          <button type="button" aria-label={book.title} aria-current={index === i ? 'true' : undefined}
            onclick={() => step(wrap(i - index + 2) - 2)}><span>{book.title}</span></button>
        {/each}
      </nav>
      <div class="gallery-tools">
        <span class="gesture"><span class="mouse">滚轮 / ← → </span><span class="touch">左右滑动</span>切换</span>
        {#if desktop}<button type="button" aria-label="重播开场" title="重播开场" onclick={() => { if (!opening) opening = true; }}>↻</button>{/if}
      </div>
    </footer>
  {/if}
</div>
