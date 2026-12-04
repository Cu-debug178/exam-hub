export type RichBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string };

export type InlineSegment =
  | { kind: 'text'; text: string }
  | { kind: 'inlineCode'; code: string };

const CODE_FENCE_RE = /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
const INLINE_CODE_RE = /`([^`\n]+)`/g;

/**
 * Splits text containing fenced markdown code blocks (```lang ... ```) into safe structured
 * blocks so Svelte renders prose and monospace `<pre><code>` without `{@html}` injection risk.
 */
export function parseRichBlocks(raw: string): RichBlock[] {
  if (!raw) return [];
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

  return blocks.length > 0 ? blocks : [{ kind: 'text', text: raw }];
}

/**
 * Parses inline backtick spans inside a prose chunk for crisp monospace highlights.
 */
export function parseInlineSegments(text: string): InlineSegment[] {
  if (!text || !text.includes('`')) {
    return [{ kind: 'text', text }];
  }
  const out: InlineSegment[] = [];
  let cursor = 0;
  INLINE_CODE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = INLINE_CODE_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      out.push({ kind: 'text', text: text.slice(cursor, match.index) });
    }
    out.push({ kind: 'inlineCode', code: match[1] });
    cursor = match.index + match[0].length;
  }

  if (cursor < text.length) {
    out.push({ kind: 'text', text: text.slice(cursor) });
  }
  return out.length > 0 ? out : [{ kind: 'text', text }];
}
