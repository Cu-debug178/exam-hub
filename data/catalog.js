window.EXAM_CATALOG = {
  siteTitle: "复习刷题中心",
  siteSubtitle: "多科目题库 · 模拟测验 · 错题集",
  subjects: [
    {
      id: "llm",
      name: "大模型技术",
      shortName: "大模型",
      description: "涵盖 M1–M7 七大知识模块、100 个核心考点，提供 721 题全题型专项题库与 41 题综合模拟卷。",
      accent: "#2563eb"
    },
    {
      id: "java-web",
      name: "Java Web",
      shortName: "Java Web",
      description: "整理自期中测试与线上测试 1–8，共 374 道高频单选、判断与填空题，支持按来源抽题与错题专练。",
      accent: "#16a34a"
    }
  ],
  exams: [
    {
      id: "llm-721-bank",
      kind: "bank",
      subjectId: "llm",
      title: "大模型 721 题 · 全题型专项题库",
      subtitle: "合并 431 题 + 290 题（单选 257 / 多选 124 / 填空 112 / 判断 178 / 论述 50）",
      questionCount: 721,
      totalScore: null,
      storageKey: "exam_hub_llm721_v1",
      url: "subjects/llm/bank.html",
      dataScript: "data/llm-721-bank.js",
      tags: ["全 5 种题型", "M1–M7 分类", "手机端优化"],
      updatedAt: "2026-11-28"
    },
    {
      id: "llm-mock-01",
      kind: "paper",
      subjectId: "llm",
      title: "大模型模拟卷 · 复习刷题版",
      subtitle: "整卷综合练习（单选 / 多选 / 填空 / 判断 / 简答 / 论述）",
      questionCount: 41,
      totalScore: 100,
      storageKey: "llm_mock_exam_review_v1",
      url: "subjects/llm/mock-01.html",
      dataScript: "data/llm-mock-01.js",
      tags: ["整卷模拟", "41 题 / 100 分", "含简答论述"],
      updatedAt: "2026-11-28"
    },
    {
      id: "java-web-bank",
      kind: "bank",
      subjectId: "java-web",
      title: "Java Web 专项题库 · 逐题刷题",
      subtitle: "源自 QuizDesk（期中测试 + 线上测试 1–8，单选 / 判断 / 填空）",
      questionCount: 374,
      totalScore: null,
      storageKey: "exam_hub_javaweb_v1",
      url: "subjects/java-web/practice.html",
      dataScript: "data/java-web-bank.js",
      tags: ["逐题专注", "374 题 · 9 份测试", "手机端优化"],
      updatedAt: "2026-11-28"
    }
  ],
  roadmap: [
    {
      title: "大模型简答题与更多套卷",
      desc: "继续补充简答题专项与冲刺模拟卷，支持模拟考随机组卷。"
    },
    {
      title: "更多课程科目",
      desc: "统一按科目分区管理，整卷模拟与逐题抽练两种模式自由组合。"
    },
    {
      title: "账户与云端错题本",
      desc: "后续将接入轻量账户与 Cloudflare D1，实现手机与电脑跨设备同步错题集。"
    }
  ]
};
