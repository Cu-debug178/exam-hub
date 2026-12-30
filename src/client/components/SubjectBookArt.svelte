<script lang="ts">
  import { pickSubjectEmblemVariant } from '../lib/book-stage';

  interface Props {
    subjectId: string;
  }

  let { subjectId }: Props = $props();
  const variant = $derived(pickSubjectEmblemVariant(subjectId));
</script>

<svg
  class="subject-book-art"
  viewBox="0 0 180 112"
  fill="none"
  stroke="currentColor"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  data-emblem={variant}
>
  {#if variant === 'sqt'}
    <!-- Structured test-case matrix & verified check-node geometry -->
    <rect x="26" y="22" width="66" height="68" rx="4" stroke-width="1.25" stroke-opacity="0.52" />
    <path d="M48 22V90M70 22V90M26 45H92M26 67H92" stroke-width="1" stroke-opacity="0.24" />
    <path d="M37 33.5L59 56L81 33.5M59 56V78.5" stroke-width="1.2" stroke-opacity="0.6" />
    <circle cx="37" cy="33.5" r="2.6" stroke-width="1.2" stroke-opacity="0.78" />
    <circle cx="59" cy="56" r="2.6" stroke-width="1.2" stroke-opacity="0.88" />
    <circle cx="81" cy="33.5" r="2.6" stroke-width="1.2" stroke-opacity="0.78" />
    <circle cx="59" cy="78.5" r="2.6" stroke-width="1.2" stroke-opacity="0.62" />
    <path d="M92 34H101V56M92 78H101V56M92 56H110" stroke-width="1.1" stroke-opacity="0.44" />
    <circle cx="130" cy="56" r="26" stroke-width="1" stroke-dasharray="3 4" stroke-opacity="0.28" />
    <circle cx="130" cy="56" r="20" stroke-width="1.35" stroke-opacity="0.84" />
    <path d="M121 56.5L127.5 63L140 49.5" stroke-width="1.65" stroke-opacity="0.95" />
  {:else if variant === 'coa'}
    <!-- CPU register/ALU core diagram & parallel data-bus traces -->
    <rect x="56" y="24" width="68" height="64" rx="4" stroke-width="1.35" stroke-opacity="0.82" />
    <rect x="65" y="33" width="50" height="46" rx="2" stroke-width="1" stroke-opacity="0.34" />
    <path d="M72 41H108M72 47H108" stroke-width="1.15" stroke-opacity="0.56" />
    <path d="M74 54H86L90 59L94 54H106L102 72H78Z" stroke-width="1.3" stroke-opacity="0.9" />
    <path
      d="M26 36H56M26 49H56M26 63H56M26 76H56M124 36H154M124 49H154M124 63H154M124 76H154"
      stroke-width="1.15"
      stroke-opacity="0.58"
    />
    <path d="M74 12V24M90 12V24M106 12V24M74 88V100M90 88V100M106 88V100" stroke-width="1.15" stroke-opacity="0.5" />
    <path d="M34 24H48M132 24H146M34 88H48M132 88H146" stroke-width="1" stroke-opacity="0.24" />
    <circle cx="24" cy="36" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="24" cy="49" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="24" cy="63" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="24" cy="76" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="156" cy="36" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="156" cy="49" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="156" cy="63" r="2" stroke-width="1.15" stroke-opacity="0.72" />
    <circle cx="156" cy="76" r="2" stroke-width="1.15" stroke-opacity="0.72" />
  {:else if variant === 'javaee'}
    <!-- Stacked isometric architectural service planes with request/response arcs -->
    <path d="M90 16L138 32L90 48L42 32Z" stroke-width="1.4" stroke-opacity="0.92" />
    <path d="M90 40L138 56L90 72L42 56Z" stroke-width="1.25" stroke-opacity="0.66" />
    <path d="M90 64L138 80L90 96L42 80Z" stroke-width="1.15" stroke-opacity="0.44" />
    <path d="M42 32V80M138 32V80" stroke-width="1" stroke-dasharray="2.5 3.5" stroke-opacity="0.24" />
    <circle cx="90" cy="32" r="2.2" stroke-width="1.2" stroke-opacity="0.86" />
    <circle cx="90" cy="56" r="2.2" stroke-width="1.2" stroke-opacity="0.64" />
    <circle cx="90" cy="80" r="2.2" stroke-width="1.2" stroke-opacity="0.46" />
    <path d="M33 36C20 48 20 64 33 76" stroke-width="1.2" stroke-opacity="0.68" />
    <path d="M28 73.5L33 76L31.5 70.5" stroke-width="1.2" stroke-opacity="0.68" />
    <path d="M147 76C160 64 160 48 147 36" stroke-width="1.2" stroke-opacity="0.68" />
    <path d="M152 38.5L147 36L148.5 41.5" stroke-width="1.2" stroke-opacity="0.68" />
  {:else if variant === 'maogai'}
    <!-- Geometric five-point star crest over concentric arched horizon lines -->
    <path d="M55 56A36 36 0 0 1 125 56" stroke-width="1" stroke-dasharray="3 4" stroke-opacity="0.3" />
    <polygon
      points="90,22 95.1,37 110.9,37.2 98.2,46.7 102.9,61.8 90,52.6 77.1,61.8 81.8,46.7 69.1,37.2 84.9,37"
      stroke-width="1.4"
      stroke-opacity="0.92"
    />
    <circle cx="90" cy="44" r="2.4" stroke-width="1.15" stroke-opacity="0.52" />
    <path d="M28 82Q90 64 152 82" stroke-width="1.35" stroke-opacity="0.74" />
    <path d="M40 90Q90 75 140 90" stroke-width="1.15" stroke-opacity="0.48" />
    <path d="M54 97H126" stroke-width="1" stroke-opacity="0.3" />
  {:else if variant === 'cloud'}
    <!-- Distributed hexagonal cluster hub bridged to satellite nodes by linkage arcs -->
    <path d="M52 35Q90 14 128 35" stroke-width="1.05" stroke-dasharray="3 4" stroke-opacity="0.34" />
    <path d="M42.5 47.5Q35 56 35 66M137.5 47.5Q145 56 145 66" stroke-width="1.1" stroke-opacity="0.44" />
    <path d="M40 75.5Q64 89 83.5 90M140 75.5Q116 89 96.5 90" stroke-width="1.1" stroke-opacity="0.44" />
    <path
      d="M77 48L53 42M103 48L127 42M77 60L40 70M103 60L140 70M90 69V83.5"
      stroke-width="1.2"
      stroke-opacity="0.62"
    />
    <polygon points="90,39 103,46.5 103,61.5 90,69 77,61.5 77,46.5" stroke-width="1.4" stroke-opacity="0.92" />
    <circle cx="90" cy="54" r="4.8" stroke-width="1.15" stroke-opacity="0.58" />
    <circle cx="46" cy="40" r="7.5" stroke-width="1.25" stroke-opacity="0.78" />
    <circle cx="134" cy="40" r="7.5" stroke-width="1.25" stroke-opacity="0.78" />
    <circle cx="34" cy="72" r="6" stroke-width="1.2" stroke-opacity="0.66" />
    <circle cx="146" cy="72" r="6" stroke-width="1.2" stroke-opacity="0.66" />
    <circle cx="90" cy="90" r="6.5" stroke-width="1.2" stroke-opacity="0.72" />
  {:else if variant === 'geo-rings'}
    <!-- Geometric fallback 1: concentric compass rings & harmonic orbits -->
    <path d="M32 56H148M90 14V98" stroke-width="1" stroke-opacity="0.22" />
    <circle cx="90" cy="56" r="38" stroke-width="1" stroke-dasharray="4 4" stroke-opacity="0.3" />
    <circle cx="90" cy="56" r="26" stroke-width="1.25" stroke-opacity="0.66" />
    <circle cx="90" cy="56" r="14" stroke-width="1.4" stroke-opacity="0.9" />
    <circle cx="62" cy="56" r="18" stroke-width="1.1" stroke-opacity="0.38" />
    <circle cx="118" cy="56" r="18" stroke-width="1.1" stroke-opacity="0.38" />
    <circle cx="90" cy="56" r="2.4" stroke-width="1.2" stroke-opacity="0.88" />
  {:else if variant === 'geo-lattice'}
    <!-- Geometric fallback 2: diamond coordinate lattice & anchor nodes -->
    <path d="M90 18L142 56L90 94L38 56Z" stroke-width="1.35" stroke-opacity="0.76" />
    <path d="M90 34L118 56L90 78L62 56Z" stroke-width="1.2" stroke-opacity="0.52" />
    <path d="M64 37L116 75M116 37L64 75M38 56H142M90 18V94" stroke-width="1" stroke-opacity="0.26" />
    <circle cx="90" cy="18" r="2.8" stroke-width="1.25" stroke-opacity="0.86" />
    <circle cx="142" cy="56" r="2.8" stroke-width="1.25" stroke-opacity="0.86" />
    <circle cx="90" cy="94" r="2.8" stroke-width="1.25" stroke-opacity="0.86" />
    <circle cx="38" cy="56" r="2.8" stroke-width="1.25" stroke-opacity="0.86" />
    <circle cx="90" cy="56" r="3.4" stroke-width="1.35" stroke-opacity="0.92" />
  {:else}
    <!-- Geometric fallback 3 ('geo-prism'): faceted wireframe prism -->
    <path d="M90 16L132 38V74L90 96L48 74V38Z" stroke-width="1.35" stroke-opacity="0.76" />
    <path d="M90 16V96M48 38L90 58L132 38M48 74L90 58L132 74" stroke-width="1.1" stroke-opacity="0.44" />
    <path d="M90 32L114 70H66Z" stroke-width="1.4" stroke-opacity="0.9" />
    <circle cx="90" cy="16" r="2.4" stroke-width="1.2" stroke-opacity="0.84" />
    <circle cx="90" cy="96" r="2.4" stroke-width="1.2" stroke-opacity="0.84" />
  {/if}
</svg>

<style>
  .subject-book-art {
    display: block;
    width: 100%;
    height: auto;
  }
</style>
