import type { CfgWidgetSpec, EhWidgetSpec, GridStepperWidgetSpec } from '../../../shared/types';
import { resolveGridStepperInitialStep } from '../widgets';

export type MathTextPart =
  | { kind: 'text'; text: string }
  | { kind: 'inline-math'; tex: string }
  | { kind: 'display-math'; tex: string };

/**
 * 将一段包含 LaTeX 公式的文本拆分为普通文本与公式片段。
 * 支持 `$$...$$`、`\[...\]`、`\(...\)` 以及行内 `$...$`（保守排除货币 `$10` 等误判）。
 */
export function splitMathSegments(input: string): MathTextPart[] {
  if (!input) return [];
  if (!input.includes('$') && !input.includes('\\(') && !input.includes('\\[')) {
    return [{ kind: 'text', text: input }];
  }

  const out: MathTextPart[] = [];
  // 匹配顺序：块级 $$...$$ -> \[...\] -> \(...\) -> 行内 $...$（要求首尾非空白且不含换行）
  const MATH_RE =
    /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$/g;

  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = MATH_RE.exec(input)) !== null) {
    const full = match[0];
    // 跳过像 `$10` 到 `$20` 之间跨纯数字/中文的误匹配：要求行内 `$...$` 内含常见公式特征或短表达式
    if (match[4] !== undefined) {
      const inner = match[4];
      const looksLikeCurrencyPair = /^\d+(?:\.\d+)?(?:\s|[^\x00-\x7F])/.test(inner);
      if (looksLikeCurrencyPair) {
        continue;
      }
    }

    if (match.index > cursor) {
      out.push({ kind: 'text', text: input.slice(cursor, match.index) });
    }

    if (match[1] !== undefined) {
      out.push({ kind: 'display-math', tex: match[1].trim() });
    } else if (match[2] !== undefined) {
      out.push({ kind: 'display-math', tex: match[2].trim() });
    } else if (match[3] !== undefined) {
      out.push({ kind: 'inline-math', tex: match[3].trim() });
    } else if (match[4] !== undefined) {
      out.push({ kind: 'inline-math', tex: match[4].trim() });
    }

    cursor = match.index + full.length;
  }

  if (cursor < input.length) {
    out.push({ kind: 'text', text: input.slice(cursor) });
  }

  return out.length > 0 ? out : [{ kind: 'text', text: input }];
}

/**
 * 将文本中的 `$...$` / `$$...$$` 转换为 Anki 原生 MathJax 定界符 `\(...\)` / `\[...\]`。
 */
export function convertLatexForAnki(input: string): string {
  if (!input) return '';
  const parts = splitMathSegments(input);
  return parts
    .map((p) => {
      if (p.kind === 'display-math') return `\\[${p.tex}\\]`;
      if (p.kind === 'inline-math') return `\\(${p.tex}\\)`;
      return p.text;
    })
    .join('');
}

/**
 * 将文本中的 `\(...\)` / `\[...\]` 统一规整为标准 Markdown LaTeX `$...$` / `$$...$$`。
 */
export function normalizeLatexForMarkdown(input: string): string {
  if (!input) return '';
  const parts = splitMathSegments(input);
  return parts
    .map((p) => {
      if (p.kind === 'display-math') return `\n$$\n${p.tex}\n$$\n`;
      if (p.kind === 'inline-math') return `$${p.tex}$`;
      return p.text;
    })
    .join('');
}

/**
 * 将 Markdown 行内强调与行内代码剥离为干净纯文本（用于 TXT 导出及预览摘要）。
 */
export function stripInlineMarkdown(input: string): string {
  if (!input) return '';
  return input
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^\n*]+?)\*\*/g, '$1');
}

/**
 * 将 `eh-widget` 交互图解转为可读结构化文本（供 Markdown / 纯文本 / Word / Anki 降级展示，避免裸吐 JSON）。
 */
export function describeWidgetAsText(spec: EhWidgetSpec | null, fallbackError?: string | null): string {
  if (!spec) {
    return fallbackError ? `[交互图解：${fallbackError}]` : '[交互图解]';
  }
  if (spec.kind === 'cfg') {
    return describeCfgWidget(spec);
  }
  return describeGridStepperWidget(spec);
}

