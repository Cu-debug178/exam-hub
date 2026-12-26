/** FNV-1a 32-bit 哈希 + Mulberry32 确定性伪随机数生成器，保证同一种子成对导出题序与选项完全一致 */
export function createSeededRng(seedStr: string): () => number {
  let state = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    state ^= seedStr.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleItems<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Fisher-Yates shuffle that avoids returning the exact original identity order for `n >= 2`
 * in O(n) without retry loops (safe even with constant deterministic test PRNGs).
 */
export function shuffleOptionKeys(keys: readonly string[], rng: () => number): string[] {
  const shuffled = shuffleItems(keys, rng);
  if (keys.length >= 2 && shuffled.every((k, idx) => k === keys[idx])) {
    const raw = rng();
    const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : 0;
    const swapIdx = 1 + Math.floor(clamped * (keys.length - 1));
    const tmp = shuffled[0];
    shuffled[0] = shuffled[swapIdx];
    shuffled[swapIdx] = tmp;
  }
  return shuffled;
}
