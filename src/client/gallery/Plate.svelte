<script lang="ts">
  import type { Volume } from './collection';
  let { id }: { id: Volume['id'] } = $props();
  const seq = (n: number) => Array.from({ length: n }, (_, i) => i);

  // 套色版画。每层山脊用布面色遮住上一层的排线，不需要遮罩 ID 或位图。
  const ridges = [
    'M-10 115 C28 99 35 95 72 133 S180 174 224 151 S303 63 370 100',
    'M-10 147 Q39 112 88 149 T187 165 C255 141 290 168 370 110',
    'M-10 160 C50 191 57 110 163 166 S253 139 370 157',
    'M-10 167 C64 138 105 245 231 172 Q293 138 370 183',
    'M-10 205 C58 187 86 228 187 198 S262 168 370 200',
  ];
</script>

<svg viewBox="0 0 360 265" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">
  {#if id === 'cloud' || id === 'maogai'}
    <g transform={id === 'maogai' ? 'translate(366 0) scale(-1 1)' : undefined}>
      <circle cx="195" cy="122" r="109" stroke-dasharray="1 5" stroke-width="1.5" />
      <circle cx="195" cy="122" r="96" stroke-width="0.7" />
      <circle cx="195" cy="122" r="73" fill="var(--spot)" stroke="none" />
      {#each seq(16) as i}
        {@const x = Math.sqrt(73 ** 2 - (i * 4) ** 2)}
        <path d={'M' + (195 - x) + ' ' + (122 + i * 4) + 'h' + (2 * x)} stroke="var(--cloth)" stroke-width={0.6 + i / 6} />
      {/each}
      {#if id === 'cloud'}
        <ellipse cx="195" cy="122" rx="165" ry="41" transform="rotate(-23 195 122)" />
        <circle cx="311" cy="50" r="4" fill="currentColor" />
        <path d="M76 39v26m-13-13h26m-18-5 10 10m0-10L71 57M314 91v14m-7-7h14M122 19v12m-6-6h12" />
        <path d="M44 83h85m-56-5h78M227 114h135m-84-6h49m-112 11h81" stroke-width="1.6" />
      {:else}
        {#each seq(33) as i}
          <path d="M195 42V-49" transform={'rotate(' + (i * 6 - 96) + ' 195 122)'} />
        {/each}
      {/if}
      {#each ridges as ridge, layer}
        {@const path = id === 'maogai' ? 'M-10 167 l65 -50 22 14 33 -28 62 43 37 -16 19 9 24 -18 25 8 43 -53 55 31' : ridge}
        <g transform={id === 'maogai' ? 'translate(0 ' + layer * 19 + ')' : undefined}>
          <path d={path + ' V280H-10Z'} fill="var(--cloth)" />
          {#each seq(11) as i}
            <path d={path} transform={'translate(0 ' + (3.5 + i * 3.5) + ')'} stroke-width={0.55 + layer * 0.11} />
          {/each}
        </g>
      {/each}
    </g>
  {:else if id === 'coa'}
    <g transform="translate(189 132)">
      <circle r="120" stroke-dasharray="1 4" />
      {#each seq(3) as plane}
        <g transform={'rotate(' + plane * 120 + ')'}>
          <path d="M0 0 99 -57V57L0 114Z" fill={plane === 0 ? 'var(--spot)' : 'var(--cloth)'} />
          {#each seq(17) as i}
            <path d="M0 0 99 -57" transform={'translate(0 ' + (i + 1) * 114 / 18 + ')'} />
            <path d="M0 0V114" transform={'translate(' + (i + 1) * 5.5 + ' ' + (-(i + 1) * 57 / 18) + ')'} />
          {/each}
          <path d="M0 0 44 -25V25L0 50Z" fill={plane === 1 ? 'var(--spot)' : plane === 2 ? 'var(--cloth)' : 'currentColor'} />
        </g>
      {/each}
      <path d="M-170 98 170-98M-170-98 170 98M0-132V132" />
    </g>
  {:else if id === 'javaee'}
    <circle cx="185" cy="133" r="77" fill="var(--spot)" stroke="none" />
    {#each seq(46) as i}
      <ellipse cx="185" cy="133" rx="130" ry="57" transform={'rotate(' + i * 4 + ' 185 133)'} />
    {/each}
  {:else}
    <g transform="translate(190 132) rotate(-30) ">
      <circle r="119" stroke-dasharray="1 4" stroke-width="2" />
      <circle r="70" fill="var(--spot)" stroke="none" />
      {#each seq(22) as i}
        <rect x="-83" y="-83" width="166" height="166" transform={'rotate(' + i * 3 + ') scale(' + (1 - i * 0.03) + ')'} stroke-width="1.6" />
      {/each}
      <path d="M-170 0H170M0-130V130" />
    </g>
  {/if}
</svg>

<style>
  svg { display: block; width: 100%; color: var(--foil); }
</style>
