export type RichBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string };

export type InlineSegment =
  | { kind: 'text'; text: string }
  | { kind: 'inlineCode'; code: string }
  | { kind: 'bold'; text: string };

const CODE_FENCE_RE = /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
const INLINE_TOKEN_RE = /`([^`\n]+)`|\*\*([^\n*]+?)\*\*/g;
const MAX_CACHE_SIZE = 1200;

const richBlockCache = new Map<string, RichBlock[]>();
const inlineSegmentCache = new Map<string, InlineSegment[]>();

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_CACHE_SIZE) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, value);
}

/**
 * Splits text containing fenced markdown code blocks (```lang ... ```) into safe structured
 * blocks so Svelte renders prose and monospace `<pre><code>` without `{@html}` injection risk.
 * Uses a fast-path check and bounded cache so toggling answer formats stays O(1).
 */
export function parseRichBlocks(raw: string): RichBlock[] {
  if (!raw) return [];
  if (!raw.includes('```')) {
    return [{ kind: 'text', text: raw }];
  }
  const cached = richBlockCache.get(raw);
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
        blocks.push({ kind: 'text', text: textChunk.trim() });
      }
    }
    const lang = (match[1] ?? '').trim();
    const code = (match[2] ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
    blocks.push({ kind: 'code', lang, code });
    cursor = match.index + match[0].length;
  }

  if (cursor < raw.length) {
    const tail = raw.slice(cursor);
    if (tail.trim().length > 0 || blocks.length === 0) {
      blocks.push({ kind: 'text', text: blocks.length > 0 ? tail.trim() : tail });
    }
  }

  const result: RichBlock[] = blocks.length > 0 ? blocks : [{ kind: 'text', text: raw }];
  setBoundedCache(richBlockCache, raw, result);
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
