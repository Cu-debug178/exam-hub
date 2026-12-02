/**
 * 按现有模拟卷的卷面从题库抽一套新卷。
 *
 * 卷面（题型顺序、每段题量、每题分值、分段标题）只从目录里的 paper 读取，
 * 不在这里写死 20/4/4/6/4/3。题目只来自同科目 kind 为 bank 的题库，以及调用方
 * 传入的自定义题库。产出的 bankData 与 data/llm-mock-01.js 同形（sections + questions），
 * 交给 ExamAccount.normalizeBank 后，exam.html 的做题 / 背题 / 刷题不用改就能整卷使用。
 *
 * 默认避开权威卷里已经出现的题干：题库去掉这些题之后仍然够组卷，新卷才不会只是把原卷打乱。
 * 某一题型在去掉之后不够时，才允许用回原卷题目，避免组不出整卷。
 * 本文件不写进度、不改权威卷；调用方负责把结果存进自定义资料。
 */
(function (root) {
  "use strict";

  const CN = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  const SOURCE_MARK = "paper-gen";

  function exams() {
    return (root.EXAM_CATALOG && root.EXAM_CATALOG.exams) || [];
  }

  function round1(n) {
    return Math.round((Number(n) || 0) * 10) / 10;
  }

  function formatScore(n) {
    const x = round1(n);
    if (Math.abs(x - Math.round(x)) < 1e-6) return String(Math.round(x));
    return String(x);
  }

  function stemKey(s) {
    return String(s || "").toLowerCase().replace(/\s+/g, "");
  }

  function rngFromSeed(seed) {
    let a = (Number(seed) || 1) >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(arr, rng) {
    const rand = typeof rng === "function" ? rng : Math.random;
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  /**
   * 题库题型名不统一：721 用「单选题」，109 简答用「概念定义类」等七类且 qt 为 essay。
   * 卷面只认模拟卷那六种分段名，论述必须先于简答，避免论述被收进简答。
   */
  function paperTypeOf(q) {
    if (!q || typeof q !== "object") return "";
    const tl = String(q.tl || q.type || "");
    if (/论述/.test(tl)) return "论述题";
    if (/简答|问答/.test(tl)) return "简答题";
    if (/多选|多项选择/.test(tl) || q.qt === "multiple_choice") return "多选题";
    if (/单选|单项选择/.test(tl) || q.qt === "single_choice") return "单选题";
    if (/填空/.test(tl) || q.qt === "fill_blank") return "填空题";
    if (/判断|是非/.test(tl) || q.qt === "true_false") return "判断题";
    if (q.qt === "essay") return "简答题";
    return "";
  }

  function rawAnswer(q) {
    if (q.ans != null && q.ans !== "") return q.ans;
    if (q.answer != null && q.answer !== "") return q.answer;
    return "";
  }

  function answerString(q) {
    const raw = rawAnswer(q);
    if (Array.isArray(raw)) return raw.map((x) => String(x == null ? "" : x)).join("");
    return String(raw == null ? "" : raw).trim();
  }

  function usable(q) {
    if (!q || !String(q.stem || "").trim()) return false;
    if (!paperTypeOf(q)) return false;
    return answerString(q).length > 0;
  }

  function richness(q) {
    return answerString(q).length + String(q.exp || q.explanation || "").length;
  }

  function formFromPaper(raw) {
    const sections = Array.isArray(raw && raw.sections) ? raw.sections : [];
    const questions = Array.isArray(raw && raw.questions) ? raw.questions : [];
    return sections.map((sec, i) => {
      const range = Array.isArray(sec.range) ? sec.range : [];
      const a = Number(range[0]);
      const b = Number(range[1]);
      const inRange = questions
        .filter((q) => q && Number(q.num) >= a && Number(q.num) <= b)
        .slice()
        .sort((x, y) => Number(x.num) - Number(y.num));
      const count = inRange.length || (Number.isFinite(a) && Number.isFinite(b) ? b - a + 1 : 0);
      const scores = inRange.map((q) => Number(q.score) || 0);
      const scoreEach = scores.length
        ? scores[0]
        : count
          ? round1((Number(sec.totalScore) || 0) / count)
          : 0;
      return {
        id: sec.id || "sec" + (i + 1),
        title: sec.title || (CN[i] || String(i + 1)) + "、" + (sec.type || ""),
        type: sec.type || "",
        count,
        scoreEach,
        scores: scores.length === count ? scores : new Array(count).fill(scoreEach),
      };
    }).filter((sec) => sec.type && sec.count > 0 && sec.scoreEach > 0);
  }

  function templateMeta(subjectId) {
    const own = exams().find((e) => e && e.kind === "paper" && e.subjectId === subjectId);
    if (own) return own;
    return exams().find((e) => e && e.kind === "paper") || null;
  }

  function catalogBankRaws(subjectId, templateId) {
    const raws = [];
    exams().forEach((e) => {
      if (!e || e.subjectId !== subjectId || e.kind !== "bank" || e.id === templateId) return;
      const raw = root.EXAM_BANKS && root.EXAM_BANKS[e.id];
      if (raw) raws.push(raw);
    });
    return raws;
  }

  function addToPools(pools, q) {
    if (!usable(q)) return;
    const type = paperTypeOf(q);
    const key = stemKey(q.stem);
    if (!pools.byStem.has(key)) pools.byStem.set(key, q);
    else if (richness(q) > richness(pools.byStem.get(key))) pools.byStem.set(key, q);
    if (!pools.types.has(type)) pools.types.set(type, []);
    pools.types.get(type).push(key);
  }

  function buildPools(raws) {
    const pools = { byStem: new Map(), types: new Map() };
    (raws || []).forEach((raw) => {
      const list = raw && Array.isArray(raw.questions) ? raw.questions : [];
      list.forEach((q) => addToPools(pools, q));
    });
    pools.types.forEach((keys, type) => {
      const seen = new Set();
      pools.types.set(type, keys.filter((key) => {
        if (seen.has(key)) return false;
        seen.add(key);
        const q = pools.byStem.get(key);
        return q && paperTypeOf(q) === type;
      }));
    });
    return pools;
  }

  function poolList(pools, type, blocked) {
    const keys = pools.types.get(type) || [];
    const out = [];
    keys.forEach((key) => {
      if (blocked && blocked.has(key)) return;
      const q = pools.byStem.get(key);
      if (q) out.push(q);
    });
    return out;
  }

  function sampleSpread(list, count, rng) {
    const groups = new Map();
    list.forEach((q) => {
      const key = q.m || q.group || "_";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(q);
    });
    const keys = shuffle([...groups.keys()], rng);
    keys.forEach((key) => groups.set(key, shuffle(groups.get(key), rng)));
    const picked = [];
    let progressed = true;
    while (picked.length < count && progressed) {
      progressed = false;
      keys.forEach((key) => {
        if (picked.length >= count) return;
        const group = groups.get(key);
        if (group && group.length) {
          picked.push(group.pop());
          progressed = true;
        }
      });
    }
    return picked;
  }

  function cloneOptions(q) {
    const raw = Array.isArray(q.opts) ? q.opts : Array.isArray(q.options) ? q.options : [];
    return raw.filter((o) => o && typeof o === "object").map((o) => ({
      label: String(o.k || o.label || "").trim(),
      text: String(o.t || o.text || ""),
    })).filter((o) => o.label);
  }

  function judgeWrong(token) {
    const s = String(token == null ? "" : token).trim();
    if (/^(错|错误|不正确|不对|否|false|f)$/i.test(s)) return true;
    if (s === "B" || s === "b") return true;
    return false;
  }

  function toPaperQuestion(q, num, type, score) {
    let options = cloneOptions(q);
    let answer;
    if (type === "判断题") {
      const wrong = judgeWrong(Array.isArray(rawAnswer(q)) ? rawAnswer(q)[0] : rawAnswer(q));
      if (options.length < 2) options = [{ label: "A", text: "对" }, { label: "B", text: "错" }];
      const want = wrong ? "错" : "对";
      const hit = options.find((o) => o.text === want) || options.find((o) => (wrong ? o.label === "B" : o.label === "A"));
      answer = [hit ? hit.label : (wrong ? "B" : "A")];
    } else if (type === "单选题" || type === "多选题") {
      const letters = answerString(q).toUpperCase().replace(/[^A-Z]/g, "").split("");
      const uniq = [...new Set(letters)];
      answer = type === "单选题" ? uniq.slice(0, 1) : uniq;
    } else {
      answer = answerString(q);
      options = [];
    }
    const points = Array.isArray(q.pts) ? q.pts : Array.isArray(q.points) ? q.points : [];
    const built = {
      num,
      type,
      score: round1(score),
      stem: String(q.stem),
      options,
      answer,
      explanation: String(q.exp || q.explanation || ""),
      points: points.slice(),
    };
    if (type === "填空题" && Array.isArray(q.accept) && q.accept.length) built.accept = q.accept.slice();
    return built;
  }

  function draw(form, pools, rng, blocked) {
    const questions = [];
    const sections = [];
    let num = 1;
    form.forEach((sec, i) => {
      const pool = poolList(pools, sec.type, blocked);
      const picked = sampleSpread(pool, sec.count, rng);
      if (picked.length < sec.count) return;
      const start = num;
      let total = 0;
      picked.forEach((q, idx) => {
        const score = sec.scores && sec.scores[idx] != null ? sec.scores[idx] : sec.scoreEach;
        questions.push(toPaperQuestion(q, num, sec.type, score));
        total += Number(score) || 0;
        num += 1;
      });
      sections.push({
        id: sec.id || "sec" + (i + 1),
        title: sec.title || (CN[i] || String(i + 1)) + "、" + sec.type,
        type: sec.type,
        range: [start, num - 1],
        totalScore: round1(total),
      });
    });
    return { sections, questions };
  }

  function covers(drawn, form) {
    if (!drawn || drawn.sections.length !== form.length) return false;
    return form.every((sec, i) => drawn.sections[i] && drawn.sections[i].type === sec.type && drawn.questions.filter((q) => q.type === sec.type).length === sec.count);
  }

  function templateStems(raw) {
    const set = new Set();
    const list = raw && Array.isArray(raw.questions) ? raw.questions : [];
    list.forEach((q) => {
      const key = stemKey(q && q.stem);
      if (key) set.add(key);
    });
    return set;
  }

  function describeForm(form) {
    const questionCount = form.reduce((sum, sec) => sum + sec.count, 0);
    const totalScore = round1(form.reduce((sum, sec) => sum + sec.scores.reduce((a, s) => a + (Number(s) || 0), 0), 0));
    return { questionCount, totalScore };
  }

  function plan(subjectId, opt) {
    const options = opt || {};
    const template = templateMeta(subjectId);
    if (!template) return { ok: false, reason: "还没有可作为卷面的模拟卷。" };
    const rawPaper = root.EXAM_BANKS && root.EXAM_BANKS[template.id];
    if (!rawPaper) return { ok: false, reason: "模拟卷数据还没载入。" };
    const form = formFromPaper(rawPaper);
    if (!form.length) return { ok: false, reason: "这套模拟卷没有可用的分段。" };
    const raws = catalogBankRaws(subjectId, template.id).concat(Array.isArray(options.extraRaws) ? options.extraRaws : []);
    const pools = buildPools(raws);
    const missing = form.filter((sec) => poolList(pools, sec.type, null).length < sec.count).map((sec) => sec.type);
    if (missing.length) {
      return {
        ok: false,
        reason: "题库不足以组成与「" + (template.shortLabel || template.title) + "」相同的卷面（缺少" + missing.join("、") + "）。",
        missing,
        templateId: template.id,
        templateTitle: template.title,
        subjectId: subjectId || "",
      };
    }
    const totals = describeForm(form);
    return {
      ok: true,
      reason: "",
      subjectId: subjectId || "",
      templateId: template.id,
      templateTitle: template.title,
      form: form.map((sec) => ({
        type: sec.type,
        title: sec.title,
        count: sec.count,
        scoreEach: sec.scoreEach,
      })),
      questionCount: totals.questionCount,
      totalScore: totals.totalScore,
    };
  }

  function generate(subjectId, opt) {
    const options = opt || {};
    const preview = plan(subjectId, options);
    if (!preview.ok) return preview;
    const template = templateMeta(subjectId);
    const rawPaper = root.EXAM_BANKS && root.EXAM_BANKS[template.id];
    const form = formFromPaper(rawPaper);
    const raws = catalogBankRaws(subjectId, template.id).concat(Array.isArray(options.extraRaws) ? options.extraRaws : []);
    const pools = buildPools(raws);
    const rng = typeof options.rng === "function"
      ? options.rng
      : options.seed != null
        ? rngFromSeed(options.seed)
        : Math.random;
    let drawn = draw(form, pools, rng, templateStems(rawPaper));
    let avoidedTemplate = true;
    if (!covers(drawn, form)) {
      drawn = draw(form, pools, rng, null);
      avoidedTemplate = false;
    }
    if (!covers(drawn, form)) {
      return { ok: false, reason: "题库不足以组成整卷。" };
    }
    const totalScore = round1(drawn.sections.reduce((sum, sec) => sum + (Number(sec.totalScore) || 0), 0));
    return Object.assign({}, preview, {
      ok: true,
      avoidedTemplate,
      totalScore,
      questionCount: drawn.questions.length,
      bankData: {
        sections: drawn.sections,
        questions: drawn.questions,
      },
    });
  }

  function toMaterial(result, opt) {
    const options = opt || {};
    const serial = Math.max(1, Math.floor(Number(options.serial) || 1));
    const id = options.id || ("g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
    const bits = (result.form || []).map((sec) => sec.type.replace(/题$/, "") + " " + sec.count);
    return {
      id,
      subjectId: options.subjectId || result.subjectId,
      title: "模拟卷 · 第 " + String(serial).padStart(2, "0") + " 套",
      materialType: "paper",
      category: "模拟试卷",
      color: options.color || "ochre",
      summary: bits.join(" / ") + "，共 " + formatScore(result.totalScore) + " 分。按「" + (result.templateTitle || "模拟卷") + "」的卷面从题库抽取。",
      keywords: [result.questionCount + " 题", formatScore(result.totalScore) + " 分", "题库抽卷"],
      sourceFileName: SOURCE_MARK,
      modules: [],
      unitCount: 0,
      questionCount: result.bankData.questions.length,
      totalScore: result.totalScore,
      bankData: result.bankData,
      templateExamId: result.templateId,
      rawContent: "",
    };
  }

  root.PaperGen = {
    SOURCE_MARK,
    formatScore,
    formFromPaper,
    plan,
    generate,
    toMaterial,
    rngFromSeed,
  };
})(typeof window !== "undefined" ? window : globalThis);
