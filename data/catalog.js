/**
 * 科目与题库注册表。
 * 规则：权威模拟卷 llm-mock-01 必须始终排在首位；llm-all 为虚拟综合题库（kind: "mix"），
 * 运行时由 ExamAccount.buildMixBank 聚合同科目下的全部实体题库。
 */
window.EXAM_CATALOG = {
  siteTitle: "复习刷题中心",
  siteSubtitle: "做题 · 背题 · 刷题 · 云端错题本",
  subjects: [
    {
      id: "llm",
      name: "大模型技术与应用",
      shortName: "大模型",
      description: "涵盖 M1–M7 七大模块与 100 个核心考点。",
      accent: "#b86a1b"
    }
  ],
  exams: [
    {
      id: "llm-mock-01",
      kind: "paper",
      subjectId: "llm",
      title: "大模型模拟卷 · 复习刷题版",
      shortLabel: "模拟卷",
      subtitle: "综合模拟卷（单选 20 / 多选 4 / 填空 4 / 判断 6 / 简答 4 / 论述 3）",
      questionCount: 41,
      totalScore: 100,
      defaultDrawCount: 41,
      url: "exam.html?id=llm-mock-01",
      dataScript: "data/llm-mock-01.js",
      tags: ["权威首推", "41 题 / 100 分"],
      updatedAt: "2026-11-28"
    },
    {
      id: "llm-721-bank",
      kind: "bank",
      subjectId: "llm",
      title: "大模型 721 题 · 全题型分类题库",
      shortLabel: "721",
      subtitle: "单选 257 / 多选 124 / 填空 112 / 判断 178 / 论述 50",
      questionCount: 721,
      totalScore: null,
      defaultDrawCount: 20,
      url: "exam.html?id=llm-721-bank",
      dataScript: "data/llm-721-bank.js",
      tags: ["721 题", "M1–M7"],
      updatedAt: "2026-11-28"
    },
    {
      id: "llm-short-109",
      kind: "bank",
      subjectId: "llm",
      title: "大模型简答题 · 109 题",
      shortLabel: "简答",
      subtitle: "109 道核心概念与场景简答题",
      questionCount: 109,
      totalScore: null,
      defaultDrawCount: 20,
      url: "exam.html?id=llm-short-109",
      dataScript: "data/llm-short-109.js",
      tags: ["109 题", "M1–M7"],
      updatedAt: "2026-11-28"
    },
    {
      id: "llm-all",
      kind: "mix",
      subjectId: "llm",
      title: "综合练习 · 全部题库",
      shortLabel: "综合",
      subtitle: "跨模拟卷、721 题库与 109 简答题按模块/考点联合练习",
      sources: ["llm-mock-01", "llm-721-bank", "llm-short-109"],
      questionCount: 871,
      totalScore: null,
      defaultDrawCount: 20,
      url: "exam.html?id=llm-all",
      tags: ["871 题跨库", "按考点联练"],
      updatedAt: "2026-11-28"
    }
  ]
};
