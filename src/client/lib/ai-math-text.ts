/**
 * AI 回复（题目讲解 / 提问）里经常夹带 LaTeX 源码，例如
 *   先把 \(5\) 写成二进制 \
 *   (101_2=1.01_2\times2^2) ... (0\,10000001\,0100\cdots=40A00000H)
 * 页面上的 RichText 不排版公式，这些定界符和命令会原样显示成“乱码”。
 * 这里在渲染前把常见 LaTeX 写法转成题库本身使用的纯文本写法（1.01₂×2²），
 * 因此服务端已缓存的旧讲解也会一起恢复正常。只做显示转换，不改动保存的原文。
 */

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ',
  r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
};

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ',
  l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ',
  x: 'ˣ', y: 'ʸ', z: 'ᶻ', T: 'ᵀ',
};

const SYMBOLS: Record<string, string> = {
  times: '×', div: '÷', cdot: '·', cdots: '…', ldots: '…', dotsc: '…', dots: '…', dotsb: '…',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼',
  pm: '±', mp: '∓', infty: '∞', propto: '∝', oplus: '⊕', otimes: '⊗', land: '∧', wedge: '∧',
  lor: '∨', vee: '∨', neg: '¬', lnot: '¬', cap: '∩', cup: '∪', subset: '⊂', subseteq: '⊆',
  in: '∈', notin: '∉', forall: '∀', exists: '∃', rightarrow: '→', to: '→', Rightarrow: '⇒',
  implies: '⇒', leftarrow: '←', Leftarrow: '⇐', leftrightarrow: '↔', Leftrightarrow: '⇔',
  iff: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓', lfloor: '⌊', rfloor: '⌋', lceil: '⌈',
  rceil: '⌉', sum: '∑', prod: '∏', int: '∫', partial: '∂', circ: '∘', degree: '°',
  therefore: '∴', because: '∵',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ',
  Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  log: 'log', ln: 'ln', lg: 'lg', exp: 'exp', max: 'max', min: 'min', mod: 'mod', bmod: 'mod',
  sin: 'sin', cos: 'cos', tan: 'tan', lim: 'lim', gcd: 'gcd',
};

