/**
 * 刷题会话三层：SessionSpec / SessionStrategy / QuizRunner。
 *
 * 题库 JSON、本地进度与错题结构都不在这里改。本文件只决定「这一组题从哪来」
 * 以及「做完后完成页给哪些按钮」。QuizRunner 不判断 topic / random，
 * 只向当前 mode 对应的策略要题目和按钮；按钮带 nextSpec 或 exit。
 *
 * 为什么完成页动作放在策略里：按考点刷题以前和随机抽题共用 rebuildQueue，
 * 做完一整考点仍显示「再来一组」。考点策略自己决定下一考点，随机策略才排除刚做过的题再抽。
 *
 * 扩展：模拟卷已是 paper；收藏、间隔重复等以后调用 registerStrategy(mode, strategy) 即可。
 * strategy = { buildQuestions(spec, bank, userProgress), getCompletionActions(spec, result, bank) }
 */
(function (root) {
  "use strict";

  /**
   * @typedef {Object} SessionSpec
   * @property {'random'|'topic'|'wrong'|'type'|'module'|'keyword'|'filtered'|'sequence'|'paper'|'single'} mode
   * @property {string} subjectId
   * @property {string} examId
   * @property {'do'|'study'|'drill'} [view]  页面三模式，和抽题策略正交
   * @property {number} [count]
   * @property {string[]} [excludeIds]        随机再来一组要避开的题
   * @property {string} [topicId]             考点名（题库 concepts 里的字符串）
   * @property {'all'|'topic'} [scope]
   * @property {string[]} [questionIds]       本轮错题重刷等固定题单
   * @property {string} [questionId]
   * @property {string} [moduleId]
   * @property {string} [type]
   * @property {string} [keyword]
   * @property {boolean} [onlyMistakes]
   * @property {boolean} [shuffle]            考点内打乱顺序，不改变「下一考点」
   * @property {boolean} [continueTopic]      重刷考点错题之后仍回到考点推进
   *
   * @typedef {Object} CompletionAction
   * @property {string} label
   * @property {boolean} primary
   * @property {SessionSpec} [nextSpec]
   * @property {{kind: string, which?: string, href?: string, replace?: boolean}} [exit]
   */

  const strategies = Object.create(null);
  let navigationProvider = function () { return {}; };

  function setNavigation(fn) {
    if (typeof fn === "function") navigationProvider = fn;
  }

  function navigation() {
    try {
      return navigationProvider() || {};
    } catch (err) {
      return {};
    }
  }

  function registerStrategy(mode, strategy) {
    if (!mode || !strategy || typeof strategy.buildQuestions !== "function" || typeof strategy.getCompletionActions !== "function") {
      throw new Error("strategy needs buildQuestions and getCompletionActions");
    }
    strategies[mode] = strategy;
  }

  function strategyFor(mode) {
    return strategies[mode] || strategies.sequence;
  }

  function normalizeCount(raw) {
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1) return 999;
    return n >= 999 ? 999 : n;
  }

  function shuffle(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  function baseSpec(input) {
    const count = normalizeCount(input.count);
    return {
      subjectId: input.subjectId || "",
      examId: input.examId || "",
      view: input.view || "do",
      moduleId: input.moduleId || "",
      type: input.type || "",
      topicId: input.topicId || "",
      keyword: String(input.keyword || "").trim(),
      count: count,
      bankKind: input.bankKind || "",
      questionCount: Number(input.questionCount) || 0,
      defaultCount: normalizeCount(input.defaultCount != null ? input.defaultCount : count),
      catalogCount: normalizeCount(input.catalogCount != null ? input.catalogCount : (input.defaultCount != null ? input.defaultCount : count)),
      onlyMistakes: !!input.onlyMistakes,
      shuffle: false,
      excludeIds: Array.isArray(input.excludeIds) ? input.excludeIds.map(String) : [],
      questionIds: Array.isArray(input.questionIds) ? input.questionIds.map(String) : undefined,
      questionId: input.questionId ? String(input.questionId) : "",
      continueTopic: !!input.continueTopic,
      scope: input.scope === "topic" ? "topic" : "all",
    };
  }

  /**
   * 把筛选条件收成一种策略。
   * 考点且题量为全部时固定走 topic：账号里的「默认随机」只决定考点内要不要打乱，
   * 不能再把完成页退回随机抽题的「再来一组」。
   */
  function specFromFilters(input) {
    const src = input || {};
    const spec = baseSpec(src);
    // 单题深链。固定题单（重刷）由 pinQuestions 直接产生，不经过这里。
    if (spec.questionId) {
      return Object.assign({}, spec, {
        mode: "single",
        shuffle: !!src.random,
        questionIds: spec.questionIds && spec.questionIds.length ? spec.questionIds : [spec.questionId],
      });
    }
    if (spec.onlyMistakes) {
      return Object.assign({}, spec, {
        mode: "wrong",
        scope: spec.topicId ? "topic" : "all",
        shuffle: !!src.random,
      });
    }
    if (spec.topicId && spec.count >= 999) {
      return Object.assign({}, spec, {
        mode: "topic",
        count: 999,
        shuffle: !!src.random,
        excludeIds: [],
        scope: "topic",
      });
    }
    if (src.random) {
      // count >= 999 表示整库打乱，不能退回默认抽题量。
      return Object.assign({}, spec, { mode: "random", count: spec.count, shuffle: true });
    }
    const parts = [spec.moduleId, spec.type, spec.keyword, spec.topicId].filter(Boolean);
    if (parts.length > 1) return Object.assign({}, spec, { mode: "filtered" });
    if (spec.type) return Object.assign({}, spec, { mode: "type" });
    if (spec.moduleId) return Object.assign({}, spec, { mode: "module" });
    if (spec.keyword) return Object.assign({}, spec, { mode: "keyword" });
    if (spec.topicId) return Object.assign({}, spec, { mode: "filtered" });
    const fullPaper = spec.bankKind === "paper" && (spec.count >= 999 || (spec.questionCount > 0 && spec.count >= spec.questionCount));
    if (fullPaper) {
      return Object.assign({}, spec, { mode: "paper", count: spec.questionCount || spec.count });
    }
    return Object.assign({}, spec, { mode: "sequence" });
  }

  /** 去掉固定题单后，按剩余筛选重新归类。单题页的「再来一组」走这里。 */
  function unpinned(spec) {
    return specFromFilters({
      subjectId: spec.subjectId,
      examId: spec.examId,
      view: spec.view,
      moduleId: spec.moduleId,
      type: spec.type,
      topicId: spec.topicId,
      keyword: spec.keyword,
      onlyMistakes: !!spec.onlyMistakes,
      random: spec.mode === "random" || !!spec.shuffle,
      count: spec.count,
      bankKind: spec.bankKind,
      questionCount: spec.questionCount,
      defaultCount: spec.defaultCount,
      catalogCount: spec.catalogCount,
    });
  }

  function pinQuestions(spec, ids) {
    const clean = (ids || []).map(String).filter(Boolean);
    const base = spec || specFromFilters({});
    return Object.assign({}, base, {
      mode: "single",
      questionId: clean.length === 1 ? clean[0] : "",
      questionIds: clean,
    });
  }

  function specToSearch(spec, opt) {
    const options = opt || {};
    const q = new URLSearchParams();
    q.set("id", spec.examId || "");
    q.set("mode", spec.view || "do");
    if (spec.moduleId) q.set("module", spec.moduleId);
    if (spec.type) q.set("type", spec.type);
    if (spec.topicId) q.set("concept", spec.topicId);
    if (spec.keyword) q.set("keyword", spec.keyword);
    if (spec.onlyMistakes || spec.mode === "wrong") q.set("onlyMistakes", "1");
    if (spec.mode === "random" || spec.shuffle) q.set("random", "1");
    const catalog = options.catalogCount != null ? normalizeCount(options.catalogCount) : null;
    const forceCount = !!options.forceCount;
    if (spec.count != null && (forceCount || catalog == null || spec.count !== catalog)) {
      q.set("count", spec.count >= 999 ? "all" : String(spec.count));
    }
    if (spec.mode === "single") {
      const qid = spec.questionId || (Array.isArray(spec.questionIds) && spec.questionIds.length === 1 ? spec.questionIds[0] : "");
      if (qid) q.set("qid", qid);
    }
    if (options.ret) q.set("ret", options.ret);
    if (options.idx > 0) q.set("idx", String(options.idx));
    return q;
  }

  function matchBase(q, spec, topicOverride) {
    if (!q || typeof q !== "object") return false;
    if (spec.moduleId && q.group !== spec.moduleId) return false;
    if (spec.type && q.tl !== spec.type) return false;
    const concepts = Array.isArray(q.concepts) ? q.concepts : [];
    const topicId = topicOverride != null ? topicOverride : spec.topicId;
    if (topicId && concepts.indexOf(topicId) < 0) return false;
    const kw = String(spec.keyword || "").trim().toLowerCase();
    if (kw) {
      const optText = (Array.isArray(q.opts) ? q.opts : []).map(function (o) { return (o && o.t) || ""; }).join(" ");
      const hay = ((q.stem || "") + " " + optText + " " + concepts.join(" ") + " " + (q.ref || "") + " " + (q.ans || "")).toLowerCase();
      if (hay.indexOf(kw) < 0) return false;
    }
    return true;
  }

  function collect(bank, spec, predicate, topicOverride) {
    const out = [];
    const questions = (bank && bank.questions) || [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      if (!matchBase(q, spec, topicOverride)) continue;
      if (predicate && !predicate(q)) continue;
      out.push(q);
    }
    return out;
  }

  function slicePool(spec, bank, predicate) {
    let list = collect(bank, spec, predicate);
    if (spec.shuffle) list = shuffle(list);
    if (spec.count < 999) list = list.slice(0, spec.count);
    return list;
  }

  /**
   * 随机抽题。先从没用过的题里抽；剩余不够一整组时，再用本题库（含刚做过的）补满。
   * 有模块/题型/关键词/考点约束时，补题仍留在这组约束里，不把别的范围混进来。
   */
  function drawRandom(pool, count, excludeIds) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (!pool.length || n <= 0) return [];
    const need = Math.min(n, pool.length);
    const exclude = new Set(excludeIds || []);
    const fresh = [];
    const used = [];
    pool.forEach(function (q) {
      if (!q) return;
      if (exclude.has(String(q.id))) used.push(q);
      else fresh.push(q);
    });
    const picked = shuffle(fresh).slice(0, need);
    if (picked.length < need) {
      const have = new Set(picked.map(function (q) { return String(q.id); }));
      const fill = shuffle(used.filter(function (q) { return !have.has(String(q.id)); }));
      for (let i = 0; i < fill.length && picked.length < need; i++) picked.push(fill[i]);
    }
    return picked;
  }

  function topicOrder(bank, spec) {
    const seen = new Set();
    const ordered = [];
    const push = function (name) {
      if (!name || seen.has(name)) return;
      seen.add(name);
      ordered.push(String(name));
    };
    const sid = (spec && spec.subjectId) || "llm";
    const guide = (typeof root !== "undefined" && root.EXAM_GUIDES && root.EXAM_GUIDES[sid])
      || (sid === "llm" && typeof root !== "undefined" && root.LLM_GUIDE)
      || null;
    if (guide && Array.isArray(guide.concepts)) {
      guide.concepts.forEach(function (c) {
        if (typeof c === "string") push(c);
        else if (c) push(c.name || c.id || "");
      });
    }
    if (guide && Array.isArray(guide.taxonomy)) {
      guide.taxonomy.forEach(function (mod) {
        (mod.branches || []).forEach(function (br) {
          (br.concepts || []).forEach(push);
        });
      });
    }
    ((bank && bank.questions) || []).forEach(function (q) {
      (Array.isArray(q && q.concepts) ? q.concepts : []).forEach(push);
    });
    return ordered;
  }

  function nextTopicName(spec, bank) {
    const order = topicOrder(bank, spec);
    const counts = Object.create(null);
    ((bank && bank.questions) || []).forEach(function (q) {
      (Array.isArray(q && q.concepts) ? q.concepts : []).forEach(function (name) {
        if (!matchBase(q, spec, name)) return;
        counts[name] = (counts[name] || 0) + 1;
      });
    });
    const present = order.filter(function (name) { return counts[name]; });
    const idx = present.indexOf(spec.topicId);
    if (idx < 0) return null;
    return present[idx + 1] || null;
  }

  function cameFromTopicList(ctx) {
    if (!ctx) return false;
    const blob = String(ctx.sourcePage || "") + " " + String(ctx.sourceUrl || "");
    return /guide\.html|short-handbook\.html|material\.html/.test(blob);
  }

  function topicListExit() {
    const nav = navigation();
    if (cameFromTopicList(nav.returnCtx)) {
      return { kind: "return-origin", which: "current" };
    }
    return {
      kind: "href",
      href: nav.topicsListUrl || nav.fallbackCourseUrl || "guide.html?book=concepts",
    };
  }

  function withChrome(actions, opts) {
    const keepPrimary = !!(opts && opts.keepPrimary);
    const suppressOrigin = !!(opts && opts.suppressOrigin);
    const nav = navigation();
    const hasOrigin = !!(nav.returnCtx && !suppressOrigin);
    const chrome = [];
    if (hasOrigin) {
      chrome.push({
        label: "← " + (nav.returnCtx.sourceLabel || "返回原位置"),
        primary: !keepPrimary,
        exit: { kind: "return-origin", which: "current" },
      });
    }
    if (nav.rootReturnCtx && nav.returnCtx && nav.rootReturnCtx.token !== nav.returnCtx.token) {
      chrome.push({
        label: "返回最初手册",
        primary: false,
        exit: { kind: "return-origin", which: "root" },
      });
    }
    const body = actions.map(function (a) {
      return {
        label: a.label,
        primary: keepPrimary ? !!a.primary : (!hasOrigin && !!a.primary),
        nextSpec: a.nextSpec,
        exit: a.exit,
      };
    });
    return keepPrimary ? body.concat(chrome) : chrome.concat(body);
  }

  function copyForward(spec, extra) {
    return Object.assign({}, spec, extra || {});
  }

  function cloneResume(spec) {
    const copy = copyForward(spec, {});
    if (Array.isArray(spec.excludeIds)) copy.excludeIds = spec.excludeIds.slice();
    if (Array.isArray(spec.questionIds)) copy.questionIds = spec.questionIds.slice();
    if (spec.resumeSpec) copy.resumeSpec = cloneResume(spec.resumeSpec);
    return copy;
  }

  /**
   * 「重刷错题」是临时题单。做完后的「再来一组」要回到进入重刷之前的策略，
   * 而不是把会话永久改成错题本。resumeSpec 只留在内存里，不写进 URL。
   */
  function retryWrongAction(spec, result, label) {
    if (!result || !result.wrongIds || !result.wrongIds.length) return null;
    const resume = copyForward(spec, {
      questionIds: undefined,
      questionId: "",
      excludeIds: [],
      resumeSpec: undefined,
      continueTopic: false,
    });
    return {
      label: label,
      primary: false,
      nextSpec: copyForward(spec, {
        mode: "single",
        questionIds: result.wrongIds.slice(),
        questionId: result.wrongIds.length === 1 ? String(result.wrongIds[0]) : "",
        resumeSpec: resume,
        continueTopic: false,
        excludeIds: [],
      }),
    };
  }

  /**
   * 「再来一组」是这些模式的主操作，即使是从书架或手册进来的也保持主按钮。
   * 错题本传入 yieldToReturn：从错题集进来时，返回错题集仍是主按钮。
   */
  function repeatActions(spec, result, mutateNext, opts) {
    const actions = [];
    const next = copyForward(spec, { questionIds: undefined, questionId: "", excludeIds: [] });
    if (mutateNext) mutateNext(next, result);
    actions.push({ label: "再来一组", primary: true, nextSpec: next });
    const retry = retryWrongAction(spec, result, "重刷错题 (" + ((result && result.wrongIds) || []).length + ")");
    if (retry && result.wrongIds.length) actions.push(retry);
    const yieldToReturn = !!(opts && opts.yieldToReturn);
    return withChrome(actions, { keepPrimary: !yieldToReturn });
  }

  function topicActions(spec, result, bank) {
    const actions = [];
    const nextName = nextTopicName(spec, bank);
    if (nextName) {
      actions.push({
        label: "下一考点：" + nextName,
        primary: true,
        nextSpec: copyForward(spec, {
          mode: "topic",
          topicId: nextName,
          scope: "topic",
          count: 999,
          onlyMistakes: false,
          questionIds: undefined,
          questionId: "",
          excludeIds: [],
          continueTopic: false,
          shuffle: !!spec.shuffle,
        }),
      });
    } else {
      const exit = topicListExit();
      actions.push({
        label: "全部考点已完成 · 返回考点列表",
        primary: true,
        exit: exit,
      });
    }
    const n = (result && result.wrongIds && result.wrongIds.length) || 0;
    if (n) {
      actions.push({
        label: "重刷本考点错题（" + n + " 题）",
        primary: false,
        nextSpec: copyForward(spec, {
          mode: "wrong",
          scope: "topic",
          topicId: spec.topicId,
          onlyMistakes: true,
          questionIds: result.wrongIds.slice(),
          questionId: "",
          continueTopic: true,
          excludeIds: [],
          count: 999,
        }),
      });
    }
    const primaryExit = actions[0] && actions[0].exit;
    const suppressOrigin = !!(primaryExit && primaryExit.kind === "return-origin");
    return withChrome(actions, { keepPrimary: true, suppressOrigin: suppressOrigin });
  }

  function idsFromSpec(spec, bank) {
    const ids = Array.isArray(spec.questionIds) && spec.questionIds.length
      ? spec.questionIds
      : (spec.questionId ? [spec.questionId] : []);
    const map = new Map(((bank && bank.questions) || []).map(function (q) { return [String(q && q.id), q]; }));
    return ids.map(function (id) { return map.get(String(id)); }).filter(Boolean);
  }

  registerStrategy("topic", {
    buildQuestions: function (spec, bank) {
      let list = collect(bank, spec);
      if (spec.shuffle) list = shuffle(list);
      return list;
    },
    getCompletionActions: topicActions,
  });

  registerStrategy("random", {
    buildQuestions: function (spec, bank) {
      const pool = collect(bank, spec);
      const count = spec.count >= 999 ? pool.length : spec.count;
      return drawRandom(pool, count, spec.excludeIds);
    },
    getCompletionActions: function (spec, result) {
      return repeatActions(spec, result, function (next, res) {
        next.mode = "random";
        next.shuffle = true;
        next.excludeIds = ((res && res.questionIds) || []).map(String);
        next.questionIds = undefined;
        next.questionId = "";
      });
    },
  });

  registerStrategy("wrong", {
    buildQuestions: function (spec, bank, progress) {
      if (Array.isArray(spec.questionIds) && spec.questionIds.length) return idsFromSpec(spec, bank);
      const mistakes = progress && progress.mistakes;
      return slicePool(spec, bank, function (q) { return !!(mistakes && mistakes[q.id]); });
    },
    getCompletionActions: function (spec, result, bank) {
      if (spec.continueTopic && spec.topicId) return topicActions(spec, result, bank);
      return repeatActions(spec, result, function (next) {
        next.mode = "wrong";
        next.onlyMistakes = true;
        next.scope = spec.topicId ? "topic" : (spec.scope || "all");
        next.questionIds = undefined;
        next.questionId = "";
        next.excludeIds = [];
      }, { yieldToReturn: true });
    },
  });

  registerStrategy("single", {
    buildQuestions: function (spec, bank) {
      return idsFromSpec(spec, bank);
    },
    getCompletionActions: function (spec, result) {
      const actions = [];
      const n = (result && result.wrongIds && result.wrongIds.length) || 0;
      if (n) {
        actions.push({
          label: "重刷错题 (" + n + ")",
          primary: false,
          nextSpec: copyForward(spec, {
            mode: "single",
            questionIds: result.wrongIds.slice(),
            questionId: n === 1 ? String(result.wrongIds[0]) : "",
            resumeSpec: spec.resumeSpec ? cloneResume(spec.resumeSpec) : undefined,
            continueTopic: false,
          }),
        });
      }
      // 深链单题没有 resumeSpec，「再来一组」回到周围筛选；重刷覆盖层则回到原策略。
      const back = spec.resumeSpec ? cloneResume(spec.resumeSpec) : unpinned(spec);
      actions.push({ label: "再来一组", primary: true, nextSpec: back });
      return withChrome(actions, { keepPrimary: false });
    },
  });

  function listStrategy() {
    return {
      buildQuestions: function (spec, bank) {
        return slicePool(spec, bank);
      },
      getCompletionActions: function (spec, result) {
        return repeatActions(spec, result);
      },
    };
  }

  registerStrategy("type", listStrategy());
  registerStrategy("module", listStrategy());
  registerStrategy("keyword", listStrategy());
  registerStrategy("filtered", listStrategy());
  registerStrategy("sequence", listStrategy());

  registerStrategy("paper", {
    buildQuestions: function (spec, bank) {
      return ((bank && bank.questions) || []).filter(function (q) { return q && typeof q === "object"; });
    },
    getCompletionActions: function (spec, result) {
      return repeatActions(spec, result, function (next) {
        next.mode = "paper";
        next.questionIds = undefined;
        next.questionId = "";
        next.excludeIds = [];
      });
    },
  });

  /**
   * 只负责取题和取完成页按钮。不读 DOM，也不按 mode 写业务分支。
   * 视图拿到 nextSpec 后自己换组，并用 replace 写回地址栏。
   */
  const QuizRunner = {
    questionsFor: function (spec, bank, progress) {
      const strategy = strategyFor(spec && spec.mode);
      const list = strategy.buildQuestions(spec || {}, bank || { questions: [] }, progress || {});
      return Array.isArray(list) ? list.filter(Boolean) : [];
    },
    completionActions: function (spec, result, bank) {
      const strategy = strategyFor(spec && spec.mode);
      const actions = strategy.getCompletionActions(spec || {}, result || {}, bank || { questions: [] });
      return Array.isArray(actions) ? actions : [];
    },
  };

  root.SessionEngine = {
    specFromFilters: specFromFilters,
    specToSearch: specToSearch,
    pinQuestions: pinQuestions,
    unpinned: unpinned,
    registerStrategy: registerStrategy,
    setNavigation: setNavigation,
    strategyFor: strategyFor,
    QuizRunner: QuizRunner,
  };
})(typeof window !== "undefined" ? window : globalThis);
