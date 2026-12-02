/**
 * 生成卷打开时不能退回权威模拟卷。
 *
 * 登录前 ExamAccount.currentUser 是 null，自定义卷实际写在 `eh_v2::u:<user>::`。
 * resolveExamRequest 只看当前命名空间；decideExamLoad 在 init 完成前对 mat_ 保持 pending，
 * 完成后仍对不上地址栏 id 时返回 missing，而不是目录第一套 llm-mock-01。
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");

function jsonResponse(body, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    json: async () => body,
  };
}

function boot() {
  const store = new Map();
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(String(key), String(value)); },
    removeItem: (key) => { store.delete(key); },
    key: (index) => Array.from(store.keys())[index] || null,
    get length() { return store.size; },
  };
  const documentElement = {
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return null; },
  };
  const document = {
    documentElement,
    title: "",
    referrer: "",
    getElementById() { return null; },
    querySelector() { return null; },
    createElement() { return { style: {}, setAttribute() {}, appendChild() {} }; },
    body: { appendChild() {} },
  };
  const context = {
    console,
    localStorage,
    document,
    history: { length: 1 },
    location: { href: "http://localhost/course.html", search: "", pathname: "/course.html" },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    URL,
    URLSearchParams,
    fetch: async (url) => {
      const href = String(url);
      if (href.includes("/api/auth/login")) {
        return jsonResponse({ user: { id: 7, username: "alice", displayName: "Alice", role: "user" } });
      }
      if (href.includes("/api/sync")) return jsonResponse({ progress: {}, updatedAt: Date.now() });
      return jsonResponse({ user: null }, 401);
    },
  };
  context.window = context;
  context.globalThis = context;
  context.window.EXAM_CATALOG = {
    subjects: [{ id: "llm", name: "大模型", defaultColor: "ochre" }],
    exams: [
      {
        id: "llm-mock-01",
        kind: "paper",
        subjectId: "llm",
        title: "大模型模拟卷 · 复习刷题版",
        questionCount: 1,
        totalScore: 100,
        defaultDrawCount: 1,
      },
      {
        id: "llm-all",
        kind: "mix",
        subjectId: "llm",
        title: "综合练习 · 全部题库",
        sources: ["llm-mock-01"],
        questionCount: 1,
        defaultDrawCount: 20,
      },
    ],
  };
  context.window.EXAM_BANKS = {
    "llm-mock-01": {
      sections: [{ id: "sec1", title: "一、单选题", type: "单选题", range: [1, 1], totalScore: 1 }],
      questions: [{ num: 1, type: "单选题", score: 1, stem: "官方题干 LoRA", options: [{ label: "A", text: "甲" }], answer: ["A"], explanation: "" }],
    },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "assets/account.js"), "utf8"), context, { filename: "account.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "assets/study-core.js"), "utf8"), context, { filename: "study-core.js" });
  return { context, localStorage, store };
}

function paper(id, title, stem) {
  return {
    id,
    subjectId: "llm",
    title,
    materialType: "paper",
    category: "模拟试卷",
    color: "ochre",
    summary: "测试卷",
    sourceFileName: "paper-gen",
    modules: [],
    unitCount: 0,
    questionCount: 1,
    totalScore: 100,
    bankData: {
      sections: [{ id: "sec1", title: "一、单选题", type: "单选题", range: [1, 1], totalScore: 1 }],
      questions: [{ num: 1, type: "单选题", score: 1, stem, options: [{ label: "A", text: "甲" }], answer: ["A"], explanation: "" }],
    },
  };
}

function stemsOf(resolved) {
  const raw = resolved && resolved.meta ? resolved.meta : null;
  return raw;
}

async function main() {
  const guest = boot();
  const Lib = guest.context.StudyCore.Library;
  const official = Lib.resolveExamRequest("llm-mock-01");
  assert.equal(official.status, "ready");
  assert.equal(official.meta.id, "llm-mock-01");
  assert.equal(official.meta.title, "大模型模拟卷 · 复习刷题版");
  const mix = Lib.resolveExamRequest("llm-all");
  assert.equal(mix.status, "ready");
  assert.equal(mix.meta.kind, "mix");
  assert.equal(Lib.decideExamLoad("llm-all", mix, false).action, "show");
  assert.equal(Lib.decideExamLoad("llm-mock-01", official, false).action, "show");

  const missing = Lib.resolveExamRequest("mat_absent");
  assert.equal(missing.status, "missing");
  assert.equal(missing.id, "mat_absent");
  assert.equal(missing.meta, null);
  assert.notEqual(missing.id, "llm-mock-01");

  const beforeAuth = Lib.decideExamLoad("mat_absent", missing, false);
  assert.equal(beforeAuth.action, "pending");
  assert.equal(beforeAuth.id, "mat_absent");

  const wrongMeta = Lib.decideExamLoad("mat_absent", official, true);
  assert.equal(wrongMeta.action, "missing");
  assert.equal(wrongMeta.id, "mat_absent");

  const guestPaper = Lib.saveCustomMaterial(paper("guest1", "游客卷", "游客题干"));
  assert.equal(guestPaper.examId, "mat_guest1");
  const seenAsGuest = Lib.resolveExamRequest("mat_guest1");
  assert.equal(seenAsGuest.status, "ready");
  assert.equal(seenAsGuest.meta.title, "游客卷");
  assert.equal(Lib.decideExamLoad("mat_guest1", seenAsGuest, false).action, "pending");
  assert.equal(Lib.decideExamLoad("mat_guest1", seenAsGuest, true).action, "show");

  const quota = boot();
  quota.localStorage.setItem = (key) => {
    if (String(key).includes("_eh_mat_")) throw new Error("QuotaExceededError");
  };
  const failed = quota.context.StudyCore.Library.saveCustomMaterial(paper("full", "写不下", "题干"));
  assert.equal(failed, null);
  const afterFail = quota.context.StudyCore.Library.resolveExamRequest("mat_full");
  assert.equal(afterFail.status, "missing");
  assert.equal(afterFail.meta, null);

  const user = boot();
  const userStore = user.store;
  const userPaperA = paper("a1", "模拟卷 · 第 01 套", "甲卷题干：注意力");
  const userPaperB = paper("b2", "模拟卷 · 第 02 套", "乙卷题干：对齐");
  userStore.set("eh_v2::u:alice::_eh_mat_a1", JSON.stringify(Object.assign({ updatedAt: 10 }, userPaperA)));
  userStore.set("eh_v2::u:alice::_eh_mat_b2", JSON.stringify(Object.assign({ updatedAt: 11 }, userPaperB)));
  userStore.set("eh_v2::u:alice::_eh_materials_idx", JSON.stringify({
    updatedAt: 12,
    items: [
      { id: "a1", subjectId: "llm", title: userPaperA.title, materialType: "paper", questionCount: 1, examId: "mat_a1", updatedAt: 10, sourceFileName: "paper-gen" },
      { id: "b2", subjectId: "llm", title: userPaperB.title, materialType: "paper", questionCount: 1, examId: "mat_b2", updatedAt: 11, sourceFileName: "paper-gen" },
    ],
  }));

  assert.equal(user.context.StudyCore.Library.resolveExamRequest("mat_a1").status, "missing");
  assert.equal(user.context.ExamAccount.getNamespace(), "guest");

  await user.context.ExamAccount.login("alice", "secret", false);
  assert.equal(user.context.ExamAccount.getNamespace(), "u:alice");

  const first = user.context.StudyCore.Library.resolveExamRequest("mat_a1");
  const second = user.context.StudyCore.Library.resolveExamRequest("mat_b2");
  assert.equal(first.status, "ready");
  assert.equal(second.status, "ready");
  assert.equal(first.meta.title, "模拟卷 · 第 01 套");
  assert.equal(second.meta.title, "模拟卷 · 第 02 套");
  assert.notEqual(first.meta.title, official.meta.title);
  assert.notEqual(first.meta.id, second.meta.id);
  const rawA = user.context.StudyCore.Library.resolveRawBank("mat_a1");
  const rawB = user.context.StudyCore.Library.resolveRawBank("mat_b2");
  const rawOfficial = user.context.StudyCore.Library.resolveRawBank("llm-mock-01");
  assert.equal(rawA.questions[0].stem, "甲卷题干：注意力");
  assert.equal(rawB.questions[0].stem, "乙卷题干：对齐");
  assert.notEqual(rawA.questions[0].stem, rawOfficial.questions[0].stem);
  assert.notEqual(rawA.questions[0].stem, rawB.questions[0].stem);
  assert.equal(user.context.StudyCore.Library.decideExamLoad("mat_a1", first, true).action, "show");
  assert.equal(user.context.StudyCore.Library.resolveExamRequest("mat_guest_only").status, "missing");

  assert.equal(stemsOf(first).title, first.meta.title);
  console.log("exam-resolve.test.js ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
