/**
 * AI 讲解 / 提问里的公式：识别 LaTeX 数学定界符，交给按需加载的 KaTeX 排版。
 * KaTeX 尚未加载、加载失败或某个公式排版失败时，回退到 ai-math-text.ts 的纯文本转换
 * （formatAiMathText），保证任何情况下都不会露出原始的反斜杠源码。
 *
 * 安全：这里只做切分，不生成 HTML。普通文本始终由 Svelte 以文本节点渲染，
 * 只有 KaTeX 自己生成的输出才会通过 {@html} 插入。
 */
import { formatAiMathText } from './ai-math-text';

export type AiMathSegment =
  | { kind: 'text'; text: string }
  | { kind: 'math'; tex: string; raw: string; display: boolean };

/** Same code protection as formatAiMathText: fenced blocks and inline code spans. */
const CODE_SPLIT_RE = /(~~~[\s\S]*?~~~|\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60)/g;
const LATEX_HINT_RE = /\\[([]|\\[)\]]|\$|\\[A-Za-z]+|\\[,;:! ]|\\\\|[_^]\{|(^|[^\n])\\[ \t]*$/m;

function isEscaped(src: string, i: number): boolean {
  let n = 0;
  while (i - 1 - n >= 0 && src[i - 1 - n] === '\\') n++;
  return n % 2 === 1;
}

/** Finds the next unescaped occurrence of the two-character closer (`\)` or `\]`). */
function findCloser(src: string, from: number, closer: string): number {
  let i = from;
  while (i < src.length) {
    const idx = src.indexOf(closer, i);
    if (idx === -1) return -1;
    if (!isEscaped(src, idx)) return idx;
    i = idx + 1;
  }
  return -1;
}

/** Same interval rule as formatAiMathText: `\[-128, 127\]` is an escaped range, not display math. */
function isNumericRange(body: string): boolean {
  return /^[-(]?\s*[-+−]?\s*(?:\d|∞)/.test(body) && /[,，]/.test(body) && !/[=<>]/.test(body) && !body.includes('\\');
}

/** Same currency rule as formatAiMathText for `$...$`. */
function isDollarMath(body: string): boolean {
  if (/^\d+(?:\.\d+)?(?:\s|[^\x00-\x7F])/.test(body)) return false;
  if (!/[\\^_=+\-*/<>]|[A-Za-z]/.test(body)) return false;
  return true;
}

/** Index of the closing single dollar for inline dollar math, or -1. Mirrors the regex in formatAiMathText. */
function findDollarClose(src: string, open: number): number {
  if (src[open + 1] === undefined || /\s/.test(src[open + 1])) return -1;
  let i = open + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') return -1;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (src[i + 1] === '$') return -1;
      if (/\s/.test(src[i - 1])) return -1;
      return i > open + 1 ? i : -1;
    }
    i++;
  }
  return -1;
}

interface Match {
  start: number;
  end: number;
  tex: string;
  display: boolean;
}

/**
 * Closer for a `\\(` opener that was split by a line break. In real AI output the closer is often a
 * plain `)` (the `\\` of `\\)` was dropped or moved), so accept the earliest of `)` and `\\)`
 * on the same line / paragraph.
 */
function findBrokenInlineClose(src: string, from: number): { at: number; len: number } | null {
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      if (src[i + 1] === ')') return { at: i, len: 2 };
      i++;
      continue;
    }
    if (ch === ')') return { at: i, len: 1 };
    if (ch === '\n' && src[i + 1] === '\n') return null;
  }
  return null;
}

