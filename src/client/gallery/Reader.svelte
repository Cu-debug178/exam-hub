<script lang="ts">
  import { onMount } from 'svelte';
  import { folio, type Volume } from './collection';
  import Cover from './Cover.svelte';
  import Plate from './Plate.svelte';

  let { volume, index, close }: { volume: Volume; index: number; close: () => void } = $props();
  let selected = $state<number | null>(null);
  let question: HTMLHeadingElement;
  onMount(() => question.focus({ preventScroll: true }));
</script>

<div class="spread">
  <div class="frontispiece" aria-hidden="true">
    <i>Vol. {folio(index)}</i>
    <strong>{volume.title}</strong>
    <em>{volume.subtitle}</em>
    <div class="print"><Plate id={volume.id} /></div>
  </div>
  <section>
    <div class="running-head">
      <span>{volume.title} · 试读</span>
      <button type="button" onclick={close}>合上书 <span aria-hidden="true">×</span></button>
    </div>
    <h2 tabindex="-1" bind:this={question}>{volume.question}</h2>
    {#each volume.choices as choice, i}
      <button type="button" class="answer" onclick={() => { if (selected === null) selected = i; }}
        class:right={selected !== null && volume.answer === i}
        class:wrong={selected === i && volume.answer !== i}
        aria-disabled={selected !== null} aria-pressed={selected === i}>
        <b>{'ABC'[i]}</b>{choice}
        {#if selected !== null && i === volume.answer}<strong>✓</strong>
        {:else if selected === i}<strong>×</strong>{/if}
      </button>
    {/each}
    <div class="result" role="status">
      {#if selected !== null}
        <strong class:wrong={selected !== volume.answer}>{selected === volume.answer ? '答对了' : '正确答案是 ' + 'ABC'[volume.answer]}</strong>
        {volume.note}
      {/if}
    </div>
    <div class="actions">
      {#if selected !== null}
        <button type="button" onclick={() => { selected = null; question.focus(); }}>重新试答</button>
      {:else}
        <span>不计入学习进度</span>
      {/if}
      <a class="sample" href={'/?subject=' + volume.id}>进入题库 <span aria-hidden="true">→</span></a>
    </div>
    <div class="leaf"><Cover {volume} {index} /></div>
  </section>
</div>

<style>
  @layer pages {
    .spread {
      display: grid;
      grid-template-columns: 1fr 1fr;
      width: min(90%, 940px);
      margin: clamp(24px, 6vh, 72px) auto;
      position: relative;
      box-shadow: 0 4px var(--paper), 0 6px var(--cloth), 0 20px 40px #1c150c29;
      border-radius: 8px;
    }
    .frontispiece, section {
      background: var(--surface);
      border-radius: 8px 0 0 8px;
      padding: clamp(24px, 4vw, 52px);
      display: flex;
      flex-direction: column;
      justify-content: center;
    }
    .frontispiece {
      text-align: center;
      background-image: linear-gradient(to left, #41352b21, transparent 8%);
      font: italic 19px Georgia, serif;
    }
    .frontispiece strong { font: bold clamp(28px, 3.2vw, 43px) var(--font-serif); margin: 22px 0 8px; }
    .print { --foil: var(--type); --cloth: var(--surface); margin-top: 32px; }
    section {
      position: relative;
      border-radius: 0 8px 8px 0;
      background-image: linear-gradient(to right, #41352b17, transparent 7%);
      perspective: 1400px;
      min-height: 565px;
    }
    .leaf {
      position: absolute;
      inset: 0;
      pointer-events: none;
      transform-origin: left;
      backface-visibility: hidden;
      transform: rotateY(-180deg);
      animation: unfold .84s var(--ease-out);
    }
    @keyframes unfold { from { transform: translateX(-50%) rotateY(-6deg); } }
    .running-head, .actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 14px; }
    .running-head { color: var(--quiet); border-bottom: 1px solid var(--rule); padding-bottom: 6px; }
    .running-head button span { font-size: 21px; }
    section h2 { font: 600 20px/1.65 var(--font-ui); letter-spacing: 0; padding: 0; margin: 24px 0; outline: none; }
    section .answer {
      text-align: left;
      justify-content: flex-start;
      gap: 18px;
      font-size: 16px;
      padding: 12px 4px;
      border-bottom: 1px solid var(--rule);
    }
    .answer b { font: italic 21px Georgia, serif; }
    .answer strong { margin-left: auto; }
    .answer[aria-disabled='true'] { cursor: default; }
    .right, .result strong { color: var(--green); font-weight: bold; }
    .wrong, .result strong.wrong { color: var(--red); }
    .result { font-size: 14px; padding: 20px 0; min-height: 114px; flex-grow: 1; }
    .result strong { padding-right: 5px; }
    .actions span { color: var(--quiet); font-size: 12px; }
    .actions .sample { padding-inline: 20px; }
    .sample span { font-size: 20px; color: inherit; }
    @media (hover: hover) and (pointer: fine) {
      .answer[aria-disabled='false']:hover, .actions button:hover, .running-head button:hover { color: var(--rust); }
    }
    @media (max-width: 820px) {
      .frontispiece { display: none; }
      .spread { display: block; width: min(93%, 480px); margin-block: 18px 30px; }
      section { min-height: 0; border-radius: 8px; padding: 14px clamp(15px, 5vw, 32px) 24px; }
      section h2 { font-size: 18px; margin: 18px 0; }
      .leaf { animation-name: unfold-small; }
      @keyframes unfold-small { from { transform: rotateY(0deg); } }
    }
    :global(html[data-eink='on']) .spread { box-shadow: none; border: 1px solid; }
    :global(html[data-eink='on']) :is(section, .frontispiece) { background: white; }
    :global(html[data-eink='on']) .leaf { display: none; }
    @media (forced-colors: active) {
      .answer[aria-pressed='true'] { outline: 2px solid Highlight; }
    }
  }
</style>
