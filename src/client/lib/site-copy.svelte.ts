class SiteCopyStore {
  overrides = $state<Record<string, string>>({});

  hydrate(map: Record<string, string> | undefined | null) {
    this.overrides = map && typeof map === 'object' ? { ...map } : {};
    this.applyDomFallbacks();
  }

  copy(key: string, fallback: string): string {
    return Object.hasOwn(this.overrides, key) ? this.overrides[key] : fallback;
  }

  setOverride(key: string, value: string) {
    this.overrides = { ...this.overrides, [key]: value };
    this.applyDomFallbacks();
  }

  removeOverride(key: string) {
    const next = { ...this.overrides };
    delete next[key];
    this.overrides = next;
  }

  applyDomFallbacks() {
    if (typeof document === 'undefined') return;
    for (const [key, value] of Object.entries(this.overrides)) {
      if (!key.startsWith('dom:')) continue;
      const el = document.querySelector(`[data-eh-dom-key="${CSS.escape(key)}"]`);
      if (el && !el.closest('.quiz-question-content') && !el.closest('[data-eh-edit="locked"]')) {
        el.textContent = value;
      }
    }
  }
}

export const siteCopyStore = new SiteCopyStore();

export function hashCopyText(view: string, tag: string, text: string): string {
  const sample = `${view}:${tag}:${text.trim().slice(0, 64)}`;
  let h = 2166136261;
  for (let i = 0; i < sample.length; i++) {
    h ^= sample.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `dom:${view}:${(h >>> 0).toString(36)}`;
}
