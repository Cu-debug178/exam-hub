/**
 * Exam Hub · 前端账号、隔离存储、云端同步、混合题库路由与统一判分引擎
 *
 * 职责与关键数据流：
 * 1. 多账号严格隔离存储：按 `eh_v2::<guest | u:username>::<examId>` 读写 localStorage，
 *    登录后经 `/api/sync` 与 Cloudflare D1 双向合并同步。
 * 2. 事件分级（emitChange(kind)）：
 *    - `kind === "status"`：由本地保存或后台云推送触发，仅用于更新状态指示，严禁触发做题页全量重绘（否则输入法与光标会丢焦点）。
 *    - `kind === "data"`：由初始化、云端拉取、登录/注册/登出触发，允许页面重新加载进度并重绘。
 * 3. 虚拟混合题库（kind === "mix"，如 `llm-all`）：
 *    - `buildMixBank` 将同科目多个实体题库聚合并为无考点标注的题（如模拟卷）按题干自动归类考点与模块。
 *    - `loadMixProgress` / `saveMixProgress` 通过 `<srcId>::<qid>` 前缀把作答与错题路由回各自来源题库，混合模式本身的 `graded` 仅存内存不落盘。
 * 4. 账户设置：学习/刷题/书架偏好写入当前命名空间的 `_eh_library.prefs` 并随账号同步；
 *    墨水屏、减少动效、长按灵敏度只留在本机，切换账号时不会互相覆盖。
 */