/** Commands that only add spacing; `\,` between binary groups becomes a normal space. */
const SPACING_COMMANDS = new Set([',', ';', ':', ' ', 'quad', 'qquad', 'enspace', 'thinspace']);
/** Commands that are dropped entirely (pure layout). */
const DROP_COMMANDS = new Set(['!', 'left', 'right', 'displaystyle', 'textstyle', 'limits', 'nolimits', 'bigl', 'bigr', 'Bigl', 'Bigr']);
const TEXT_WRAPPERS = new Set(['text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'operatorname', 'mbox', 'boldsymbol', 'bm']);
const BAR_WRAPPERS = new Set(['overline', 'bar']);
const FRAC_COMMANDS = new Set(['frac', 'dfrac', 'tfrac']);

const LATEX_HINT_RE = /\\[([]|\\[)\]]|\$|\\[A-Za-z]+|\\[,;:! ]|\\\\|[_^]\{|(^|[^\n])\\[ \t]*$/m;

function mapScript(body: string, table: Record<string, string>): string | null {
  let out = '';
  for (const ch of body) {
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

/** Reads a `{...}` group starting at `start` (which must point at `{`). */
function readGroup(src: string, start: number): { body: string; end: number } | null {
  if (src[start] !== '{') return null;
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { body: src.slice(start + 1, i), end: i + 1 };
    }
  }
  return null;
}

function skipSpaces(src: string, i: number): number {
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
  return i;
}

/** Reads a command argument: `{...}` group or a single token (letter/digit/command). */
function readArg(src: string, start: number): { body: string; end: number } | null {
  const i = skipSpaces(src, start);
  if (src[i] === '{') return readGroup(src, i);
  if (src[i] === '\\') {
    const m = /^\\[A-Za-z]+/.exec(src.slice(i));
    if (m) return { body: m[0], end: i + m[0].length };
    if (i + 1 < src.length) return { body: src.slice(i, i + 2), end: i + 2 };
    return null;
  }
  if (i < src.length && src[i] !== '\n') return { body: src[i], end: i + 1 };
  return null;
}

function needsParens(expr: string): boolean {
  const t = expr.trim();
  return /[+\-×÷/ ]/.test(t) && !/^\(.*\)$/.test(t);
}

function convertScript(src: string, i: number, marker: '_' | '^', out: string[], depth: number): number {
  const table = marker === '_' ? SUBSCRIPTS : SUPERSCRIPTS;
  let body: string;
  let end: number;
  if (src[i + 1] === '{') {
    const g = readGroup(src, i + 1);
    if (!g) {
      out.push(marker);
      return i + 1;
    }
    body = g.body;
    end = g.end;
  } else {
    const next = src[i + 1];
    if (next === undefined || next === ' ' || next === '\n') {
      out.push(marker);
      return i + 1;
    }
    body = next;
    end = i + 2;
  }
  const converted = convertMath(body, depth + 1);
  const mapped = mapScript(converted, table);
  if (mapped !== null && converted.length > 0) {
    out.push(mapped);
  } else {
    out.push(marker, converted.length > 1 ? `(${converted})` : converted);
  }
  return end;
}

// 嵌套深度上限：正常公式远低于此；超限原样输出，避免粘贴的超深嵌套
// （如 \frac{\frac{…}} 上千层）递归爆栈把整个 AI 面板渲染打崩。
const MAX_MATH_DEPTH = 32;

/** Converts the inside of a math span from LaTeX to readable Unicode text. */
function convertMath(src: string, depth = 0): string {
  if (depth > MAX_MATH_DEPTH) return src;
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === '\\') {
        out.push('\n');
        i += 2;
        continue;
      }
      const word = /^\\([A-Za-z]+)/.exec(src.slice(i));
      if (word) {
        const name = word[1];
        const end = i + word[0].length;
        if (FRAC_COMMANDS.has(name)) {
          const a = readArg(src, end);
          const b = a ? readArg(src, a.end) : null;
          if (a && b) {
            const num = convertMath(a.body, depth + 1).trim();
            const den = convertMath(b.body, depth + 1).trim();
            out.push(`${needsParens(num) ? `(${num})` : num}/${needsParens(den) ? `(${den})` : den}`);
            i = b.end;
            continue;
          }
        }
        if (name === 'sqrt') {
          let j = skipSpaces(src, end);
          let index = '';
          if (src[j] === '[') {
            const close = src.indexOf(']', j);
            if (close !== -1) {
              index = convertMath(src.slice(j + 1, close), depth + 1);
              j = close + 1;
            }
          }
          const a = readArg(src, j);
          if (a) {
            const body = convertMath(a.body, depth + 1).trim();
            const root = index ? (mapScript(index, SUPERSCRIPTS) ?? index) : '';
            out.push(`${root}√${body.length > 1 ? `(${body})` : body}`);
            i = a.end;
            continue;
          }
        }
        if (TEXT_WRAPPERS.has(name) || BAR_WRAPPERS.has(name)) {
          const a = readArg(src, end);
          if (a) {
            const body = convertMath(a.body, depth + 1);
            out.push(BAR_WRAPPERS.has(name) ? [...body].map((c) => (c === ' ' ? c : c + '\u0304')).join('') : body);
            i = a.end;
            continue;
          }
        }
        if (SPACING_COMMANDS.has(name)) {
          out.push(' ');
          i = end;
          continue;
        }
        if (DROP_COMMANDS.has(name)) {
          i = end;
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(SYMBOLS, name)) {
          out.push(SYMBOLS[name]);
          i = end;
          continue;
        }
        // Unknown command: drop the backslash but keep the word, never show raw `\foo`.
        out.push(name);
        i = end;
        continue;
      }
      if (next === ',' || next === ';' || next === ':' || next === ' ') {
        out.push(' ');
        i += 2;
        continue;
      }
      if (next === '!') {
        i += 2;
        continue;
      }
      if ('{}%$&#_'.includes(next)) {
        out.push(next);
        i += 2;
        continue;
      }
      if (next === '(' || next === ')' || next === '[' || next === ']') {
        i += 2;
        continue;
      }
      if (next === '\n') {
        out.push('\n');
        i += 2;
        continue;
      }
      out.push(next);
      i += 2;
      continue;
    }
    if (ch === '_' || ch === '^') {
      i = convertScript(src, i, ch, out, depth);
      continue;
    }
    if (ch === '{' || ch === '}') {
      // Grouping braces carry no visual meaning.
      i++;
      continue;
    }
    if (ch === '~') {
      out.push(' ');
      i++;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

function tidyMath(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

function replaceBareCommands(src: string): string {
  let out = '';
  let i = 0;
  const re = /\\([A-Za-z]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    out += src.slice(i, m.index);
    const takesArgs = FRAC_COMMANDS.has(name) || name === 'sqrt' || TEXT_WRAPPERS.has(name) || BAR_WRAPPERS.has(name);
    if (takesArgs) {
      // Consume the command together with its arguments.
      const rest = src.slice(m.index);
      let end = m[0].length;
      const count = FRAC_COMMANDS.has(name) ? 2 : 1;
      if (name === 'sqrt') {
        const j = skipSpaces(rest, end);
        if (rest[j] === '[') {
          const close = rest.indexOf(']', j);
          if (close !== -1) end = close + 1;
        }
      }
      let complete = true;
      for (let k = 0; k < count; k++) {
        const a = readArg(rest, end);
        if (!a) {
          complete = false;
          break;
        }
        end = a.end;
      }
      out += complete ? convertMath(rest.slice(0, end)) : name;
      i = m.index + (complete ? end : m[0].length);
    } else if (SPACING_COMMANDS.has(name)) {
      out += ' ';
      i = m.index + m[0].length;
    } else if (DROP_COMMANDS.has(name)) {
      i = m.index + m[0].length;
    } else if (Object.prototype.hasOwnProperty.call(SYMBOLS, name)) {
      out += SYMBOLS[name];
      i = m.index + m[0].length;
    } else {
      out += m[0];
      i = m.index + m[0].length;
    }
    re.lastIndex = i;
  }
  return out + src.slice(i);
}

function convertProse(text: string): string {
  // Display math: $$...$$ and \[...\] (possibly written across lines).
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, body: string) => `\n${tidyMath(convertMath(body))}\n`);
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_m, body: string) => {
    const converted = tidyMath(convertMath(body));
    // `\[-128, 127\]` is sometimes an escaped interval rather than display math; keep its brackets.
    if (/^[-(]?\s*[-+−]?\s*(?:\d|∞)/.test(body) && /[,，]/.test(body) && !/[=<>]/.test(body) && !body.includes('\\')) {
      const open = /^\s*\(/.test(body) ? '' : '[';
      const close = /[)\]]\s*$/.test(body) ? '' : ']';
      return `${open}${converted}${close}`;
    }
    return converted.includes('\n') ? `\n${converted}\n` : converted;
  });
  // Inline math: \(...\)
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_m, body: string) => tidyMath(convertMath(body)));

  // Inline $...$: conservative, skip currency like "$10 到 $20".
  text = text.replace(/(?<![\\$])\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\$)/g, (m, body: string) => {
    if (/^\d+(?:\.\d+)?(?:\s|[^\x00-\x7F])/.test(body)) return m;
    if (!/[\\^_=+\-*/<>]|[A-Za-z]/.test(body)) return m;
    return tidyMath(convertMath(body));
  });

  // Bare LaTeX commands outside any delimiters, e.g. (101_2=1.01_2\times2^2) or 0\,10000001.
  text = replaceBareCommands(text);
  text = text.replace(/\\([,;:])(?![A-Za-z])/g, ' ');
  text = text.replace(/\\([{}%$&#_])/g, '$1');
  // Leftover unmatched delimiters.
  text = text.replace(/\\[()[\]]/g, '');
  // A lone backslash at the end of a line (LaTeX line break) — drop it, keep the newline.
  text = text.replace(/(^|[^\\\n])\\[ \t]*$/gm, '$1');
  // `\\` line break in the middle of text.
  text = text.replace(/(^|[^\\])\\\\(?![\\])/gm, '$1\n');

  // Subscripts / superscripts written without delimiters: 101_2, 2^2, x_{n+1}, 2^{10}.
  text = text.replace(/([A-Za-z0-9)\]])([_^])(\{[^{}\n]*\}|[A-Za-z0-9])/g, (m, base: string, marker: '_' | '^', raw: string) => {
    const body = raw.startsWith('{') ? raw.slice(1, -1) : raw;
    if (!raw.startsWith('{') && marker === '_' && /[A-Za-z]/.test(base) && /[A-Za-z]/.test(body)) {
      // snake_case identifiers such as max_tokens stay as they are.
      return m;
    }
    const table = marker === '_' ? SUBSCRIPTS : SUPERSCRIPTS;
    const converted = convertMath(body);
    const mapped = mapScript(converted, table);
    return mapped !== null && converted.length > 0 ? base + mapped : m;
  });

  return text.replace(/[ \t]{2,}/g, ' ');
}

const CODE_SPLIT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;

/**
 * Turns LaTeX-flavoured AI output into readable plain text. Markdown code spans and
 * fenced blocks are left untouched. Returns the input unchanged when it has no LaTeX.
 */
export function formatAiMathText(text: string): string {
  if (!text || !LATEX_HINT_RE.test(text)) return text;
  return text
    .split(CODE_SPLIT_RE)
    .map((part, idx) => (idx % 2 === 1 ? part : convertProse(part)))
    .join('');
}
