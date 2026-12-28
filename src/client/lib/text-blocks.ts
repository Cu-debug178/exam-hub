import type { EhWidgetSpec } from '../../shared/types';
import { parseWidgetSpec, WIDGET_FENCE_LANG } from './widgets';

export type RichBlock =
  | { kind: 'text'; type: 'text'; text: string }
  | { kind: 'code'; type: 'code'; lang: string; code: string }
  | { kind: 'image'; type: 'image'; alt: string; src: string }
  | { kind: 'table'; type: 'table'; header: string[]; aligns: Array<'left' | 'center' | 'right'>; rows: string[][] }
  | { kind: 'widget'; type: 'widget'; raw: string; spec: EhWidgetSpec | null; error: string | null };

export type InlineSegment =
  | { kind: 'text'; text: string }
  | { kind: 'inlineCode'; code: string }
  | { kind: 'bold'; text: string };

const CODE_FENCE_RE = /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
// 行内代码优先匹配，避免把示例路径渲染成图片。裸路径必须有明确的图片扩展名。
const IMAGE_HINT_RE = /!\[|\.(?:png|jpe?g|gif|webp|svg|avif)\b/i;
const IMAGE_TOKEN_RE = /\x60[^\x60\n]+\x60|!\[([^\]]*)\]\(([^)\s]+)\)|(?:^|(?<=[\s（(：:]))((?:https?:\/\/|\.{0,2}\/)[^\s<>"'()（）\x60]+?\.(?:png|jpe?g|gif|webp|svg|avif)(?:[?#][^\s<>"'()（）\x60，。]*)?)(?=$|[\s)），。！？,;；])/gi;
const INLINE_TOKEN_RE = /`([^`\n]+)`|\*\*([^\n*]+?)\*\*/g;
const MAX_CACHE_SIZE = 1200;

const richBlockCache = new Map<string, RichBlock[]>();
// Bank-scoped cache keyed by `bank.widgets` object identity so `{ "use": key }` refs never collide across banks.
const scopedRichBlockCache = new WeakMap<Record<string, unknown>, Map<string, RichBlock[]>>();
const inlineSegmentCache = new Map<string, InlineSegment[]>();

function getBlockCache(bankWidgets?: Record<string, unknown>): Map<string, RichBlock[]> {
  if (!bankWidgets) return richBlockCache;
  let map = scopedRichBlockCache.get(bankWidgets);
  if (!map) {
    map = new Map<string, RichBlock[]>();
    scopedRichBlockCache.set(bankWidgets, map);
  }
  return map;
}

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_CACHE_SIZE) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, value);
}

// ---------------------------------------------------------------------------
// GitHub-flavored Markdown tables
//
// Bank answers write comparison/mask tables as GFM pipe tables. Without a
// dedicated block they would render as raw `| a | b |` prose, so prose chunks
// are scanned line-by-line for a header row followed by a `| --- |` separator
// row. Detection is deliberately conservative (separator required, column
// counts must agree) so prose that merely contains `|` (e.g. `[ OP | X | D ]`)
// stays plain text.
// ---------------------------------------------------------------------------

const TABLE_SEPARATOR_CELL_RE = /^:?-{3,}:?$/;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split('|').map((c) => c.trim());
}

function parseTableSeparator(line: string): Array<'left' | 'center' | 'right'> | null {
  if (!line.includes('-') || !line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (const cell of cells) {
    if (!TABLE_SEPARATOR_CELL_RE.test(cell)) return null;
    aligns.push(cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left');
  }
  return aligns;
}

/**
 * Splits a prose chunk into text/table blocks. Text outside tables is kept
 * verbatim (only blank lines hugging a table are trimmed so the table's own
 * margins provide the spacing).
 */
function splitTableBlocks(chunk: string): RichBlock[] {
  if (!chunk.includes('|')) return [{ kind: 'text', type: 'text', text: chunk }];
  const lines = chunk.split('\n');
  const blocks: RichBlock[] = [];
  let textBuf: string[] = [];

  const flushText = () => {
    const text = textBuf.join('\n').replace(/^\n+|\n+$/g, '');
    if (text.trim().length > 0) blocks.push({ kind: 'text', type: 'text', text });
    textBuf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const headerLine = lines[i];
    const aligns = i + 1 < lines.length ? parseTableSeparator(lines[i + 1]) : null;
    const header = aligns ? splitTableRow(headerLine) : null;
    if (!aligns || !header || header.length !== aligns.length || !headerLine.includes('|')) {
      textBuf.push(headerLine);
      continue;
    }
    flushText();
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      const rowLine = lines[j];
      if (!rowLine.includes('|') || rowLine.trim().length === 0) break;
      const cells = splitTableRow(rowLine);
      while (cells.length < header.length) cells.push('');
      rows.push(cells.slice(0, header.length));
    }
    blocks.push({ kind: 'table', type: 'table', header, aligns, rows });
    i = j - 1;
  }
  flushText();
  return blocks.length > 0 ? blocks : [{ kind: 'text', type: 'text', text: chunk }];
}

function pushProseBlocks(chunk: string, blocks: RichBlock[]): void {
  for (const b of splitTableBlocks(chunk)) blocks.push(b);
}

/**
 * Only allow relative static paths or explicit http(s) URLs so untrusted bank edits
 * cannot smuggle `javascript:` or arbitrary data URIs into rendered `<img>` tags.
 */
function isSafeImageSrc(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) return true;
  // Bank-embedded images (binary upload unavailable): only raster data URIs.
  if (/^data:image\/(webp|png|jpeg|gif);base64,[a-z0-9+/=]+$/i.test(trimmed)) return true;
  return /^https?:\/\//i.test(trimmed);
}

/**
 * Splits a non-code prose chunk on Markdown image syntax `![alt](url)` (either on its
 * own line or embedded within a paragraph) into safe text and image blocks.
 */
function pushTextAndImageBlocks(rawChunk: string, blocks: RichBlock[], trimEdges: boolean): void {
  if (!rawChunk) return;

  if (!IMAGE_HINT_RE.test(rawChunk)) {
    const normalized = trimEdges ? rawChunk.trim() : rawChunk;
    if (normalized.length > 0 || (!trimEdges && blocks.length === 0)) {
      pushProseBlocks(normalized, blocks);
    }
    return;
  }

  let cursor = 0;
  let emittedImage = false;
  IMAGE_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = IMAGE_TOKEN_RE.exec(rawChunk)) !== null) {
    const alt = (match[1] ?? '').trim();
    const src = (match[2] ?? match[3] ?? '').trim();
    if (!isSafeImageSrc(src)) continue;

    if (match.index > cursor) {
      const before = rawChunk.slice(cursor, match.index).replace(/^\n+|\n+$/g, '').trim();
      if (before.length > 0) {
        pushProseBlocks(before, blocks);
      }
    }

    blocks.push({ kind: 'image', type: 'image', alt, src });
    emittedImage = true;
    cursor = match.index + match[0].length;
  }

  if (cursor < rawChunk.length) {
    const tail = rawChunk.slice(cursor);
    const cleaned = emittedImage || trimEdges ? tail.replace(/^\n+|\n+$/g, '').trim() : tail;
    if (cleaned.length > 0) {
      pushProseBlocks(cleaned, blocks);
    }
  }
}

/**
 * Splits text containing fenced markdown code blocks (```lang ... ```) and Markdown images
 * (`![alt](url)`) into safe structured blocks so Svelte renders prose, images, and monospace
 * `<pre><code>` without `{@html}` injection risk.
 * Uses a fast-path check and bounded cache so toggling answer formats stays O(1).
 */
export function parseRichBlocks(
  raw: string,
  bankWidgets?: Record<string, unknown>
): RichBlock[] {
  if (!raw) return [];
  if (!raw.includes('```') && !IMAGE_HINT_RE.test(raw)) {
    return splitTableBlocks(raw);
  }
  const cache = getBlockCache(bankWidgets);
  const cached = cache.get(raw);
  if (cached) return cached;

  const blocks: RichBlock[] = [];
  let cursor = 0;
  CODE_FENCE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = CODE_FENCE_RE.exec(raw)) !== null) {
    if (match.index > cursor) {
      const textChunk = raw.slice(cursor, match.index).replace(/^\n+|\n+$/g, (m) =>
        cursor === 0 ? '' : m.length > 1 ? '\n' : ''
      );
      if (textChunk.trim().length > 0) {
        pushTextAndImageBlocks(textChunk, blocks, true);
      }
    }
    const lang = (match[1] ?? '').trim();
    const code = (match[2] ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
    if (lang.toLowerCase() === WIDGET_FENCE_LANG) {
      const parsed = parseWidgetSpec(code, bankWidgets);
      if (parsed.ok) {
        blocks.push({ kind: 'widget', type: 'widget', raw: code, spec: parsed.spec, error: null });
      } else {
        blocks.push({ kind: 'widget', type: 'widget', raw: code, spec: null, error: parsed.error });
      }
    } else {
      blocks.push({ kind: 'code', type: 'code', lang, code });
    }
    cursor = match.index + match[0].length;
  }

  if (cursor < raw.length) {
    const tail = raw.slice(cursor);
    // 未闭合的图解围栏也不能在学习页露出配置 JSON。
    const openWidget = /\x60{3}eh-widget\b/i.exec(tail);
    if (openWidget) {
      pushTextAndImageBlocks(tail.slice(0, openWidget.index), blocks, true);
      blocks.push({ kind: 'widget', type: 'widget', raw: tail.slice(openWidget.index), spec: null, error: '图解未闭合' });
    } else {
      pushTextAndImageBlocks(tail, blocks, blocks.length > 0);
    }
  }

  const result: RichBlock[] =
    blocks.length > 0 ? blocks : [{ kind: 'text', type: 'text', text: raw }];
  setBoundedCache(cache, raw, result);
  return result;
}

/**
 * Parses inline backtick spans and `**bold**` markers into safe structured segments.
 */
export function parseInlineSegments(text: string): InlineSegment[] {
  if (!text || (!text.includes('`') && !text.includes('**'))) {
    return [{ kind: 'text', text }];
  }
  const cached = inlineSegmentCache.get(text);
  if (cached) return cached;

  const out: InlineSegment[] = [];
  let cursor = 0;
  INLINE_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      out.push({ kind: 'text', text: text.slice(cursor, match.index) });
    }
    if (match[1] !== undefined) {
      out.push({ kind: 'inlineCode', code: match[1] });
    } else if (match[2] !== undefined) {
      out.push({ kind: 'bold', text: match[2] });
    }
    cursor = match.index + match[0].length;
  }

  if (cursor < text.length) {
    out.push({ kind: 'text', text: text.slice(cursor) });
  }
  const result: InlineSegment[] = out.length > 0 ? out : [{ kind: 'text', text }];
  setBoundedCache(inlineSegmentCache, text, result);
  return result;
}