(function () {
  const THEME_KEY = "exam_hub_theme_v1";
  const FONT_KEY = "exam_hub_font_v1";
  const THEMES = ["light", "eyecare", "dark"];
  const THEME_LABELS = { light: "护眼", eyecare: "深色", dark: "浅色" };
  const DEVICE_KEY = "exam_hub_device_v1";
  const SYNC_AT_KEY = "exam_hub_sync_at_v1";
  const DEFAULT_OPTION_KEYS = ["A", "S", "D", "F", "G", "H"];
  const OPTION_KEY_PRESETS = {
    asdf: ["A", "S", "D", "F", "G", "H"],
    abcd: ["A", "B", "C", "D", "E", "F"],
  };
  const OPTION_SLOT_LABELS = ["A", "B", "C", "D", "E", "F"];
  const DRILL_ACTION_KEYS = { J: "下一题", K: "上一题", R: "看答案", C: "判对", X: "记错题", M: "掌握", E: "错题" };
  const PREF_DEFAULTS = {
    theme: "light",
    font: "normal",
    showTopicTags: false,
    defaultMode: "do",
    defaultCount: "catalog",
    defaultRandom: false,
    defaultAutoNext: true,
    defaultOnlyMistakes: false,
    drillOptionKeys: DEFAULT_OPTION_KEYS.slice(),
    desktopSheet: "open",
    sheetAfterSubmit: true,
    studyAnswers: "show",
    shelfGroups: "open",
    sortHint: true,
  };
  // 页面脚本一运行就拍下来。后面的游客首屏会改写这些全局键，不能让它把旧值冲掉后再迁移。
  const LEGACY_SNAPSHOT = (() => {
    try {
      return {
        theme: localStorage.getItem(THEME_KEY),
        font: localStorage.getItem(FONT_KEY),
        tags: localStorage.getItem(TAG_PREF_KEY),
      };
    } catch (e) {
      return {};
    }
  })();
  const NS_PREFIX = "eh_v2::";
  const STATE_PREFIX = "_eh_";
  const CORE_STATE_KEYS = ["_eh_library", "_eh_reading", "_eh_collapse", "_eh_study", "_eh_materials_idx"];
  const PROGRESS_FIELDS = ["answers", "flags", "mistakes", "mastered", "selfScores"];

  function isStateKey(key) {
    return typeof key === "string" && key.startsWith(STATE_PREFIX);
  }

  function listLocalKeysForNs(ns) {
    const out = [];
    const prefix = NS_PREFIX + (ns || getNamespace()) + "::";
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) {
          out.push(k.slice(prefix.length));
        }
      }
    } catch (e) {}
    return out;
  }

  const FILL_SYNONYMS = {
    kvcache: ["kv缓存", "键值缓存", "kv-cache"],
    "kv缓存": ["kvcache", "键值缓存", "kv-cache"],
    "量化感知训练": ["qat", "quantizationawaretraining"],
    lora: ["低秩自适应", "lowrankadaptation"],
    bpe: ["字节对编码", "bytepairencoding"],
    "自回归": ["自回归生成", "autoregressive"],
    "负载均衡": ["loadbalancing"],
    "稀疏moe": ["moe", "混合专家", "稀疏混合专家"],
  };

  let currentUser = null;
  let syncTimers = {};
  let listeners = [];
  let syncStatus = "local"; // local | syncing | synced | error
  let lastSyncAt = 0;

  // kind: "status" (save/push status change only) | "data" (auth/cloud pull changed underlying progress)
  function emitChange(kind) {
    const eventKind = kind || "data";
    listeners.forEach((fn) => {
      try {
        fn({ user: currentUser, syncStatus, kind: eventKind });
      } catch (e) {}
    });
    refreshOpenSettings(eventKind);
  }

  function clearSyncTimers() {
    Object.keys(syncTimers).forEach((k) => clearTimeout(syncTimers[k]));
    syncTimers = {};
  }

  // 推送闭包记下当时的用户。退出或切换账号后，旧定时器不能把上一账号的数据写到新会话，也不能把游客标成同步失败。
  function scheduleCloudPush(key, payload, delay) {
    if (!currentUser) return;
    const userId = currentUser.id;
    syncStatus = "syncing";
    emitChange("status");
    clearTimeout(syncTimers[key]);
    syncTimers[key] = setTimeout(() => {
      if (!currentUser || currentUser.id !== userId) return;
      pushProgressToCloud(key, payload);
    }, delay);
  }

  function getNamespace() {
    return currentUser ? "u:" + currentUser.username : "guest";
  }

  function storageKeyFor(examId, ns) {
    return NS_PREFIX + (ns || getNamespace()) + "::" + examId;
  }

  function emptyProgress() {
    return {
      answers: {},
      flags: {},
      mistakes: {},
      mastered: {},
      selfScores: {},
      graded: false,
      updatedAt: 0,
    };
  }

  // 数组也是 object。旧缓存里若把作答表存成数组，按对象去下标会在初始化时抛错。
  function asMap(v) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return v;
  }

  function normalizeProgress(raw) {
    const base = emptyProgress();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
    return {
      answers: asMap(raw.answers),
      flags: asMap(raw.flags),
      mistakes: asMap(raw.mistakes),
      mastered: asMap(raw.mastered),
      selfScores: asMap(raw.selfScores),
      graded: !!raw.graded,
      updatedAt: Number(raw.updatedAt) || 0,
    };
  }

  /* One-time migration from v1 localStorage keys into guest namespace */
  function migrateLegacyGuestOnce() {
    try {
      const m1Key = storageKeyFor("llm-mock-01", "guest");
      if (!localStorage.getItem(m1Key)) {
        const legacy = localStorage.getItem("llm_mock_exam_review_v1");
        if (legacy) {
          const p = JSON.parse(legacy);
          const out = emptyProgress();
          out.answers = p.answers || {};
          out.flags = p.flags || {};
          out.selfScores = p.selfScores || {};
          out.graded = !!p.graded;
          out.updatedAt = Date.now();
          localStorage.setItem(m1Key, JSON.stringify(out));
        }
      }
      const b721Key = storageKeyFor("llm-721-bank", "guest");
      if (!localStorage.getItem(b721Key)) {
        const legacy = localStorage.getItem("exam_hub_llm721_v1");
        if (legacy) {
          const p = JSON.parse(legacy);
          const out = emptyProgress();
          for (const [qid, rec] of Object.entries(p.records || {})) {
            if (rec.lastAnswer) out.answers[qid] = rec.lastAnswer;
            if (rec.status === "mistake") out.mistakes[qid] = true;
            if (rec.status === "mastered") out.mastered[qid] = true;
          }
          out.updatedAt = Date.now();
          localStorage.setItem(b721Key, JSON.stringify(out));
        }
      }
    } catch (e) {}
  }

  function hasAnyProgress(p) {
    if (!p) return false;
    return (
      Object.keys(p.answers || {}).length > 0 ||
      Object.keys(p.flags || {}).length > 0 ||
      Object.keys(p.mistakes || {}).length > 0 ||
      Object.keys(p.mastered || {}).length > 0
    );
  }

  function loadProgress(examId, ns) {
    try {
      const raw = localStorage.getItem(storageKeyFor(examId, ns));
      if (!raw) return emptyProgress();
      return normalizeProgress(JSON.parse(raw));
    } catch (e) {
      return emptyProgress();
    }
  }

  function saveProgressLocal(examId, data, ns) {
    const norm = normalizeProgress(data);
    if (!norm.updatedAt) norm.updatedAt = Date.now();
    try {
      localStorage.setItem(storageKeyFor(examId, ns), JSON.stringify(norm));
    } catch (e) {}
    return norm;
  }

  /**
   * 题目唯一编号：只由题干规范化结果决定，不随题库顺序或抽题顺序变化。
   * 同一道题出现在模拟卷、分类题库、简答库时共享这个编号。
   */
  function normStem(s) {
    return String(s || "")
      .replace(/[\s\(\)（）？?。，,、；;：:“”""《》【】\[\]\u00a0]/g, "")
      .toLowerCase();
  }

  function canonicalQuestionId(stem, fallbackId) {
    const n = normStem(stem);
    if (!n) return "q_" + String(fallbackId || "");
    let h = 2166136261;
    for (let i = 0; i < n.length; i++) {
      h ^= n.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return "qc_" + (h >>> 0).toString(36) + "_" + n.length;
  }

  function stampCanon(questions) {
    (questions || []).forEach((q) => {
      if (!q || typeof q !== "object") return;
      q.canonId = canonicalQuestionId(q.stem, q.id);
    });
  }

  const CANON_SYNC_FIELDS = ["answers", "flags", "mistakes", "mastered", "selfScores"];
  let canonLock = false;
  let canonIndexCache = null;
  let canonIndexSig = "";

  function cloneValue(v) {
    if (v == null || typeof v !== "object") return v;
    return structuredClone(v);
  }

  function sameValue(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function fieldEmpty(field, value) {
    if (value == null) return true;
    if (field === "answers") {
      if (Array.isArray(value)) return value.length === 0;
      if (typeof value === "string") return value.trim().length === 0;
      return false;
    }
    if (field === "selfScores") return typeof value !== "number";
    return !value;
  }

  function listEntityExamMetas() {
    const catalogExams = ((window.EXAM_CATALOG && window.EXAM_CATALOG.exams) || []).filter((e) => e && e.kind !== "mix");
    const out = catalogExams.slice();
    const idx = loadState("_eh_materials_idx", null);
    if (idx && Array.isArray(idx.items)) {
      idx.items.forEach((m) => {
        if (!m || !m.examId || !(m.questionCount > 0)) return;
        if (out.some((e) => e.id === m.examId)) return;
        out.push({
          id: m.examId,
          kind: m.materialType === "paper" ? "paper" : "bank",
          subjectId: m.subjectId,
          title: m.title,
          questionCount: m.questionCount,
        });
      });
    }
    return out;
  }

  function computeCanonSig() {
    const idx = loadState("_eh_materials_idx", null);
    const matSig = idx && Array.isArray(idx.items)
      ? idx.items.map((m) => (m && m.id ? m.id + ":" + (m.updatedAt || 0) : "")).join(",")
      : "";
    const bankKeys = window.EXAM_BANKS ? Object.keys(window.EXAM_BANKS).sort().join(",") : "";
    return getNamespace() + "|" + bankKeys + "|" + matSig;
  }

  function getCanonIndex() {
    const sig = computeCanonSig();
    if (canonIndexCache && canonIndexSig === sig) return canonIndexCache;
    const byCanon = {};
    const byExamQid = {};
    listEntityExamMetas().forEach((meta) => {
      let raw = window.EXAM_BANKS && window.EXAM_BANKS[meta.id];
      if (!raw && String(meta.id).startsWith("mat_")) {
        const payload = loadState("_eh_mat_" + meta.id.slice(4), null);
        if (payload && payload.bankData) raw = payload.bankData;
      }
      let bank = null;
      try { bank = normalizeBank(meta, raw); } catch (e) { return; }
      if (!bank || !Array.isArray(bank.questions)) return;
      bank.questions.forEach((q) => {
        if (!q || typeof q !== "object") return;
        const canon = q.canonId || canonicalQuestionId(q.stem, q.id);
        if (!byCanon[canon]) byCanon[canon] = [];
        byCanon[canon].push({ examId: meta.id, qid: q.id });
        byExamQid[meta.id + "\0" + q.id] = canon;
      });
    });
    canonIndexCache = { byCanon, byExamQid };
    canonIndexSig = sig;
    return canonIndexCache;
  }

  function fanOutCanon(examId, prev, next) {
    const index = getCanonIndex();
    const editsByExam = {};
    CANON_SYNC_FIELDS.forEach((field) => {
      const before = asMap(prev && prev[field]);
      const after = asMap(next && next[field]);
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      keys.forEach((qid) => {
        if (sameValue(before[qid], after[qid])) return;
        const canon = index.byExamQid[examId + "\0" + qid];
        const members = canon && index.byCanon[canon];
        if (!members || members.length < 2) return;
        const deleted = after[qid] === undefined;
        members.forEach((sib) => {
          if (sib.examId === examId && sib.qid === qid) return;
          if (!editsByExam[sib.examId]) editsByExam[sib.examId] = [];
          editsByExam[sib.examId].push({ qid: sib.qid, field, value: after[qid], deleted });
        });
      });
    });
    const examIds = Object.keys(editsByExam);
    if (!examIds.length) return;
    canonLock = true;
    try {
      examIds.forEach((sibExam) => {
        const p = loadProgress(sibExam);
        let dirty = false;
        editsByExam[sibExam].forEach((ed) => {
          p[ed.field] = asMap(p[ed.field]);
          if (ed.deleted) {
            if (p[ed.field][ed.qid] !== undefined) {
              delete p[ed.field][ed.qid];
              dirty = true;
            }
          } else if (!sameValue(p[ed.field][ed.qid], ed.value)) {
            p[ed.field][ed.qid] = cloneValue(ed.value);
            dirty = true;
          }
        });
        // 不复制 graded：未交卷的模拟卷不能因为题库里做过同一题就揭晓对错。
        if (dirty) saveProgress(sibExam, p);
      });
    } finally {
      canonLock = false;
    }
  }

  /**
   * 把旧作答回填到同一题的其他副本上，只补空白，不覆盖已有答案，也不动交卷标记。
   */
  function reconcileCanonProgress() {
    // 对照旧进度时任何一条损坏记录都不能把做题页的事件绑定掐掉。
    try {
    const index = getCanonIndex();
    const loaded = {};
    const dirty = {};
    function prog(examId) {
      if (!loaded[examId]) loaded[examId] = loadProgress(examId);
      return loaded[examId];
    }
    Object.keys(index.byCanon).forEach((canon) => {
      const members = index.byCanon[canon];
      if (!members || members.length < 2) return;
      CANON_SYNC_FIELDS.forEach((field) => {
        let donor = null;
        let donorTs = -1;
        members.forEach((m) => {
          const p = prog(m.examId);
          const value = p[field] && p[field][m.qid];
          if (fieldEmpty(field, value)) return;
          const ts = p.updatedAt || 0;
          if (ts >= donorTs) {
            donor = value;
            donorTs = ts;
          }
        });
        if (fieldEmpty(field, donor)) return;
        members.forEach((m) => {
          const p = prog(m.examId);
          if (!p[field] || typeof p[field] !== "object" || Array.isArray(p[field])) p[field] = {};
          if (!fieldEmpty(field, p[field][m.qid])) return;
          p[field][m.qid] = cloneValue(donor);
          dirty[m.examId] = p;
        });
      });
    });
    const ids = Object.keys(dirty);
    if (!ids.length) return false;
    canonLock = true;
    try {
      ids.forEach((examId) => saveProgress(examId, dirty[examId]));
    } finally {
      canonLock = false;
    }
    return true;
    } catch (e) {
      canonLock = false;
      return false;
    }
  }

  function saveProgress(examId, data) {
    const prev = canonLock ? null : loadProgress(examId);
    const norm = normalizeProgress(data);
    norm.updatedAt = Date.now();
    saveProgressLocal(examId, norm);

    if (!canonLock && prev) fanOutCanon(examId, prev, norm);

    if (currentUser) scheduleCloudPush(examId, norm, 550);
    return norm;
  }

  /* Generic Synced State Blobs (_eh_library / _eh_reading / _eh_collapse / _eh_study / _eh_materials_idx / _eh_mat_*) */
  function loadState(stateKey, fallback, ns) {
    try {
      const raw = localStorage.getItem(storageKeyFor(stateKey, ns));
      if (!raw) return fallback !== undefined ? fallback : null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : (fallback !== undefined ? fallback : null);
    } catch (e) {
      return fallback !== undefined ? fallback : null;
    }
  }

  function saveStateLocal(stateKey, data, ns) {
    if (!data || typeof data !== "object") return data;
    const copy = Object.assign({}, data);
    if (!copy.updatedAt) copy.updatedAt = Date.now();
    try {
      localStorage.setItem(storageKeyFor(stateKey, ns), JSON.stringify(copy));
    } catch (e) {}
    return copy;
  }

  function saveState(stateKey, data, opts) {
    const copy = Object.assign({}, data || {});
    copy.updatedAt = Date.now();
    saveStateLocal(stateKey, copy);

    if (currentUser) {
      const delay = (opts && typeof opts.delay === "number") ? opts.delay : 650;
      scheduleCloudPush(stateKey, copy, delay);
    }
    return copy;
  }

  function hasStateContent(obj) {
    if (!obj || typeof obj !== "object") return false;
    return Object.keys(obj).some((k) => k !== "updatedAt");
  }

  function mergeTsMap(aMap, bMap) {
    const out = Object.assign({}, aMap || {});
    for (const [k, v] of Object.entries(bMap || {})) {
      const prev = out[k];
      const prevTs = prev && typeof prev === "object" ? Number(prev.updatedAt || prev.ts || 0) : Number(prev || 0);
      const nextTs = v && typeof v === "object" ? Number(v.updatedAt || v.ts || 0) : Number(v || 0);
      if (prev === undefined || nextTs >= prevTs) {
        out[k] = v;
      }
    }
    return out;
  }

  function mergeStateBlob(stateKey, localObj, cloudObj) {
    if (!hasStateContent(localObj)) return cloudObj;
    if (!hasStateContent(cloudObj)) return localObj;
    const aTs = Number(localObj.updatedAt) || 0;
    const bTs = Number(cloudObj.updatedAt) || 0;
    const primary = bTs >= aTs ? cloudObj : localObj;
    const secondary = bTs >= aTs ? localObj : cloudObj;
    const maxTs = Math.max(aTs, bTs, Date.now());

    if (stateKey === "_eh_study") {
      return {
        reviewed: mergeTsMap(secondary.reviewed, primary.reviewed),
        bookReviewed: mergeTsMap(secondary.bookReviewed, primary.bookReviewed),
        updatedAt: maxTs,
      };
    }
    if (stateKey === "_eh_collapse") {
      return {
        states: Object.assign({}, secondary.states || {}, primary.states || {}),
        customSummaries: Object.assign({}, secondary.customSummaries || {}, primary.customSummaries || {}),
        customKeywords: Object.assign({}, secondary.customKeywords || {}, primary.customKeywords || {}),
        displayMode: primary.displayMode || secondary.displayMode || "summary",
        animStyle: primary.animStyle || secondary.animStyle || "smooth",
        animSpeed: primary.animSpeed || secondary.animSpeed || "normal",
        updatedAt: maxTs,
      };
    }
    if (stateKey === "_eh_reading") {
      const pLast = primary.lastSession;
      const sLast = secondary.lastSession;
      const lastSession =
        (pLast && Number(pLast.ts || 0)) >= (sLast && Number(sLast.ts || 0)) ? pLast : sLast;
      return {
        lastSession: lastSession || null,
        subjectLast: mergeTsMap(secondary.subjectLast, primary.subjectLast),
        pageStates: mergeTsMap(secondary.pageStates, primary.pageStates),
        returnContexts: mergeTsMap(secondary.returnContexts, primary.returnContexts),
        updatedAt: maxTs,
      };
    }
    if (stateKey === "_eh_materials_idx") {
      const map = {};
      (secondary.items || []).forEach((it) => { if (it && it.id) map[it.id] = it; });
      (primary.items || []).forEach((it) => {
        if (!it || !it.id) return;
        const prev = map[it.id];
        if (!prev || Number(it.updatedAt || 0) >= Number(prev.updatedAt || 0)) map[it.id] = it;
      });
      return { items: Object.values(map), updatedAt: maxTs };
    }
    if (stateKey === "_eh_library") {
      const customSubMap = {};
      (secondary.customSubjects || []).forEach((s) => { if (s && s.id) customSubMap[s.id] = s; });
      (primary.customSubjects || []).forEach((s) => { if (s && s.id) customSubMap[s.id] = s; });
      return Object.assign({}, secondary, primary, {
        subjectColors: Object.assign({}, secondary.subjectColors || {}, primary.subjectColors || {}),
        bookColors: Object.assign({}, secondary.bookColors || {}, primary.bookColors || {}),
        foldedSubjects: Object.assign({}, secondary.foldedSubjects || {}, primary.foldedSubjects || {}),
        foldedBooks: Object.assign({}, secondary.foldedBooks || {}, primary.foldedBooks || {}),
        customSubjects: Object.values(customSubMap),
        prefs: Object.assign({}, secondary.prefs || {}, primary.prefs || {}),
        updatedAt: maxTs,
      });
    }
    return Object.assign({}, secondary, primary, { updatedAt: maxTs });
  }

  function rememberSync(ts) {
    lastSyncAt = Number(ts) || Date.now();
    try {
      if (!currentUser) return;
      const map = JSON.parse(localStorage.getItem(SYNC_AT_KEY) || "{}") || {};
      map[currentUser.username] = lastSyncAt;
      localStorage.setItem(SYNC_AT_KEY, JSON.stringify(map));
    } catch (e) {}
  }

  function loadRememberedSync() {
    lastSyncAt = 0;
    try {
      if (!currentUser) return;
      const map = JSON.parse(localStorage.getItem(SYNC_AT_KEY) || "{}") || {};
      lastSyncAt = Number(map[currentUser.username]) || 0;
    } catch (e) {}
  }

  function dropSessionAfterAuthFailure() {
    clearSyncTimers();
    currentUser = null;
    syncStatus = "local";
    lastSyncAt = 0;
    applyNamespacePrefs("session");
  }

  async function pushProgressToCloud(examId, payload) {
    if (!currentUser) return;
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ examId, payload }),
      });
      if (res.status === 401) {
        dropSessionAfterAuthFailure();
        emitChange("data");
        return;
      }
      if (res.ok) {
        syncStatus = "synced";
        const data = await res.json().catch(() => ({}));
        rememberSync(data.updatedAt);
      } else {
        syncStatus = "error";
      }
    } catch (e) {
      syncStatus = "error";
    }
    emitChange("status");
  }

  function mergeProgress(localP, cloudP) {
    const a = normalizeProgress(localP);
    const b = normalizeProgress(cloudP);
    if (!hasAnyProgress(a)) return b;
    if (!hasAnyProgress(b)) return a;
    const primary = b.updatedAt >= a.updatedAt ? b : a;
    const secondary = b.updatedAt >= a.updatedAt ? a : b;
    return {
      answers: Object.assign({}, secondary.answers, primary.answers),
      flags: Object.assign({}, secondary.flags, primary.flags),
      mistakes: Object.assign({}, secondary.mistakes, primary.mistakes),
      mastered: Object.assign({}, secondary.mastered, primary.mastered),
      selfScores: Object.assign({}, secondary.selfScores, primary.selfScores),
      graded: primary.graded,
      updatedAt: Math.max(a.updatedAt, b.updatedAt, Date.now()),
    };
  }

  async function syncFromCloud(mergeGuest) {
    if (!currentUser) return;
    syncStatus = "syncing";
    emitChange("status");
    try {
      const res = await fetch("/api/sync", { credentials: "same-origin" });
      if (res.status === 401) {
        dropSessionAfterAuthFailure();
        emitChange("data");
        return;
      }
      if (!res.ok) {
        syncStatus = "error";
        emitChange("data");
        return;
      }
      const data = await res.json();
      const cloudMap = data.progress || {};
      const examIds = (window.EXAM_CATALOG && window.EXAM_CATALOG.exams ? window.EXAM_CATALOG.exams : [])
        .filter((e) => e.kind !== "mix")
        .map((e) => e.id);
      const localUserKeys = listLocalKeysForNs();
      const guestKeys = mergeGuest ? listLocalKeysForNs("guest") : [];
      const allIds = [...new Set([...examIds, ...CORE_STATE_KEYS, ...localUserKeys, ...guestKeys, ...Object.keys(cloudMap)])];
      const toUpload = {};

      for (const keyId of allIds) {
        const cloudEntry = cloudMap[keyId];
        if (isStateKey(keyId)) {
          let localState = loadState(keyId, null);
          if (mergeGuest) {
            const guestState = loadState(keyId, null, "guest");
            if (hasStateContent(guestState)) {
              localState = mergeStateBlob(keyId, guestState, localState);
            }
          }
          if (cloudEntry && cloudEntry.payload && typeof cloudEntry.payload === "object") {
            const cloudPayload = Object.assign({}, cloudEntry.payload);
            cloudPayload.updatedAt = Math.max(Number(cloudPayload.updatedAt) || 0, Number(cloudEntry.updatedAt) || 0);
            const localTs = Number(localState && localState.updatedAt) || 0;
            if (mergeGuest || (hasStateContent(localState) && localTs > cloudPayload.updatedAt)) {
              const merged = mergeStateBlob(keyId, localState, cloudPayload);
              saveStateLocal(keyId, merged);
              toUpload[keyId] = merged;
            } else if (hasStateContent(localState) && localTs !== cloudPayload.updatedAt) {
              const merged = mergeStateBlob(keyId, localState, cloudPayload);
              saveStateLocal(keyId, merged);
            } else {
              saveStateLocal(keyId, cloudPayload);
            }
          } else if (hasStateContent(localState)) {
            saveStateLocal(keyId, localState);
            toUpload[keyId] = localState;
          }
          continue;
        }

        let localUser = loadProgress(keyId);
        if (mergeGuest) {
          const guestData = loadProgress(keyId, "guest");
          if (hasAnyProgress(guestData)) {
            localUser = mergeProgress(guestData, localUser);
          }
        }
        if (cloudEntry && cloudEntry.payload) {
          const cloudPayload = normalizeProgress(cloudEntry.payload);
          cloudPayload.updatedAt = Math.max(cloudPayload.updatedAt, Number(cloudEntry.updatedAt) || 0);
          if (mergeGuest || localUser.updatedAt > cloudPayload.updatedAt) {
            const merged = mergeProgress(localUser, cloudPayload);
            saveProgressLocal(keyId, merged);
            toUpload[keyId] = merged;
          } else {
            saveProgressLocal(keyId, cloudPayload);
          }
        } else if (hasAnyProgress(localUser)) {
          saveProgressLocal(keyId, localUser);
          toUpload[keyId] = localUser;
        }
      }

      applyNamespacePrefs("sync");

      if (Object.keys(toUpload).length > 0) {
        await fetch("/api/sync", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ batch: toUpload }),
        });
      }
      // 云端拉取完成后为当前账号补齐同题副本进度，避免已登录用户在首次打开前仅对齐了 guest。
      reconcileCanonProgress();
      syncStatus = "synced";
      rememberSync(Date.now());
    } catch (e) {
      syncStatus = "error";
    }
    emitChange("data");
  }

  async function init() {
    migrateLegacyGuestOnce();
    // 先按当前命名空间画一次。此时还不知道会话，不能把全局主题键写进游客库，否则会把上一账号的镜像收进游客。
    bootAppearance();
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (res.ok) {
        const data = await res.json();
        currentUser = data.user || null;
        if (currentUser) {
          loadRememberedSync();
          await syncFromCloud(false);
          return currentUser;
        }
      }
    } catch (e) {
      // Offline or static preview without functions
    }
    syncStatus = "local";
    seedLegacyPrefsOnce();
    bootAppearance();
    emitChange("data");
    return null;
  }

  async function register(username, password, displayName, mergeGuest) {
    const res = await fetch("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username, password, displayName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "注册失败");
    currentUser = data.user;
    await syncFromCloud(!!mergeGuest);
    return currentUser;
  }

  async function login(username, password, mergeGuest) {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "登录失败");
    currentUser = data.user;
    await syncFromCloud(!!mergeGuest);
    return currentUser;
  }

  async function logout() {
    clearSyncTimers();
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch (e) {}
    currentUser = null;
    syncStatus = "local";
    lastSyncAt = 0;
    applyNamespacePrefs("logout");
    emitChange("data");
  }

  /**
   * 试卷若没带 sections（自定义导入常把 sections 存成 []），按题号连续性补题型分段。
   * 答题卡与试卷标题都依赖这段元数据；只在「同一题型且题号连续」时合并，避免交错题目被并成一段。
   */
  function inferSections(questions) {
    const cn = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
    const sections = [];
    (questions || []).forEach((q) => {
      const type = q.tl || "其他";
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

  function normalizePaperAnswer(q, qt) {
    const raw = q.answer;
    if (qt === "true_false") {
      const token = Array.isArray(raw) ? raw[0] : raw;
      const s = String(token == null ? "" : token).trim();
      // 「不正确」必须先于「正确」判断，否则会被当成对。
      if (/^(错|错误|不正确|不对|否|false|f|b)$/i.test(s)) return "错";
      if (s === "A" || /^(对|正确|是|true|t)$/i.test(s)) return "对";
      if (s === "B") return "错";
      return s;
    }
    if (Array.isArray(raw)) {
      if (qt === "single_choice" || qt === "multiple_choice") return raw.map((x) => String(x)).join("");
      return String(raw[0] == null ? "" : raw[0]);
    }
    return String(raw == null ? "" : raw);
  }

  function paperQuestionType(typeLabel) {
    const raw = String(typeLabel || "");
    if (/多选|多项选择/.test(raw)) return "multiple_choice";
    if (/单选|单项选择/.test(raw)) return "single_choice";
    if (/填空/.test(raw)) return "fill_blank";
    if (/判断|是非/.test(raw)) return "true_false";
    if (/简答|论述|问答/.test(raw)) return "essay";
    return "essay";
  }

  /* Normalized Question Bank Adapter */
  function normalizeBank(examMeta, rawBank) {
    if (!examMeta || examMeta.kind === "mix" || !rawBank) return null;
    if (examMeta.kind === "paper") {
      const questions = (Array.isArray(rawBank.questions) ? rawBank.questions : []).filter((q) => q && typeof q === "object").map((q) => {
        const qt = paperQuestionType(q.type);
        return {
          id: String(q.num),
          num: q.num,
          ref: "第 " + q.num + " 题",
          qt,
          tl: q.type || "其他",
          score: Number(q.score) || 0,
          group: "",
          concepts: [],
          stem: q.stem,
          opts: (Array.isArray(q.options) ? q.options : []).filter((o) => o && typeof o === "object").map((o) => ({ k: o.label, t: o.text })),
          ans: normalizePaperAnswer(q, qt),
          accept: q.accept || null,
          exp: q.explanation || "",
          points: Array.isArray(q.points) ? q.points : [],
        };
      });
      const givenSections = Array.isArray(rawBank.sections) ? rawBank.sections : [];
      stampCanon(questions);
      return {
        id: examMeta.id,
        title: examMeta.title,
        kind: "paper",
        totalScore: examMeta.totalScore || 100,
        sections: givenSections.length ? givenSections : inferSections(questions),
        modules: [],
        questions,
      };
    }

    const moduleList = (Array.isArray(rawBank.modules) ? rawBank.modules : []).filter((m) => m && typeof m === "object" && m.id);
    const modMap = Object.fromEntries(moduleList.map((m) => [m.id, m.short]));
    const questions = (Array.isArray(rawBank.questions) ? rawBank.questions : []).filter((q) => q && typeof q === "object").map((q) => ({
      id: String(q.id),
      num: q.n,
      ref: q.ref || "#" + q.n,
      qt: q.qt,
      tl: q.tl || "其他",
      score: 0,
      group: q.m || "",
      groupLabel: modMap[q.m] || q.m || "",
      concepts: Array.isArray(q.cs) ? q.cs : [],
      stem: q.stem,
      opts: (Array.isArray(q.opts) ? q.opts : []).filter((o) => o && typeof o === "object"),
      ans: String(q.ans == null ? "" : q.ans),
      accept: null,
      exp: q.exp || "",
      points: Array.isArray(q.pts) ? q.pts : [],
    }));
    stampCanon(questions);
    return {
      id: examMeta.id,
      title: examMeta.title,
      kind: "bank",
      totalScore: null,
      sections: [],
      modules: rawBank.modules || [],
      questions,
    };
  }

  /* Virtual Cross-Bank Aggregator */
  function buildMixBank(examMeta) {
    if (!examMeta) return null;
    const sources = Array.isArray(examMeta.sources) ? examMeta.sources : [];
    const catalogExams = (window.EXAM_CATALOG && window.EXAM_CATALOG.exams) || [];
    const loaded = [];
    const modMap = {};
    const conceptToMod = {};
    let modules = [];

    const customIdx = loadState("_eh_materials_idx", null);
    const customBankMetas = [];
    const effectiveSources = [...sources];
    if (customIdx && Array.isArray(customIdx.items) && examMeta.subjectId) {
      customIdx.items.forEach((m) => {
        if (m && m.subjectId === examMeta.subjectId && m.examId && m.questionCount > 0) {
          if (!effectiveSources.includes(m.examId)) {
            effectiveSources.push(m.examId);
            customBankMetas.push({
              id: m.examId,
              kind: m.materialType === "paper" ? "paper" : "bank",
              subjectId: m.subjectId,
              title: m.title,
              shortLabel: String(m.title || "").slice(0, 6),
              questionCount: m.questionCount,
            });
          }
        }
      });
    }

    for (const srcId of effectiveSources) {
      // 一份损坏的自定义题库不能让综合练习整卷建不起来。
      try {
      const srcMeta = catalogExams.find((e) => e.id === srcId) || customBankMetas.find((e) => e.id === srcId);
      let raw = window.EXAM_BANKS && window.EXAM_BANKS[srcId];
      if (!raw && String(srcId).startsWith("mat_")) {
        const matPayload = loadState("_eh_mat_" + String(srcId).slice(4), null);
        if (matPayload && matPayload.bankData) raw = matPayload.bankData;
      }
      const bank = normalizeBank(srcMeta, raw);
      if (!bank) continue;
      if (!modules.length && bank.modules && bank.modules.length) {
        modules = bank.modules;
      }
      (bank.modules || []).forEach((m) => {
        if (m && m.id && !modMap[m.id]) modMap[m.id] = m.short || m.name || m.id;
      });
      (bank.questions || []).forEach((q) => {
        if (!q || typeof q !== "object") return;
        if (q.group && Array.isArray(q.concepts) && q.concepts.length) {
          q.concepts.forEach((c) => {
            if (c && !conceptToMod[c]) conceptToMod[c] = q.group;
          });
        }
      });
      loaded.push({ srcId, srcMeta, bank });
      } catch (e) {
        continue;
      }
    }

    const normKey = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
    const sortedConcepts = Object.keys(conceptToMod)
      .map((name) => ({ name, key: normKey(name), mod: conceptToMod[name] }))
      .filter((c) => c.key)
      .sort((a, b) => b.key.length - a.key.length);
    const GENERIC_CONCEPTS = new Set(["推理", "解码"]);

    const questions = [];
    loaded.forEach(({ srcId, srcMeta, bank }) => {
      const srcLabel = (srcMeta && srcMeta.shortLabel) || srcId;
      (bank.questions || []).forEach((q) => {
        if (!q || typeof q !== "object") return;
        let concepts = Array.isArray(q.concepts) ? [...q.concepts] : [];
        let group = q.group || "";
        let groupLabel = q.groupLabel || "";

        // 模拟卷等未预标考点的题目：按考点名长度倒序匹配题干，避免短词重复误判
        if (!concepts.length && sortedConcepts.length) {
          let rest = normKey(q.stem);
          const hits = [];
          for (const c of sortedConcepts) {
            if (rest.includes(c.key)) {
              hits.push(c.name);
              rest = rest.split(c.key).join("#");
            }
          }
          const specific = hits.filter((n) => !GENERIC_CONCEPTS.has(n));
          concepts = specific.length ? specific : hits;
        }
        if (!group && concepts.length) {
          group = conceptToMod[concepts[0]] || "";
        }
        if (!groupLabel && group) {
          groupLabel = modMap[group] || group;
        }

        questions.push(
          Object.assign({}, q, {
            id: srcId + "::" + q.id,
            srcId,
            srcLabel,
            score: 0,
            group,
            groupLabel,
            concepts,
            canonId: q.canonId || canonicalQuestionId(q.stem, q.id),
          })
        );
      });
    });

    // 综合题库只保留一道：同一题干在模拟卷和分类库里各有一份时，留下信息更全的那份。
    const TYPE_RANK = ["单选题", "多选题", "填空题", "判断题", "概念定义类", "原理机制类", "区别与对比类", "优缺点分析类", "流程步骤类", "应用场景类", "综合分析类", "简答题", "论述题"];
    const bestByStem = new Map();
    questions.forEach((q) => {
      const key = normStem(q.stem);
      const rich = (q.concepts && q.concepts.length ? 4 : 0) + (q.group ? 2 : 0) + (q.tl && q.tl !== "简答题" ? 1 : 0);
      const prev = bestByStem.get(key);
      if (!prev || rich > prev.rich) bestByStem.set(key, { q, rich });
    });
    const deduped = [...bestByStem.values()].map((x) => x.q);
    deduped.sort((a, b) => {
      const ra = TYPE_RANK.indexOf(a.tl);
      const rb = TYPE_RANK.indexOf(b.tl);
      const da = ra < 0 ? 80 : ra;
      const db = rb < 0 ? 80 : rb;
      if (da !== db) return da - db;
      return String(a.srcId).localeCompare(String(b.srcId)) || (Number(a.num) || 0) - (Number(b.num) || 0);
    });
    questions.length = 0;
    deduped.forEach((q) => questions.push(q));
    examMeta.questionCount = questions.length;

    return {
      id: examMeta.id,
      title: examMeta.title,
      kind: "mix",
      sources: effectiveSources,
      totalScore: null,
      sections: [],
      modules,
      questions,
    };
  }

  function loadMixProgress(sources) {
    const out = emptyProgress();
    (sources || []).forEach((src) => {
      const p = loadProgress(src);
      const prefix = src + "::";
      PROGRESS_FIELDS.forEach((field) => {
        const srcMap = asMap(p[field]);
        for (const [k, v] of Object.entries(srcMap)) {
          out[field][prefix + k] = v;
        }
      });
      if (p.updatedAt > out.updatedAt) out.updatedAt = p.updatedAt;
    });
    // 混合模式判分状态仅保留在内存，避免跨组复用误露答案
    out.graded = false;
    return out;
  }

  function stableStringify(obj) {
    if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
    if (Array.isArray(obj)) return "[" + obj.map(stableStringify).join(",") + "]";
    const keys = Object.keys(obj).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
  }

  function fieldsEqual(a, b) {
    for (const f of PROGRESS_FIELDS) {
      if (stableStringify(a[f] || {}) !== stableStringify(b[f] || {})) return false;
    }
    return true;
  }

  function saveMixProgress(sources, merged) {
    const srcList = sources || [];
    const buckets = {};
    const snapshots = {};
    srcList.forEach((src) => {
      buckets[src] = { answers: {}, flags: {}, mistakes: {}, mastered: {}, selfScores: {} };
      // 必须在任何写入和 fanOutCanon 之前拍快照，避免前一个来源题库同步到后一个来源后被旧内存反向抹掉。
      snapshots[src] = loadProgress(src);
    });

    const m = normalizeProgress(merged);
    PROGRESS_FIELDS.forEach((field) => {
      for (const [fullKey, val] of Object.entries(m[field] || {})) {
        const sep = fullKey.indexOf("::");
        if (sep <= 0) continue;
        const src = fullKey.slice(0, sep);
        const origKey = fullKey.slice(sep + 2);
        if (buckets[src]) {
          buckets[src][field][origKey] = val;
        }
      }
    });

    // 仅收集每个来源相对写入前快照的真实字段变更，再叠加到最新本地进度并触发跨库同题同步。
    const changes = [];
    srcList.forEach((src) => {
      const snap = snapshots[src];
      const nextBucket = buckets[src];
      const edits = [];
      PROGRESS_FIELDS.forEach((field) => {
        const before = asMap(snap[field]);
        const after = asMap(nextBucket[field]);
        const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
        keys.forEach((k) => {
          if (sameValue(before[k], after[k])) return;
          edits.push({ field, k, value: after[k], deleted: after[k] === undefined });
        });
      });
      if (edits.length) changes.push({ src, edits });
    });

    changes.forEach(({ src, edits }) => {
      const latest = loadProgress(src);
      edits.forEach(({ field, k, value, deleted }) => {
        latest[field] = asMap(latest[field]);
        if (deleted) delete latest[field][k];
        else latest[field][k] = cloneValue(value);
      });
      saveProgress(src, latest);
    });

    // 回写合并视图到调用方内存对象（保留 graded），确保同一会话内后续保存不会再与同题副本冲突。
    if (merged && typeof merged === "object" && changes.length) {
      const refreshed = loadMixProgress(srcList);
      PROGRESS_FIELDS.forEach((field) => {
        merged[field] = refreshed[field];
      });
      merged.updatedAt = refreshed.updatedAt;
    }
  }

  function isObjective(q) {
    return q.qt === "single_choice" || q.qt === "multiple_choice" || q.qt === "true_false" || q.qt === "fill_blank";
  }

  function normText(v) {
    return String(v || "").toLowerCase().replace(/[\s\-_，。,.、；;:：()（）“”""''`]/g, "");
  }

  function normJudge(v) {
    const n = String(v || "").trim().toLowerCase();
    if (["对", "正确", "true", "t", "a"].includes(n)) return "对";
    if (["错", "错误", "false", "f", "b"].includes(n)) return "错";
    return n;
  }

  function checkAnswer(q, userAnswer) {
    if (!isObjective(q)) return null;
    if (userAnswer == null) return false;
    if (Array.isArray(userAnswer) && userAnswer.length === 0) return false;
    const rawStr = Array.isArray(userAnswer) ? userAnswer.join("") : String(userAnswer).trim();
    if (!rawStr) return false;

    if (q.qt === "true_false") {
      return normJudge(rawStr) === normJudge(q.ans);
    }
    const ansText = String(q.ans == null ? "" : q.ans);
    if (q.qt === "single_choice" || q.qt === "multiple_choice") {
      const exp = [...new Set(ansText.toUpperCase().replace(/[^A-Z]/g, "").split(""))].sort().join("");
      const act = [...new Set(rawStr.toUpperCase().replace(/[^A-Z]/g, "").split(""))].sort().join("");
      return exp.length > 0 && exp === act;
    }
    const actual = normText(rawStr);
    if (!actual) return false;
    const expected = normText(ansText);
    if (actual === expected) return true;
    if (Array.isArray(q.accept) && q.accept.map(normText).includes(actual)) return true;
    const syns = FILL_SYNONYMS[expected] || [];
    if (syns.map(normText).includes(actual)) return true;
    return ansText.split(/[\/／、；;]/).map(normText).filter(Boolean).includes(actual);
  }

  function isAnswered(progress, qid) {
    const a = progress.answers && progress.answers[qid];
    if (Array.isArray(a)) return a.length > 0;
    if (typeof a === "string") return a.trim().length > 0;
    return false;
  }

  function formatRefAnswer(q) {
    if (!q) return "";
    if (q.qt === "true_false") return normJudge(q.ans) === "对" ? "A. 对" : "B. 错";
    if (q.qt === "multiple_choice") {
      const letters = [...new Set(String(q.ans || "").toUpperCase().replace(/[^A-Z]/g, "").split(""))].filter(Boolean).sort();
      return letters.join("、");
    }
    return q.ans == null ? "" : String(q.ans);
  }

  function formatUserAnswer(q, ans) {
    if (ans == null) return "未作答";
    if (Array.isArray(ans)) {
      if (!ans.length) return "未作答";
      if (q.qt === "true_false") return normJudge(ans[0]) === "对" ? "A. 对" : "B. 错";
      return ans.toSorted().join("、");
    }
    const s = String(ans).trim();
    if (!s) return "未作答";
    if (q.qt === "true_false") return normJudge(s) === "对" ? "A. 对" : "B. 错";
    return s;
  }

  /* 学习偏好在当前账号的 _eh_library.prefs；本机偏好不进云端。 */
  const TAG_PREF_KEY = "exam_hub_show_topic_tags_v1";
  let settingsTab = "account";
  let confirmKind = "";
  let countCustomOpen = false;
  let panelNote = "";
  let panelNoteTimer = null;

  function sanitizeOptionKeys(raw) {
    const arr = Array.isArray(raw) ? raw : [];
    const out = new Array(OPTION_SLOT_LABELS.length).fill("");
    const used = new Set();
    for (let i = 0; i < out.length; i++) {
      const ch = String(arr[i] == null ? "" : arr[i]).trim().toUpperCase();
      if (/^[A-Z0-9]$/.test(ch) && !used.has(ch)) {
        out[i] = ch;
        used.add(ch);
      }
    }
    const fallbacks = DEFAULT_OPTION_KEYS.concat(OPTION_KEY_PRESETS.abcd, ["1", "2", "3", "4", "5", "6"]);
    for (let i = 0; i < out.length; i++) {
      if (out[i]) continue;
      const pref = DEFAULT_OPTION_KEYS[i];
      if (!used.has(pref)) {
        out[i] = pref;
        used.add(pref);
        continue;
      }
      const next = fallbacks.find((k) => !used.has(k)) || OPTION_SLOT_LABELS[i];
      out[i] = next;
      used.add(next);
    }
    return out;
  }

  function detectOptionKeyPreset(keys) {
    const sig = sanitizeOptionKeys(keys).join("");
    if (sig === OPTION_KEY_PRESETS.asdf.join("")) return "asdf";
    if (sig === OPTION_KEY_PRESETS.abcd.join("")) return "abcd";
    return "custom";
  }

  function sanitizePrefs(stored) {
    const s = stored || {};
    const theme = THEMES.includes(s.theme) ? s.theme : PREF_DEFAULTS.theme;
    const font = s.font === "large" || s.font === "xlarge" ? s.font : "normal";
    const mode = s.defaultMode === "study" || s.defaultMode === "drill" ? s.defaultMode : "do";
    let count = "catalog";
    if (s.defaultCount !== "catalog" && s.defaultCount != null && s.defaultCount !== "") {
      const n = Math.floor(Number(s.defaultCount));
      if (Number.isFinite(n) && n >= 1) count = n >= 999 ? 999 : Math.min(500, n);
    }
    return {
      theme,
      font,
      showTopicTags: !!s.showTopicTags,
      defaultMode: mode,
      defaultCount: count,
      defaultRandom: !!s.defaultRandom,
      defaultAutoNext: s.defaultAutoNext === false ? false : true,
      defaultOnlyMistakes: !!s.defaultOnlyMistakes,
      drillOptionKeys: sanitizeOptionKeys(s.drillOptionKeys),
      desktopSheet: s.desktopSheet === "closed" ? "closed" : "open",
      sheetAfterSubmit: s.sheetAfterSubmit === false ? false : true,
      studyAnswers: s.studyAnswers === "hide" ? "hide" : "show",
      shelfGroups: s.shelfGroups === "closed" ? "closed" : "open",
      sortHint: s.sortHint === false ? false : true,
    };
  }

  function getPrefs() {
    const lib = loadState("_eh_library", null);
    const stored = lib && lib.prefs && typeof lib.prefs === "object" ? lib.prefs : {};
    return sanitizePrefs(Object.assign({}, PREF_DEFAULTS, stored));
  }

  function writePref(key, value) {
    const lib = loadState("_eh_library", null) || {};
    const next = Object.assign({}, lib);
    next.prefs = Object.assign({}, next.prefs || {});
    next.prefs[key] = value;
    saveState("_eh_library", next, { delay: 650 });
    return getPrefs();
  }

  function setPref(key, value) {
    writePref(key, value);
    applyNamespacePrefs(key);
    return getPrefs();
  }

  function getDevicePrefs() {
    let raw = {};
    try {
      raw = JSON.parse(localStorage.getItem(DEVICE_KEY) || "{}") || {};
    } catch (e) {}
    const ms = Number(raw.longPressMs);
    return {
      reduceMotion: !!raw.reduceMotion,
      longPressMs: ms === 380 || ms === 760 ? ms : 520,
    };
  }

  function setDevicePref(key, value) {
    const cur = getDevicePrefs();
    if (key === "reduceMotion") cur.reduceMotion = !!value;
    if (key === "longPressMs") {
      const ms = Number(value);
      cur.longPressMs = ms === 380 || ms === 760 ? ms : 520;
    }
    try {
      localStorage.setItem(DEVICE_KEY, JSON.stringify(cur));
    } catch (e) {}
    applyDeviceAttrs();
    dispatchPrefs(key);
    return cur;
  }

  function applyDeviceAttrs() {
    const d = getDevicePrefs();
    if (d.reduceMotion) document.documentElement.setAttribute("data-motion", "reduce");
    else document.documentElement.removeAttribute("data-motion");
  }

  function dispatchPrefs(key) {
    if (!key || key === "boot") return;
    try {
      window.dispatchEvent(new CustomEvent("eh-prefs", {
        detail: Object.assign({ key: key }, getPrefs(), getDevicePrefs()),
      }));
    } catch (e) {}
  }

  function applyNamespacePrefs(key) {
    const p = getPrefs();
    applyTheme(p.theme, document.getElementById("btnTheme"), false);
    applyFont(p.font, false);
    setShowTopicTags(!!p.showTopicTags, false);
    applyDeviceAttrs();
    dispatchPrefs(key);
    return p;
  }

  function bootAppearance() {
    applyNamespacePrefs("boot");
  }

  function seedLegacyPrefsOnce() {
    const lib = loadState("_eh_library", null);
    const prefs = Object.assign({}, (lib && lib.prefs) || {});
    let changed = false;
    const t = LEGACY_SNAPSHOT.theme;
    if (prefs.theme == null && THEMES.includes(t) && t !== "light") {
      prefs.theme = t;
      changed = true;
    }
    const f = LEGACY_SNAPSHOT.font;
    if (prefs.font == null && (f === "large" || f === "xlarge")) {
      prefs.font = f;
      changed = true;
    }
    if (prefs.showTopicTags == null && LEGACY_SNAPSHOT.tags === "1") {
      prefs.showTopicTags = true;
      changed = true;
    }
    if (!changed) return;
    const next = Object.assign({}, lib || {});
    next.prefs = prefs;
    if (!next.updatedAt) next.updatedAt = 1;
    saveStateLocal("_eh_library", next);
  }

  function resetAllSettings() {
    const lib = loadState("_eh_library", null) || {};
    const next = Object.assign({}, lib);
    next.prefs = Object.assign({}, PREF_DEFAULTS, { drillOptionKeys: DEFAULT_OPTION_KEYS.slice() });
    saveState("_eh_library", next, { delay: 300 });
    try {
      localStorage.setItem(DEVICE_KEY, JSON.stringify({ reduceMotion: false, longPressMs: 520 }));
    } catch (e) {}
    if (window.ExamEink && typeof ExamEink.setMode === "function") ExamEink.setMode("auto");
    if (window.StudyCore && StudyCore.Collapse && typeof StudyCore.Collapse.setPrefs === "function") {
      StudyCore.Collapse.setPrefs({ displayMode: "summary", animStyle: "smooth", animSpeed: "normal" });
    }
    applyDeviceAttrs();
    applyNamespacePrefs("reset");
  }

  function resetShelfOrder() {
    const lib = loadState("_eh_library", null) || {};
    const next = Object.assign({}, lib);
    next.subjectOrder = [];
    next.bookOrders = {};
    saveState("_eh_library", next, { delay: 300 });
    dispatchPrefs("shelf-order");
  }

  /* Theme & Font. 主题按钮文案是「下一次切换」，设置面板里则直接标出当前值。 */
  function getTheme() {
    return getPrefs().theme;
  }

  function applyTheme(t, btnEl, persistSync) {
    const theme = THEMES.includes(t) ? t : "light";
    if (theme === "light") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
    const btn = btnEl || document.getElementById("btnTheme");
    if (btn) btn.textContent = THEME_LABELS[theme] || "护眼";
    try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
    if (persistSync) writePref("theme", theme);
  }

  function getFont() {
    return getPrefs().font;
  }

  function applyFont(f, persistSync) {
    const font = f === "large" || f === "xlarge" ? f : "normal";
    if (font === "normal") document.documentElement.removeAttribute("data-font");
    else document.documentElement.setAttribute("data-font", font);
    try { localStorage.setItem(FONT_KEY, font); } catch (e) {}
    if (persistSync) writePref("font", font);
  }

  function cycleTheme(btnEl) {
    const cur = getTheme();
    const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
    applyTheme(next, btnEl, true);
    dispatchPrefs("theme");
  }

  function getShowTopicTags() {
    return !!getPrefs().showTopicTags;
  }

  function setShowTopicTags(on, persistLib) {
    const value = !!on;
    let prev = false;
    try { prev = localStorage.getItem(TAG_PREF_KEY) === "1"; } catch (e) {}
    try { localStorage.setItem(TAG_PREF_KEY, value ? "1" : "0"); } catch (e) {}
    if (persistLib !== false) writePref("showTopicTags", value);
    if (prev !== value) {
      window.dispatchEvent(new CustomEvent("eh-tags-pref", { detail: { show: value } }));
    }
    if (persistLib !== false) {
      const dlg = document.getElementById("ehAuthDialog");
      if (dlg && dlg.open) renderAuthModalBody();
    }
  }

  /* 墨水屏开关插在主题按钮旁边。识别与首屏属性由 head 里的 eink.js 完成。 */
  function mountEinkControl() {
    if (!window.ExamEink || document.getElementById("btnEink")) return;
    const themeBtn = document.getElementById("btnTheme");
    if (!themeBtn) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "btnEink";
    btn.className = "btn";
    themeBtn.insertAdjacentElement("afterend", btn);
    const refresh = () => {
      const info = window.ExamEink.describe();
      btn.textContent = info.text;
      btn.title = info.title;
      btn.setAttribute("aria-pressed", info.on ? "true" : "false");
    };
    btn.addEventListener("click", () => {
      window.ExamEink.toggle();
      refresh();
    });
    window.ExamEink.onChange(refresh);
    refresh();
  }

  /* 账户与设置面板：使用原生顶层 <dialog closedby="any">、原生 switch 复选框与无障碍标签页。 */
  let modalMounted = false;
  let modalTab = "login";

  function ensureAuthModal() {
    if (modalMounted) return;
    modalMounted = true;
    const style = document.createElement("style");
    style.textContent = `
      @layer components {
        dialog.eh-auth-dialog {
          inline-size: min(680px, calc(100dvw - 28px));
          max-inline-size: 680px;
          max-block-size: min(860px, calc(100dvh - 36px));
          overflow: hidden;
          font-family: inherit;
        }
        dialog.eh-auth-dialog[open] {
          display: flex;
          flex-direction: column;
        }
        .eh-auth-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 24px 0;flex-shrink:0}
        .eh-auth-head h1{margin:0;font-size:1.1875rem;font-weight:700;letter-spacing:-.022em}
        .eh-save-note{margin:4px 0 0;font-size:.78125rem;line-height:1.4;color:var(--text-3,#636366);min-block-size:1.4em}
        .eh-save-note[data-state="syncing"]{color:var(--accent,#b25000)}
        .eh-save-note[data-state="error"]{color:var(--red,#c92a2a)}
        .eh-save-note[data-state="ok"]{color:var(--green,#1e7a38)}
        .eh-auth-close{min-block-size:36px;padding:0 15px;border:1px solid var(--border,#e5e5ea);background:var(--surface,#fff);color:var(--text,#1d1d1f);border-radius:999px;font-size:.84375rem;font-weight:600;cursor:pointer;transition:background-color 160ms var(--ease-out,ease),border-color 160ms var(--ease-out,ease),scale 280ms var(--spring-snappy,ease)}
        .eh-auth-close:hover{background:var(--surface-2,#efeff4);border-color:var(--border-strong,#c7c7cc)}
        .eh-auth-close:active{scale:.96}
        .eh-tabs{display:flex;gap:4px;padding:4px;margin:14px 24px 0;flex-shrink:0;overflow-x:auto;scrollbar-width:none;background:var(--seg-track,rgb(118 118 128/.12));border-radius:999px}
        .eh-tabs::-webkit-scrollbar{display:none}
        .eh-tab{position:relative;flex:1 0 auto;min-inline-size:72px;min-block-size:36px;padding:0 12px;border:1px solid transparent;background:transparent;color:var(--text-2,#424245);border-radius:999px;font-size:.84375rem;font-weight:600;cursor:pointer;transition:background-color 180ms var(--ease-out,ease),color 180ms var(--ease-out,ease),box-shadow 180ms var(--ease-out,ease),scale 260ms var(--spring-snappy,ease)}
        .eh-tab:hover:not([aria-selected="true"]){color:var(--text,#1d1d1f)}
        .eh-tab:active{scale:.965}
        .eh-tab[aria-selected="true"]{background:var(--seg-thumb,#fff);color:var(--text,#1d1d1f);font-weight:700;box-shadow:var(--seg-thumb-shadow,0 2px 6px rgb(0 0 0/.12))}
        .eh-auth-scroll{flex:1 1 auto;min-block-size:0;overflow-y:auto;overscroll-behavior:contain;padding:10px 24px 24px;-webkit-overflow-scrolling:touch}
        .eh-auth-foot{flex:0 0 auto;padding:11px 24px 15px;border-block-start:1px solid var(--border,#e5e5ea);font-size:.78125rem;line-height:1.45;color:var(--text-3,#636366)}
        .eh-set-kicker{margin:18px 0 4px;padding-block-start:4px;font-size:.71875rem;font-weight:700;letter-spacing:.06em;color:var(--text-3,#636366)}
        .eh-set-row{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 0;border-block-start:1px solid var(--border,#e5e5ea)}
        .eh-set-row.stack{flex-direction:column;align-items:stretch}
        .eh-set-copy{min-inline-size:0;flex:1}
        .eh-set-label{display:block;font-size:.90625rem;font-weight:650;line-height:1.35;cursor:pointer}
        .eh-set-hint{margin-block-start:3px;font-size:.78125rem;line-height:1.45;color:var(--text-3,#636366)}
        .eh-badge{display:inline-block;margin-inline-start:6px;padding:1px 7px;border:1px solid var(--border,#e5e5ea);border-radius:999px;font-size:.6875rem;font-weight:700;vertical-align:1px;color:var(--text-2,#424245)}
        .eh-badge.cloud{background:var(--primary-soft,#e8f2fc);border-color:var(--primary-border,#a8d0fa);color:var(--primary,#0071e3)}
        .eh-badge.local{background:var(--surface-2,#efeff4)}
        .eh-seg{display:flex;flex-wrap:wrap;gap:6px}
        .eh-seg button{flex:1 1 72px;min-block-size:38px;padding:6px 10px;border:1px solid var(--border,#e5e5ea);background:var(--surface,#fff);color:var(--text-2,#424245);border-radius:11px;font-size:.84375rem;font-weight:600;cursor:pointer;transition:background-color 160ms var(--ease-out,ease),border-color 160ms var(--ease-out,ease),color 160ms var(--ease-out,ease),scale 260ms var(--spring-snappy,ease)}
        .eh-seg button:hover:not([aria-pressed="true"]){background:var(--surface-2,#efeff4);color:var(--text,#1d1d1f)}
        .eh-seg button:active{scale:.965}
        .eh-seg button[aria-pressed="true"]{background:var(--primary,#0071e3);border-color:var(--primary,#0071e3);color:var(--on-primary,#fff)}
        .eh-key-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;margin-block-start:2px}
        .eh-key-cell{display:flex;flex-direction:column;align-items:center;gap:4px}
        .eh-key-slot{font-size:.75rem;font-weight:700;color:var(--text-3,#636366)}
        .eh-key-input{inline-size:100%;min-block-size:40px;padding:4px;border:1px solid var(--border-strong,#c7c7cc);border-radius:10px;background:var(--surface-2,#efeff4);color:var(--text,#1d1d1f);text-align:center;font:700 .9375rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;text-transform:uppercase;caret-color:transparent;cursor:pointer;transition:border-color 160ms var(--ease-out,ease),background-color 160ms var(--ease-out,ease),box-shadow 160ms var(--ease-out,ease)}
        .eh-key-input:hover{border-color:var(--primary,#0071e3)}
        .eh-key-input:focus{border-color:var(--primary,#0071e3);background:var(--surface,#fff);box-shadow:0 0 0 3px var(--primary-soft,#e8f2fc)}
        .eh-auth-tabs{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:3px;margin:14px 0;background:var(--seg-track,rgb(118 118 128/.12));border-radius:12px}
        .eh-auth-tab{min-block-size:36px;border:none;background:transparent;color:var(--text-2,#424245);border-radius:9px;font-size:.875rem;font-weight:650;cursor:pointer;transition:color 180ms var(--ease-out,ease),background-color 180ms var(--ease-out,ease)}
        .eh-auth-tab.active{background:var(--seg-thumb,#fff);color:var(--text,#1d1d1f);box-shadow:var(--seg-thumb-shadow,0 2px 6px rgb(0 0 0/.12))}
        .eh-auth-tabs.eh-seg-sliding.is-ready .eh-auth-tab.active{background:transparent;box-shadow:none}
        .eh-auth-field{margin-block-end:13px}
        .eh-auth-field label{display:block;margin-block-end:5px;font-size:.78125rem;font-weight:650;color:var(--text-2,#424245)}
        .eh-auth-field input{inline-size:100%;min-block-size:44px;padding:9px 13px;border:1px solid var(--border-strong,#c7c7cc);border-radius:12px;background:var(--surface-2,#efeff4);color:var(--text,#1d1d1f);font-size:max(1rem,1em);transition:border-color 160ms var(--ease-out,ease),background-color 160ms var(--ease-out,ease),box-shadow 160ms var(--ease-out,ease)}
        .eh-auth-field input:focus{border-color:var(--primary,#0071e3);background:var(--surface,#fff);box-shadow:0 0 0 3.5px var(--primary-soft,#e8f2fc)}
        .eh-pwd-wrap{display:flex;align-items:stretch;gap:7px}
        .eh-pwd-wrap input{flex:1 1 auto;min-inline-size:0}
        .eh-pwd-toggle{flex:0 0 auto;min-block-size:44px;padding:0 14px;border:1px solid var(--border,#e5e5ea);border-radius:12px;background:var(--surface,#fff);color:var(--text-2,#424245);font-size:.8125rem;font-weight:650;white-space:nowrap;transition:background-color 160ms var(--ease-out,ease),border-color 160ms var(--ease-out,ease),scale 260ms var(--spring-snappy,ease)}
        .eh-pwd-toggle:active{scale:.96}
        .eh-pwd-toggle[aria-pressed="true"]{background:var(--primary-soft,#e8f2fc);border-color:var(--primary-border,#a8d0fa);color:var(--primary,#0071e3)}
        .eh-auth-check{display:flex;align-items:center;gap:8px;margin:4px 0 14px;font-size:.84375rem;color:var(--text-2,#424245);cursor:pointer;min-block-size:36px}
        .eh-auth-check input{inline-size:18px;block-size:18px;accent-color:var(--primary,#0071e3)}
        .eh-auth-err{display:none;margin-block-end:12px;padding:10px 13px;border-radius:11px;background:var(--red-soft,#fdecec);border:1px solid var(--red-border,#f3b5b5);color:var(--red,#c92a2a);font-size:.8125rem;font-weight:650}
        .eh-auth-err.show{display:block}
        .eh-auth-submit,.eh-auth-logout,.eh-text-btn{min-block-size:44px;border-radius:999px;font-size:.90625rem;font-weight:650;cursor:pointer;transition:background-color 160ms var(--ease-out,ease),border-color 160ms var(--ease-out,ease),box-shadow 180ms var(--ease-out,ease),scale 280ms var(--spring-snappy,ease)}
        .eh-auth-submit:active:not(:disabled),.eh-auth-logout:active,.eh-text-btn:active{scale:.975}
        .eh-auth-submit{inline-size:100%;border:none;background:var(--primary,#0071e3);color:var(--on-primary,#fff);box-shadow:0 1px 0 rgb(255 255 255/.22) inset,0 2px 8px rgb(0 113 227/.22)}
        .eh-auth-submit:hover:not(:disabled){background:var(--primary-hover,#0062c4)}
        .eh-auth-submit:disabled{opacity:.55;cursor:not-allowed}
        .eh-auth-logout{inline-size:100%;border:1px solid var(--red-border,#f3b5b5);background:var(--red-soft,#fdecec);color:var(--red,#c92a2a)}
        .eh-btn-row{display:flex;flex-wrap:wrap;gap:8px;margin-block-start:8px}
        .eh-text-btn{padding:0 16px;border:1px solid var(--border,#e5e5ea);background:var(--surface,#fff);color:var(--text,#1d1d1f)}
        .eh-text-btn:hover{background:var(--surface-2,#efeff4)}
        .eh-text-btn.primary{background:var(--primary,#0071e3);border-color:var(--primary,#0071e3);color:var(--on-primary,#fff)}
        .eh-text-btn.warn{border-color:var(--amber-border,#f0c99e);background:var(--accent-soft,#fdf1e5);color:var(--accent,#b25000)}
        .eh-profile-name{margin:0;font-size:1.125rem;font-weight:750;letter-spacing:-.02em}
        .eh-profile-meta{margin:4px 0 0;font-size:.8125rem;color:var(--text-3,#636366)}
        .eh-sync-line{margin:8px 0 0;font-size:.8125rem;font-weight:700;color:var(--green,#1e7a38)}
        .eh-sync-line[data-state="error"]{color:var(--red,#c92a2a)}
        .eh-sync-line[data-state="syncing"]{color:var(--accent,#b25000)}
        .eh-role-badge{display:inline-block;margin-inline-start:6px;padding:2px 9px;border-radius:999px;font-size:.6875rem;font-weight:750;background:var(--accent-soft,#fdf1e5);color:var(--accent,#b25000)}
        .eh-admin-box{margin-block-start:8px;padding-block-start:10px;border-block-start:1px solid var(--border,#e5e5ea);font-size:.78125rem}
        .eh-admin-users{max-block-size:140px;overflow:auto;display:grid;gap:4px;margin-block-start:6px}
        .eh-admin-row{display:flex;justify-content:space-between;gap:8px;color:var(--text-2,#424245)}
        .eh-panel-note{margin:8px 0 0;font-size:.8125rem;font-weight:700;color:var(--accent,#b25000)}
        .eh-panel-note:empty{display:none}
        @media (max-width:560px){
          dialog.eh-auth-dialog{margin:0;inline-size:100dvw;max-inline-size:100dvw;block-size:100dvh;max-block-size:100dvh;border:none;border-radius:0;box-shadow:none}
          .eh-auth-head{padding-inline:16px}
          .eh-tabs{margin-inline:16px}
          .eh-auth-scroll,.eh-auth-foot{padding-inline:16px}
          .eh-key-grid{grid-template-columns:repeat(3,minmax(0,1fr))}
        }
      }
      @layer overrides {
        html[data-eink="on"] dialog.eh-auth-dialog{box-shadow:none;border:2px solid #000;border-radius:4px}
        html[data-eink="on"] .eh-tabs,html[data-eink="on"] .eh-auth-tabs{background:#fff;border:2px solid #000;border-radius:4px}
        html[data-eink="on"] .eh-tab[aria-selected="true"],html[data-eink="on"] .eh-auth-tab.active{background:#000;color:#fff;box-shadow:none}
        html[data-eink="on"] :is(.eh-auth-close,.eh-tab,.eh-seg button,.eh-auth-submit,.eh-auth-logout,.eh-text-btn,.eh-auth-tab,.eh-pwd-toggle,.eh-key-input){min-block-size:44px;border-radius:4px;box-shadow:none}
        html[data-eink="on"] .eh-badge{border-color:#000;background:#fff;color:#000;border-radius:2px}
      }
    `;
    document.head.appendChild(style);

    const dlg = document.createElement("dialog");
    dlg.className = "eh-dialog eh-dialog-wide eh-auth-dialog";
    dlg.id = "ehAuthDialog";
    dlg.setAttribute("closedby", "any");
    dlg.setAttribute("aria-labelledby", "ehAuthHeading");
    dlg.innerHTML = `
      <div class="eh-auth-head">
        <div>
          <h1 id="ehAuthHeading">账户与设置</h1>
          <p class="eh-save-note" id="ehSaveNote">改动会立即保存</p>
        </div>
        <button class="eh-auth-close" id="ehAuthClose" type="button">关闭</button>
      </div>
      <div class="eh-tabs" id="ehSettingsTablist" role="tablist" aria-label="设置分区">
        <button class="eh-tab" id="ehTabAccount" type="button" data-stab="account" role="tab" aria-selected="true" tabindex="0">账户</button>
        <button class="eh-tab" id="ehTabAppearance" type="button" data-stab="appearance" role="tab" aria-selected="false" tabindex="-1">外观</button>
        <button class="eh-tab" id="ehTabDrill" type="button" data-stab="drill" role="tab" aria-selected="false" tabindex="-1">刷题</button>
        <button class="eh-tab" id="ehTabShelf" type="button" data-stab="shelf" role="tab" aria-selected="false" tabindex="-1">书架</button>
      </div>
      <div class="eh-auth-scroll" id="ehAuthBody" role="tabpanel" aria-labelledby="ehTabAccount"></div>
      <div class="eh-auth-foot" id="ehAuthFoot"></div>
    `;
    document.body.appendChild(dlg);
    if (window.ExamUI && typeof ExamUI.wireDialog === "function") {
      ExamUI.wireDialog(dlg);
    }
    dlg.addEventListener("close", () => {
      confirmKind = "";
    });
    dlg.addEventListener("click", (e) => {
      if (e.target && e.target.id === "ehAuthClose") closeAuthModal();
    });
    // 遵循 tabs 指南：tablist 支持左右方向键、Home/End 切换且选中随焦点移动
    const tablist = dlg.querySelector("#ehSettingsTablist");
    if (tablist) {
      tablist.addEventListener("keydown", (e) => {
        const tabs = [...tablist.querySelectorAll('[role="tab"]')];
        const idx = tabs.indexOf(document.activeElement);
        if (idx < 0) return;
        let next = -1;
        if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
        else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = tabs.length - 1;
        if (next < 0) return;
        e.preventDefault();
        const targetTab = tabs[next];
        settingsTab = targetTab.dataset.stab;
        confirmKind = "";
        renderAuthModalBody();
        targetTab.focus();
      });
    }
  }

  function formatSyncTime(ts) {
    const d = new Date(Number(ts) || 0);
    if (!ts || Number.isNaN(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function syncPhrase() {
    if (!currentUser) return "游客 · 本机保存";
    if (syncStatus === "syncing") return "正在同步…";
    if (syncStatus === "error") return "本机已保存，同步待重试";
    if (lastSyncAt) return "已同步 · " + formatSyncTime(lastSyncAt);
    return "已登录";
  }

  function saveNoteState() {
    if (!currentUser) return "local";
    if (syncStatus === "syncing") return "syncing";
    if (syncStatus === "error") return "error";
    if (syncStatus === "synced") return "ok";
    return "local";
  }

  function paintSyncChrome() {
    const note = document.getElementById("ehSaveNote");
    if (note) {
      note.dataset.state = saveNoteState();
      note.textContent = panelNote || (currentUser
        ? (syncStatus === "syncing" ? "正在同步到云端…" : syncStatus === "error" ? "已保存在本机，云端待重试" : "已保存")
        : "已写在这台设备");
    }
    const line = document.getElementById("ehSyncLine");
    if (line) {
      line.dataset.state = syncStatus === "error" ? "error" : syncStatus === "syncing" ? "syncing" : "ok";
      line.textContent = syncPhrase();
    }
    const foot = document.getElementById("ehAuthFoot");
    if (foot) {
      if (settingsTab === "appearance") foot.textContent = "主题和字号随账号同步。减少动效和墨水屏只留在这台设备。";
      else if (settingsTab === "drill") foot.textContent = "未在链接里指定时，用这些默认值打开题目。做题进度不会被这里清掉。";
      else if (settingsTab === "shelf") foot.textContent = "分组、排序提示和收纳显示随账号同步。长按灵敏度只留在这台设备。";
      else foot.textContent = currentUser
        ? "做题记录、错题和标了「云同步」的偏好会跟着这个账号。"
        : "未登录时偏好记在本机游客名下。登录时勾选合并，才会带到账号里。";
    }
  }

  function flashPanel(msg) {
    panelNote = msg;
    paintSyncChrome();
    clearTimeout(panelNoteTimer);
    panelNoteTimer = setTimeout(() => {
      panelNote = "";
      paintSyncChrome();
    }, 2600);
  }

  function escHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function badge(kind) {
    return kind === "local"
      ? `<span class="eh-badge local">本机</span>`
      : `<span class="eh-badge cloud">云同步</span>`;
  }

  function segButtons(name, value, options) {
    return `<div class="eh-seg" role="group">${options.map((o) =>
      `<button type="button" data-set="${name}" data-val="${escHtml(o.value)}" aria-pressed="${String(value) === String(o.value) ? "true" : "false"}">${escHtml(o.label)}</button>`
    ).join("")}</div>`;
  }

  function toggleRow(name, on, label, hint, kind) {
    const id = "ehSw_" + name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const hintId = hint ? id + "_hint" : "";
    return `<div class="eh-set-row">
      <div class="eh-set-copy">
        <label class="eh-set-label" for="${id}">${escHtml(label)}${badge(kind)}</label>
        ${hint ? `<div class="eh-set-hint" id="${hintId}">${escHtml(hint)}</div>` : ""}
      </div>
      <input type="checkbox" switch class="eh-native-switch" id="${id}" name="${escHtml(name)}" data-toggle="${escHtml(name)}" ${on ? "checked" : ""} ${hintId ? `aria-describedby="${hintId}"` : ""} />
    </div>`;
  }

  function segRow(label, hint, kind, name, value, options) {
    return `<div class="eh-set-row stack">
      <div class="eh-set-copy">
        <div class="eh-set-label">${escHtml(label)}${badge(kind)}</div>
        ${hint ? `<div class="eh-set-hint">${escHtml(hint)}</div>` : ""}
      </div>
      ${segButtons(name, value, options)}
    </div>`;
  }

  function renderAccountTab() {
    if (!currentUser) {
      const isReg = modalTab === "register";
      return `
        <p class="eh-set-hint" style="margin-top:12px">登录后，做题记录和标了云同步的偏好会在设备之间合并。墨水屏仍只属于这台设备。</p>
        <div class="eh-auth-tabs" role="group" aria-label="登录或注册">
          <button class="eh-auth-tab ${!isReg ? "active" : ""}" data-atab="login" aria-pressed="${!isReg ? "true" : "false"}" type="button">登录</button>
          <button class="eh-auth-tab ${isReg ? "active" : ""}" data-atab="register" aria-pressed="${isReg ? "true" : "false"}" type="button">注册</button>
        </div>
        <div class="eh-auth-err" id="ehAuthErr" role="alert"></div>
        <form id="ehAuthForm" novalidate>
          <div class="eh-auth-field">
            <label for="ehUsername">用户名</label>
            <input id="ehUsername" name="username" type="text" autocomplete="username" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="next" minlength="2" maxlength="24" required />
          </div>
          ${isReg ? `<div class="eh-auth-field"><label for="ehDisplay">显示名（可选）</label><input id="ehDisplay" name="display_name" type="text" maxlength="24" autocomplete="nickname" enterkeyhint="next" /></div>` : ""}
          <div class="eh-auth-field">
            <label for="ehPassword">密码</label>
            <div class="eh-pwd-wrap">
              <input id="ehPassword" name="password" type="password" autocomplete="${isReg ? "new-password" : "current-password"}" minlength="4" maxlength="64" enterkeyhint="done" required />
              <button class="eh-pwd-toggle" id="ehTogglePwd" type="button" aria-pressed="false" aria-label="显示密码">显示</button>
            </div>
          </div>
          <label class="eh-auth-check" for="ehMergeGuest">
            <input id="ehMergeGuest" name="merge_guest" type="checkbox" ${isReg ? "checked" : ""} />
            <span>合并本机游客的做题进度和设置</span>
          </label>
          <button class="eh-auth-submit" id="ehSubmitBtn" type="submit">${isReg ? "注册并登录" : "登录"}</button>
        </form>`;
    }
    const admin = currentUser.role === "admin";
    return `
      <div class="eh-set-row" style="border-top:none">
        <div class="eh-set-copy">
          <p class="eh-profile-name">${escHtml(currentUser.displayName)}${admin ? `<span class="eh-role-badge">管理员</span>` : ""}</p>
          <p class="eh-profile-meta">@${escHtml(currentUser.username)} · 已登录</p>
          <p class="eh-sync-line" id="ehSyncLine">${escHtml(syncPhrase())}</p>
        </div>
      </div>
      <div class="eh-btn-row">
        <button class="eh-text-btn primary" type="button" data-act="sync-now">立即同步</button>
        <button class="eh-text-btn" type="button" data-act="switch-account">切换账号</button>
      </div>
      ${admin ? `<div class="eh-admin-box" id="ehAdminBox"><div class="eh-set-label">站点概览</div><div id="ehAdminContent" style="color:var(--text-3);margin-top:6px">加载中…</div></div>` : ""}
      <div class="eh-set-row stack">
        <div class="eh-set-copy">
          <div class="eh-set-label">同步范围</div>
          <div class="eh-set-hint">云同步：做题、错题、标记、主题、字号、刷题默认、书架分组和收纳显示。本机：墨水屏、减少动效、长按灵敏度。</div>
        </div>
        <button class="eh-auth-logout" id="ehBtnLogout" type="button">退出登录</button>
      </div>`;
  }

  function renderAppearanceTab() {
    const p = getPrefs();
    const dev = getDevicePrefs();
    const einkMode = window.ExamEink && ExamEink.getMode ? ExamEink.getMode() : "auto";
    let einkHint = "自动按设备判断。强制开或关不会同步到别的电脑。";
    if (window.ExamEink && ExamEink.describe) {
      const info = ExamEink.describe();
      const detected = ExamEink.detect && ExamEink.detect();
      einkHint = (detected ? "这台设备会被识别为墨水屏或大屏阅读器。" : "这台设备目前不会自动打开墨水屏。") + (info.on ? " 当前已启用。" : " 当前未启用。");
    }
    return `
      <h2 class="eh-set-kicker">随账号同步</h2>
      ${segRow("主题", "纸色是日常阅读，护眼偏绿，深色用于晚上。", "cloud", "theme", p.theme, [
        { value: "light", label: "纸色" },
        { value: "eyecare", label: "护眼" },
        { value: "dark", label: "深色" },
      ])}
      ${segRow("正文字号", "标准、偏大、更大。题干和书架一起缩放。", "cloud", "font", p.font, [
        { value: "normal", label: "标准" },
        { value: "large", label: "偏大" },
        { value: "xlarge", label: "更大" },
      ])}
      <h2 class="eh-set-kicker">只留在这台设备</h2>
      ${toggleRow("device.reduceMotion", dev.reduceMotion, "减少动效", "关掉折叠、切页和按钮动画，老设备与墨水屏更稳。", "local")}
      ${segRow("墨水屏", einkHint, "local", "eink", einkMode, [
        { value: "auto", label: "自动" },
        { value: "on", label: "开启" },
        { value: "off", label: "关闭" },
      ])}`;
  }

  function renderDrillTab() {
    const p = getPrefs();
    const countChoice = countCustomOpen ? "custom" : (p.defaultCount === "catalog" ? "catalog" : (p.defaultCount === 10 || p.defaultCount === 20 || p.defaultCount === 50 || p.defaultCount === 999 ? String(p.defaultCount) : "custom"));
    const customValue = p.defaultCount === "catalog" || p.defaultCount === 999 ? "" : String(p.defaultCount);
    const optKeys = sanitizeOptionKeys(p.drillOptionKeys);
    const keyPreset = detectOptionKeyPreset(optKeys);
    const conflicts = optKeys
      .filter((k) => Object.prototype.hasOwnProperty.call(DRILL_ACTION_KEYS, k))
      .map((k) => `${k}(${DRILL_ACTION_KEYS[k]})`);
    return `
      <h2 class="eh-set-kicker">随账号同步</h2>
      ${toggleRow("showTopicTags", p.showTopicTags, "显示考点分类", "题目前的眼睛按钮会跟着变。默认隐藏，避免考点名称提示答案。", "cloud")}
      <div class="eh-set-row stack">
        <div class="eh-set-copy">
          <div class="eh-set-label">刷题选项快捷键<span class="eh-badge cloud">云同步</span></div>
          <div class="eh-set-hint">桌面端刷题模式生效，选中任意格直接按键改键，数字 1–6 始终可用。</div>
        </div>
        <div class="eh-seg" role="group" aria-label="刷题选项快捷键方案">
          <button type="button" data-set="drillOptionKeysPreset" data-val="asdf" aria-pressed="${keyPreset === "asdf" ? "true" : "false"}">A S D F（默认）</button>
          <button type="button" data-set="drillOptionKeysPreset" data-val="abcd" aria-pressed="${keyPreset === "abcd" ? "true" : "false"}">A B C D</button>
          ${keyPreset === "custom" ? `<button type="button" data-act="reset-option-keys" aria-pressed="false">恢复默认</button>` : ""}
        </div>
        <div class="eh-key-grid" role="group" aria-label="自定义选项按键">
          ${OPTION_SLOT_LABELS.map((slot, i) => `
            <label class="eh-key-cell">
              <span class="eh-key-slot">选项 ${slot}</span>
              <input class="eh-key-input" type="text" maxlength="1" autocomplete="off" spellcheck="false" data-opt-key-idx="${i}" value="${escHtml(optKeys[i])}" aria-label="选项 ${slot} 快捷键，当前为 ${escHtml(optKeys[i])}" />
            </label>
          `).join("")}
        </div>
        ${conflicts.length ? `<div class="eh-set-hint">未揭晓答案时选项键优先（已复用 ${escHtml(conflicts.join("、"))}）。</div>` : ""}
      </div>
      ${segRow("默认进入模式", "只在打开题目时链接没有指定 mode 才使用。", "cloud", "defaultMode", p.defaultMode, [
        { value: "do", label: "做题" },
        { value: "study", label: "背题" },
        { value: "drill", label: "刷题" },
      ])}
      ${segRow("默认抽题数量", "按题库：模拟卷整卷，分类题库 20 题。链接里写了题量时以链接为准。", "cloud", "defaultCount", countChoice, [
        { value: "catalog", label: "按题库" },
        { value: "10", label: "10" },
        { value: "20", label: "20" },
        { value: "50", label: "50" },
        { value: "999", label: "全部" },
        { value: "custom", label: "自定义" },
      ])}
      ${countChoice === "custom" ? `<div class="eh-auth-field"><label for="ehCustomCount">自定义题数（1–500）</label><input id="ehCustomCount" name="custom_count" type="number" inputmode="numeric" min="1" max="500" step="1" value="${escHtml(customValue)}" /></div>` : ""}
      ${toggleRow("defaultRandom", p.defaultRandom, "随机顺序", "下次抽题默认打乱。当前这组题不会中途重排。", "cloud")}
      ${toggleRow("defaultAutoNext", p.defaultAutoNext, "答对自动下一题", "刷题时答对后自动前进。筛选里仍可临时关掉。", "cloud")}
      ${toggleRow("defaultOnlyMistakes", p.defaultOnlyMistakes, "只练错题", "下次进入时只抽已收录的错题。", "cloud")}
      ${segRow("背题解析", "背题模式进来时，答案默认展开或先收起。", "cloud", "studyAnswers", p.studyAnswers, [
        { value: "show", label: "直接展开" },
        { value: "hide", label: "先收起" },
      ])}
      ${segRow("桌面答题卡", "电脑和墨水屏宽屏上，做题/背题时答题卡默认展开或收起。手机仍用底部按钮。", "cloud", "desktopSheet", p.desktopSheet, [
        { value: "open", label: "展开" },
        { value: "closed", label: "收起" },
      ])}
      ${toggleRow("sheetAfterSubmit", p.sheetAfterSubmit, "交卷后展开答题卡", "做题模式交卷后把答题卡打开，方便对题号。", "cloud")}`;
  }

  function renderShelfTab() {
    const p = getPrefs();
    const dev = getDevicePrefs();
    const collapse = (window.StudyCore && StudyCore.Collapse && StudyCore.Collapse.getPrefs)
      ? StudyCore.Collapse.getPrefs()
      : { displayMode: "summary", animStyle: "smooth", animSpeed: "normal" };
    const confirm = confirmKind === "settings"
      ? `<div class="eh-set-row stack"><div class="eh-set-hint">恢复默认设置？主题、刷题默认和本机显示都会回到初始值。做题进度、错题、标记和书架顺序都会保留。</div><div class="eh-btn-row"><button class="eh-text-btn" type="button" data-act="cancel-confirm">取消</button><button class="eh-text-btn warn" type="button" data-act="confirm-reset-settings">确认恢复设置</button></div></div>`
      : confirmKind === "order"
        ? `<div class="eh-set-row stack"><div class="eh-set-hint">恢复默认排序？科目和书目回到目录顺序，权威模拟卷仍排在第一位。不会删除做题进度。</div><div class="eh-btn-row"><button class="eh-text-btn" type="button" data-act="cancel-confirm">取消</button><button class="eh-text-btn warn" type="button" data-act="confirm-reset-order">确认恢复排序</button></div></div>`
        : "";
    return `
      <h2 class="eh-set-kicker">随账号同步</h2>
      ${segRow("书架分组", "文件夹和「按模块快速刷题」这类有标题的分组，没单独点过时用这个默认。", "cloud", "shelfGroups", p.shelfGroups, [
        { value: "open", label: "默认展开" },
        { value: "closed", label: "默认收纳" },
      ])}
      ${toggleRow("sortHint", p.sortHint, "长按排序提示", "在书架上显示「长按书本进入排序」。", "cloud")}
      ${segRow("收纳后显示", "折叠条上保留摘要、只留标题，或改成关键词。", "cloud", "collapse.displayMode", collapse.displayMode, [
        { value: "summary", label: "一句话" },
        { value: "title", label: "仅标题" },
        { value: "keywords", label: "关键词" },
      ])}
      ${segRow("折叠动画", "减少动效打开时，动画会被压掉，这里的选择仍保留。", "cloud", "collapse.animStyle", collapse.animStyle, [
        { value: "smooth", label: "平滑" },
        { value: "book", label: "合拢" },
        { value: "folder", label: "收纳" },
        { value: "fade", label: "淡出" },
        { value: "none", label: "无" },
      ])}
      ${segRow("动画速度", "", "cloud", "collapse.animSpeed", collapse.animSpeed, [
        { value: "fast", label: "快" },
        { value: "normal", label: "适中" },
        { value: "slow", label: "舒缓" },
      ])}
      <h2 class="eh-set-kicker">只留在这台设备</h2>
      ${segRow("长按灵敏度", "按住书本多久进入排序。灵敏适合手指，稳妥适合墨水屏防误触。", "local", "device.longPressMs", String(dev.longPressMs), [
        { value: "380", label: "灵敏" },
        { value: "520", label: "标准" },
        { value: "760", label: "稳妥" },
      ])}
      <div class="eh-set-row stack">
        <div class="eh-set-copy">
          <div class="eh-set-label">恢复</div>
          <div class="eh-set-hint">两条都不会删除做题、错题或标记。</div>
        </div>
        <div class="eh-btn-row">
          <button class="eh-text-btn" type="button" data-act="ask-reset-order">恢复默认排序</button>
          <button class="eh-text-btn" type="button" data-act="ask-reset-settings">恢复默认设置</button>
        </div>
      </div>
      ${confirm}`;
  }

  function bindAccountForm() {
    const form = document.getElementById("ehAuthForm");
    if (!form) return;
    const userEl = document.getElementById("ehUsername");
    const pwdEl = document.getElementById("ehPassword");
    const togglePwdBtn = document.getElementById("ehTogglePwd");
    const errEl = document.getElementById("ehAuthErr");

    const clearFieldErr = (el) => {
      if (!el) return;
      el.removeAttribute("aria-invalid");
      if (el.getAttribute("aria-describedby") === "ehAuthErr") el.removeAttribute("aria-describedby");
    };
    const showFieldErr = (el, msg) => {
      if (errEl) {
        errEl.textContent = msg;
        errEl.classList.add("show");
      }
      if (el) {
        el.setAttribute("aria-invalid", "true");
        el.setAttribute("aria-describedby", "ehAuthErr");
        el.focus();
      }
    };

    if (userEl) userEl.addEventListener("input", () => clearFieldErr(userEl));
    if (pwdEl) pwdEl.addEventListener("input", () => clearFieldErr(pwdEl));
    if (togglePwdBtn && pwdEl) {
      togglePwdBtn.addEventListener("click", () => {
        const showing = pwdEl.type === "text";
        pwdEl.type = showing ? "password" : "text";
        togglePwdBtn.setAttribute("aria-pressed", showing ? "false" : "true");
        togglePwdBtn.setAttribute("aria-label", showing ? "显示密码" : "隐藏密码");
        togglePwdBtn.textContent = showing ? "显示" : "隐藏";
      });
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("ehSubmitBtn");
      if (errEl) errEl.classList.remove("show");
      clearFieldErr(userEl);
      clearFieldErr(pwdEl);

      const username = userEl.value.trim();
      const password = pwdEl.value;
      const display = document.getElementById("ehDisplay");
      const mergeGuest = document.getElementById("ehMergeGuest").checked;
      if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(username)) {
        showFieldErr(userEl, "用户名需为 2–24 位中文、字母、数字、下划线或短横线");
        return;
      }
      if (password.length < 4 || password.length > 64) {
        showFieldErr(pwdEl, "密码长度需在 4–64 位之间");
        return;
      }
      btn.disabled = true;
      btn.textContent = modalTab === "register" ? "注册中…" : "登录中…";
      try {
        if (modalTab === "register") {
          const name = display && display.value.trim() ? display.value.trim() : username;
          await register(username, password, name, mergeGuest);
        } else {
          await login(username, password, mergeGuest);
        }
        settingsTab = "account";
        flashPanel(modalTab === "register" ? "注册成功，已登录" : "已登录");
        renderAuthModalBody();
      } catch (err) {
        const box = document.getElementById("ehAuthErr");
        const again = document.getElementById("ehSubmitBtn");
        if (box) {
          box.textContent = err.message || "操作失败";
          box.classList.add("show");
        }
        if (again) {
          again.disabled = false;
          again.textContent = modalTab === "register" ? "注册并登录" : "登录";
        }
      }
    });
  }

  function bindAdminBox() {
    if (!currentUser || currentUser.role !== "admin") return;
    fetch("/api/admin/overview", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const box = document.getElementById("ehAdminContent");
        if (!box || !data || !data.stats) {
          if (box && !data) box.textContent = "统计暂不可用";
          return;
        }
        const rows = (data.users || []).map((u) =>
          `<div class="eh-admin-row"><span>${escHtml(u.username)}${u.role === "admin" ? " · 管理" : ""}</span><span>${u.syncedExams} 套</span></div>`
        ).join("");
        box.innerHTML = `<div>用户 ${data.stats.totalUsers} · 会话 ${data.stats.activeSessions} · 记录 ${data.stats.totalProgressRows}</div><div class="eh-admin-users">${rows || "<div>暂无用户</div>"}</div>`;
      })
      .catch(() => {
        const box = document.getElementById("ehAdminContent");
        if (box) box.textContent = "统计暂不可用";
      });
  }

  function renderAuthModalBody() {
    const body = document.getElementById("ehAuthBody");
    if (!body) return;
    const top = body.scrollTop;
    let activeTabId = "ehTabAccount";
    document.querySelectorAll("#ehAuthDialog [data-stab]").forEach((tab) => {
      const on = tab.dataset.stab === settingsTab;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      if (on && tab.id) activeTabId = tab.id;
    });
    body.setAttribute("aria-labelledby", activeTabId);
    const html = settingsTab === "appearance"
      ? renderAppearanceTab()
      : settingsTab === "drill"
        ? renderDrillTab()
        : settingsTab === "shelf"
          ? renderShelfTab()
          : renderAccountTab();
    body.innerHTML = `<p class="eh-panel-note" id="ehPanelNote">${escHtml(panelNote)}</p>` + html;
    if (window.ExamUI && typeof ExamUI.markNativeSwitches === "function") {
      ExamUI.markNativeSwitches(body);
    }
    body.scrollTop = top;
    paintSyncChrome();
    if (settingsTab === "account") {
      bindAccountForm();
      bindAdminBox();
      const logoutBtn = document.getElementById("ehBtnLogout");
      if (logoutBtn) {
        logoutBtn.addEventListener("click", async () => {
          await logout();
          closeAuthModal();
        });
      }
    }
  }

  async function handleSettingsClick(e) {
    const atab = e.target.closest("[data-atab]");
    if (atab) {
      modalTab = atab.dataset.atab === "register" ? "register" : "login";
      renderAuthModalBody();
      return;
    }
    const stab = e.target.closest("[data-stab]");
    if (stab) {
      settingsTab = stab.dataset.stab;
      confirmKind = "";
      renderAuthModalBody();
      return;
    }
    const act = e.target.closest("[data-act]");
    if (act) {
      const name = act.dataset.act;
      if (name === "sync-now") {
        if (!currentUser) return;
        act.disabled = true;
        act.textContent = "同步中…";
        await syncFromCloud(false);
        flashPanel(syncStatus === "synced" ? "同步完成" : "同步未完成，本机记录仍在");
        renderAuthModalBody();
        return;
      }
      if (name === "switch-account") {
        await logout();
        settingsTab = "account";
        modalTab = "login";
        flashPanel("已退出，可以登录另一个账号");
        renderAuthModalBody();
        return;
      }
      if (name === "reset-option-keys") {
        setPref("drillOptionKeys", DEFAULT_OPTION_KEYS.slice());
        flashPanel("已恢复默认选项快捷键（A S D F）");
        renderAuthModalBody();
        return;
      }
      if (name === "ask-reset-settings") { confirmKind = "settings"; renderAuthModalBody(); return; }
      if (name === "ask-reset-order") { confirmKind = "order"; renderAuthModalBody(); return; }
      if (name === "cancel-confirm") { confirmKind = ""; renderAuthModalBody(); return; }
      if (name === "confirm-reset-settings") {
        confirmKind = "";
        resetAllSettings();
        flashPanel("已恢复默认设置，做题进度还在");
        renderAuthModalBody();
        return;
      }
      if (name === "confirm-reset-order") {
        confirmKind = "";
        resetShelfOrder();
        flashPanel("已恢复默认排序，做题进度还在");
        renderAuthModalBody();
        return;
      }
    }
    const setBtn = e.target.closest("[data-set]");
    if (!setBtn) return;
    const name = setBtn.dataset.set;
    const val = setBtn.dataset.val;
    if (name === "theme") {
      applyTheme(val, document.getElementById("btnTheme"), true);
      dispatchPrefs("theme");
    } else if (name === "font") {
      applyFont(val, true);
      dispatchPrefs("font");
    } else if (name === "eink") {
      if (window.ExamEink && ExamEink.setMode) ExamEink.setMode(val);
    } else if (name === "device.longPressMs") {
      setDevicePref("longPressMs", Number(val));
    } else if (name.indexOf("collapse.") === 0) {
      const field = name.slice("collapse.".length);
      if (window.StudyCore && StudyCore.Collapse && StudyCore.Collapse.setPrefs) {
        const patch = {};
        patch[field] = val;
        StudyCore.Collapse.setPrefs(patch);
      }
      dispatchPrefs(field);
    } else if (name === "drillOptionKeysPreset") {
      const presetKeys = OPTION_KEY_PRESETS[val] || DEFAULT_OPTION_KEYS;
      setPref("drillOptionKeys", presetKeys.slice());
      flashPanel(val === "abcd" ? "已切换为 A B C D 选项快捷键" : "已切换为默认 A S D F 选项快捷键");
    } else if (name === "defaultCount") {
      if (val === "custom") {
        countCustomOpen = true;
      } else {
        countCustomOpen = false;
        setPref("defaultCount", val === "catalog" ? "catalog" : Number(val));
      }
    } else {
      setPref(name, val);
    }
    renderAuthModalBody();
    if (name === "defaultCount" && val === "custom") {
      const input = document.getElementById("ehCustomCount");
      if (input) input.focus();
    }
  }

  function handleSettingsChange(e) {
    const target = e.target;
    if (!target) return;
    if (target.dataset && target.dataset.toggle) {
      const name = target.dataset.toggle;
      const next = !!target.checked;
      if (name === "device.reduceMotion") setDevicePref("reduceMotion", next);
      else if (name === "showTopicTags") {
        setShowTopicTags(next, true);
        dispatchPrefs("showTopicTags");
      } else {
        setPref(name, next);
      }
      paintSyncChrome();
      return;
    }
    if (target.id === "ehCustomCount") {
      const n = Math.floor(Number(target.value));
      if (!Number.isFinite(n)) return;
      countCustomOpen = true;
      setPref("defaultCount", Math.min(500, Math.max(1, n)));
      flashPanel("已保存自定义题数");
      renderAuthModalBody();
    }
  }

  function applySingleOptionKey(idx, rawKey) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= OPTION_SLOT_LABELS.length) return;
    const ch = String(rawKey || "").trim().toUpperCase();
    if (!/^[A-Z0-9]$/.test(ch)) return;
    const next = sanitizeOptionKeys(getPrefs().drillOptionKeys);
    if (next[idx] !== ch) {
      const dupIdx = next.indexOf(ch);
      if (dupIdx !== -1 && dupIdx !== idx) next[dupIdx] = next[idx];
      next[idx] = ch;
      setPref("drillOptionKeys", next);
      flashPanel(`选项 ${OPTION_SLOT_LABELS[idx]} 已设为 ${ch}`);
      renderAuthModalBody();
    }
    const nextIdx = Math.min(OPTION_SLOT_LABELS.length - 1, idx + 1);
    const targetInput = document.querySelector(`#ehAuthDialog [data-opt-key-idx="${nextIdx}"]`);
    if (targetInput) {
      targetInput.focus();
      try { targetInput.select(); } catch (err) {}
    }
  }

  function handleSettingsKeydown(e) {
    const target = e.target;
    if (!target || !target.dataset || target.dataset.optKeyIdx == null) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const idx = Number(target.dataset.optKeyIdx);
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const nextIdx = e.key === "ArrowRight"
        ? (idx + 1) % OPTION_SLOT_LABELS.length
        : (idx - 1 + OPTION_SLOT_LABELS.length) % OPTION_SLOT_LABELS.length;
      const el = document.querySelector(`#ehAuthDialog [data-opt-key-idx="${nextIdx}"]`);
      if (el) { el.focus(); try { el.select(); } catch (err) {} }
      return;
    }
    if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      return;
    }
    if (/^[a-zA-Z0-9]$/.test(e.key)) {
      e.preventDefault();
      applySingleOptionKey(idx, e.key);
    }
  }

  function handleSettingsInput(e) {
    const target = e.target;
    if (!target || !target.dataset || target.dataset.optKeyIdx == null) return;
    const idx = Number(target.dataset.optKeyIdx);
    const m = String(target.value || "").toUpperCase().match(/[A-Z0-9](?=[^A-Z0-9]*$)/);
    if (m) {
      applySingleOptionKey(idx, m[0]);
    } else {
      const cur = sanitizeOptionKeys(getPrefs().drillOptionKeys);
      target.value = cur[idx] || DEFAULT_OPTION_KEYS[idx];
    }
  }

  function handleSettingsFocusIn(e) {
    const target = e.target;
    if (target && target.dataset && target.dataset.optKeyIdx != null) {
      try { target.select(); } catch (err) {}
    }
  }

  function refreshOpenSettings(kind) {
    try {
      const dlg = document.getElementById("ehAuthDialog");
      if (!dlg || !dlg.open) return;
      if (kind === "data") renderAuthModalBody();
      else paintSyncChrome();
    } catch (e) {}
  }

  function openAuthModal(defaultTab) {
    ensureAuthModal();
    if (defaultTab === "register" || defaultTab === "login") {
      modalTab = defaultTab;
      settingsTab = "account";
    } else if (defaultTab === "appearance" || defaultTab === "drill" || defaultTab === "shelf" || defaultTab === "account") {
      settingsTab = defaultTab;
    }
    const dlg = document.getElementById("ehAuthDialog");
    if (!dlg.dataset.bound) {
      dlg.dataset.bound = "1";
      dlg.addEventListener("click", handleSettingsClick);
      dlg.addEventListener("change", handleSettingsChange);
      dlg.addEventListener("keydown", handleSettingsKeydown);
      dlg.addEventListener("input", handleSettingsInput);
      dlg.addEventListener("focusin", handleSettingsFocusIn);
    }
    renderAuthModalBody();
    if (window.ExamUI && typeof ExamUI.openDialog === "function") ExamUI.openDialog(dlg);
    else if (typeof dlg.showModal === "function") { if (!dlg.open) dlg.showModal(); }
    else dlg.setAttribute("open", "");
  }

  function openSettings(section) {
    openAuthModal(section || "appearance");
  }

  function closeAuthModal() {
    const dlg = document.getElementById("ehAuthDialog");
    if (dlg) {
      if (window.ExamUI && typeof ExamUI.closeDialog === "function") ExamUI.closeDialog(dlg);
      else if (typeof dlg.close === "function") { if (dlg.open) dlg.close(); }
      else dlg.removeAttribute("open");
    }
    confirmKind = "";
  }

  async function syncNow() {
    if (!currentUser) return { ok: false, status: "local" };
    await syncFromCloud(false);
    return { ok: syncStatus === "synced", status: syncStatus, at: lastSyncAt };
  }

  function updateAccountButton(btnEl) {
    if (!btnEl) return;
    if (currentUser) {
      const dot = syncStatus === "syncing" ? "↻" : syncStatus === "error" ? "!" : (currentUser.role === "admin" ? "★" : "●");
      btnEl.textContent = `${dot} ${currentUser.displayName}`;
      btnEl.title = syncStatus === "error" ? "已登录，同步待重试" : "账户、同步与设置";
    } else {
      btnEl.textContent = "账户";
      btnEl.title = "登录、云同步与设置";
    }
  }

  window.ExamAccount = {
    init,
    register,
    login,
    logout,
    syncNow,
    getUser: () => currentUser,
    isAdmin: () => !!(currentUser && currentUser.role === "admin"),
    getSyncStatus: () => syncStatus,
    getLastSyncAt: () => lastSyncAt,
    onChange: (fn) => {
      listeners.push(fn);
      return () => {
        listeners = listeners.filter((x) => x !== fn);
      };
    },
    loadProgress,
    saveProgress,
    loadState,
    saveState,
    getNamespace,
    loadMixProgress,
    saveMixProgress,
    emptyProgress,
    normalizeBank,
    buildMixBank,
    normStem,
    canonicalQuestionId,
    reconcileCanonProgress,
    getShowTopicTags,
    setShowTopicTags,
    getPrefs,
    setPref,
    getDevicePrefs,
    setDevicePref,
    resetAllSettings,
    resetShelfOrder,
    isObjective,
    checkAnswer,
    isAnswered,
    formatRefAnswer,
    formatUserAnswer,
    normJudge,
    getTheme,
    applyTheme,
    cycleTheme,
    mountEinkControl,
    getFont,
    applyFont,
    openAuthModal,
    openSettings,
    closeAuthModal,
    updateAccountButton,
  };

  bootAppearance();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountEinkControl);
  } else {
    mountEinkControl();
  }
})();
