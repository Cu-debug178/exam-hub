/**
 * Exam Hub · 个人学习图书馆核心引擎（StudyCore）
 *
 * 职责与核心子系统：
 * 1. StudyCore.Library   — 书架定制（顺序、低饱和书本配色、分组文件夹、折叠收纳、归档恢复、自定义科目与导入资料索引）
 * 2. StudyCore.Study     — 显式复习确认记录（手动标记仍与折叠、掌握度分开存放）。
 *    考点列表的「已复习」另含一条派生规则：综合刷题里该考点的题全部至少作答一次，即视为已复习。
 * 3. StudyCore.Progress  — 统一动态学习进度与跨资料去重引擎（按标准化题干唯一标识去重，独立计算进度/正确率/掌握度）
 * 4. StudyCore.Collapse  — 多层级折叠收纳、一句话总结/关键词展示与用户编辑、可自定义折叠动效与速度
 * 5. StudyCore.Nav       — 全局阅读位置记忆与精准原位返回引擎（兼容页内返回、手机浏览器返回键、刷新、完成/中途退出练习）
 */
(function () {
  const BOOK_COLORS = [
    { id: "ochre", name: "赭石棕", spine: "#9b5c29", cover: "#efe2d0", ink: "#4a2c12" },
    { id: "sage", name: "青苔绿", spine: "#3f5c4a", cover: "#dde7df", ink: "#1f3527" },
    { id: "slate", name: "靛灰蓝", spine: "#3a4e5c", cover: "#dde4e8", ink: "#1e2e38" },
    { id: "terracotta", name: "陶土红", spine: "#7f4135", cover: "#ecdcd7", ink: "#462019" },
    { id: "teal", name: "松石青", spine: "#325658", cover: "#d9e6e6", ink: "#193335" },
    { id: "olive", name: "橄榄褐", spine: "#575837", cover: "#e6e6d6", ink: "#2e2f1a" },
    { id: "walnut", name: "胡桃木", spine: "#594636", cover: "#e6ddd4", ink: "#33251a" },
    { id: "plum", name: "绛烟灰", spine: "#5b4049", cover: "#e8dce0", ink: "#362028" },
  ];

  const COLLAPSE_ANIMS = [
    { id: "smooth", name: "平滑收缩" },
    { id: "book", name: "书本合拢" },
    { id: "folder", name: "文件夹收纳" },
    { id: "fade", name: "淡入淡出" },
    { id: "none", name: "无动画" },
  ];

  const COLLAPSE_SPEEDS = [
    { id: "fast", name: "快速" },
    { id: "normal", name: "适中" },
    { id: "slow", name: "舒缓" },
  ];

  const DISPLAY_MODES = [
    { id: "summary", name: "标题 + 一句话总结" },
    { id: "title", name: "仅保留标题" },
    { id: "keywords", name: "标题 + 关键词摘要" },
  ];

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normStem(s) {
    return String(s || "")
      .replace(/[\s\(\)（）？?。，,、；;：:“”""《》【】\[\]\u00a0]/g, "")
      .toLowerCase();
  }

  function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function canonicalQuestionId(stem, fallbackId) {
    if (window.ExamAccount && ExamAccount.canonicalQuestionId) {
      return ExamAccount.canonicalQuestionId(stem, fallbackId);
    }
    const n = normStem(stem);
    if (!n) return "q_" + String(fallbackId || "");
    return "qc_" + simpleHash(n) + "_" + n.length;
  }

  /**
   * 长按进入排序：短按仍打开。排序中可拖到另一本上松开，也可用箭头微调。
   * 墨水屏拖拽不跟手时，箭头和「完成」仍然可用。
   */
  function installShelfSort(rootEl, opts) {
    if (!rootEl || rootEl.dataset.shelfSortBound) return;
    rootEl.dataset.shelfSortBound = "1";
    let timer = null;
    let start = null;
    let dragging = null;
    let suppressClick = false;
    let suppressResetTimer = null;

    function clearTimer() {
      clearTimeout(timer);
      timer = null;
    }
    function armSuppressReset() {
      clearTimeout(suppressResetTimer);
      suppressResetTimer = setTimeout(() => { suppressClick = false; }, 120);
    }
    function clearMarks() {
      rootEl.querySelectorAll(".is-sort-dragging, .is-sort-target").forEach((el) => {
        el.classList.remove("is-sort-dragging", "is-sort-target");
      });
    }
    function gesture() {
      let longMs = 520;
      try {
        const raw = typeof opts.longPressMs === "function" ? opts.longPressMs() : opts.longPressMs;
        const n = Number(raw);
        if (n === 380 || n === 520 || n === 760) longMs = n;
      } catch (e) {}
      const slop = longMs <= 400 ? 8 : longMs >= 700 ? 18 : 12;
      return { longMs, slop };
    }
    function beginDrag(id) {
      dragging = { id: id };
      clearMarks();
      const slot = rootEl.querySelector("[" + opts.idAttr + '="' + CSS.escape(id) + '"]');
      if (slot) slot.classList.add("is-sort-dragging");
    }
    rootEl.addEventListener("pointerdown", (e) => {
      if (e.button != null && e.button !== 0) return;
      const slot = e.target.closest(opts.itemSelector);
      if (!slot) return;
      if (e.target.closest("button, input, textarea, select, .book-manage-bar, .book-mode-link, .book-quick-modes")) return;
      const id = slot.getAttribute(opts.idAttr);
      if (!id) return;
      const g = gesture();
      start = { x: e.clientX, y: e.clientY, id: id, pointerId: e.pointerId, slop: g.slop };
      clearTimer();
      if (opts.isActive()) {
        beginDrag(id);
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        suppressClick = true;
        opts.onActivate();
        // 激活排序后直接进入拖拽态，长按不松手即可拖向目标书位。
        if (start && start.id === id) beginDrag(id);
      }, g.longMs);
    });
    window.addEventListener("pointermove", (e) => {
      if (!start || e.pointerId !== start.pointerId) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      const slop = start.slop || 12;
      if (!dragging && dx * dx + dy * dy > slop * slop) clearTimer();
      if (!dragging) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      rootEl.querySelectorAll(".is-sort-target").forEach((n) => n.classList.remove("is-sort-target"));
      const slot = el && el.closest(opts.itemSelector);
      if (slot && rootEl.contains(slot) && slot.getAttribute(opts.idAttr) !== dragging.id) {
        slot.classList.add("is-sort-target");
      }
    });
    function finishPointer(e, cancelled) {
      if (!start && !dragging) return;
      if (start && e && e.pointerId != null && e.pointerId !== start.pointerId) return;
      clearTimer();
      if (dragging && !cancelled && e) {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const slot = el && el.closest(opts.itemSelector);
        const toId = slot && rootEl.contains(slot) ? slot.getAttribute(opts.idAttr) : null;
        const fromId = dragging.id;
        dragging = null;
        clearMarks();
        if (toId && toId !== fromId) {
          suppressClick = true;
          opts.onReorder(fromId, toId);
        }
      } else {
        dragging = null;
        clearMarks();
      }
      if (suppressClick) armSuppressReset();
      start = null;
    }
    window.addEventListener("pointerup", (e) => finishPointer(e, false));
    window.addEventListener("pointercancel", (e) => finishPointer(e, true));
    // 阻止桌面浏览器对 <a class="book-cover"> 启动原生链接拖拽而中断 pointermove/pointerup。
    rootEl.addEventListener("dragstart", (e) => {
      if (e.target.closest(opts.itemSelector)) e.preventDefault();
    });
    rootEl.addEventListener("contextmenu", (e) => {
      if (e.target.closest(opts.itemSelector)) e.preventDefault();
    });
    rootEl.addEventListener("selectstart", (e) => {
      if (e.target.closest(opts.itemSelector)) e.preventDefault();
    });
    rootEl.addEventListener("click", (e) => {
      const inItem = e.target.closest(opts.itemSelector);
      if (!inItem) return;
      if (suppressClick || opts.isActive()) {
        const link = e.target.closest("a");
        if (link) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
      suppressClick = false;
    }, true);
  }

  /* ==================== 1. LIBRARY & BOOKSHELF STORE ==================== */
  function defaultLibraryState() {
    return {
      subjectOrder: [],
      subjectColors: {},
      subjectFolders: {}, // subjectId -> folderId
      folders: [], // [{ id, name, collapsed }]
      foldedSubjects: {}, // subjectId -> true
      archivedSubjects: [], // [subjectId]
      customSubjects: [], // [{ id, name, shortName, description, defaultColor, summary, createdAt }]
      bookOrders: {}, // subjectId -> [bookId]
      bookColors: {}, // bookId -> colorId
      foldedBooks: {}, // bookId -> true
      prefs: {},
      updatedAt: 0,
    };
  }

  function loadLibrary() {
    const raw = window.ExamAccount ? ExamAccount.loadState("_eh_library", null) : null;
    const base = defaultLibraryState();
    if (!raw || typeof raw !== "object") return base;
    return Object.assign(base, raw, {
      subjectOrder: Array.isArray(raw.subjectOrder) ? raw.subjectOrder : [],
      subjectColors: raw.subjectColors && typeof raw.subjectColors === "object" ? raw.subjectColors : {},
      subjectFolders: raw.subjectFolders && typeof raw.subjectFolders === "object" ? raw.subjectFolders : {},
      folders: Array.isArray(raw.folders) ? raw.folders : [],
      foldedSubjects: raw.foldedSubjects && typeof raw.foldedSubjects === "object" ? raw.foldedSubjects : {},
      archivedSubjects: Array.isArray(raw.archivedSubjects) ? raw.archivedSubjects : [],
      customSubjects: Array.isArray(raw.customSubjects) ? raw.customSubjects : [],
      bookOrders: raw.bookOrders && typeof raw.bookOrders === "object" ? raw.bookOrders : {},
      bookColors: raw.bookColors && typeof raw.bookColors === "object" ? raw.bookColors : {},
      foldedBooks: raw.foldedBooks && typeof raw.foldedBooks === "object" ? raw.foldedBooks : {},
      prefs: raw.prefs && typeof raw.prefs === "object" ? raw.prefs : {},
    });
  }

  function saveLibrary(next) {
    if (window.ExamAccount) ExamAccount.saveState("_eh_library", next);
    return next;
  }

  function loadMaterialsIndex() {
    const raw = window.ExamAccount ? ExamAccount.loadState("_eh_materials_idx", null) : null;
    if (!raw || !Array.isArray(raw.items)) return { items: [], updatedAt: 0 };
    return raw;
  }

  function getCustomMaterials(subjectId) {
    const idx = loadMaterialsIndex();
    const list = (idx.items || []).filter((m) => m && typeof m === "object");
    return subjectId ? list.filter((m) => m.subjectId === subjectId) : list;
  }

  function getCustomMaterial(matId) {
    if (!matId || !window.ExamAccount) return null;
    return ExamAccount.loadState("_eh_mat_" + matId, null);
  }

  function saveCustomMaterial(fullMat) {
    if (!fullMat || !fullMat.id || !window.ExamAccount) return null;
    const now = Date.now();
    fullMat.updatedAt = now;
    if (!fullMat.createdAt) fullMat.createdAt = now;

    // 1. Save full content in its own sync row (_eh_mat_<id>)
    ExamAccount.saveState("_eh_mat_" + fullMat.id, fullMat, { delay: 300 });
    // setItem 配额失败时 saveState 会吞掉异常并仍返回副本。读不回来就不能告诉调用方保存成功，
    // 否则课程页会打开一个地址栏 id，做题页再退回权威模拟卷。
    if (!customMaterialPersisted(fullMat)) return null;

    // 2. Register metadata summary in _eh_materials_idx
    const idx = loadMaterialsIndex();
    const meta = {
      id: fullMat.id,
      subjectId: fullMat.subjectId,
      title: fullMat.title,
      category: fullMat.category || "学习资料",
      materialType: fullMat.materialType || "handbook", // handbook | concepts | bank | paper | short | notes
      color: fullMat.color || "sage",
      summary: fullMat.summary || "",
      keywords: Array.isArray(fullMat.keywords) ? fullMat.keywords.slice(0, 6) : [],
      unitCount: Number(fullMat.unitCount) || 0,
      questionCount: Number(fullMat.questionCount) || 0,
      examId: fullMat.questionCount > 0 ? "mat_" + fullMat.id : "",
      sourceFileName: fullMat.sourceFileName || "",
      createdAt: fullMat.createdAt,
      updatedAt: now,
    };
    const rest = (idx.items || []).filter((it) => it.id !== fullMat.id);
    rest.push(meta);
    ExamAccount.saveState("_eh_materials_idx", { items: rest, updatedAt: now }, { delay: 300 });
    const savedIdx = loadMaterialsIndex();
    if (!(savedIdx.items || []).some((it) => it && it.id === fullMat.id)) return null;
    return meta;
  }

  function customMaterialPersisted(fullMat) {
    const stored = getCustomMaterial(fullMat.id);
    if (!stored || stored.id !== fullMat.id) return false;
    const questions = stored.bankData && Array.isArray(stored.bankData.questions) ? stored.bankData.questions : null;
    if (Number(fullMat.questionCount) > 0 && (!questions || questions.length < Number(fullMat.questionCount))) return false;
    return true;
  }

  function deleteCustomMaterial(matId) {
    if (!matId || !window.ExamAccount) return;
    const idx = loadMaterialsIndex();
    const next = (idx.items || []).filter((it) => it.id !== matId);
    ExamAccount.saveState("_eh_materials_idx", { items: next, updatedAt: Date.now() }, { delay: 300 });
  }

  function getAllSubjects() {
    const lib = loadLibrary();
    const builtin = (window.EXAM_CATALOG && window.EXAM_CATALOG.subjects) || [];
    const custom = lib.customSubjects || [];
    const combined = [...builtin.map((s) => Object.assign({}, s, { builtin: true })), ...custom.map((s) => Object.assign({}, s, { builtin: false }))];

    const orderMap = {};
    lib.subjectOrder.forEach((id, i) => { orderMap[id] = i; });
    combined.sort((a, b) => {
      const ia = orderMap[a.id] !== undefined ? orderMap[a.id] : 9999;
      const ib = orderMap[b.id] !== undefined ? orderMap[b.id] : 9999;
      return ia - ib;
    });

    const archivedSet = new Set(lib.archivedSubjects || []);
    return combined.map((s, idx) => {
      const colorId = lib.subjectColors[s.id] || s.defaultColor || BOOK_COLORS[idx % BOOK_COLORS.length].id;
      return Object.assign({}, s, {
        color: colorId,
        folderId: lib.subjectFolders[s.id] || "",
        folded: !!lib.foldedSubjects[s.id],
        archived: archivedSet.has(s.id),
      });
    });
  }

  function getSubjectById(subjectId) {
    return getAllSubjects().find((s) => s.id === subjectId) || getAllSubjects()[0] || null;
  }

  function createSubject(opts) {
    const lib = loadLibrary();
    const name = String((opts && opts.name) || "").trim();
    if (!name) return null;
    const id = "sub_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 5);
    const color = (opts && opts.color) || BOOK_COLORS[(lib.customSubjects.length + 1) % BOOK_COLORS.length].id;
    const subj = {
      id,
      name,
      shortName: (opts && opts.shortName) || name.slice(0, 8),
      description: (opts && opts.description) || "",
      defaultColor: color,
      summary: (opts && opts.summary) || `${name}个人学习资料与复习空间。`,
      createdAt: Date.now(),
    };
    lib.customSubjects.push(subj);
    if (!lib.subjectOrder.includes(id)) lib.subjectOrder.push(id);
    saveLibrary(lib);
    return subj;
  }

  function getAllExamsForSubject(subjectId) {
    const builtin = ((window.EXAM_CATALOG && window.EXAM_CATALOG.exams) || []).filter((e) => e.subjectId === subjectId);
    const customMats = getCustomMaterials(subjectId).filter((m) => m.questionCount > 0 && m.examId);
    const customExams = customMats.map((m) => ({
      id: m.examId,
      kind: m.materialType === "paper" ? "paper" : "bank",
      subjectId: m.subjectId,
      title: m.title,
      shortLabel: String(m.title || "").slice(0, 6),
      subtitle: m.summary || `${m.questionCount} 题`,
      questionCount: m.questionCount,
      totalScore: m.materialType === "paper" ? 100 : null,
      defaultDrawCount: m.materialType === "paper" ? m.questionCount : 20,
      url: `exam.html?id=${encodeURIComponent(m.examId)}&mode=${m.materialType === "paper" ? "do" : "drill"}`,
      customMatId: m.id,
      updatedAt: m.updatedAt,
    }));

    const combined = [...builtin];
    // Insert custom banks before the virtual mix exam so mix stays last (mock-01 stays #1!)
    const mixIdx = combined.findIndex((e) => e.kind === "mix");
    if (mixIdx >= 0) {
      combined.splice(mixIdx, 0, ...customExams);
    } else {
      combined.push(...customExams);
      if (customExams.length > 0) {
        combined.push({
          id: `${subjectId}-all`,
          kind: "mix",
          subjectId,
          title: "综合练习 · 全部题库",
          shortLabel: "综合",
          sources: customExams.map((e) => e.id),
          questionCount: customExams.reduce((acc, e) => acc + e.questionCount, 0),
          defaultDrawCount: 20,
          url: `exam.html?id=${encodeURIComponent(subjectId + "-all")}&mode=drill`,
        });
      }
    }
    return combined;
  }

  function resolveRawBank(examId) {
    if (window.EXAM_BANKS && window.EXAM_BANKS[examId]) return window.EXAM_BANKS[examId];
    if (String(examId || "").startsWith("mat_")) {
      const mat = getCustomMaterial(examId.slice(4));
      if (mat && mat.bankData) return mat.bankData;
    }
    return null;
  }

  function listExamsForResolve() {
    const seen = new Set();
    const out = [];
    const push = (exam) => {
      if (!exam || !exam.id || seen.has(exam.id)) return;
      seen.add(exam.id);
      out.push(exam);
    };
    getAllSubjects().forEach((subject) => {
      getAllExamsForSubject(subject.id).forEach(push);
    });
    const catalog = (window.EXAM_CATALOG && window.EXAM_CATALOG.exams) || [];
    catalog.forEach(push);
    return out;
  }

  function metaFromCustomBody(examId, mat, questions) {
    const paper = mat.materialType === "paper";
    return {
      id: examId,
      kind: paper ? "paper" : "bank",
      subjectId: mat.subjectId || "llm",
      title: mat.title || "自定义试卷",
      shortLabel: String(mat.title || "").slice(0, 6),
      subtitle: mat.summary || `${questions.length} 题`,
      questionCount: questions.length,
      totalScore: paper ? (Number(mat.totalScore) || 100) : null,
      defaultDrawCount: paper ? questions.length : 20,
      url: `exam.html?id=${encodeURIComponent(examId)}&mode=${paper ? "do" : "drill"}`,
      customMatId: mat.id,
      updatedAt: mat.updatedAt,
    };
  }

  /**
   * 按地址栏 id 解析要打开的卷，只认当前账号命名空间里的资料。
   * 登录前 currentUser 仍是 null，自定义卷写在 `u:username` 下时这里会 missing。
   * 调用方必须等 ExamAccount.init 后再解析一次，并且不能在 missing 时改去打开目录第一套。
   */
  function resolveExamRequest(requestedId, opt) {
    const options = opt || {};
    const id = String(requestedId == null ? "" : requestedId).trim();
    const catalog = options.catalog || ((window.EXAM_CATALOG && window.EXAM_CATALOG.exams) || []);
    if (!id) {
      const meta = catalog[0] || null;
      if (!meta) return { status: "missing", id: "", meta: null, custom: false, reason: "no-default" };
      return { status: "ready", id: meta.id, meta, custom: false, reason: "" };
    }
    const pool = Array.isArray(options.exams) ? options.exams : listExamsForResolve();
    let meta = pool.find((exam) => exam && exam.id === id) || null;
    const custom = id.startsWith("mat_");
    if (!meta && custom) {
      const mat = getCustomMaterial(id.slice(4));
      const questions = mat && mat.bankData && Array.isArray(mat.bankData.questions) ? mat.bankData.questions : [];
      if (mat && questions.length) meta = metaFromCustomBody(id, mat, questions);
    }
    if (!meta || meta.id !== id) {
      return { status: "missing", id, meta: null, custom, reason: "not-found" };
    }
    if (meta.kind !== "mix") {
      const raw = resolveRawBank(meta.id);
      const questions = raw && Array.isArray(raw.questions) ? raw.questions : [];
      if (!questions.length) {
        return { status: "missing", id, meta: null, custom: custom || !!meta.customMatId, reason: "empty-bank" };
      }
    }
    return { status: "ready", id, meta, custom: custom || !!meta.customMatId, reason: "" };
  }

  /**
   * 做题页是否可以画出这套卷。
   * 自定义 id 在账号初始化完成前一律 pending：游客库里就算有同名资料，也不能当成已登录用户的卷。
   * 初始化之后仍然对不上地址栏 id 时返回 missing，绝不改成权威模拟卷。
   */
  function decideExamLoad(requestedId, resolved, authSettled) {
    const id = String(requestedId == null ? "" : requestedId).trim();
    if (!id) {
      const fallback = resolved && resolved.meta && resolved.meta.id ? resolved.meta.id : "";
      return { action: fallback ? "show" : "missing", id: fallback, reason: "default" };
    }
    if (id.startsWith("mat_") && !authSettled) {
      return { action: "pending", id, reason: "wait-auth" };
    }
    if (resolved && resolved.status === "ready" && resolved.meta && resolved.meta.id === id) {
      return { action: "show", id, reason: "" };
    }
    return { action: "missing", id, reason: (resolved && resolved.reason) || "not-found" };
  }

  /**
   * 自动组卷插在最后一本内置「模拟试卷」后面。
   * 没有内置模拟卷时，插在首选练习书后面；再没有，就放在书架开头。
   * 权威模拟卷本身是内置书且 category 为模拟试卷，所以它始终留在新卷之前。
   */
  function placeGeneratedPapers(list) {
    const gen = [];
    const rest = [];
    list.forEach((b) => {
      if (b && b.generated) gen.push(b);
      else rest.push(b);
    });
    if (!gen.length) return list;
    let anchor = -1;
    rest.forEach((b, i) => {
      if (b && b.builtin && b.category === "模拟试卷") anchor = i;
    });
    if (anchor < 0) {
      anchor = rest.findIndex((b) => b && b.builtin && b.featured && b.bookKind === "exam");
    }
    rest.splice(anchor + 1, 0, ...gen);
    return rest;
  }

  function getBooksForSubject(subjectId) {
    const lib = loadLibrary();
    const builtin = ((window.EXAM_CATALOG && window.EXAM_CATALOG.books) || [])
      .filter((b) => b.subjectId === subjectId)
      .map((b) => Object.assign({}, b, { builtin: true }));

    const customMats = getCustomMaterials(subjectId).map((m) => {
      const isPureBank = (m.materialType === "bank" || m.materialType === "paper") && m.questionCount > 0 && m.unitCount === 0;
      const primaryUrl = isPureBank
        ? `exam.html?id=${encodeURIComponent(m.examId)}&mode=${m.materialType === "paper" ? "do" : "drill"}`
        : `material.html?id=${encodeURIComponent(m.id)}`;
      const quickModes = [];
      if (m.unitCount > 0 || !isPureBank) {
        quickModes.push({ label: "阅读", url: `material.html?id=${encodeURIComponent(m.id)}` });
      }
      const generated = m.sourceFileName === "paper-gen";
      if (m.questionCount > 0 && m.examId) {
        const examUrl = (mode) => `exam.html?id=${encodeURIComponent(m.examId)}&mode=${mode}`;
        // 自动组卷和权威模拟卷用同一组入口顺序：做题、背题、刷题。
        if (generated) {
          quickModes.push({ label: "做题", url: examUrl("do") });
          quickModes.push({ label: "背题", url: examUrl("study") });
          quickModes.push({ label: "刷题", url: examUrl("drill") });
        } else {
          quickModes.push({ label: "刷题", url: examUrl("drill") });
          quickModes.push({ label: "做题", url: examUrl("do") });
          quickModes.push({ label: "背题", url: examUrl("study") });
        }
      }
      return {
        id: "book-mat-" + m.id,
        matId: m.id,
        subjectId: m.subjectId,
        title: m.title,
        category: m.category || "新增资料",
        bookKind: isPureBank ? "exam" : "custom-material",
        materialType: m.materialType,
        examId: m.examId || "",
        generated,
        color: m.color || "sage",
        url: primaryUrl,
        summary: m.summary || `${m.unitCount || 0} 知识单元 · ${m.questionCount || 0} 题`,
        keywords: m.keywords || [],
        quickModes,
        builtin: false,
      };
    });

    // For custom subjects with no built-in mistake book, provide a dedicated subject mistake book automatically
    let all = [...builtin, ...customMats];
    if (!builtin.length) {
      const hasBank = customMats.some((m) => m.examId);
      if (hasBank) {
        all.push({
          id: `book-${subjectId}-mistakes`,
          subjectId,
          title: "错题集与收藏标记",
          category: "错题复盘",
          bookKind: "mistakes",
          color: "plum",
          url: `mistakes.html?subject=${encodeURIComponent(subjectId)}`,
          summary: "本科目错题攻克与收藏重点标记。",
          keywords: ["错题", "收藏"],
          builtin: true,
        });
      }
    }

    const savedOrder = (lib.bookOrders && lib.bookOrders[subjectId]) || [];
    if (savedOrder.length) {
      const map = {};
      savedOrder.forEach((id, i) => { map[id] = i; });
      all.sort((a, b) => {
        const ia = map[a.id] !== undefined ? map[a.id] : 9999;
        const ib = map[b.id] !== undefined ? map[b.id] : 9999;
        return ia - ib;
      });
    } else {
      // 默认顺序下新模拟卷紧跟权威模拟卷，且不能排到它前面。
      // 用户已经排过书架时不走这里，新卷留在末尾，避免打乱已保存的顺序。
      all = placeGeneratedPapers(all);
    }

    return all.map((b, idx) =>
      Object.assign({}, b, {
        color: lib.bookColors[b.id] || b.color || BOOK_COLORS[idx % BOOK_COLORS.length].id,
        folded: !!lib.foldedBooks[b.id],
      })
    );
  }

  /* ==================== 2. EXPLICIT STUDY REVIEW STORE ==================== */
  function loadStudy() {
    const raw = window.ExamAccount ? ExamAccount.loadState("_eh_study", null) : null;
    if (!raw || typeof raw !== "object") return { reviewed: {}, bookReviewed: {}, updatedAt: 0 };
    return {
      reviewed: raw.reviewed && typeof raw.reviewed === "object" ? raw.reviewed : {},
      bookReviewed: raw.bookReviewed && typeof raw.bookReviewed === "object" ? raw.bookReviewed : {},
      updatedAt: Number(raw.updatedAt) || 0,
    };
  }

  function saveStudy(st) {
    if (window.ExamAccount) ExamAccount.saveState("_eh_study", st);
    return st;
  }

  function isUnitReviewed(unitId) {
    const st = loadStudy();
    return !!st.reviewed[unitId];
  }

  function setUnitReviewed(unitId, val) {
    const st = loadStudy();
    if (val) st.reviewed[unitId] = Date.now();
    else delete st.reviewed[unitId];
    saveStudy(st);
    return !!val;
  }

  function toggleUnitReviewed(unitId) {
    return setUnitReviewed(unitId, !isUnitReviewed(unitId));
  }

  function batchSetReviewed(unitIds, val) {
    const st = loadStudy();
    const now = Date.now();
    (unitIds || []).forEach((id) => {
      if (val) st.reviewed[id] = now;
      else delete st.reviewed[id];
    });
    saveStudy(st);
  }

  function getGuideForSubject(subjectId) {
    const sid = subjectId || "llm";
    if (window.EXAM_GUIDES && window.EXAM_GUIDES[sid]) return window.EXAM_GUIDES[sid];
    if (sid === "llm" && window.LLM_GUIDE) return window.LLM_GUIDE;
    return null;
  }

  function getShortHandbookForSubject(subjectId) {
    const sid = subjectId || "llm";
    if (window.EXAM_SHORT_HANDBOOKS && window.EXAM_SHORT_HANDBOOKS[sid]) return window.EXAM_SHORT_HANDBOOKS[sid];
    if (sid === "llm" && window.LLM_SHORT_HANDBOOK) return window.LLM_SHORT_HANDBOOK;
    return null;
  }

  /**
   * 考点「已复习」自动派生规则：当该考点在对应科目刷题入口里的全部题目都至少作答过一次，
   * 即视为已复习，按科目独立缓存题目索引（优先综合混合库，否则使用科目主实体题库）。
   */
  const topicQuestionCaches = Object.create(null);

  function topicQuestionIndex(subjectId) {
    const sid = subjectId || "llm";
    if (topicQuestionCaches[sid]) return topicQuestionCaches[sid];
    const empty = { byName: Object.create(null), sources: [], singleBankId: "" };
    if (!window.ExamAccount) return empty;
    const exams = getAllExamsForSubject(sid);
    const mixMeta = exams.find((e) => e && e.kind === "mix");
    let bank = null;
    let sources = [];
    let singleBankId = "";
    if (mixMeta && typeof ExamAccount.buildMixBank === "function") {
      try {
        bank = ExamAccount.buildMixBank(Object.assign({}, mixMeta));
        sources = Array.isArray(bank && bank.sources) && bank.sources.length ? bank.sources.slice() : (mixMeta.sources || []).slice();
      } catch (e) {
        bank = null;
      }
    } else {
      const entityMeta = exams.find((e) => e && e.kind !== "mix");
      if (entityMeta) {
        const raw = resolveRawBank(entityMeta.id);
        bank = ExamAccount.normalizeBank(entityMeta, raw);
        singleBankId = entityMeta.id;
      }
    }
    if (!bank || !Array.isArray(bank.questions) || !bank.questions.length) return empty;
    const byName = Object.create(null);
    bank.questions.forEach((q) => {
      const id = q && q.id != null ? String(q.id) : "";
      if (!id) return;
      const concepts = Array.isArray(q.concepts) ? q.concepts : [];
      concepts.forEach((name) => {
        if (!name) return;
        const key = String(name);
        if (!byName[key]) byName[key] = [];
        if (byName[key].indexOf(id) < 0) byName[key].push(id);
      });
    });
    topicQuestionCaches[sid] = { byName, sources, singleBankId };
    return topicQuestionCaches[sid];
  }

  function isConceptFullyPracticed(name, subjectId) {
    const idx = topicQuestionIndex(subjectId || "llm");
    const ids = idx.byName[String(name || "")];
    if (!ids || !ids.length || !window.ExamAccount) return false;
    let progress = null;
    try {
      if (idx.sources.length) progress = ExamAccount.loadMixProgress(idx.sources);
      else if (idx.singleBankId) progress = ExamAccount.loadProgress(idx.singleBankId);
    } catch (e) {
      progress = null;
    }
    if (!progress) return false;
    for (let i = 0; i < ids.length; i++) {
      if (!ExamAccount.isAnswered(progress, ids[i])) return false;
    }
    return true;
  }

  function isConceptReviewed(name, subjectId) {
    const sid = subjectId || "llm";
    const key = sid === "llm" ? "concept:" + name : "concept:" + sid + ":" + name;
    if (isUnitReviewed(key) || (sid !== "llm" && isUnitReviewed("concept:" + name))) return true;
    return isConceptFullyPracticed(name, sid);
  }

  /* ==================== 3. UNIFIED PROGRESS & DEDUP ENGINE ==================== */
  function getEntityBanksForSubject(subjectId) {
    const exams = getAllExamsForSubject(subjectId).filter((e) => e.kind !== "mix");
    const out = [];
    for (const meta of exams) {
      const raw = resolveRawBank(meta.id);
      const bank = window.ExamAccount ? ExamAccount.normalizeBank(meta, raw) : null;
      if (bank) {
        const progress = ExamAccount.loadProgress(meta.id);
        out.push({ meta, bank, progress });
      }
    }
    return out;
  }

  function computeBookProgress(bookMeta) {
    if (!bookMeta || !window.ExamAccount) {
      return { done: 0, total: 0, pct: 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
    }
    const study = loadStudy();
    const subjectId = bookMeta.subjectId;

    if (bookMeta.bookKind === "exam" && bookMeta.examId) {
      const exams = getAllExamsForSubject(subjectId);
      const meta = exams.find((e) => e.id === bookMeta.examId);
      const raw = resolveRawBank(bookMeta.examId);
      const bank = ExamAccount.normalizeBank(meta, raw);
      if (!bank) return { done: 0, total: (meta && meta.questionCount) || 0, pct: 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
      const p = ExamAccount.loadProgress(bookMeta.examId);
      let done = 0, wrong = 0, flagged = 0, mastered = 0, objAttempted = 0, objCorrect = 0;
      bank.questions.forEach((q) => {
        const ans = ExamAccount.isAnswered(p, q.id);
        if (ans) done++;
        if (p.mistakes[q.id]) wrong++;
        if (p.flags[q.id]) flagged++;
        if (p.mastered[q.id]) mastered++;
        if (ans && ExamAccount.isObjective(q)) {
          objAttempted++;
          if (ExamAccount.checkAnswer(q, p.answers[q.id])) objCorrect++;
        }
      });
      const total = bank.questions.length;
      const pct = total ? Math.round((done / total) * 100) : 0;
      const accuracy = objAttempted ? Math.round((objCorrect / objAttempted) * 100) : null;
      return { done, total, pct, accuracy, mastered, wrong, flagged };
    }

    if (bookMeta.bookKind === "short-handbook") {
      const hb = getShortHandbookForSubject(subjectId);
      const bankId = bookMeta.examId || (hb && hb.bankId) || (subjectId === "llm" ? "llm-short-109" : "");
      const rawBank = bankId ? resolveRawBank(bankId) : null;
      const items = hb && Array.isArray(hb.items)
        ? hb.items
        : ((rawBank && rawBank.questions) || []).filter((q) => q.qt === "essay");
      const p = bankId ? ExamAccount.loadProgress(bankId) : ExamAccount.emptyProgress();
      let done = 0, wrong = 0, flagged = 0, mastered = 0;
      items.forEach((it) => {
        const qid = it.id;
        if (ExamAccount.isAnswered(p, qid) || study.reviewed["short:" + qid]) done++;
        if (p.mistakes[qid]) wrong++;
        if (p.flags[qid]) flagged++;
        if (p.mastered[qid]) mastered++;
      });
      const total = items.length || (hb && hb.totalCount) || 0;
      return { done, total, pct: total ? Math.round((done / total) * 100) : 0, accuracy: null, mastered, wrong, flagged };
    }

    if (bookMeta.bookKind === "concepts") {
      const guide = getGuideForSubject(subjectId);
      const concepts = (guide && guide.concepts) || [];
      let done = 0;
      concepts.forEach((c) => {
        if (isConceptReviewed(c.name, subjectId)) done++;
      });
      const total = concepts.length || (subjectId === "llm" ? 100 : 0);
      return { done, total, pct: total ? Math.round((done / total) * 100) : 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
    }

    if (bookMeta.bookKind === "guide-subject") {
      const guide = getGuideForSubject(subjectId);
      const concepts = (guide && guide.concepts) || [];
      const bankId = bookMeta.examId || (guide && guide.bankId) || "";
      const rawBank = bankId ? resolveRawBank(bankId) : null;
      const qs = (rawBank && rawBank.questions) || [];
      const p = bankId ? ExamAccount.loadProgress(bankId) : ExamAccount.emptyProgress();
      const traps = qs.filter((q) => q.qt === "true_false" && q.ans === "错");
      const essays = qs.filter((q) => q.qt === "essay");
      let done = 0;
      concepts.forEach((c) => {
        if (isConceptReviewed(c.name, subjectId)) done++;
      });
      traps.forEach((q) => {
        if (study.reviewed["qread:" + q.id] || ExamAccount.isAnswered(p, q.id)) done++;
      });
      essays.forEach((q) => {
        if (study.reviewed["essay:" + q.id] || study.reviewed["short:" + q.id] || ExamAccount.isAnswered(p, q.id)) done++;
      });
      const total = concepts.length + traps.length + essays.length;
      return { done, total, pct: total ? Math.round((done / total) * 100) : 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
    }

    if (bookMeta.bookKind === "guide-431") {
      const concepts = (window.LLM_GUIDE && window.LLM_GUIDE.concepts) || [];
      const b721Raw = window.EXAM_BANKS && window.EXAM_BANKS["llm-721-bank"];
      const essays = b721Raw ? (b721Raw.questions || []).filter((q) => q.qt === "essay") : [];
      const p721 = ExamAccount.loadProgress("llm-721-bank");
      let done = 0;
      concepts.forEach((c) => {
        if (isConceptReviewed(c.name)) done++;
      });
      essays.forEach((q) => {
        if (study.reviewed["essay:" + q.id] || ExamAccount.isAnswered(p721, q.id)) done++;
      });
      const total = (concepts.length || 100) + (essays.length || 50);
      return { done, total, pct: total ? Math.round((done / total) * 100) : 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
    }

    if (bookMeta.bookKind === "guide-290") {
      const b721Raw = window.EXAM_BANKS && window.EXAM_BANKS["llm-721-bank"];
      const qs290 = b721Raw ? (b721Raw.questions || []).filter((q) => q.qt === "fill_blank" || q.qt === "true_false") : [];
      const p721 = ExamAccount.loadProgress("llm-721-bank");
      let done = 0, wrong = 0, mastered = 0, objAttempted = 0, objCorrect = 0;
      qs290.forEach((q) => {
        const answered = ExamAccount.isAnswered(p721, q.id);
        if (answered || study.reviewed["qread:" + q.id]) done++;
        if (p721.mistakes[q.id]) wrong++;
        if (p721.mastered[q.id]) mastered++;
        if (answered) {
          objAttempted++;
          const normQ = { qt: q.qt, ans: String(q.ans || ""), accept: null };
          if (ExamAccount.checkAnswer(normQ, p721.answers[q.id])) objCorrect++;
        }
      });
      const total = qs290.length || 290;
      return {
        done,
        total,
        pct: total ? Math.round((done / total) * 100) : 0,
        accuracy: objAttempted ? Math.round((objCorrect / objAttempted) * 100) : null,
        mastered,
        wrong,
        flagged: 0,
      };
    }

    if (bookMeta.bookKind === "mix") {
      const sp = computeSubjectProgress(subjectId);
      const pct = sp.totalQuestions ? Math.round((sp.doneQuestions / sp.totalQuestions) * 100) : 0;
      return {
        done: sp.doneQuestions,
        total: sp.totalQuestions,
        pct,
        accuracy: sp.accuracy,
        mastered: sp.mastered,
        wrong: sp.wrong,
        flagged: sp.flagged,
      };
    }

    if (bookMeta.bookKind === "mistakes") {
      const sp = computeSubjectProgress(subjectId);
      const denom = sp.wrong + sp.mastered;
      const pct = denom > 0 ? Math.round((sp.mastered / denom) * 100) : 0;
      return {
        done: sp.mastered,
        total: denom,
        pct,
        accuracy: sp.accuracy,
        mastered: sp.mastered,
        wrong: sp.wrong,
        flagged: sp.flagged,
      };
    }

    if (bookMeta.bookKind === "custom-material" && bookMeta.matId) {
      const mat = getCustomMaterial(bookMeta.matId);
      if (!mat) return { done: 0, total: 0, pct: 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
      const units = [];
      (mat.modules || []).forEach((m) => {
        (m.chapters || []).forEach((ch) => {
          (ch.points || []).forEach((pt) => units.push("matunit:" + mat.id + ":" + pt.id));
        });
      });
      let doneUnits = units.filter((u) => study.reviewed[u]).length;
      let totalQ = 0, doneQ = 0, wrong = 0, flagged = 0, mastered = 0;
      if (mat.questionCount > 0) {
        const examId = "mat_" + mat.id;
        const p = ExamAccount.loadProgress(examId);
        const qs = (mat.bankData && mat.bankData.questions) || [];
        totalQ = qs.length;
        qs.forEach((q) => {
          const qid = String(q.id || q.num);
          if (ExamAccount.isAnswered(p, qid)) doneQ++;
          if (p.mistakes[qid]) wrong++;
          if (p.flags[qid]) flagged++;
          if (p.mastered[qid]) mastered++;
        });
      }
      const total = units.length + totalQ;
      const done = doneUnits + doneQ;
      return { done, total, pct: total ? Math.round((done / total) * 100) : 0, accuracy: null, mastered, wrong, flagged };
    }

    return { done: 0, total: 0, pct: 0, accuracy: null, mastered: 0, wrong: 0, flagged: 0 };
  }

  /**
   * 科目总进度计算（按标准化题干唯一标识跨题库去重，避免模拟卷与 721/109 重复计数；
   * 知识单元按唯一概念标识去重；学习进度、正确率、掌握度三项独立输出）。
   */
  function computeSubjectProgress(subjectId) {
    const study = loadStudy();
    const banks = getEntityBanksForSubject(subjectId);
    const canonMap = new Map(); // canonId -> { done, wrong, flagged, mastered, objAttempted, objCorrect }

    banks.forEach(({ meta, bank, progress }) => {
      bank.questions.forEach((q) => {
        const cid = canonicalQuestionId(q.stem, meta.id + "::" + q.id);
        let rec = canonMap.get(cid);
        if (!rec) {
          rec = { done: false, wrong: false, flagged: false, mastered: false, objAttempted: false, objCorrect: false };
          canonMap.set(cid, rec);
        }
        const answered = ExamAccount.isAnswered(progress, q.id);
        // 手册显式确认复习也可作为该题的复习进度，但不影响客观正确率或掌握度
        const shortReviewed = !!study.reviewed["short:" + q.id] || !!study.reviewed["essay:" + q.id];
        const qReadReviewed = !!study.reviewed["qread:" + q.id];
        if (answered || shortReviewed || qReadReviewed) rec.done = true;
        if (progress.mistakes[q.id]) rec.wrong = true;
        if (progress.flags[q.id]) rec.flagged = true;
        if (progress.mastered[q.id]) rec.mastered = true;
        if (answered && ExamAccount.isObjective(q)) {
          rec.objAttempted = true;
          if (ExamAccount.checkAnswer(q, progress.answers[q.id])) rec.objCorrect = true;
        }
      });
    });

    let doneQuestions = 0, wrong = 0, flagged = 0, mastered = 0, objAttempted = 0, objCorrect = 0;
    canonMap.forEach((r) => {
      if (r.done) doneQuestions++;
      if (r.wrong) wrong++;
      if (r.flagged) flagged++;
      if (r.mastered) mastered++;
      if (r.objAttempted) {
        objAttempted++;
        if (r.objCorrect) objCorrect++;
      }
    });
    const totalQuestions = canonMap.size;

    // Canonical knowledge units (subject guide concepts + custom material knowledge units)
    const knowledgeUnits = new Set();
    let reviewedConcepts = 0;
    const guide = getGuideForSubject(subjectId);
    if (guide && Array.isArray(guide.concepts)) {
      guide.concepts.forEach((c) => {
        const uid = subjectId === "llm" ? ("concept:" + c.name) : ("concept:" + subjectId + ":" + c.name);
        if (!knowledgeUnits.has(uid)) {
          knowledgeUnits.add(uid);
          if (isConceptReviewed(c.name, subjectId)) reviewedConcepts++;
        }
      });
    }
    const customMats = getCustomMaterials(subjectId);
    customMats.forEach((m) => {
      const full = getCustomMaterial(m.id);
      if (!full || !Array.isArray(full.modules)) return;
      full.modules.forEach((mod) => {
        (mod.chapters || []).forEach((ch) => {
          (ch.points || []).forEach((pt) => {
            const uid = "matunit:" + m.id + ":" + pt.id;
            if (!knowledgeUnits.has(uid)) {
              knowledgeUnits.add(uid);
              if (study.reviewed[uid]) reviewedConcepts++;
            }
          });
        });
      });
    });

    const totalConcepts = knowledgeUnits.size;
    const totalUnits = totalQuestions + totalConcepts;
    const doneUnits = doneQuestions + reviewedConcepts;
    const pct = totalUnits ? Math.round((doneUnits / totalUnits) * 100) : 0;
    const accuracy = objAttempted ? Math.round((objCorrect / objAttempted) * 100) : null;

    return {
      pct,
      doneUnits,
      totalUnits,
      doneQuestions,
      totalQuestions,
      reviewedConcepts,
      totalConcepts,
      accuracy,
      objCorrect,
      objAttempted,
      mastered,
      wrong,
      flagged,
    };
  }

  /* ==================== 4. MULTI-LEVEL COLLAPSE & SUMMARY ENGINE ==================== */
  function loadCollapse() {
    const raw = window.ExamAccount ? ExamAccount.loadState("_eh_collapse", null) : null;
    const base = {
      states: {},
      customSummaries: {},
      customKeywords: {},
      displayMode: "summary",
      animStyle: "smooth",
      animSpeed: "normal",
      updatedAt: 0,
    };
    if (!raw || typeof raw !== "object") return base;
    return Object.assign(base, raw, {
      states: raw.states && typeof raw.states === "object" ? raw.states : {},
      customSummaries: raw.customSummaries && typeof raw.customSummaries === "object" ? raw.customSummaries : {},
      customKeywords: raw.customKeywords && typeof raw.customKeywords === "object" ? raw.customKeywords : {},
    });
  }

  function saveCollapse(data) {
    if (window.ExamAccount) ExamAccount.saveState("_eh_collapse", data);
    applyCollapseAttrs(data);
    return data;
  }

  function applyCollapseAttrs(data) {
    const c = data || loadCollapse();
    document.documentElement.setAttribute("data-collapse-anim", c.animStyle || "smooth");
    document.documentElement.setAttribute("data-collapse-speed", c.animSpeed || "normal");
  }

  function isCollapsed(key, defaultCollapsed) {
    const c = loadCollapse();
    if (Object.prototype.hasOwnProperty.call(c.states, key)) {
      return !!c.states[key];
    }
    return !!defaultCollapsed;
  }

  function setCollapsed(key, val) {
    const c = loadCollapse();
    c.states[key] = !!val;
    saveCollapse(c);
    return !!val;
  }

  function toggleCollapsed(key, defaultCollapsed) {
    return setCollapsed(key, !isCollapsed(key, defaultCollapsed));
  }

  function batchSetCollapsed(keys, val) {
    const c = loadCollapse();
    (keys || []).forEach((k) => { c.states[k] = !!val; });
    saveCollapse(c);
  }

  function getSummary(key, fallback) {
    const c = loadCollapse();
    if (c.customSummaries && typeof c.customSummaries[key] === "string" && c.customSummaries[key].trim()) {
      return c.customSummaries[key].trim();
    }
    return String(fallback || "").trim();
  }

  function setSummary(key, text) {
    const c = loadCollapse();
    const cleaned = String(text || "").trim();
    if (cleaned) c.customSummaries[key] = cleaned;
    else delete c.customSummaries[key];
    saveCollapse(c);
  }

  function getKeywords(key, fallbackArr) {
    const c = loadCollapse();
    if (c.customKeywords && Array.isArray(c.customKeywords[key]) && c.customKeywords[key].length) {
      return c.customKeywords[key];
    }
    return Array.isArray(fallbackArr) ? fallbackArr : [];
  }

  function setKeywords(key, arr) {
    const c = loadCollapse();
    const cleaned = (Array.isArray(arr) ? arr : String(arr || "").split(/[，,、\s]+/))
      .map((s) => s.trim())
      .filter(Boolean);
    if (cleaned.length) c.customKeywords[key] = cleaned;
    else delete c.customKeywords[key];
    saveCollapse(c);
  }

  function getCollapsePrefs() {
    const c = loadCollapse();
    return {
      displayMode: c.displayMode || "summary",
      animStyle: c.animStyle || "smooth",
      animSpeed: c.animSpeed || "normal",
    };
  }

  function setCollapsePrefs(partial) {
    const c = loadCollapse();
    if (partial.displayMode) c.displayMode = partial.displayMode;
    if (partial.animStyle) c.animStyle = partial.animStyle;
    if (partial.animSpeed) c.animSpeed = partial.animSpeed;
    saveCollapse(c);
    return getCollapsePrefs();
  }

  function renderCollapsedCueHtml(key, defaultSummary, defaultKeywords) {
    const prefs = getCollapsePrefs();
    if (prefs.displayMode === "title") return "";
    if (prefs.displayMode === "keywords") {
      const kws = getKeywords(key, defaultKeywords);
      if (!kws.length) {
        const s = getSummary(key, defaultSummary);
        return s ? `<span class="eh-fold-summary">${escHtml(s)}</span>` : "";
      }
      return `<span class="eh-fold-kws">${kws.map((k) => `<span class="eh-kw-chip">${escHtml(k)}</span>`).join("")}</span>`;
    }
    const summary = getSummary(key, defaultSummary);
    return summary ? `<span class="eh-fold-summary">${escHtml(summary)}</span>` : "";
  }

  /* Reusable Collapse Settings & Summary Editor Modals (native <dialog>) */
  let uiModalsMounted = false;
  function ensureCollapseModals() {
    if (uiModalsMounted) return;
    uiModalsMounted = true;
    const host = document.createElement("div");
    host.id = "ehStudyModals";
    host.innerHTML = `
      <dialog class="eh-dialog" id="ehCollapseSettingsModal" closedby="any" aria-labelledby="ehCollapseSettingsHeading">
        <div class="eh-dialog-inner">
          <div class="eh-modal-head">
            <h1 id="ehCollapseSettingsHeading">收纳与动效设置</h1>
            <button class="btn btn-sm" id="ehCloseCollapseSettings" type="button" autofocus>完成</button>
          </div>
          <div class="eh-modal-field">
            <label>收纳后显示方式</label>
            <div class="eh-seg-group" id="ehSegDisplayMode" role="group" aria-label="收纳后显示方式"></div>
          </div>
          <div class="eh-modal-field">
            <label>折叠动画风格</label>
            <div class="eh-seg-group" id="ehSegAnimStyle" role="group" aria-label="折叠动画风格"></div>
          </div>
          <div class="eh-modal-field">
            <label>动画速度</label>
            <div class="eh-seg-group" id="ehSegAnimSpeed" role="group" aria-label="动画速度"></div>
          </div>
        </div>
      </dialog>

      <dialog class="eh-dialog" id="ehSummaryEditModal" closedby="any" aria-labelledby="ehSummaryEditHeading">
        <div class="eh-dialog-inner">
          <div class="eh-modal-head">
            <h1 id="ehSummaryEditHeading">编辑收纳摘要</h1>
            <button class="btn btn-sm" id="ehCloseSummaryEdit" type="button">关闭</button>
          </div>
          <form id="ehSummaryEditForm">
            <div class="eh-modal-field">
              <label for="ehSummaryTextarea">一句话总结</label>
              <textarea id="ehSummaryTextarea" name="summary" class="eh-input" rows="3" placeholder="输入简明的一句话总结..."></textarea>
            </div>
            <div class="eh-modal-field">
              <label for="ehKeywordsInput">关键词（用逗号分隔）</label>
              <input id="ehKeywordsInput" name="keywords" class="eh-input" type="text" enterkeyhint="done" placeholder="关键词1, 关键词2, 关键词3" />
            </div>
            <div class="eh-modal-foot">
              <button class="btn" id="ehResetSummaryBtn" type="button">恢复默认</button>
              <button class="btn btn-primary" id="ehSaveSummaryBtn" type="submit">保存</button>
            </div>
          </form>
        </div>
      </dialog>
    `;
    document.body.appendChild(host);
    if (window.ExamUI && typeof ExamUI.wireAllDialogs === "function") {
      ExamUI.wireAllDialogs(host);
    }
  }

  function showDialogEl(dlg) {
    if (!dlg) return;
    if (window.ExamUI && typeof ExamUI.openDialog === "function") ExamUI.openDialog(dlg);
    else if (typeof dlg.showModal === "function") { if (!dlg.open) dlg.showModal(); }
    else dlg.setAttribute("open", "");
  }

  function hideDialogEl(dlg) {
    if (!dlg) return;
    if (window.ExamUI && typeof ExamUI.closeDialog === "function") ExamUI.closeDialog(dlg);
    else if (typeof dlg.close === "function") { if (dlg.open) dlg.close(); }
    else dlg.removeAttribute("open");
  }

  let collapseSettingsCb = null;
  function openCollapseSettingsModal(onChangeCb) {
    ensureCollapseModals();
    collapseSettingsCb = onChangeCb || null;
    const modal = document.getElementById("ehCollapseSettingsModal");
    const renderModal = () => {
      const p = getCollapsePrefs();
      document.getElementById("ehSegDisplayMode").innerHTML = DISPLAY_MODES.map(
        (d) => `<button type="button" class="eh-seg-btn ${p.displayMode === d.id ? "active" : ""}" aria-pressed="${p.displayMode === d.id ? "true" : "false"}" data-cdisp="${d.id}">${d.name}</button>`
      ).join("");
      document.getElementById("ehSegAnimStyle").innerHTML = COLLAPSE_ANIMS.map(
        (a) => `<button type="button" class="eh-seg-btn ${p.animStyle === a.id ? "active" : ""}" aria-pressed="${p.animStyle === a.id ? "true" : "false"}" data-canim="${a.id}">${a.name}</button>`
      ).join("");
      document.getElementById("ehSegAnimSpeed").innerHTML = COLLAPSE_SPEEDS.map(
        (s) => `<button type="button" class="eh-seg-btn ${p.animSpeed === s.id ? "active" : ""}" aria-pressed="${p.animSpeed === s.id ? "true" : "false"}" data-cspeed="${s.id}">${s.name}</button>`
      ).join("");
    };
    renderModal();
    showDialogEl(modal);

    modal.onclick = (e) => {
      if (e.target.id === "ehCloseCollapseSettings") {
        hideDialogEl(modal);
        return;
      }
      const d = e.target.closest("[data-cdisp]");
      if (d) { setCollapsePrefs({ displayMode: d.dataset.cdisp }); renderModal(); if (collapseSettingsCb) collapseSettingsCb(); return; }
      const a = e.target.closest("[data-canim]");
      if (a) { setCollapsePrefs({ animStyle: a.dataset.canim }); renderModal(); if (collapseSettingsCb) collapseSettingsCb(); return; }
      const s = e.target.closest("[data-cspeed]");
      if (s) { setCollapsePrefs({ animSpeed: s.dataset.cspeed }); renderModal(); if (collapseSettingsCb) collapseSettingsCb(); return; }
    };
  }

  function openSummaryEditorModal(key, label, defaultSummary, defaultKeywords, onSavedCb) {
    ensureCollapseModals();
    const modal = document.getElementById("ehSummaryEditModal");
    document.getElementById("ehSummaryEditHeading").textContent = label ? `编辑摘要 · ${label}` : "编辑收纳摘要";
    const ta = document.getElementById("ehSummaryTextarea");
    const ki = document.getElementById("ehKeywordsInput");
    const form = document.getElementById("ehSummaryEditForm");
    ta.value = getSummary(key, defaultSummary);
    ki.value = getKeywords(key, defaultKeywords).join("，");
    showDialogEl(modal);
    ta.focus();

    form.onsubmit = (e) => {
      e.preventDefault();
      setSummary(key, ta.value);
      setKeywords(key, ki.value);
      hideDialogEl(modal);
      if (onSavedCb) onSavedCb();
    };

    modal.onclick = (e) => {
      if (e.target.id === "ehCloseSummaryEdit") {
        hideDialogEl(modal);
        return;
      }
      if (e.target.id === "ehResetSummaryBtn") {
        setSummary(key, "");
        setKeywords(key, []);
        hideDialogEl(modal);
        if (onSavedCb) onSavedCb();
      }
    };
  }

  /* ==================== 5. GLOBAL READING MEMORY & EXACT RETURN ENGINE ==================== */
  const SS_RET_PREFIX = "eh_ret_ctx::";
  const SS_PAGE_PREFIX = "eh_page_live::";
  const SS_PENDING_RESTORE = "eh_pending_restore_token";
  const SS_DIRECT_PREFIX = "eh_nav_direct::";

  function loadReading() {
    const raw = window.ExamAccount ? ExamAccount.loadState("_eh_reading", null) : null;
    if (!raw || typeof raw !== "object") {
      return { lastSession: null, subjectLast: {}, pageStates: {}, returnContexts: {}, updatedAt: 0 };
    }
    return {
      lastSession: raw.lastSession || null,
      subjectLast: raw.subjectLast && typeof raw.subjectLast === "object" ? raw.subjectLast : {},
      pageStates: raw.pageStates && typeof raw.pageStates === "object" ? raw.pageStates : {},
      returnContexts: raw.returnContexts && typeof raw.returnContexts === "object" ? raw.returnContexts : {},
      updatedAt: Number(raw.updatedAt) || 0,
    };
  }

  function saveReading(data, delay) {
    if (!window.ExamAccount) return data;
    // Prune returnContexts to newest 24 entries to keep cloud sync payload compact
    const keys = Object.keys(data.returnContexts || {});
    if (keys.length > 24) {
      keys
        .sort((a, b) => Number((data.returnContexts[b] && data.returnContexts[b].ts) || 0) - Number((data.returnContexts[a] && data.returnContexts[a].ts) || 0))
        .slice(24)
        .forEach((k) => delete data.returnContexts[k]);
    }
    return ExamAccount.saveState("_eh_reading", data, { delay: delay !== undefined ? delay : 1000 });
  }

  function createReturnToken() {
    return "r_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
  }

  function buildUrlWithParams(baseUrl, extraParams) {
    const url = new URL(baseUrl, location.href);
    Object.entries(extraParams || {}).forEach(([k, v]) => {
      if (v === null || v === undefined || v === "") url.searchParams.delete(k);
      else url.searchParams.set(k, String(v));
    });
    return url.pathname.replace(/^\//, "") + (url.search ? url.search : "") + (url.hash ? url.hash : "");
  }

  /**
   * 离开阅读页/错题页进入关联练习前调用：
   * 1. 完整保存所属科目、来源页、模块、章节、考点唯一标识、滚动位置、锚点偏移、筛选状态与折叠快照；
   * 2. 通过 history.replaceState 把 rctx=<token> 写入当前页历史条目，确保手机浏览器返回键也能精准恢复现场；
   * 3. 携带 &ret=<token> 跳转到目标练习页。
   */
  function openPractice(targetUrl, ctx) {
    const token = createReturnToken();
    const anchorEl = ctx && ctx.anchorId ? document.querySelector(`[data-anchor-id="${CSS.escape(ctx.anchorId)}"]`) : null;
    const anchorOffset = anchorEl ? Math.round(anchorEl.getBoundingClientRect().top) : (ctx && typeof ctx.anchorOffset === "number" ? ctx.anchorOffset : 92);

    const sourceUrlClean = buildUrlWithParams(
      (ctx && ctx.sourceUrl) || location.href,
      { restore: null, rctx: null }
    );

    const record = {
      token,
      subjectId: (ctx && ctx.subjectId) || "llm",
      bookId: (ctx && ctx.bookId) || "",
      pageKey: (ctx && ctx.pageKey) || location.pathname.split("/").pop() || "guide.html",
      sourcePage: (ctx && ctx.sourcePage) || location.pathname.split("/").pop() || "guide.html",
      sourceTitle: (ctx && ctx.sourceTitle) || document.title,
      sourceLabel: (ctx && ctx.sourceLabel) || "返回原位置",
      sourceUrl: sourceUrlClean,
      moduleId: (ctx && ctx.moduleId) || "",
      chapterId: (ctx && ctx.chapterId) || "",
      anchorId: (ctx && ctx.anchorId) || "",
      scrollY: typeof (ctx && ctx.scrollY) === "number" ? ctx.scrollY : Math.round(window.scrollY || 0),
      anchorOffset,
      filters: (ctx && ctx.filters) || {},
      readPct: typeof (ctx && ctx.readPct) === "number" ? ctx.readPct : null,
      parentToken: (ctx && ctx.parentToken) || "",
      ts: Date.now(),
    };

    try {
      sessionStorage.setItem(SS_RET_PREFIX + token, JSON.stringify(record));
      sessionStorage.setItem(SS_DIRECT_PREFIX + token, "1");
      sessionStorage.setItem(SS_PAGE_PREFIX + record.pageKey, JSON.stringify(record));
    } catch (e) {}

    const reading = loadReading();
    reading.returnContexts[token] = record;
    reading.pageStates[record.pageKey] = record;
    saveReading(reading, 200);

    // 写入当前历史条目：手机浏览器返回键返回本页时立即可读取 rctx 恢复原位
    try {
      const urlWithRctx = buildUrlWithParams(sourceUrlClean, { rctx: token });
      history.replaceState({ ehRctx: token }, "", urlWithRctx);
    } catch (e) {}

    const dest = buildUrlWithParams(targetUrl, { ret: token });
    location.href = dest;
  }

  function getReturnContext(explicitToken) {
    const params = new URLSearchParams(location.search);
    const token = explicitToken || params.get("ret") || "";
    if (!token) return null;

    try {
      const ss = sessionStorage.getItem(SS_RET_PREFIX + token);
      if (ss) return JSON.parse(ss);
    } catch (e) {}

    const reading = loadReading();
    if (reading.returnContexts && reading.returnContexts[token]) {
      return reading.returnContexts[token];
    }
    return null;
  }

  function getRootOriginContext(ctx) {
    let cur = ctx;
    const seen = new Set();
    while (cur && cur.parentToken && !seen.has(cur.parentToken)) {
      seen.add(cur.parentToken);
      const parent = getReturnContext(cur.parentToken);
      if (!parent) break;
      cur = parent;
    }
    return cur;
  }

  function returnToOrigin(ctx, fallbackUrl) {
    if (!ctx) {
      location.href = fallbackUrl || "index.html";
      return;
    }
    try {
      sessionStorage.setItem(SS_PENDING_RESTORE, ctx.token);
      sessionStorage.setItem(SS_RET_PREFIX + ctx.token, JSON.stringify(ctx));
    } catch (e) {}

    const restoreUrl = buildUrlWithParams(ctx.sourceUrl, { restore: ctx.token });

    // 若本页是由源页面直接跳转而来，优先 history.back() 保持浏览器历史栈干净（防止手机返回键循环）
    let canHistoryBack = false;
    try {
      const isDirect = sessionStorage.getItem(SS_DIRECT_PREFIX + ctx.token) === "1";
      if (isDirect && window.history.length > 1 && document.referrer) {
        const refUrl = new URL(document.referrer);
        const srcUrl = new URL(ctx.sourceUrl, location.href);
        if (refUrl.origin === location.origin && refUrl.pathname === srcUrl.pathname) {
          canHistoryBack = true;
        }
      }
    } catch (e) {}

    if (canHistoryBack) {
      let navigated = false;
      const markNav = () => { navigated = true; };
      window.addEventListener("pagehide", markNav, { once: true });
      history.back();
      setTimeout(() => {
        if (!navigated) location.replace(restoreUrl);
      }, 360);
      return;
    }

    location.href = restoreUrl;
  }

  let liveSaveTimer = null;
  function saveLiveReading(pageKey, state) {
    const rec = Object.assign({}, state, {
      pageKey,
      scrollY: typeof state.scrollY === "number" ? Math.round(state.scrollY) : Math.round(window.scrollY || 0),
      ts: Date.now(),
    });
    try {
      sessionStorage.setItem(SS_PAGE_PREFIX + pageKey, JSON.stringify(rec));
    } catch (e) {}

    clearTimeout(liveSaveTimer);
    liveSaveTimer = setTimeout(() => {
      const reading = loadReading();
      reading.pageStates[pageKey] = rec;
      const sessionSummary = {
        subjectId: rec.subjectId || "llm",
        bookId: rec.bookId || "",
        title: rec.sessionTitle || rec.sourceTitle || document.title,
        subtitle: rec.sessionSubtitle || "",
        url: rec.resumeUrl || buildUrlWithParams(location.href, { restore: null, rctx: null, ret: null }),
        pageKey,
        moduleId: rec.moduleId || "",
        chapterId: rec.chapterId || "",
        anchorId: rec.anchorId || "",
        scrollY: rec.scrollY,
        ts: rec.ts,
      };
      reading.lastSession = sessionSummary;
      if (sessionSummary.subjectId) {
        reading.subjectLast[sessionSummary.subjectId] = sessionSummary;
      }
      saveReading(reading, 900);
    }, 350);
  }

  function getRestoreState(pageKey) {
    const params = new URLSearchParams(location.search);
    const pendingToken = (() => {
      try { return sessionStorage.getItem(SS_PENDING_RESTORE) || ""; } catch (e) { return ""; }
    })();
    const urlRestore = params.get("restore") || "";
    const urlRctx = params.get("rctx") || "";

    const tryLookupToken = (tok) => {
      if (!tok) return null;
      const c = getReturnContext(tok);
      if (c && (!pageKey || c.pageKey === pageKey)) return c;
      return null;
    };

    const explicitCtx = tryLookupToken(pendingToken) || tryLookupToken(urlRestore) || tryLookupToken(urlRctx);
    if (explicitCtx) {
      return {
        ctx: explicitCtx,
        isExplicitReturn: true,
        consume: () => {
          try {
            if (sessionStorage.getItem(SS_PENDING_RESTORE) === explicitCtx.token) {
              sessionStorage.removeItem(SS_PENDING_RESTORE);
            }
          } catch (e) {}
          if (urlRestore || urlRctx) {
            try {
              const clean = buildUrlWithParams(location.href, { restore: null, rctx: null });
              history.replaceState(null, "", clean);
            } catch (e) {}
          }
        },
      };
    }

    // Fallback: refresh in same tab or reopen saved reading position
    let liveCtx = null;
    try {
      const ss = sessionStorage.getItem(SS_PAGE_PREFIX + pageKey);
      if (ss) liveCtx = JSON.parse(ss);
    } catch (e) {}
    if (!liveCtx) {
      const reading = loadReading();
      if (reading.pageStates && reading.pageStates[pageKey]) {
        liveCtx = reading.pageStates[pageKey];
      }
    }
    return {
      ctx: liveCtx,
      isExplicitReturn: false,
      consume: () => {},
    };
  }

  function scrollToAnchorAndHighlight(anchorId, scrollY, anchorOffset, highlight) {
    const perform = () => {
      let targetEl = null;
      if (anchorId) {
        try {
          targetEl = document.querySelector(`[data-anchor-id="${CSS.escape(anchorId)}"]`);
        } catch (e) {}
      }
      if (targetEl) {
        const rect = targetEl.getBoundingClientRect();
        const desiredOffset = Math.max(76, Math.min(Number(anchorOffset) || 104, window.innerHeight * 0.45));
        const targetTop = Math.max(0, Math.round(window.scrollY + rect.top - desiredOffset));
        window.scrollTo({ top: targetTop, behavior: "auto" });
        if (highlight) {
          targetEl.classList.remove("eh-return-highlight");
          void targetEl.offsetWidth;
          targetEl.classList.add("eh-return-highlight");
          setTimeout(() => targetEl.classList.remove("eh-return-highlight"), 1900);
        }
        return true;
      }
      if (typeof scrollY === "number" && scrollY > 0) {
        window.scrollTo({ top: scrollY, behavior: "auto" });
        return true;
      }
      return false;
    };

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        perform();
        // Second settle pass in case SVG/fonts shift layout slightly
        setTimeout(perform, 120);
      });
    });
  }

  function getLastSession(subjectId) {
    const reading = loadReading();
    if (subjectId) return (reading.subjectLast && reading.subjectLast[subjectId]) || null;
    return reading.lastSession || null;
  }

  // Apply collapse animation attributes on load and whenever cloud data pulls
  applyCollapseAttrs();
  if (window.ExamAccount && ExamAccount.getFont) {
    ExamAccount.applyFont(ExamAccount.getFont(), false);
  }
  if (window.ExamAccount && ExamAccount.onChange) {
    ExamAccount.onChange(({ kind }) => {
      if (kind === "data") applyCollapseAttrs();
    });
  }

  window.StudyCore = {
    BOOK_COLORS,
    COLLAPSE_ANIMS,
    COLLAPSE_SPEEDS,
    DISPLAY_MODES,
    escHtml,
    normStem,
    canonicalQuestionId,
    installShelfSort,
    Library: {
      load: loadLibrary,
      save: saveLibrary,
      getAllSubjects,
      getSubjectById,
      createSubject,
      getAllExamsForSubject,
      resolveRawBank,
      resolveExamRequest,
      decideExamLoad,
      getGuideForSubject,
      getShortHandbookForSubject,
      getBooksForSubject,
      getCustomMaterials,
      getCustomMaterial,
      saveCustomMaterial,
      deleteCustomMaterial,
    },
    Study: {
      load: loadStudy,
      isReviewed: isUnitReviewed,
      isConceptReviewed,
      setReviewed: setUnitReviewed,
      toggleReviewed: toggleUnitReviewed,
      batchSetReviewed,
    },
    Progress: {
      computeBook: computeBookProgress,
      computeSubject: computeSubjectProgress,
    },
    Collapse: {
      load: loadCollapse,
      applyAttrs: applyCollapseAttrs,
      isCollapsed,
      setCollapsed,
      toggle: toggleCollapsed,
      batchSet: batchSetCollapsed,
      getSummary,
      setSummary,
      getKeywords,
      setKeywords,
      getPrefs: getCollapsePrefs,
      setPrefs: setCollapsePrefs,
      renderCueHtml: renderCollapsedCueHtml,
      openSettingsModal: openCollapseSettingsModal,
      openSummaryEditorModal,
    },
    Nav: {
      openPractice,
      getReturnContext,
      getRootOriginContext,
      returnToOrigin,
      saveLiveReading,
      getRestoreState,
      scrollToAnchorAndHighlight,
      getLastSession,
      buildUrlWithParams,
    },
  };
})();
