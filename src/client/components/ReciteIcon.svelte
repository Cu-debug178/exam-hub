<script lang="ts">
  const paths = {
    prev: 'M14.5 5 7.5 12l7 7',
    next: 'M9.5 5l7 7-7 7',
    down: 'm6 9 6 6 6-6',
    up: 'm6 15 6-6 6 6',
    check: 'm4.5 12.5 5 5 10-11',
    cross: 'M6 6l12 12M18 6 6 18',
    turn: 'M3 9a9.5 9.5 0 0 1 16-3l2 2m0-5v5h-5M21 15a9.5 9.5 0 0 1-16 3l-2-2m0 5v-5h5',
    open: 'M14 4h6v6m0-6-9 9m-1-8H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    hidden: 'M3 3l18 18M10 5.2A10 10 0 0 1 12 5c6.5 0 10 7 10 7a16 16 0 0 1-3 4M6 7a17 17 0 0 0-4 5s3.5 7 10 7q3 0 5-1M10 10a3 3 0 0 0 4 4',
    book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5Q17 3 12 6Zm0 0v14',
  };
  let { name, size = 20 }: { name: keyof typeof paths; size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d={paths[name]} />
</svg>