function describeCfgWidget(spec: CfgWidgetSpec): string {
  const lines: string[] = [];
  lines.push(`【控制流图：${spec.title || '程序控制流图'}】`);
  if (spec.metrics && spec.metrics.length > 0) {
    lines.push(
      `指标：${spec.metrics.map((m) => `${m.label} = ${m.value}`).join('，')}`
    );
  }
  if (spec.nodes.length > 0) {
    const nodeSummary = spec.nodes
      .map((n) => `${n.id}(${n.label}${n.shape === 'diamond' ? '◇' : ''})`)
      .join('、');
    lines.push(`节点：${nodeSummary}`);
  }
  if (spec.edges.length > 0) {
    const edgeSummary = spec.edges
      .map((e) => `${e.from}→${e.to}${e.label ? `[${e.label}]` : ''}`)
      .join('，');
    lines.push(`有向边：${edgeSummary}`);
  }
  if (spec.paths && spec.paths.length > 0) {
    lines.push('独立路径：');
    for (const p of spec.paths) {
      const seq = p.sequence || p.nodes.join(' → ');
      const extra = [p.subtitle, p.condition].filter(Boolean).join('；');
      lines.push(`  - ${p.label}${extra ? `（${extra}）` : ''}：${seq}`);
    }
  }
  return lines.join('\n');
}

function describeGridStepperWidget(spec: GridStepperWidgetSpec): string {
  const lines: string[] = [];
  lines.push(`【分步图解：${spec.title || '结构分步示意'}】`);
  const modes = spec.modes;
  const preferred =
    spec.activeMode && modes.some((m) => m.id === spec.activeMode)
      ? [modes.find((m) => m.id === spec.activeMode)!]
      : modes;

  for (const mode of preferred) {
    if (modes.length > 1) {
      lines.push(`模式：${mode.label}${mode.summary ? `（${mode.summary}）` : ''}`);
    } else if (mode.summary) {
      lines.push(`说明：${mode.summary}`);
    }
    const colLine = mode.columns
      .map((c) => `${c.title}[${c.cells.map((cell) => cell.title).join('/')}]`)
      .join(' | ');
    lines.push(`结构：${colLine}`);
    if (mode.steps.length > 0) {
      const initIdx = resolveGridStepperInitialStep(mode, spec.activeStep);
      mode.steps.forEach((st, idx) => {
        const marker = idx === initIdx ? '★' : `${idx + 1}.`;
        lines.push(`  ${marker} ${st.label}${st.desc ? `：${st.desc}` : ''}`);
      });
    }
  }
  return lines.join('\n');
}

/**
 * 将 `eh-widget` 转为 Markdown 块（使用引用块与列表，保留清晰结构）。
 */
export function describeWidgetAsMarkdown(spec: EhWidgetSpec | null, fallbackError?: string | null): string {
  const text = describeWidgetAsText(spec, fallbackError);
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** HTML 字符转义（用于 Anki HTML 字段与打印 iframe 安全输出） */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 清理文件名非法字符并限制合理长度，确保 Windows/macOS/Linux 均可直接保存 */
export function sanitizeFilePart(raw: string, maxLen = 28): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .trim();
  if (!cleaned) return '未命名';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).replace(/-+$/g, '') : cleaned;
}

/** 生成本地 YYYYMMDD 日期戳 */
export function formatDateStamp(ts: number = Date.now()): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/** 构造规范导出文件名：`{题库名}_{范围}_{版本}_{YYYYMMDD}.{ext}` */
export function buildExportFileName(
  baseName: string,
  ext: string,
  suffix?: string
): string {
  const cleanExt = ext.replace(/^\./, '');
  if (suffix) {
    // 将后缀插入到日期戳之前：`{题库名}_{范围}_{版本-后缀}_{YYYYMMDD}.{ext}`
    const parts = baseName.split('_');
    if (parts.length >= 4) {
      const datePart = parts.pop()!;
      const versionPart = parts.pop()!;
      return `${parts.join('_')}_${versionPart}-${sanitizeFilePart(suffix, 12)}_${datePart}.${cleanExt}`;
    }
    return `${baseName}_${sanitizeFilePart(suffix, 12)}.${cleanExt}`;
  }
  return `${baseName}.${cleanExt}`;
}

/** 导出配图单张上限：题库配图远小于此，超限视为外链异常/误链大文件，跳过该图。 */
export const EXPORT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const EXPORT_IMAGE_TIMEOUT_MS = 10_000;

/**
 * 有界抓取导出配图：题干图片可为外链 https，慢响应/超大文件不能挂死或撑爆导出
 * （原 anki/docx 两处裸 fetch + arrayBuffer，Promise.all 等最慢一张且无大小上限）。
 * 超时、非 2xx、超限一律返回 null，由调用方跳过该图、其余内容照常导出。
 */
export async function fetchExportImageBytes(src: string): Promise<Uint8Array | null> {
  if (typeof fetch !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXPORT_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(src, { signal: controller.signal });
    if (!res.ok || !res.body) return null;
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > EXPORT_IMAGE_MAX_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return null;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > EXPORT_IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    if (total === 0) return null;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 触发浏览器 Blob 文件下载并在释放后清理 ObjectURL */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 4000);
}

/** 复制纯文本到剪贴板（兼容无 Clipboard API 环境的 textarea 降级） */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级到 execCommand
    }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}
