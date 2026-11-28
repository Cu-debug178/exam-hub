window.EXAM_CATALOG = {
  siteTitle: "复习刷题中心",
  siteSubtitle: "做题 · 背题 · 全键盘/手机刷题 · 云端错题本",
  subjects: [
    {
      id: "llm",
      name: "大模型技术",
      shortName: "大模型",
      description: "涵盖 M1–M7 七大知识模块、100 个核心考点，提供 721 题全题型题库与 41 题综合模拟卷。",
      accent: "#2563eb"
    }
  ],
  exams: [
    {
      id: "llm-mock-01",
      kind: "paper",
      subjectId: "llm",
      title: "大模型模拟卷 · 复习刷题版",
      subtitle: "综合模拟卷（单选 20 / 多选 4 / 填空 4 / 判断 6 / 简答 4 / 论述 3）",
      questionCount: 41,
      totalScore: 100,
      defaultDrawCount: 41,
      url: "exam.html?id=llm-mock-01",
      dataScript: "data/llm-mock-01.js",
      tags: ["权威首推", "41 题 / 100 分", "含简答论述", "三种模式通用"],
      updatedAt: "2026-11-28"
    },
    {
      id: "llm-721-bank",
      kind: "bank",
      subjectId: "llm",
      title: "大模型 721 题 · 全题型分类题库",
      subtitle: "合并 431 题 + 290 题（单选 257 / 多选 124 / 填空 112 / 判断 178 / 论述 50）",
      questionCount: 721,
      totalScore: null,
      defaultDrawCount: 20,
      url: "exam.html?id=llm-721-bank",
      dataScript: "data/llm-721-bank.js",
      tags: ["721 题全覆盖", "M1–M7 分类", "三种模式通用"],
      updatedAt: "2026-11-28"
    }
  ],
  roadmap: [
    {
      title: "更多大模型题型与冲刺卷",
      desc: "后续继续补充简答题专项、真题套卷与随机模拟组卷。"
    },
    {
      title: "多科目持续扩展",
      desc: "新科目只需放入一份题库数据即可自动拥有「做题 / 背题 / 刷题」三种模式与错题本。"
    }
  ]
};
