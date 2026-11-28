window.EXAM_CATALOG = {
  siteTitle: "复习刷题中心",
  siteSubtitle: "多科目题库 · 模拟测验 · 错题集",
  subjects: [
    {
      id: "llm",
      name: "大模型技术",
      shortName: "大模型",
      description: "涵盖 Transformer、提示工程、LoRA 微调、分布式并行、多模态与推理部署等核心考点。",
      accent: "#2563eb"
    }
  ],
  exams: [
    {
      id: "llm-mock-01",
      subjectId: "llm",
      title: "大模型模拟卷 · 复习刷题版",
      subtitle: "综合模拟卷（单选 / 多选 / 填空 / 判断 / 简答 / 论述）",
      questionCount: 41,
      objectiveCount: 34,
      totalScore: 100,
      storageKey: "llm_mock_exam_review_v1",
      url: "subjects/llm/mock-01.html",
      dataScript: "data/llm-mock-01.js",
      tags: ["全题型", "自动判分", "无计时限制"],
      updatedAt: "2026-11-28"
    }
  ],
  roadmap: [
    {
      title: "大模型专项题库",
      desc: "简答题专项、填空判断高频考点、更多套模拟卷持续扩充中。"
    },
    {
      title: "多科目支持",
      desc: "按科目分区管理不同课程题库，一套平台统一复习。"
    },
    {
      title: "账户与云端错题本",
      desc: "后续将接入轻量账户系统，实现手机与电脑跨设备同步刷题记录与错题集。"
    }
  ]
};
