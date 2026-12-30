<script lang="ts">
  import type { BookPlateId } from '../lib/book-editions';

  interface Props {
    plate: BookPlateId;
  }

  let { plate }: Props = $props();

  const seq = (n: number) => Array.from({ length: n }, (_, i) => i);

  // Two-tone woodcut ridges: each layer masks the hatching beneath using var(--cloth)
  // so no SVG mask IDs (which collide across multiple covers) or bitmaps are needed.
  const ridges = [
    'M-10 115 C28 99 35 95 72 133 S180 174 224 151 S303 63 370 100',
    'M-10 147 Q39 112 88 149 T187 165 C255 141 290 168 370 110',
    'M-10 160 C50 191 57 110 163 166 S253 139 370 157',
    'M-10 167 C64 138 105 245 231 172 Q293 138 370 183',
    'M-10 205 C58 187 86 228 187 198 S262 168 370 200',
  ];

  const fanCrests = [
    'M-10 196 Q90 168 180 196 T370 196',
    'M-10 222 Q90 198 180 222 T370 222',
  ];
</script>

<svg
  class="bk-plate-svg"
  viewBox="0 0 360 265"
  fill="none"
  stroke="currentColor"
  stroke-width="1"
  aria-hidden="true"
  data-plate={plate}
>
  {#if plate === 'cloud' || plate === 'maogai'}
    <g transform={plate === 'maogai' ? 'translate(366 0) scale(-1 1)' : undefined}>
      <circle cx="195" cy="122" r="109" stroke-dasharray="1 5" stroke-width="1.5" />
      <circle cx="195" cy="122" r="96" stroke-width="0.7" />
      <circle cx="195" cy="122" r="73" fill="var(--spot)" stroke="none" />
      {#each seq(16) as i (i)}
        {@const x = Math.sqrt(73 ** 2 - (i * 4) ** 2)}
        <path
          d={'M' + (195 - x) + ' ' + (122 + i * 4) + 'h' + (2 * x)}
          stroke="var(--cloth)"
          stroke-width={0.6 + i / 6}
        />
      {/each}
      {#if plate === 'cloud'}
        <ellipse cx="195" cy="122" rx="165" ry="41" transform="rotate(-23 195 122)" />
        <circle cx="311" cy="50" r="4" fill="currentColor" />
        <path d="M76 39v26m-13-13h26m-18-5 10 10m0-10L71 57M314 91v14m-7-7h14M122 19v12m-6-6h12" />
        <path d="M44 83h85m-56-5h78M227 114h135m-84-6h49m-112 11h81" stroke-width="1.6" />
      {:else}
        {#each seq(33) as i (i)}
          <path d="M195 42V-49" transform={'rotate(' + (i * 6 - 96) + ' 195 122)'} />
        {/each}
      {/if}
      {#each ridges as ridge, layer (layer)}
        {@const path =
          plate === 'maogai'
            ? 'M-10 167 l65 -50 22 14 33 -28 62 43 37 -16 19 9 24 -18 25 8 43 -53 55 31'
            : ridge}
        <g transform={plate === 'maogai' ? 'translate(0 ' + layer * 19 + ')' : undefined}>
          <path d={path + ' V280H-10Z'} fill="var(--cloth)" />
          {#each seq(11) as i (i)}
            <path
              d={path}
              transform={'translate(0 ' + (3.5 + i * 3.5) + ')'}
              stroke-width={0.55 + layer * 0.11}
            />
          {/each}
        </g>
      {/each}
    </g>
  {:else if plate === 'coa'}
    <g transform="translate(189 132)">
      <circle r="120" stroke-dasharray="1 4" />
      {#each seq(3) as plane (plane)}
        <g transform={'rotate(' + plane * 120 + ')'}>
          <path d="M0 0 99 -57V57L0 114Z" fill={plane === 0 ? 'var(--spot)' : 'var(--cloth)'} />
          {#each seq(17) as i (i)}
            <path d="M0 0 99 -57" transform={'translate(0 ' + ((i + 1) * 114) / 18 + ')'} />
            <path
              d="M0 0V114"
              transform={'translate(' + (i + 1) * 5.5 + ' ' + (-((i + 1) * 57) / 18) + ')'}
            />
          {/each}
          <path
            d="M0 0 44 -25V25L0 50Z"
            fill={plane === 1 ? 'var(--spot)' : plane === 2 ? 'var(--cloth)' : 'currentColor'}
          />
        </g>
      {/each}
      <path d="M-170 98 170-98M-170-98 170 98M0-132V132" />
    </g>
  {:else if plate === 'javaee'}
    <circle cx="185" cy="133" r="77" fill="var(--spot)" stroke="none" />
    {#each seq(46) as i (i)}
      <ellipse cx="185" cy="133" rx="130" ry="57" transform={'rotate(' + i * 4 + ' 185 133)'} />
    {/each}
  {:else if plate === 'sqt'}
    <g transform="translate(190 132) rotate(-30)">
      <circle r="119" stroke-dasharray="1 4" stroke-width="2" />
      <circle r="70" fill="var(--spot)" stroke="none" />
      {#each seq(22) as i (i)}
        <rect
          x="-83"
          y="-83"
          width="166"
          height="166"
          transform={'rotate(' + i * 3 + ') scale(' + (1 - i * 0.03) + ')'}
          stroke-width="1.6"
        />
      {/each}
      <path d="M-170 0H170M0-130V130" />
    </g>
  {:else if plate === 'arch'}
    <!-- Engraved architectural vault & astrolabe colonnade fallback plate -->
    <g>
      <circle cx="184" cy="134" r="118" stroke-dasharray="1 4.5" stroke-width="1.4" />
      <circle cx="184" cy="112" r="56" fill="var(--spot)" stroke="none" />
      {#each seq(13) as i (i)}
        {@const dy = i * 4}
        {@const half = Math.sqrt(Math.max(0, 56 ** 2 - dy ** 2))}
        <path
          d={'M' + (184 - half) + ' ' + (112 + dy) + 'h' + 2 * half}
          stroke="var(--cloth)"
          stroke-width={0.65 + i * 0.14}
        />
      {/each}
      {#each seq(14) as i (i)}
        {@const r = 34 + i * 9}
        <path
          d={'M' + (184 - r) + ' 268 V126 A' + r + ' ' + r + ' 0 0 1 ' + (184 + r) + ' 126 V268'}
          stroke-width={i % 3 === 0 ? 1.35 : 0.8}
        />
      {/each}
      <path d="M-10 202H370V275H-10Z" fill="var(--cloth)" stroke="none" />
      <path d="M-10 202H370" stroke-width="1.4" />
      {#each seq(9) as i (i)}
        <path d={'M-10 ' + (209 + i * 6.5) + 'H370'} stroke-width={0.6 + i * 0.08} />
      {/each}
      <path d="M184 4V202M52 202V132M316 202V132" stroke-width="1.1" />
    </g>
  {:else if plate === 'prism'}
    <!-- Optical crystal prism & refracted wavefront fallback plate -->
    <g>
      <circle cx="184" cy="132" r="117" stroke-dasharray="1 4" stroke-width="1.4" />
      <path d="M-10 132H370M184 0V265" stroke-width="0.9" />
      {#each seq(16) as i (i)}
        <circle cx="116" cy="132" r={16 + i * 9.5} stroke-width={i % 4 === 0 ? 1.25 : 0.75} />
      {/each}
      <polygon points="184,26 286,132 184,238 82,132" fill="var(--cloth)" stroke-width="1.4" />
      <polygon points="184,54 256,132 184,210 112,132" fill="var(--spot)" stroke="none" />
      {#each seq(18) as i (i)}
        {@const y = 38 + i * 11}
        <path d={'M184 132 L370 ' + y} stroke-width={i % 3 === 0 ? 1.25 : 0.7} />
      {/each}
      {#each seq(12) as i (i)}
        {@const s = 1 - i * 0.068}
        <polygon
          points="0,-96 90,0 0,96 -90,0"
          transform={'translate(184 132) scale(' + s + ')'}
          stroke-width="1.1"
        />
      {/each}
      <circle cx="184" cy="132" r="14" fill="var(--cloth)" stroke-width="1.3" />
    </g>
  {:else}
    <!-- Engraved folding fan & concentric wave crest fallback plate ('fan') -->
    <g>
      <circle cx="184" cy="234" r="196" stroke-dasharray="1 5" stroke-width="1.4" />
      <path
        d="M184 234 L62 114 A170 170 0 0 1 306 114 Z"
        fill="var(--spot)"
        stroke="none"
      />
      {#each seq(25) as i (i)}
        <path
          d="M184 234 V32"
          transform={'rotate(' + (i * 6 - 72) + ' 184 234)'}
          stroke-width={i % 4 === 0 ? 1.3 : 0.75}
        />
      {/each}
      {#each seq(13) as i (i)}
        {@const r = 52 + i * 12}
        <path
          d={'M' + (184 - r * 0.95) + ' ' + (234 - r * 0.31) + ' A' + r + ' ' + r + ' 0 0 1 ' + (184 + r * 0.95) + ' ' + (234 - r * 0.31)}
          stroke-width={i % 3 === 0 ? 1.35 : 0.8}
        />
      {/each}
      {#each fanCrests as crest, layer (layer)}
        <g>
          <path d={crest + ' V280H-10Z'} fill="var(--cloth)" stroke="none" />
          <path d={crest} stroke-width="1.2" />
          {#each seq(8) as i (i)}
            <path
              d={crest}
              transform={'translate(0 ' + (4 + i * 4.2) + ')'}
              stroke-width={0.6 + layer * 0.15}
            />
          {/each}
        </g>
      {/each}
    </g>
  {/if}
</svg>
