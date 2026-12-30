<script lang="ts">
  let { done }: { done: () => void } = $props();
  // 仰掌的轮廓从左下角伸入。曲线、刻线和网点均为本地矢量，便于黑白和深色渲染。
  const outline = 'M-26 327 L-17 253 C40 235 101 225 155 205 C193 191 207 183 222 159 C244 124 260 98 269 73 C274 59 281 49 292 54 C303 59 304 71 301 86 C298 104 287 136 276 151 C293 160 312 160 331 153 C363 141 392 126 425 115 L524 77 C544 69 565 63 575 70 C586 78 581 88 568 95 L497 130 L603 92 C619 87 632 89 636 98 C639 108 631 116 619 121 L512 165 L607 137 C624 132 638 135 640 145 C642 154 633 162 621 166 L522 202 L582 190 C598 187 609 191 608 201 C607 209 599 215 587 218 L500 243 C460 260 425 278 384 288 C364 293 341 292 311 293 C265 294 221 322 166 349 L42 408 Z';
  const lines = Array.from({ length: 46 }, (_, i) => {
    const y = 146 + i * 6;
    return 'M-40 ' + (y + 70) + ' C90 ' + (y + 58) + ' 151 ' + (y - 4) + ' 235 ' + (y - 31) + ' S355 ' + (y - 38) + ' 444 ' + (y - 62) + ' S555 ' + (y - 90) + ' 665 ' + (y - 104);
  });
</script>

<div class="launch-art" onanimationend={(e) => { if (e.target === e.currentTarget) done(); }}>
  <div class="launch-wordmark" aria-hidden="true"><span>EXAM HUB · 专注的起点</span><strong>让复习回到专注</strong></div>
  <svg class="launch-hand" viewBox="0 0 662 411" aria-hidden="true">
    <defs>
      <clipPath id="gallery-palm-contour"><path d={outline} /></clipPath>
      <linearGradient id="gallery-palm-bronze" x2=".34" y2="1" gradientUnits="objectBoundingBox">
        <stop offset="0" stop-color="var(--hand-light)" />
        <stop offset=".38" stop-color="var(--hand-mid)" />
        <stop offset="1" stop-color="var(--hand-dark)" />
      </linearGradient>
      <radialGradient id="gallery-palm-glimmer" cx="55%" cy="45%" r="43%">
        <stop offset="0" stop-color="var(--hand-shine)" stop-opacity=".8" />
        <stop offset="1" stop-color="var(--hand-shine)" stop-opacity="0" />
      </radialGradient>
    </defs>
    <path d={outline} fill="url(#gallery-palm-bronze)" stroke="var(--hand-dark)" stroke-width="1.7" />
    <g clip-path="url(#gallery-palm-contour)">
      <ellipse cx="340" cy="211" rx="237" ry="108" fill="url(#gallery-palm-glimmer)" />
      <g fill="none" stroke="var(--hand-dark)" stroke-width=".9">
        {#each lines as line, i}<path d={line} opacity={i < 25 ? .14 : .32} />{/each}
      </g>
      <g fill="none" stroke="var(--hand-dark)" stroke-linecap="round">
        <path stroke-width="2" opacity=".56" d="M220 179c-22 27-63 51-102 68m101-50c20 8 37 31 45 53m10-91c25 26 15 49-9 70m44-49c23 7 54 5 81-9l38-17m-125 84c32-2 60-14 88-21m-37 40c49-4 83-33 120-41l45-14m-57-69 35-16m-21 71 40-16m-53-12 51-20m-295 123c-24 5-47 11-71 26" />
        <path opacity=".45" d="M127 256c38-7 66-20 91-42m-59 77c21-8 44-16 66-23m42-132c10-16 17-36 21-51m17 91c26 22 55 12 81 2m-14 59c26-7 47-23 78-29m54-77 59-28m-47 57 68-27m-56 61 62-22" />
      </g>
      <g fill="none" stroke="var(--hand-light)" stroke-linecap="round" opacity=".68">
        <path stroke-width="3" d="M-7 259c100-26 185-34 227-92m57-85c3-10 8-21 13-22m56 94c68-24 143-61 204-79m-38 62 94-36m-75 68 84-21m-88 61 58-13" />
        <path opacity=".6" d="M247 185c-4 25-28 49-48 63m90-44c13-7 38-7 58-15m-5 57c47-7 80-25 126-38" />
      </g>
    </g>
  </svg>
  <div class="launch-orbit" aria-hidden="true"></div>
  <button class="launch-skip" type="button" onclick={done}>跳过开场 <span aria-hidden="true">→</span></button>
</div>