/** Tries to read a math span starting at `i`. Returns null when it is not math. */
function matchAt(src: string, i: number): Match | null {
  const ch = src[i];
  if (ch === '\\' && !isEscaped(src, i)) {
    const next = src[i + 1];
    if (next === '(' || next === '[') {
      const closer = next === '(' ? '\\)' : '\\]';
      const close = findCloser(src, i + 2, closer);
      if (close === -1) return null;
      const tex = src.slice(i + 2, close);
      if (!tex.trim()) return null;
      if (next === '[' && isNumericRange(tex)) return null;
      return { start: i, end: close + 2, tex, display: next === '[' };
    }
    // `\\` + line break + `(` …  = a `\\(` opener split by a line break (seen in real AI output).
    if (next === '\n' || next === ' ' || next === '\t' || next === '\r') {
      const m = /^\\[ \t]*\r?\n[ \t]*([([])/.exec(src.slice(i));
      if (!m) return null;
      const open = m[1];
      const bodyStart = i + m[0].length;
      if (open === '(') {
        const close = findBrokenInlineClose(src, bodyStart);
        if (!close) return null;
        const tex = src.slice(bodyStart, close.at);
        if (!tex.trim()) return null;
        return { start: i, end: close.at + close.len, tex, display: false };
      }
      const close = findCloser(src, bodyStart, '\\]');
      if (close === -1) return null;
      const tex = src.slice(bodyStart, close);
      if (!tex.trim() || isNumericRange(tex)) return null;
      return { start: i, end: close + 2, tex, display: true };
    }
    return null;
  }
  if (ch === '$' && !isEscaped(src, i) && src[i - 1] !== '$') {
    if (src[i + 1] === '$') {
      const close = src.indexOf('$$', i + 2);
      if (close === -1) return null;
      const tex = src.slice(i + 2, close);
      if (!tex.trim()) return null;
      return { start: i, end: close + 2, tex, display: true };
    }
    const close = findDollarClose(src, i);
    if (close === -1) return null;
    const tex = src.slice(i + 1, close);
    if (!isDollarMath(tex)) return null;
    return { start: i, end: close + 1, tex, display: false };
  }
  return null;
}

function splitProse(src: string, out: AiMathSegment[]): void {
  let textStart = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' || ch === '$') {
      const m = matchAt(src, i);
      if (m) {
        if (m.start > textStart) out.push({ kind: 'text', text: src.slice(textStart, m.start) });
        out.push({ kind: 'math', tex: m.tex.trim(), raw: src.slice(m.start, m.end), display: m.display });
        i = m.end;
        textStart = i;
        continue;
      }
    }
    i++;
  }
  if (textStart < src.length) out.push({ kind: 'text', text: src.slice(textStart) });
}

/**
 * Splits AI text into plain-text and math segments. Code blocks / spans are always plain text.
 * Plain-text segments are NOT converted yet; call formatAiMathText on them when rendering.
 */
export function splitAiMathSegments(text: string): AiMathSegment[] {
  if (!text) return [];
  if (!LATEX_HINT_RE.test(text)) return [{ kind: 'text', text }];
  const out: AiMathSegment[] = [];
  const parts = text.split(CODE_SPLIT_RE);
  parts.forEach((part, idx) => {
    if (!part) return;
    if (idx % 2 === 1) out.push({ kind: 'text', text: part });
    else splitProse(part, out);
  });
  return out;
}

export function hasAiMath(segments: AiMathSegment[]): boolean {
  return segments.some((s) => s.kind === 'math');
}

/** Fallback text for one math segment (the previous Unicode conversion). */
export function fallbackMathText(segment: Extract<AiMathSegment, { kind: 'math' }>): string {
  const converted = formatAiMathText(segment.raw);
  // Keep display formulas on their own line, like formatAiMathText does for $$...$$.
  return segment.display && segment.raw.startsWith('$$') ? converted : converted;
}

// ---------------------------------------------------------------------------
// Lazy KaTeX loading
// ---------------------------------------------------------------------------

type KatexModule = typeof import('katex').default;

let katexModule: KatexModule | null = null;
let katexPromise: Promise<KatexModule | null> | null = null;
const listeners = new Set<(k: KatexModule | null) => void>();

export function getLoadedKatex(): KatexModule | null {
  return katexModule;
}

/** Loads KaTeX and its CSS (fonts included) on first use; resolves to null if loading fails. */
export function loadKatex(): Promise<KatexModule | null> {
  if (katexModule) return Promise.resolve(katexModule);
  if (!katexPromise) {
    katexPromise = Promise.all([import('katex'), import('katex/dist/katex.min.css')])
      .then(([mod]) => {
        katexModule = (mod.default ?? mod) as KatexModule;
        for (const fn of listeners) fn(katexModule);
        return katexModule;
      })
      .catch(() => {
        // Offline / chunk load failure: keep the Unicode fallback. Allow a later retry.
        katexPromise = null;
        return null;
      });
  }
  return katexPromise;
}

export function onKatexLoaded(fn: (k: KatexModule | null) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const renderCache = new Map<string, string | null>();

/**
 * Renders one formula with KaTeX. Returns null when KaTeX is unavailable or the formula
 * cannot be rendered cleanly, so the caller shows the Unicode fallback instead.
 */
export function renderKatex(katex: KatexModule | null, tex: string, display: boolean): string | null {
  if (!katex) return null;
  const key = (display ? 'D:' : 'I:') + tex;
  const cached = renderCache.get(key);
  if (cached !== undefined) return cached;
  let html: string | null;
  try {
    html = katex.renderToString(tex, {
      throwOnError: false,
      displayMode: display,
      output: 'html',
      trust: false,
      strict: 'ignore',
      maxExpand: 1000,
    });
    // Unknown commands are rendered in error colour; prefer the readable Unicode fallback.
    if (html.includes('katex-error') || html.includes('#cc0000')) html = null;
  } catch {
    html = null;
  }
  if (renderCache.size > 800) renderCache.clear();
  renderCache.set(key, html);
  return html;
}
