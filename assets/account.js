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
 */
(function () {
  const THEME_KEY = "exam_hub_theme_v1";
  const FONT_KEY = "exam_hub_font_v1";
  const THEMES = ["light", "eyecare", "dark"];
  const THEME_LABELS = { light: "护眼", eyecare: "深色", dark: "浅色" };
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

  // kind: "status" (save/push status change only) | "data" (auth/cloud pull changed underlying progress)
  function emitChange(kind) {
    const eventKind = kind || "data";
    listeners.forEach((fn) => {
      try {
        fn({ user: currentUser, syncStatus, kind: eventKind });
      } catch (e) {}
    });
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
    return JSON.parse(JSON.stringify(v));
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

    if (currentUser) {
      syncStatus = "syncing";
      // status 事件不会触发做题页整页重绘，避免打断填空/简答输入焦点
      emitChange("status");
      clearTimeout(syncTimers[examId]);
      syncTimers[examId] = setTimeout(() => {
        pushProgressToCloud(examId, norm);
      }, 550);
    }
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
      syncStatus = "syncing";
      emitChange("status");
      clearTimeout(syncTimers[stateKey]);
      const delay = (opts && typeof opts.delay === "number") ? opts.delay : 650;
      syncTimers[stateKey] = setTimeout(() => {
        pushProgressToCloud(stateKey, copy);
      }, delay);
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

  async function pushProgressToCloud(examId, payload) {
    if (!currentUser) return;
    try {
      const res = await fetch("/api/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ examId, payload }),
      });
      syncStatus = res.ok ? "synced" : "error";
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

      // Sync theme/font preferences restored from cloud _eh_library
      const syncedLib = loadState("_eh_library", null);
      if (syncedLib && syncedLib.prefs) {
        if (syncedLib.prefs.theme && THEMES.includes(syncedLib.prefs.theme)) {
          applyTheme(syncedLib.prefs.theme, document.getElementById("btnTheme"), false);
        }
        if (syncedLib.prefs.font) {
          applyFont(syncedLib.prefs.font, false);
        }
        if (typeof syncedLib.prefs.showTopicTags === "boolean") {
          setShowTopicTags(syncedLib.prefs.showTopicTags, false);
        }
      }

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
    } catch (e) {
      syncStatus = "error";
    }
    emitChange("data");
  }

  async function init() {
    migrateLegacyGuestOnce();
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (res.ok) {
        const data = await res.json();
        currentUser = data.user || null;
        if (currentUser) {
          await syncFromCloud(false);
          return currentUser;
        }
      }
    } catch (e) {
      // Offline or static preview without functions
    }
    syncStatus = "local";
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
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch (e) {}
    currentUser = null;
    syncStatus = "local";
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
      return [...ans].sort().join("、");
    }
    const s = String(ans).trim();
    if (!s) return "未作答";
    if (q.qt === "true_false") return normJudge(s) === "对" ? "A. 对" : "B. 错";
    return s;
  }

  /* Theme & Font Helper */
  function getTheme() {
    try {
      return localStorage.getItem(THEME_KEY) || "light";
    } catch (e) {
      return "light";
    }
  }

  function applyTheme(t, btnEl, persistSync) {
    document.documentElement.setAttribute("data-theme", t === "light" ? "" : t);
    if (btnEl) btnEl.textContent = THEME_LABELS[t] || "护眼";
    try {
      localStorage.setItem(THEME_KEY, t);
    } catch (e) {}
    if (persistSync) {
      const lib = loadState("_eh_library", {}) || {};
      lib.prefs = Object.assign({}, lib.prefs || {}, { theme: t });
      saveState("_eh_library", lib, { delay: 900 });
    }
  }

  function getFont() {
    try {
      return localStorage.getItem(FONT_KEY) || "normal";
    } catch (e) {
      return "normal";
    }
  }

  function applyFont(f, persistSync) {
    document.documentElement.setAttribute("data-font", f === "large" ? "large" : "");
    try {
      localStorage.setItem(FONT_KEY, f === "large" ? "large" : "normal");
    } catch (e) {}
    if (persistSync) {
      const lib = loadState("_eh_library", {}) || {};
      lib.prefs = Object.assign({}, lib.prefs || {}, { font: f === "large" ? "large" : "normal" });
      saveState("_eh_library", lib, { delay: 900 });
    }
  }

  function cycleTheme(btnEl) {
    const cur = getTheme();
    const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
    applyTheme(next, btnEl, true);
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

  /* Reusable Auth Modal UI */
  let modalMounted = false;
  let modalTab = "login";

  function ensureAuthModal() {
    if (modalMounted) return;
    modalMounted = true;
    const style = document.createElement("style");
    style.textContent = `
      .eh-auth-backdrop{display:none;position:fixed;inset:0;background:rgba(15,23,42,.52);z-index:90;place-items:center;padding:18px}
      .eh-auth-backdrop.open{display:grid}
      .eh-auth-card{width:100%;max-width:390px;background:var(--surface,#fff);color:var(--text,#1e2320);border:1px solid var(--border,#e3ddd0);border-radius:14px;padding:22px;box-shadow:0 16px 40px rgba(0,0,0,.22);font-family:inherit}
      .eh-auth-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
      .eh-auth-head h3{margin:0;font-size:17px;font-weight:800}
      .eh-auth-close{border:1px solid var(--border,#e3ddd0);background:var(--surface-2,#f0ece3);color:var(--text-2,#4b514c);border-radius:8px;padding:4px 10px;font-size:13px;font-weight:600;cursor:pointer}
      .eh-auth-tabs{display:grid;grid-template-columns:1fr 1fr;background:var(--surface-2,#f0ece3);border:1px solid var(--border,#e3ddd0);border-radius:10px;padding:3px;gap:3px;margin-bottom:16px}
      .eh-auth-tab{border:none;background:transparent;color:var(--text-2,#4b514c);padding:7px;border-radius:7px;font-size:13.5px;font-weight:700;cursor:pointer}
      .eh-auth-tab.active{background:var(--primary,#2b2f36);color:var(--on-primary,#fff)}
      .eh-auth-field{margin-bottom:12px}
      .eh-auth-field label{display:block;font-size:12.5px;font-weight:700;color:var(--text-2,#4b514c);margin-bottom:5px}
      .eh-auth-field input{width:100%;min-height:42px;padding:8px 12px;border:1.5px solid var(--border,#e3ddd0);border-radius:10px;background:var(--surface-2,#f0ece3);color:var(--text,#1e2320);font-size:15px;outline:none;box-sizing:border-box}
      .eh-auth-field input:focus{border-color:var(--primary,#2b2f36);background:var(--surface,#fff)}
      .eh-auth-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-2,#4b514c);margin:10px 0 14px;cursor:pointer}
      .eh-auth-err{display:none;margin-bottom:12px;padding:9px 12px;border-radius:9px;background:var(--red-soft,#f8e9e6);border:1px solid var(--red-border,#e6bcb5);color:var(--red,#b4382c);font-size:13px;font-weight:600}
      .eh-auth-err.show{display:block}
      .eh-auth-submit{width:100%;min-height:44px;border:none;border-radius:10px;background:var(--primary,#2b2f36);color:var(--on-primary,#fff);font-size:15px;font-weight:700;cursor:pointer}
      .eh-auth-submit:disabled{opacity:.5;cursor:not-allowed}
      .eh-profile-box{padding:4px 0 14px;margin-bottom:14px;border-bottom:1px solid var(--border,#e3ddd0);font-size:14px}
      .eh-profile-box strong{display:inline-flex;align-items:center;gap:6px;font-size:16px;margin-bottom:4px}
      .eh-role-badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:700;background:var(--amber-soft,#f6ead9);color:var(--amber,#b86a1b)}
      .eh-admin-box{padding:0 0 14px;margin-bottom:14px;border-bottom:1px solid var(--border,#e3ddd0);font-size:12.5px}
      .eh-admin-title{font-weight:800;color:var(--accent,#b86a1b);margin-bottom:6px;display:flex;justify-content:space-between;align-items:center}
      .eh-admin-users{max-height:132px;overflow-y:auto;margin-top:8px;padding-top:6px;display:grid;gap:4px}
      .eh-admin-row{display:flex;justify-content:space-between;gap:8px;color:var(--text-2,#4b514c)}
      .eh-auth-logout{width:100%;min-height:42px;border:1px solid var(--red-border,#e6bcb5);border-radius:10px;background:var(--red-soft,#f8e9e6);color:var(--red,#b4382c);font-size:14px;font-weight:700;cursor:pointer}
    `;
    document.head.appendChild(style);

    const wrap = document.createElement("div");
    wrap.className = "eh-auth-backdrop";
    wrap.id = "ehAuthBackdrop";
    wrap.innerHTML = `<div class="eh-auth-card" role="dialog" aria-modal="true" aria-label="账户与云同步">
      <div class="eh-auth-head">
        <h3 id="ehAuthHeading">账户登录</h3>
        <button class="eh-auth-close" id="ehAuthClose" type="button">关闭</button>
      </div>
      <div id="ehAuthBody"></div>
    </div>`;
    document.body.appendChild(wrap);

    wrap.addEventListener("click", (e) => {
      if (e.target === wrap || e.target.id === "ehAuthClose") closeAuthModal();
    });
  }

  const TAG_PREF_KEY = "exam_hub_show_topic_tags_v1";

  function getShowTopicTags() {
    try {
      return localStorage.getItem(TAG_PREF_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function setShowTopicTags(on, persistLib) {
    const value = !!on;
    try {
      localStorage.setItem(TAG_PREF_KEY, value ? "1" : "0");
    } catch (e) {}
    if (persistLib !== false) {
      const lib = loadState("_eh_library", {}) || {};
      lib.prefs = Object.assign({}, lib.prefs || {}, { showTopicTags: value });
      saveState("_eh_library", lib, { delay: 900 });
    }
    window.dispatchEvent(new CustomEvent("eh-tags-pref", { detail: { show: value } }));
  }

  function studySettingsHtml() {
    const on = getShowTopicTags();
    return `<div class="eh-profile-box" style="margin-top:4px">
      <div style="font-weight:800;margin-bottom:8px">学习设置</div>
      <label class="eh-auth-check" style="margin:0">
        <input id="ehShowTopicTags" type="checkbox" ${on ? "checked" : ""} />
        <span>刷题时默认显示考点分类</span>
      </label>
      <div style="font-size:12.5px;color:var(--text-3);margin-top:6px">默认隐藏，避免考点名称提示答案。题号和题型始终显示。</div>
    </div>`;
  }

  function bindStudySettings() {
    const box = document.getElementById("ehShowTopicTags");
    if (!box) return;
    box.addEventListener("change", () => setShowTopicTags(box.checked));
  }

  function escHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function renderAuthModalBody() {
    const body = document.getElementById("ehAuthBody");
    const heading = document.getElementById("ehAuthHeading");
    if (!body) return;

    if (currentUser) {
      const admin = currentUser.role === "admin";
      heading.textContent = admin ? "管理员账户" : "账户";
      const statusText =
        syncStatus === "syncing"
          ? "正在同步..."
          : syncStatus === "error"
          ? "同步待重试（已保存本机）"
          : "云同步已开启";
      body.innerHTML = `
        <div class="eh-profile-box">
          <strong>${escHtml(currentUser.displayName)}${admin ? `<span class="eh-role-badge">管理员</span>` : ""}</strong>
          <div style="color:var(--text-3);font-size:13px">@${escHtml(currentUser.username)}</div>
          <div style="color:var(--green);font-size:12.5px;margin-top:6px;font-weight:600">● ${statusText}</div>
        </div>
        ${admin ? `<div class="eh-admin-box" id="ehAdminBox"><div class="eh-admin-title"><span>站点统计</span><span style="font-size:11px;color:var(--text-3)">/api/admin/overview</span></div><div id="ehAdminContent" style="color:var(--text-3)">加载中...</div></div>` : ""}
        ${studySettingsHtml()}
        <button class="eh-auth-logout" id="ehBtnLogout" type="button">退出登录</button>
      `;
      bindStudySettings();
      if (admin) {
        fetch("/api/admin/overview", { credentials: "same-origin" })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            const box = document.getElementById("ehAdminContent");
            if (!box || !data || !data.stats) return;
            const rows = (data.users || [])
              .map(
                (u) =>
                  `<div class="eh-admin-row"><span>${escHtml(u.username)}${u.role === "admin" ? " [管理]" : ""}</span><span>${u.syncedExams} 套</span></div>`
              )
              .join("");
            box.innerHTML = `
              <div>用户 <b>${data.stats.totalUsers}</b> · 会话 <b>${data.stats.activeSessions}</b> · 记录 <b>${data.stats.totalProgressRows}</b></div>
              <div class="eh-admin-users">${rows || "<div>暂无用户</div>"}</div>
            `;
          })
          .catch(() => {
            const box = document.getElementById("ehAdminContent");
            if (box) box.textContent = "统计暂不可用";
          });
      }
      document.getElementById("ehBtnLogout").addEventListener("click", async () => {
        await logout();
        closeAuthModal();
      });
      return;
    }

    heading.textContent = modalTab === "register" ? "注册" : "登录";
    body.innerHTML = `
      <div class="eh-auth-tabs">
        <button class="eh-auth-tab ${modalTab === "login" ? "active" : ""}" data-atab="login" type="button">登录</button>
        <button class="eh-auth-tab ${modalTab === "register" ? "active" : ""}" data-atab="register" type="button">注册</button>
      </div>
      <div class="eh-auth-err" id="ehAuthErr"></div>
      <form id="ehAuthForm">
        <div class="eh-auth-field">
          <label for="ehUsername">用户名</label>
          <input id="ehUsername" type="text" autocomplete="username" required />
        </div>
        <div class="eh-auth-field">
          <label for="ehPassword">密码</label>
          <input id="ehPassword" type="password" autocomplete="${modalTab === "register" ? "new-password" : "current-password"}" required />
        </div>
        <label class="eh-auth-check">
          <input id="ehMergeGuest" type="checkbox" ${modalTab === "register" ? "checked" : ""} />
          <span>合并本机游客进度</span>
        </label>
        <button class="eh-auth-submit" id="ehSubmitBtn" type="submit">${modalTab === "register" ? "注册" : "登录"}</button>
      </form>
      ${studySettingsHtml()}
    `;
    bindStudySettings();

    body.querySelectorAll("[data-atab]").forEach((b) => {
      b.addEventListener("click", () => {
        modalTab = b.dataset.atab;
        renderAuthModalBody();
      });
    });

    document.getElementById("ehAuthForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("ehAuthErr");
      const btn = document.getElementById("ehSubmitBtn");
      errEl.classList.remove("show");
      const username = document.getElementById("ehUsername").value.trim();
      const password = document.getElementById("ehPassword").value;
      const mergeGuest = document.getElementById("ehMergeGuest").checked;

      btn.disabled = true;
      btn.textContent = modalTab === "register" ? "注册中..." : "登录中...";
      try {
        if (modalTab === "register") {
          await register(username, password, username, mergeGuest);
        } else {
          await login(username, password, mergeGuest);
        }
        closeAuthModal();
      } catch (err) {
        errEl.textContent = err.message || "操作失败";
        errEl.classList.add("show");
        btn.disabled = false;
        btn.textContent = modalTab === "register" ? "注册" : "登录";
      }
    });
  }

  function openAuthModal(defaultTab) {
    ensureAuthModal();
    if (defaultTab) modalTab = defaultTab;
    renderAuthModalBody();
    document.getElementById("ehAuthBackdrop").classList.add("open");
  }

  function closeAuthModal() {
    const el = document.getElementById("ehAuthBackdrop");
    if (el) el.classList.remove("open");
  }

  function updateAccountButton(btnEl) {
    if (!btnEl) return;
    if (currentUser) {
      const dot = syncStatus === "syncing" ? "↻" : (currentUser.role === "admin" ? "★" : "●");
      btnEl.textContent = `${dot} ${currentUser.displayName}`;
      btnEl.title = currentUser.role === "admin" ? "管理员账户" : "云同步已开启";
    } else {
      btnEl.textContent = "登录";
      btnEl.title = "登录账号以开启云端同步";
    }
  }

  window.ExamAccount = {
    init,
    register,
    login,
    logout,
    getUser: () => currentUser,
    isAdmin: () => !!(currentUser && currentUser.role === "admin"),
    getSyncStatus: () => syncStatus,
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
    closeAuthModal,
    updateAccountButton,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountEinkControl);
  } else {
    mountEinkControl();
  }
})();
