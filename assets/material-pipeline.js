/**
 * Exam Hub · 通用未来资料标准处理流水线（MaterialPipeline）
 *
 * 零外部 CDN 依赖纯前端实现 12 步标准化导入处理：
 * 1. 读取原始文件（.md / .txt / .json / .csv / .docx 原生解压 XML / .pdf 本地文本流提取）或粘贴原文；
 * 2. 智能识别所属科目与资料类型（不确定时标记为需人工确认，绝不强行错误归类）；
 * 3. 自动切分模块与章节、提取核心知识点与题目区块；
 * 4. 严格基于原文提炼一句话总结与核心关键词（不编造内容），并自动关联同科目核心考点；
 * 5. 完整保留原始资料原文（rawContent），生成统一结构供 material.html / exam.html 复用渲染，
 *    自动接入书架、动态进度、多层级折叠、阅读记忆与原位返回体系。
 */
(function () {
  const MATERIAL_TYPES = [
    { id: "handbook", name: "复习手册", category: "知识手册" },
    { id: "concepts", name: "核心考点", category: "知识手册" },
    { id: "bank", name: "分类题库", category: "专项题库" },
    { id: "paper", name: "模拟试卷", category: "模拟试卷" },
    { id: "short", name: "简答题手册", category: "知识手册" },
    { id: "notes", name: "学习笔记", category: "学习笔记" },
  ];

  /* ---------- 纯浏览器零依赖 .docx (ZIP -> word/document.xml) 提取 ---------- */
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前浏览器不支持原生解压，请转为 Markdown 或直接复制正文粘贴");
    }
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  async function extractDocxText(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    const dec = new TextDecoder("utf-8");

    // Scan ZIP Local File Headers (PK\x03\x04) or Central Directory (PK\x01\x02)
    let eocdPos = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error("无法解析该 Word (.docx) 文件结构");

    const cdOffset = view.getUint32(eocdPos + 16, true);
    const cdSize = view.getUint32(eocdPos + 12, true);
    let pos = cdOffset;
    let docXml = "";

    while (pos < cdOffset + cdSize) {
      if (view.getUint32(pos, true) !== 0x02014b50) break;
      const compMethod = view.getUint16(pos + 10, true);
      const compSize = view.getUint32(pos + 20, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localHeaderOff = view.getUint32(pos + 42, true);
      const fileName = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));

      if (fileName === "word/document.xml") {
        const lhNameLen = view.getUint16(localHeaderOff + 26, true);
        const lhExtraLen = view.getUint16(localHeaderOff + 28, true);
        const dataStart = localHeaderOff + 30 + lhNameLen + lhExtraLen;
        const slice = bytes.subarray(dataStart, dataStart + compSize);
        if (compMethod === 0) {
          docXml = dec.decode(slice);
        } else if (compMethod === 8) {
          const inflated = await inflateRaw(slice);
          docXml = dec.decode(inflated);
        } else {
          throw new Error("不支持的 Word 压缩方式");
        }
        break;
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }

    if (!docXml) throw new Error("未在 .docx 中找到正文内容");
    const parser = new DOMParser();
    const xml = parser.parseFromString(docXml, "application/xml");
    const paragraphs = [...xml.getElementsByTagName("w:p")];
    const lines = [];
    paragraphs.forEach((p) => {
      const styleEl = p.getElementsByTagName("w:pStyle")[0];
      const styleVal = styleEl ? (styleEl.getAttribute("w:val") || "") : "";
      const texts = [...p.getElementsByTagName("w:t")].map((t) => t.textContent || "").join("");
      const trimmed = texts.trim();
      if (!trimmed) return;
      if (/Heading1|标题\s*1/i.test(styleVal)) lines.push("# " + trimmed);
      else if (/Heading2|标题\s*2/i.test(styleVal)) lines.push("## " + trimmed);
      else if (/Heading3|标题\s*3/i.test(styleVal)) lines.push("### " + trimmed);
      else lines.push(trimmed);
    });
    return lines.join("\n");
  }

  /* ---------- 纯浏览器轻量 PDF 文本流提取（无法解码扫描/特殊字库时坦诚提示粘贴） ---------- */
  async function extractPdfTextBestEffort(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const latin = new TextDecoder("latin1").decode(bytes);
    const pieces = [];
    const regex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[(.*?)\]\s*TJ/gs;
    let m;
    while ((m = regex.exec(latin)) !== null) {
      let chunk = m[1] || m[2] || "";
      chunk = chunk
        .replace(/\)\s*-?\d+(?:\.\d+)?\s*\(/g, "")
        .replace(/^\(|\)$/g, "")
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "")
        .replace(/\\\(/g, "(")
        .replace(/\\\)/g, ")");
      if (/[A-Za-z0-9\u4e00-\u9fa5]{2,}/.test(chunk)) {
        pieces.push(chunk.trim());
      }
      if (pieces.length > 2500) break;
    }
    const text = pieces.join("\n").trim();
    const hasReadable = text.length >= 40 && !/^[\x00-\x1f\x7f-\xff]+$/.test(text);
    return {
      text: hasReadable ? text : "",
      warning: hasReadable
        ? "已从 PDF 提取可读文本，如包含中文嵌入字库或表格排版，请核对下方原文或直接复制粘贴补充。"
        : "该 PDF 使用压缩字库或为扫描版，纯本地无法直接解码中文文本，请从 PDF 复制正文粘贴到下方输入框继续自动整理。",
    };
  }

  async function readUploadedFile(file) {
    if (!file) return { text: "", warning: "" };
    const name = file.name || "";
    const ext = name.split(".").pop().toLowerCase();
    if (ext === "docx") {
      const buf = await file.arrayBuffer();
      const text = await extractDocxText(buf);
      return { text, warning: "", fileName: name };
    }
    if (ext === "pdf") {
      const buf = await file.arrayBuffer();
      const res = await extractPdfTextBestEffort(buf);
      return { text: res.text, warning: res.warning, fileName: name };
    }
    const text = await file.text();
    return { text, warning: "", fileName: name };
  }

  /* ---------- 智能科目识别（绝不强行误归类） ---------- */
  function detectSubject(text, fileName) {
    const hay = ((fileName || "") + "\n" + String(text || "").slice(0, 6000)).toLowerCase();
    const subjects = StudyCore.Library.getAllSubjects();
    let best = null;
    let bestScore = 0;

    subjects.forEach((s) => {
      let score = 0;
      const nameL = (s.name || "").toLowerCase();
      const shortL = (s.shortName || "").toLowerCase();
      if (nameL && hay.includes(nameL)) score += 6;
      if (shortL && hay.includes(shortL)) score += 4;
      if (s.id === "llm") {
        const llmTerms = ["transformer", "lora", "kv cache", "vllm", "rag", "agent", "微调", "预训练", "多模态", "提示工程", "大模型", "注意力", "量化", "剪枝", "蒸馏", "智能体", "mcp"];
        llmTerms.forEach((t) => { if (hay.includes(t)) score += 1; });
      }
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    });

    if (best && bestScore >= 2) {
      return { subjectId: best.id, subjectName: best.name, confident: true, score: bestScore };
    }
    return { subjectId: "", subjectName: "", confident: false, score: 0 };
  }

  /* ---------- 智能资料类型识别 ---------- */
  function detectMaterialType(text, fileName, parsedQuestionsCount) {
    const fn = String(fileName || "").toLowerCase();
    const head = String(text || "").slice(0, 1200).toLowerCase();
    if (/模拟卷|真题|试卷|exam|mock/.test(fn) || /模拟卷|满分\s*100/.test(head)) return "paper";
    if (/简答/.test(fn) || (/简述|简答题/.test(head) && parsedQuestionsCount >= 3)) return "short";
    if (/考点|核心知识点|概念/.test(fn)) return "concepts";
    if (/笔记|note/.test(fn)) return "notes";
    if (parsedQuestionsCount >= 3) return "bank";
    return "handbook";
  }

  /* ---------- 严格基于原文提炼一句话总结与关键词 ---------- */
  function extractOneLiner(content, title) {
    const clean = String(content || "")
      .replace(/^[\-\*•\d\.、\s]+/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) return String(title || "").trim();
    const firstSent = clean.split(/[。！？!?\n]/)[0].trim();
    if (firstSent.length >= 6 && firstSent.length <= 72) return firstSent + "。";
    return clean.slice(0, 68) + (clean.length > 68 ? "…" : "");
  }

  function getGuideConcepts(subjectId) {
    const g = (window.EXAM_GUIDES && window.EXAM_GUIDES[subjectId]) || (subjectId === "llm" ? window.LLM_GUIDE : null);
    return (g && Array.isArray(g.concepts)) ? g.concepts : [];
  }

  function extractKeywordsFromText(title, content, subjectId) {
    const kws = new Set();
    const cleanTitle = String(title || "").replace(/^\d+[\.、\s]+/, "").trim();
    if (cleanTitle && cleanTitle.length <= 16) kws.add(cleanTitle);

    const hay = `${title} ${content}`;
    // Match known concepts for subject
    const guideConcepts = getGuideConcepts(subjectId);
    if (guideConcepts.length) {
      const hayL = hay.toLowerCase();
      guideConcepts.forEach((c) => {
        if (hayL.includes(c.name.toLowerCase()) && kws.size < 6) {
          kws.add(c.name);
        }
      });
    }

    // Extract English acronyms / terms (e.g., LoRA, BPE, TCP, HTTP, SQL)
    const engMatches = hay.match(/\b[A-Za-z][A-Za-z0-9\-]{1,14}\b/g) || [];
    for (const w of engMatches) {
      if (["http", "https", "true", "false", "null", "this", "that", "with", "from"].includes(w.toLowerCase())) continue;
      if (kws.size < 6) kws.add(w);
    }

    // Extract bolded or quoted Chinese terms
    const quoted = hay.match(/(?:“([^”]{2,12})”|「([^」]{2,12})」|\*\*([^*]{2,12})\*\*)/g) || [];
    for (const q of quoted) {
      const inner = q.replace(/[“”「」\*]/g, "").trim();
      if (inner && kws.size < 6) kws.add(inner);
    }

    return [...kws].slice(0, 5);
  }

  function findLinkedConcepts(text, subjectId) {
    const guideConcepts = getGuideConcepts(subjectId);
    if (!guideConcepts.length) return [];
    const hay = String(text || "").toLowerCase();
    const hits = [];
    const sorted = guideConcepts.toSorted((a, b) => b.name.length - a.name.length);
    for (const c of sorted) {
      if (c.name.length >= 2 && hay.includes(c.name.toLowerCase())) {
        hits.push(c.name);
        if (hits.length >= 4) break;
      }
    }
    return hits;
  }

  /* ---------- 解析题目块（支持 JSON / CSV / 文本题干+选项+答案格式） ---------- */
  function parseCsvLine(line) {
    const out = [];
    let cur = "", inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === "," && !inQ) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  function parseQuestionsFromRaw(rawText, subjectId) {
    const trimmed = String(rawText || "").trim();
    if (!trimmed) return [];

    // 1. JSON array or { questions: [...] }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.questions) ? parsed.questions : []);
        if (list.length) {
          return list.map((q, i) => normalizeImportedQuestion(q, i + 1, subjectId)).filter(Boolean);
        }
      } catch (e) {}
    }

    // 2. CSV (header containing 题目/stem + 答案/answer)
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length >= 2 && lines[0].includes(",") && /题目|题干|stem/i.test(lines[0]) && /答案|answer/i.test(lines[0])) {
      const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
      const findCol = (re) => headers.findIndex((h) => re.test(h));
      const cStem = findCol(/题目|题干|stem|question/);
      const cType = findCol(/题型|type/);
      const cAns = findCol(/答案|answer/);
      const cExp = findCol(/解析|说明|exp/);
      const cMod = findCol(/模块|章节|module/);
      const cOpts = [findCol(/^a$|选项a/i), findCol(/^b$|选项b/i), findCol(/^c$|选项c/i), findCol(/^d$|选项d/i)];
      if (cStem >= 0 && cAns >= 0) {
        const qs = [];
        for (let i = 1; i < lines.length; i++) {
          const cols = parseCsvLine(lines[i]);
          const stem = cols[cStem] || "";
          if (!stem) continue;
          const opts = [];
          ["A", "B", "C", "D"].forEach((k, idx) => {
            if (cOpts[idx] >= 0 && cols[cOpts[idx]]) opts.push({ k, t: cols[cOpts[idx]] });
          });
          qs.push(
            normalizeImportedQuestion(
              {
                stem,
                tl: cType >= 0 ? cols[cType] : "",
                ans: cols[cAns] || "",
                exp: cExp >= 0 ? cols[cExp] : "",
                m: cMod >= 0 ? cols[cMod] : "",
                opts,
              },
              qs.length + 1,
              subjectId
            )
          );
        }
        if (qs.length) return qs;
      }
    }

    // 3. Structured text / Markdown question blocks (e.g. "1. 题干...\nA. ...\nB. ...\n答案：A\n解析：..." or "问：...\n答：...")
    const blocks = trimmed.split(/\n(?=(?:\d+[\.、\)）]\s*|(?:第\d+题|问[:：]|Q\d+[:：.])))/);
    const questions = [];
    blocks.forEach((blk) => {
      const bLines = blk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (bLines.length < 2) return;
      const hasAns = bLines.some((l) => /^(?:参考)?答案[:：]|^答[:：]/.test(l));
      if (!hasAns) return;

      let stemLines = [];
      let opts = [];
      let ans = "";
      let exp = "";
      let mode = "stem";

      bLines.forEach((line) => {
        const optM = line.match(/^([A-F])[\.、\)）\s]+(.+)$/);
        const ansM = line.match(/^(?:参考)?答案[:：]\s*(.*)$/) || line.match(/^答[:：]\s*(.*)$/);
        const expM = line.match(/^(?:详细)?(?:解析|说明|要点)[:：]\s*(.*)$/);
        if (optM && mode !== "ans" && mode !== "exp") {
          mode = "opts";
          opts.push({ k: optM[1].toUpperCase(), t: optM[2].trim() });
        } else if (ansM) {
          mode = "ans";
          ans = ansM[1].trim();
        } else if (expM) {
          mode = "exp";
          exp = expM[1].trim();
        } else if (mode === "ans") {
          ans += (ans ? "\n" : "") + line;
        } else if (mode === "exp") {
          exp += (exp ? "\n" : "") + line;
        } else if (mode === "stem") {
          stemLines.push(line.replace(/^(?:\d+[\.、\)）]\s*|第\d+题\s*|问[:：]\s*|Q\d+[:：.]\s*)/, ""));
        }
      });

      const stem = stemLines.join("\n").trim();
      if (!stem || !ans) return;
      questions.push(normalizeImportedQuestion({ stem, opts, ans, exp }, questions.length + 1, subjectId));
    });

    return questions.filter(Boolean);
  }

  function judgePolarity(ansStr) {
    const s = String(ansStr || "").trim();
    if (/^(错|错误|不正确|不对|否|false|f|b)$/i.test(s)) return "错";
    if (/^(对|正确|是|true|t|a)$/i.test(s)) return "对";
    if (/(不正确|不对|错误)/.test(s)) return "错";
    if (/(正确|对)/.test(s) && !/错/.test(s)) return "对";
    return "";
  }

  function inferPaperSections(list) {
    const cn = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
    const sections = [];
    (list || []).forEach((q) => {
      const type = q.type || "其他";
      const num = Number(q.num);
      const score = Number(q.score) || 0;
      const last = sections[sections.length - 1];
      if (last && last.type === type && Number.isFinite(num) && num === last.range[1] + 1) {
        last.range[1] = num;
        last.totalScore = Math.round((last.totalScore + score) * 10) / 10;
        return;
      }
      const i = sections.length;
      const n = Number.isFinite(num) ? num : i + 1;
      sections.push({
        id: "sec" + (i + 1),
        title: (cn[i] || String(i + 1)) + "、" + type,
        type,
        range: [n, n],
        totalScore: score,
      });
    });
    return sections;
  }

  function normalizeImportedQuestion(raw, num, subjectId) {
    if (!raw || !raw.stem) return null;
    const opts = Array.isArray(raw.opts)
      ? raw.opts
      : Array.isArray(raw.options)
      ? raw.options.map((o) => ({ k: o.k || o.label, t: o.t || o.text }))
      : [];
    const ansStr = Array.isArray(raw.ans || raw.answer) ? (raw.ans || raw.answer).join("") : String(raw.ans || raw.answer || "").trim();
    const rawTl = String(raw.tl || raw.type || "");
    let qt = raw.qt || "";
    let tl = rawTl;

    const looksTFOpts = opts.length >= 2 && opts.every((o) => /^(对|错|正确|错误|是|否|true|false|t|f)$/i.test(String(o.t || "").trim()));
    const ansIsJudge = /^(对|错|正确|错误|不正确|不对|是|否|true|false|t|f|a|b)$/i.test(ansStr);
    if (!qt) {
      if (/单选/.test(rawTl)) qt = "single_choice";
      else if (/多选/.test(rawTl)) qt = "multiple_choice";
      else if (/判断/.test(rawTl)) qt = "true_false";
      else if (/填空/.test(rawTl)) qt = "fill_blank";
      else if (/简答|论述/.test(rawTl)) qt = "essay";
      // 对/错选项或判断式答案要先于「有选项就是选择题」，否则「答案：不正确」会被收成单选。
      else if (looksTFOpts || (ansIsJudge && opts.length < 2 && !/^[A-F]$/i.test(ansStr))) qt = "true_false";
      else if (opts.length >= 2) {
        const cleanLetters = ansStr.toUpperCase().replace(/[^A-F]/g, "");
        qt = cleanLetters.length > 1 ? "multiple_choice" : "single_choice";
      } else if (/_{2,}|（\s*）|\(\s*\)/.test(raw.stem) && ansStr.length <= 28) {
        qt = "fill_blank";
      } else {
        qt = "essay";
      }
    }

    const finalOpts = qt === "true_false" && !opts.length ? [{ k: "A", t: "对" }, { k: "B", t: "错" }] : opts;
    if (!tl) {
      tl = qt === "single_choice" ? "单选题"
        : qt === "multiple_choice" ? "多选题"
        : qt === "true_false" ? "判断题"
        : qt === "fill_blank" ? "填空题"
        : /论述/.test(rawTl) ? "论述题"
        : "简答题";
    }
    const concepts = Array.isArray(raw.cs || raw.concepts) && (raw.cs || raw.concepts).length
      ? (raw.cs || raw.concepts)
      : findLinkedConcepts(`${raw.stem} ${ansStr}`, subjectId);

    return {
      id: String(raw.id || "q_" + num),
      n: num,
      ref: raw.ref || "#" + num,
      m: raw.m || raw.module || "M1",
      qt,
      tl,
      cs: concepts,
      stem: String(raw.stem).trim(),
      opts: finalOpts,
      ans: qt === "true_false" ? (judgePolarity(ansStr) || ansStr) : ansStr,
      exp: String(raw.exp || raw.explanation || "").trim(),
      pts: Array.isArray(raw.pts || raw.points) ? (raw.pts || raw.points) : [],
    };
  }

  /* ---------- 解析模块 → 章节 → 核心知识点树 ---------- */
  function parseKnowledgeTree(rawText, subjectId, fallbackTitle) {
    const lines = String(rawText || "").split(/\r?\n/);
    const modules = [];
    let curMod = null;
    let curCh = null;
    let curPoint = null;
    let modIdx = 0;
    let chIdx = 0;
    let ptIdx = 0;

    function ensureMod(title) {
      if (!curMod) {
        modIdx++;
        curMod = { id: "mod_" + modIdx, title: title || "核心内容", summary: "", chapters: [] };
        modules.push(curMod);
      }
    }
    function ensureCh(title) {
      ensureMod();
      if (!curCh) {
        chIdx++;
        curCh = { id: "ch_" + chIdx, title: title || "基础章节", summary: "", points: [] };
        curMod.chapters.push(curCh);
      }
    }
    function flushPoint() {
      if (!curPoint) return;
      curPoint.content = curPoint.lines.join("\n").trim();
      delete curPoint.lines;
      if (!curPoint.title && curPoint.content) {
        curPoint.title = curPoint.content.split(/[：:。！？\n]/)[0].slice(0, 26);
      }
      if (curPoint.title || curPoint.content) {
        curPoint.oneLiner = extractOneLiner(curPoint.content, curPoint.title);
        curPoint.keywords = extractKeywordsFromText(curPoint.title, curPoint.content, subjectId);
        curPoint.linkedConcepts = findLinkedConcepts(`${curPoint.title} ${curPoint.content}`, subjectId);
        curCh.points.push(curPoint);
      }
      curPoint = null;
    }

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (curPoint && curPoint.lines.length) curPoint.lines.push("");
        continue;
      }

      // Level 1: # Title / 第X章 / M1–M7 / 一、
      const h1 = line.match(/^#\s+(.+)$/) || line.match(/^(第[一二三四五六七八九十百\d]+章[\s：:·\-]*.*)$/) || line.match(/^(M\d+[\s：:·\-]+.+)$/);
      if (h1) {
        flushPoint();
        modIdx++;
        curMod = { id: "mod_" + modIdx, title: h1[1].trim(), summary: "", chapters: [] };
        modules.push(curMod);
        curCh = null;
        continue;
      }

      // Level 2: ## Title / 第X节 / 一、 二、
      const h2 = line.match(/^##\s+(.+)$/) || line.match(/^(第[一二三四五六七八九十百\d]+节[\s：:·\-]*.*)$/) || line.match(/^([一二三四五六七八九十]+、\s*.+)$/);
      if (h2) {
        flushPoint();
        ensureMod(fallbackTitle || "主干模块");
        chIdx++;
        curCh = { id: "ch_" + chIdx, title: h2[1].trim(), summary: "", points: [] };
        curMod.chapters.push(curCh);
        continue;
      }

      // Level 3: ### Point OR bold heading OR "术语：解释" bullet
      const h3 = line.match(/^###+\s+(.+)$/);
      if (h3) {
        flushPoint();
        ensureCh();
        ptIdx++;
        curPoint = { id: "pt_" + ptIdx, title: h3[1].trim(), lines: [] };
        continue;
      }

      const bulletDef = line.match(/^(?:[\-\*•]|\d+[\.、\)）])\s*(?:\*\*([^*]{2,28})\*\*|([^：:\n]{2,22})[：:])\s*(.*)$/);
      if (bulletDef) {
        flushPoint();
        ensureCh();
        ptIdx++;
        const ptTitle = (bulletDef[1] || bulletDef[2] || "").trim();
        const ptRest = (bulletDef[3] || "").trim();
        curPoint = { id: "pt_" + ptIdx, title: ptTitle, lines: ptRest ? [ptRest] : [] };
        continue;
      }

      // Regular paragraph line
      ensureCh();
      if (!curPoint) {
        ptIdx++;
        curPoint = { id: "pt_" + ptIdx, title: "", lines: [line] };
      } else {
        curPoint.lines.push(line);
      }
    }
    flushPoint();

    // Remove empty chapters/modules and compute grounded summaries
    const cleaned = modules
      .map((m) => {
        m.chapters = (m.chapters || []).filter((c) => c.points && c.points.length);
        m.chapters.forEach((c) => {
          c.summary = `包含 ${c.points.length} 个知识点：${c.points.slice(0, 4).map((p) => p.title).join("、")}${c.points.length > 4 ? " 等" : ""}。`;
        });
        const totalPts = m.chapters.reduce((a, c) => a + c.points.length, 0);
        m.summary = `共 ${m.chapters.length} 节、${totalPts} 个知识点：${m.chapters.slice(0, 3).map((c) => c.title).join("、")}。`;
        return m;
      })
      .filter((m) => m.chapters.length > 0);

    return cleaned;
  }

  /**
   * 完整流水线分析（步骤 1–8）：返回可编辑、可核对的预览草稿对象
   */
  function analyzeRawMaterial({ rawText, fileName, explicitSubjectId, explicitType, explicitTitle }) {
    const cleanRaw = String(rawText || "").trim();
    const detectedSub = detectSubject(cleanRaw, fileName);
    const subjectId = explicitSubjectId || detectedSub.subjectId || "";
    const parsedQuestions = parseQuestionsFromRaw(cleanRaw, subjectId || "llm");
    const detectedType = explicitType || detectMaterialType(cleanRaw, fileName, parsedQuestions.length);

    const baseTitle =
      (explicitTitle && explicitTitle.trim()) ||
      (fileName ? fileName.replace(/\.[^.]+$/, "") : "") ||
      (cleanRaw.split(/\r?\n/).find((l) => l.trim()) || "未命名学习资料").replace(/^#+\s*/, "").slice(0, 26);

    const modules = parseKnowledgeTree(cleanRaw, subjectId || "llm", baseTitle);
    const unitCount = modules.reduce((acc, m) => acc + m.chapters.reduce((a, c) => a + c.points.length, 0), 0);

    const allKeywords = [];
    modules.forEach((m) => m.chapters.forEach((c) => c.points.forEach((p) => (p.keywords || []).forEach((k) => {
      if (!allKeywords.includes(k) && allKeywords.length < 6) allKeywords.push(k);
    }))));

    const typeMeta = MATERIAL_TYPES.find((t) => t.id === detectedType) || MATERIAL_TYPES[0];
    const summary = unitCount > 0 && parsedQuestions.length > 0
      ? `${modules.length} 模块 / ${unitCount} 知识点 / ${parsedQuestions.length} 题，${extractOneLiner(cleanRaw, baseTitle)}`
      : parsedQuestions.length > 0
      ? `共提取 ${parsedQuestions.length} 道练习题（${[...new Set(parsedQuestions.map((q) => q.tl))].join(" / ")}）。`
      : `共提取 ${modules.length} 模块、${unitCount} 个知识点：${extractOneLiner(cleanRaw, baseTitle)}`;

    return {
      title: baseTitle,
      sourceFileName: fileName || "",
      detectedSubject: detectedSub,
      subjectId,
      materialType: detectedType,
      category: typeMeta.category,
      summary,
      keywords: allKeywords,
      modules,
      unitCount,
      questions: parsedQuestions,
      questionCount: parsedQuestions.length,
      rawContent: cleanRaw,
    };
  }

  /**
   * 落地保存草稿（步骤 9–12）：自动注册到书架、进度、折叠、原位返回与云端同步
   */
  function commitMaterial(draft, existingId) {
    const id = existingId || ("m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
    const typeMeta = MATERIAL_TYPES.find((t) => t.id === draft.materialType) || MATERIAL_TYPES[0];
    const modules = Array.isArray(draft.modules) ? draft.modules : [];
    const unitCount = modules.reduce((acc, m) => acc + (m.chapters || []).reduce((a, c) => a + (c.points || []).length, 0), 0);
    const questions = Array.isArray(draft.questions) ? draft.questions : [];

    // Prepare bankData compatible with ExamAccount.normalizeBank
    let bankData = null;
    if (questions.length > 0) {
      if (draft.materialType === "paper") {
        const paperQuestions = questions.map((q, idx) => ({
          num: idx + 1,
          type: q.tl || "单选题",
          score: q.score || 2,
          stem: q.stem,
          options: (q.opts || []).map((o) => ({ label: o.k, text: o.t })),
          answer: q.qt === "multiple_choice" ? String(q.ans || "").split("") : (q.qt === "single_choice" ? [q.ans] : q.ans),
          explanation: q.exp || "",
          points: q.pts || [],
        }));
        bankData = {
          sections: inferPaperSections(paperQuestions),
          questions: paperQuestions,
        };
      } else {
        const modList = modules.length
          ? modules.map((m, idx) => ({ id: "M" + (idx + 1), short: `M${idx + 1} ${m.title.slice(0, 8)}`, name: m.title }))
          : [{ id: "M1", short: "M1 全部", name: draft.title }];
        bankData = {
          id: "mat_" + id,
          name: draft.title,
          modules: modList,
          questions,
        };
      }
    }

    const fullObj = {
      id,
      subjectId: draft.subjectId,
      title: draft.title,
      materialType: draft.materialType,
      category: typeMeta.category,
      color: draft.color || "sage",
      summary: draft.summary || "",
      keywords: draft.keywords || [],
      sourceFileName: draft.sourceFileName || "",
      modules,
      unitCount,
      questionCount: questions.length,
      bankData,
      rawContent: draft.rawContent || "",
    };

    return StudyCore.Library.saveCustomMaterial(fullObj);
  }

  window.MaterialPipeline = {
    MATERIAL_TYPES,
    readUploadedFile,
    analyzeRawMaterial,
    commitMaterial,
  };
})();
