(function () {
  const THEME_KEY = "exam_hub_theme_v1";
  const THEMES = ["light", "eyecare", "dark"];
  const THEME_LABELS = { light: "护眼", eyecare: "深色", dark: "浅色" };
  const NS_PREFIX = "eh_v2::";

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

  function emitChange() {
    listeners.forEach((fn) => {
      try {
        fn({ user: currentUser, syncStatus });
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

  function normalizeProgress(raw) {
    const base = emptyProgress();
    if (!raw || typeof raw !== "object") return base;
    return {
      answers: raw.answers && typeof raw.answers === "object" ? raw.answers : {},
      flags: raw.flags && typeof raw.flags === "object" ? raw.flags : {},
      mistakes: raw.mistakes && typeof raw.mistakes === "object" ? raw.mistakes : {},
      mastered: raw.mastered && typeof raw.mastered === "object" ? raw.mastered : {},
      selfScores: raw.selfScores && typeof raw.selfScores === "object" ? raw.selfScores : {},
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

  function saveProgress(examId, data) {
    const norm = normalizeProgress(data);
    norm.updatedAt = Date.now();
    saveProgressLocal(examId, norm);

    if (currentUser) {
      syncStatus = "syncing";
      emitChange();
      clearTimeout(syncTimers[examId]);
      syncTimers[examId] = setTimeout(() => {
        pushProgressToCloud(examId, norm);
      }, 550);
    }
    return norm;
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
    emitChange();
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
    emitChange();
    try {
      const res = await fetch("/api/sync", { credentials: "same-origin" });
      if (!res.ok) {
        syncStatus = "error";
        emitChange();
        return;
      }
      const data = await res.json();
      const cloudMap = data.progress || {};
      const examIds = (window.EXAM_CATALOG && window.EXAM_CATALOG.exams ? window.EXAM_CATALOG.exams : []).map(
        (e) => e.id
      );
      const allIds = [...new Set([...examIds, ...Object.keys(cloudMap)])];
      const toUpload = {};

      for (const examId of allIds) {
        const cloudEntry = cloudMap[examId];
        let localUser = loadProgress(examId);
        if (mergeGuest) {
          const guestData = loadProgress(examId, "guest");
          if (hasAnyProgress(guestData)) {
            localUser = mergeProgress(guestData, localUser);
          }
        }
        if (cloudEntry && cloudEntry.payload) {
          const cloudPayload = normalizeProgress(cloudEntry.payload);
          cloudPayload.updatedAt = Math.max(cloudPayload.updatedAt, Number(cloudEntry.updatedAt) || 0);
          if (mergeGuest || localUser.updatedAt > cloudPayload.updatedAt) {
            const merged = mergeProgress(localUser, cloudPayload);
            saveProgressLocal(examId, merged);
            toUpload[examId] = merged;
          } else {
            saveProgressLocal(examId, cloudPayload);
          }
        } else if (hasAnyProgress(localUser)) {
          saveProgressLocal(examId, localUser);
          toUpload[examId] = localUser;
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
      syncStatus = "synced";
    } catch (e) {
      syncStatus = "error";
    }
    emitChange();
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
    emitChange();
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
    emitChange();
  }

  /* Normalized Question Bank Adapter */
  function normalizeBank(examMeta, rawBank) {
    if (!rawBank) return null;
    if (examMeta.kind === "paper") {
      const typeMap = {
        "单选题": "single_choice",
        "多选题": "multiple_choice",
        "填空题": "fill_blank",
        "判断题": "true_false",
        "简答题": "essay",
        "论述题": "essay",
      };
      const questions = (rawBank.questions || []).map((q) => {
        const qt = typeMap[q.type] || "essay";
        const ans = Array.isArray(q.answer)
          ? (qt === "true_false" ? (q.answer[0] === "A" ? "对" : "错") : q.answer.join(""))
          : String(q.answer || "");
        return {
          id: String(q.num),
          num: q.num,
          ref: "第 " + q.num + " 题",
          qt,
          tl: q.type,
          score: Number(q.score) || 0,
          group: "",
          concepts: [],
          stem: q.stem,
          opts: (q.options || []).map((o) => ({ k: o.label, t: o.text })),
          ans,
          accept: q.accept || null,
          exp: q.explanation || "",
          points: q.points || [],
        };
      });
      return {
        id: examMeta.id,
        title: examMeta.title,
        kind: "paper",
        totalScore: examMeta.totalScore || 100,
        sections: rawBank.sections || [],
        modules: [],
        questions,
      };
    }

    const modMap = Object.fromEntries((rawBank.modules || []).map((m) => [m.id, m.short]));
    const questions = (rawBank.questions || []).map((q) => ({
      id: String(q.id),
      num: q.n,
      ref: q.ref || "#" + q.n,
      qt: q.qt,
      tl: q.tl,
      score: 0,
      group: q.m || "",
      groupLabel: modMap[q.m] || q.m || "",
      concepts: q.cs || [],
      stem: q.stem,
      opts: q.opts || [],
      ans: String(q.ans || ""),
      accept: null,
      exp: q.exp || "",
      points: [],
    }));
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
    if (q.qt === "single_choice" || q.qt === "multiple_choice") {
      const exp = [...new Set(q.ans.toUpperCase().replace(/[^A-Z]/g, "").split(""))].sort().join("");
      const act = [...new Set(rawStr.toUpperCase().replace(/[^A-Z]/g, "").split(""))].sort().join("");
      return exp.length > 0 && exp === act;
    }
    const actual = normText(rawStr);
    if (!actual) return false;
    const expected = normText(q.ans);
    if (actual === expected) return true;
    if (Array.isArray(q.accept) && q.accept.map(normText).includes(actual)) return true;
    const syns = FILL_SYNONYMS[expected] || [];
    if (syns.map(normText).includes(actual)) return true;
    return q.ans.split(/[\/／、；;]/).map(normText).filter(Boolean).includes(actual);
  }

  function isAnswered(progress, qid) {
    const a = progress.answers && progress.answers[qid];
    if (Array.isArray(a)) return a.length > 0;
    if (typeof a === "string") return a.trim().length > 0;
    return false;
  }

  function formatRefAnswer(q) {
    if (q.qt === "true_false") return q.ans === "对" ? "A. 对" : "B. 错";
    if (q.qt === "multiple_choice") return q.ans.split("").join("、");
    return q.ans;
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

  /* Theme Helper */
  function getTheme() {
    try {
      return localStorage.getItem(THEME_KEY) || "light";
    } catch (e) {
      return "light";
    }
  }

  function applyTheme(t, btnEl) {
    document.documentElement.setAttribute("data-theme", t === "light" ? "" : t);
    if (btnEl) btnEl.textContent = THEME_LABELS[t] || "护眼";
    try {
      localStorage.setItem(THEME_KEY, t);
    } catch (e) {}
  }

  function cycleTheme(btnEl) {
    const cur = getTheme();
    const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
    applyTheme(next, btnEl);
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
      .eh-auth-card{width:100%;max-width:400px;background:var(--surface,#fff);color:var(--text,#1e293b);border:1px solid var(--border,#e3e8f0);border-radius:16px;padding:22px;box-shadow:0 16px 40px rgba(0,0,0,.22);font-family:inherit}
      .eh-auth-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
      .eh-auth-head h3{margin:0;font-size:17px;font-weight:800}
      .eh-auth-close{border:1px solid var(--border,#e3e8f0);background:var(--surface-2,#f8fafd);color:var(--text-2,#475569);border-radius:8px;padding:4px 10px;font-size:13px;font-weight:600;cursor:pointer}
      .eh-auth-tabs{display:grid;grid-template-columns:1fr 1fr;background:var(--surface-2,#f8fafd);border:1px solid var(--border,#e3e8f0);border-radius:10px;padding:3px;gap:3px;margin-bottom:16px}
      .eh-auth-tab{border:none;background:transparent;color:var(--text-2,#475569);padding:7px;border-radius:7px;font-size:13.5px;font-weight:700;cursor:pointer}
      .eh-auth-tab.active{background:var(--primary,#2563eb);color:#fff}
      .eh-auth-field{margin-bottom:12px}
      .eh-auth-field label{display:block;font-size:12.5px;font-weight:700;color:var(--text-2,#475569);margin-bottom:5px}
      .eh-auth-field input{width:100%;min-height:42px;padding:8px 12px;border:1.5px solid var(--border,#e3e8f0);border-radius:10px;background:var(--surface-2,#f8fafd);color:var(--text,#1e293b);font-size:15px;outline:none;box-sizing:border-box}
      .eh-auth-field input:focus{border-color:var(--primary,#2563eb);background:var(--surface,#fff)}
      .eh-auth-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-2,#475569);margin:10px 0 14px;cursor:pointer}
      .eh-auth-err{display:none;margin-bottom:12px;padding:9px 12px;border-radius:9px;background:var(--red-soft,#fef2f2);border:1px solid var(--red-border,#fecaca);color:var(--red,#dc2626);font-size:13px;font-weight:600}
      .eh-auth-err.show{display:block}
      .eh-auth-submit{width:100%;min-height:44px;border:none;border-radius:10px;background:var(--primary,#2563eb);color:#fff;font-size:15px;font-weight:700;cursor:pointer}
      .eh-auth-submit:disabled{opacity:.5;cursor:not-allowed}
      .eh-auth-note{margin-top:12px;font-size:12px;color:var(--text-3,#64748b);line-height:1.55}
      .eh-profile-box{background:var(--surface-2,#f8fafd);border:1px solid var(--border,#e3e8f0);border-radius:12px;padding:14px;margin-bottom:14px;font-size:14px}
      .eh-profile-box strong{display:inline-flex;align-items:center;gap:6px;font-size:16px;margin-bottom:4px}
      .eh-role-badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:700;background:var(--amber-soft,#fffbeb);color:var(--amber,#d97706);border:1px solid var(--amber-border,#fde68a)}
      .eh-admin-box{background:var(--surface-2,#f8fafd);border:1px solid var(--primary-border,#bfdbfe);border-radius:12px;padding:12px 14px;margin-bottom:14px;font-size:12.5px}
      .eh-admin-title{font-weight:800;color:var(--primary,#2563eb);margin-bottom:6px;display:flex;justify-content:space-between;align-items:center}
      .eh-admin-users{max-height:132px;overflow-y:auto;margin-top:8px;border-top:1px solid var(--border,#e3e8f0);padding-top:6px;display:grid;gap:4px}
      .eh-admin-row{display:flex;justify-content:space-between;gap:8px;color:var(--text-2,#475569)}
      .eh-auth-logout{width:100%;min-height:42px;border:1px solid var(--red-border,#fecaca);border-radius:10px;background:var(--red-soft,#fef2f2);color:var(--red,#dc2626);font-size:14px;font-weight:700;cursor:pointer}
    `;
    document.head.appendChild(style);

    const wrap = document.createElement("div");
    wrap.className = "eh-auth-backdrop";
    wrap.id = "ehAuthBackdrop";
    wrap.innerHTML = `<div class="eh-auth-card" role="dialog" aria-modal="true" aria-label="账户与云同步">
      <div class="eh-auth-head">
        <h3 id="ehAuthHeading">账户登录 · 错题云同步</h3>
        <button class="eh-auth-close" id="ehAuthClose" type="button">关闭</button>
      </div>
      <div id="ehAuthBody"></div>
    </div>`;
    document.body.appendChild(wrap);

    wrap.addEventListener("click", (e) => {
      if (e.target === wrap || e.target.id === "ehAuthClose") closeAuthModal();
    });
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
      heading.textContent = admin ? "管理员账户" : "已登录账户";
      const statusText =
        syncStatus === "syncing"
          ? "正在与云端同步..."
          : syncStatus === "error"
          ? "云同步稍后重试（已保存在本机）"
          : "已开启云端同步（手机/电脑互通，与其他人完全隔离）";
      body.innerHTML = `
        <div class="eh-profile-box">
          <strong>${escHtml(currentUser.displayName)}${admin ? `<span class="eh-role-badge">管理员</span>` : ""}</strong>
          <div style="color:var(--text-3,#64748b);font-size:13px">用户名：${escHtml(currentUser.username)}</div>
          <div style="color:var(--green,#16a34a);font-size:12.5px;margin-top:6px;font-weight:600">● ${statusText}</div>
        </div>
        ${admin ? `<div class="eh-admin-box" id="ehAdminBox"><div class="eh-admin-title"><span>管理员概览</span><span style="font-size:11px;color:var(--text-3)">/api/admin/overview</span></div><div id="ehAdminContent" style="color:var(--text-3)">正在读取站点统计...</div></div>` : ""}
        <button class="eh-auth-logout" id="ehBtnLogout" type="button">退出登录（切回游客隔离空间）</button>
        <p class="eh-auth-note">退出后本机将切回独立游客空间，公用电脑上不同同学切换账号绝不会串错题。</p>
      `;
      if (admin) {
        fetch("/api/admin/overview", { credentials: "same-origin" })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            const box = document.getElementById("ehAdminContent");
            if (!box || !data || !data.stats) return;
            const rows = (data.users || [])
              .map(
                (u) =>
                  `<div class="eh-admin-row"><span>${escHtml(u.username)}${u.role === "admin" ? " [管理]" : ""}</span><span>已同步 ${u.syncedExams} 套题库</span></div>`
              )
              .join("");
            box.innerHTML = `
              <div>注册用户 <b>${data.stats.totalUsers}</b> 人 · 在线会话 <b>${data.stats.activeSessions}</b> · 云端记录 <b>${data.stats.totalProgressRows}</b> 条</div>
              <div class="eh-admin-users">${rows || "<div>暂无用户</div>"}</div>
            `;
          })
          .catch(() => {
            const box = document.getElementById("ehAdminContent");
            if (box) box.textContent = "管理统计暂不可用";
          });
      }
      document.getElementById("ehBtnLogout").addEventListener("click", async () => {
        await logout();
        closeAuthModal();
      });
      return;
    }

    heading.textContent = modalTab === "register" ? "注册专属刷题账号" : "登录刷题账号";
    body.innerHTML = `
      <div class="eh-auth-tabs">
        <button class="eh-auth-tab ${modalTab === "login" ? "active" : ""}" data-atab="login" type="button">登录</button>
        <button class="eh-auth-tab ${modalTab === "register" ? "active" : ""}" data-atab="register" type="button">注册新账号</button>
      </div>
      <div class="eh-auth-err" id="ehAuthErr"></div>
      <form id="ehAuthForm">
        <div class="eh-auth-field">
          <label for="ehUsername">用户名（支持中文/英文/数字）</label>
          <input id="ehUsername" type="text" autocomplete="username" placeholder="例如：周守铜 或 zst2026" required />
        </div>
        <div class="eh-auth-field">
          <label for="ehPassword">密码（至少 4 位）</label>
          <input id="ehPassword" type="password" autocomplete="${modalTab === "register" ? "new-password" : "current-password"}" placeholder="设置或输入密码" required />
        </div>
        <label class="eh-auth-check">
          <input id="ehMergeGuest" type="checkbox" ${modalTab === "register" ? "checked" : ""} />
          <span>将本机当前游客的刷题进度与错题合并到此账号</span>
        </label>
        <button class="eh-auth-submit" id="ehSubmitBtn" type="submit">${modalTab === "register" ? "注册并同步云端" : "登录并同步云端"}</button>
      </form>
      <p class="eh-auth-note">每个账号的错题集和刷题进度独立保存在 Cloudflare D1 云端数据库中，跨手机/电脑自动同步，互不干扰。</p>
    `;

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
        errEl.textContent = err.message || "操作失败，请重试";
        errEl.classList.add("show");
        btn.disabled = false;
        btn.textContent = modalTab === "register" ? "注册并同步云端" : "登录并同步云端";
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
      btnEl.title = currentUser.role === "admin"
        ? "已登录管理员账号，点击查看管理概览或退出"
        : "已登录云同步账号，点击查看或退出";
    } else {
      btnEl.textContent = "登录 / 注册";
      btnEl.title = "登录账号以开启跨设备云端错题同步";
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
    emptyProgress,
    normalizeBank,
    isObjective,
    checkAnswer,
    isAnswered,
    formatRefAnswer,
    formatUserAnswer,
    normJudge,
    getTheme,
    applyTheme,
    cycleTheme,
    openAuthModal,
    closeAuthModal,
    updateAccountButton,
  };
})();
