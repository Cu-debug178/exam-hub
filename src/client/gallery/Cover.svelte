<script lang="ts">
  import { folio, type Volume } from './collection';
  import Plate from './Plate.svelte';
  let { volume, index }: { volume: Volume; index: number } = $props();
</script>

<span class="binding eh-glow-surface" aria-hidden="true">
  <svg viewBox="0 0 360 510" fill="currentColor">
    <g fill="var(--foil)" font-size="11" letter-spacing="2.5">
      <text x="41" y="43">EXAM HUB</text>
      <text x="330" text-anchor="end" y="43">VOL. {folio(index)}</text>
      <path d="M41 56H331M41 452H331" stroke="currentColor" opacity=".6" />
    </g>
    <text x="186" y="116" text-anchor="middle" class="title" font-size={volume.title.length > 6 ? 35 : 42}>{volume.title}</text>
    <text x="186" y="148" text-anchor="middle" letter-spacing="1.3" font-size="16" font-style="italic">{volume.subtitle}</text>
    <text x="187" y="482" text-anchor="middle" letter-spacing="6" font-size="12">个人学习图书馆</text>
  </svg>
  <span class="plate"><Plate id={volume.id} /></span>
</span>

<style>
  @layer pages {
    .binding {
      position: absolute;
      inset: 0;
      border-radius: 2.3% 3.8% 3.8% 2.3% / 1.7% 2.6% 2.6% 1.7%;
      color: var(--ink);
      background: var(--cloth);
      box-shadow: inset 0 1px 2px #fff7, inset 0 -2px 3px #0004, 1px 2px 2px #18100938;
    }
    .binding::after {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      pointer-events: none;
      background:
        linear-gradient(90deg, #0004, #fff2 1%, #0001 3.1%, #0004 4.4%, #fff2 5.1%, transparent 7%, transparent 99%, #fff2),
        repeating-linear-gradient(90deg, #fff1 0 1px, #0001 1px 2px, transparent 2px 3px),
        repeating-linear-gradient(2deg, #fff1 0 1px, transparent 1px 3px);
    }
    .binding svg { width: 100%; height: 100%; font-family: Georgia, var(--font-serif); }
    .title { font-weight: bold; letter-spacing: 3px; }
    .plate { position: absolute; top: 34%; left: 0; width: 100%; }
    .binding > * { pointer-events: none; }
    :global(html[data-eink='on']) .binding { box-shadow: none; border: 2px solid; }
    :global(html[data-eink='on']) .binding::after { display: none; }
    @media (forced-colors: active) {
      .binding { border: 2px solid CanvasText; }
      .binding::after { display: none; }
    }
  }
</style>
