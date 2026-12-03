/**
 * 科目、题库与书架资料注册表。
 * 规则：
 * 1. 权威模拟卷 `llm-mock-01` 必须始终排在 `exams` 与对应科目书架的首位。
 * 2. `llm-all` 为虚拟综合题库（kind: "mix"），运行时由 ExamAccount.buildMixBank 聚合同科目下的全部实体题库。
 * 3. `books` 定义科目内置书架书目（权威模拟卷排首位），用户自定义导入的新资料与新科目由 StudyCore.Library 动态合并。
 */
window.EXAM_CATALOG = {
  siteTitle: "个人学习图书馆",
  siteSubtitle: "书架 · 手册 · 刷题 · 云端记忆",
  subjects: [
    {
      id: "llm",
      name: "大模型技术与应用",
      shortName: "大模型",
      description: "涵盖 M1–M7 七大模块与 100 个核心考点。",
      accent: "#b86a1b",
      defaultColor: "ochre",
      summary: "M1–M7 七大模块，覆盖 100 核心考点、模拟卷、721 分类题库与 109 简答题。"
    },
    {
      id: "sqt",
      name: "软件质量测试",
      shortName: "软测",
      description: "涵盖 M1–M6 六大知识模块、23 个子知识点与 401 道全题型精编题库。",
      accent: "#325658",
      defaultColor: "teal",
      summary: "M1–M6 六大模块，含 401 题全题型题库、思维导图手册与 92 道简答及代码缺陷实战。"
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
      subtitle: "830 道去重题：模拟卷、721 分类库与 109 简答合并，重复题只保留一份",
      sources: ["llm-mock-01", "llm-721-bank", "llm-short-109"],
      questionCount: 830,
      totalScore: null,
      defaultDrawCount: 20,
      url: "exam.html?id=llm-all",
      tags: ["830 题", "按题型"],
      updatedAt: "2026-11-28"
    },
    {
      id: "sqt-401-bank",
      kind: "bank",
      subjectId: "sqt",
      title: "软件质量测试 401 题 · 全题型精编题库",
      shortLabel: "401 全库",
      subtitle: "单选 139 / 多选 74 / 判断 96 / 简答 92（含 26 道静态代码缺陷实战）",
      questionCount: 401,
      totalScore: null,
      defaultDrawCount: 20,
      url: "exam.html?id=sqt-401-bank",
      dataScript: "data/sqt-401-bank.js",
      tags: ["401 题", "M1–M6"],
      updatedAt: "2026-12-01"
    }
  ],
  books: [
    {
      id: "book-llm-mock-01",
      subjectId: "llm",
      title: "权威模拟卷",
      category: "模拟试卷",
      bookKind: "exam",
      examId: "llm-mock-01",
      featured: true,
      badge: "首选",
      color: "ochre",
      url: "exam.html?id=llm-mock-01&mode=do",
      summary: "41 题 / 100 分全真综合模拟卷，覆盖单选、多选、填空、判断、简答与论述。",
      keywords: ["41 题", "100 分", "首选模拟"],
      quickModes: [
        { label: "做题", url: "exam.html?id=llm-mock-01&mode=do" },
        { label: "背题", url: "exam.html?id=llm-mock-01&mode=study" },
        { label: "刷题", url: "exam.html?id=llm-mock-01&mode=drill" }
      ]
    },
    {
      id: "book-llm-concepts",
      subjectId: "llm",
      title: "核心考点",
      category: "知识手册",
      bookKind: "concepts",
      color: "sage",
      url: "guide.html?book=concepts",
      summary: "M1–M7 共 100 个核心考点，按模块与章节系统梳理定义、应用场景与直达练习。",
      keywords: ["100 考点", "M1–M7", "章节收纳"]
    },
    {
      id: "book-llm-721",
      subjectId: "llm",
      title: "全量分类题库",
      category: "专项题库",
      bookKind: "exam",
      examId: "llm-721-bank",
      color: "slate",
      url: "exam.html?id=llm-721-bank&mode=drill",
      summary: "721 道全题型分类题库（单选 257 / 多选 124 / 填空 112 / 判断 178 / 论述 50）。",
      keywords: ["721 题", "全题型", "M1–M7"],
      quickModes: [
        { label: "刷题", url: "exam.html?id=llm-721-bank&mode=drill" },
        { label: "做题", url: "exam.html?id=llm-721-bank&mode=do" },
        { label: "背题", url: "exam.html?id=llm-721-bank&mode=study" }
      ]
    },
    {
      id: "book-llm-short-109",
      subjectId: "llm",
      title: "简答题复习手册",
      category: "知识手册",
      bookKind: "short-handbook",
      examId: "llm-short-109",
      color: "terracotta",
      url: "short-handbook.html",
      summary: "109 道简答题按模块、章节、考点与 7 大题型系统归类，含速记总结、关键词背诵与自测。",
      keywords: ["109 简答", "7 大题型", "速记自测"],
      quickModes: [
        { label: "手册", url: "short-handbook.html" },
        { label: "刷题", url: "exam.html?id=llm-short-109&mode=drill" },
        { label: "背题", url: "exam.html?id=llm-short-109&mode=study" }
      ]
    },
    {
      id: "book-llm-guide-431",
      subjectId: "llm",
      title: "思维导图与考点手册",
      category: "导图手册",
      bookKind: "guide-431",
      color: "teal",
      url: "guide.html?book=431",
      summary: "431 题双层矢量思维导图、100 核心考点与 50 道论述题采分要点完整梳理。",
      keywords: ["矢量导图", "431 题", "50 论述"]
    },
    {
      id: "book-llm-guide-290",
      subjectId: "llm",
      title: "填空判断手册",
      category: "导图手册",
      bookKind: "guide-290",
      color: "olive",
      url: "guide.html?book=290",
      summary: "290 题填空与判断思维导图，集中呈现 112 填空速览与高频错判陷阱辨析。",
      keywords: ["112 填空", "178 判断", "错判陷阱"]
    },
    {
      id: "book-llm-mix",
      subjectId: "llm",
      title: "综合练习",
      category: "专项题库",
      bookKind: "mix",
      examId: "llm-all",
      color: "walnut",
      url: "exam.html?id=llm-all&mode=drill",
      summary: "830 道去重题。模拟卷里与分类库重复的题只计一次，简答按 7 类题型分组。",
      keywords: ["830 题", "去重", "简答分类"],
      quickModes: [
        { label: "刷题", url: "exam.html?id=llm-all&mode=drill" },
        { label: "做题", url: "exam.html?id=llm-all&mode=do" },
        { label: "背题", url: "exam.html?id=llm-all&mode=study" }
      ]
    },
    {
      id: "book-llm-mistakes",
      subjectId: "llm",
      title: "错题集与收藏标记",
      category: "错题复盘",
      bookKind: "mistakes",
      color: "plum",
      url: "mistakes.html?subject=llm",
      summary: "集中管理本科目错题与重点收藏标记，支持错题专项重练与攻克追踪。",
      keywords: ["错题攻克", "重点标记", "专项重练"]
    },
    {
      id: "book-sqt-401",
      subjectId: "sqt",
      title: "全题型精编题库",
      category: "专项题库",
      bookKind: "exam",
      examId: "sqt-401-bank",
      featured: true,
      badge: "401 题",
      color: "teal",
      url: "exam.html?id=sqt-401-bank&mode=drill",
      summary: "401 道已去重清洗精编题（单选 139 / 多选 74 / 判断 96 / 简答 92），覆盖 M1–M6 六大模块。",
      keywords: ["401 题", "M1–M6", "全题型"],
      quickModes: [
        { label: "刷题", url: "exam.html?id=sqt-401-bank&mode=drill" },
        { label: "做题", url: "exam.html?id=sqt-401-bank&mode=do" },
        { label: "背题", url: "exam.html?id=sqt-401-bank&mode=study" }
      ]
    },
    {
      id: "book-sqt-guide",
      subjectId: "sqt",
      title: "思维导图与考点手册",
      category: "导图手册",
      bookKind: "guide-subject",
      examId: "sqt-401-bank",
      color: "sage",
      url: "guide.html?subject=sqt&book=overview",
      summary: "全景与 M1–M6 分块矢量思维导图、23 个子知识点速览、高频错判陷阱与简答采分要点。",
      keywords: ["矢量导图", "23 专题", "错判陷阱"]
    },
    {
      id: "book-sqt-short",
      subjectId: "sqt",
      title: "简答与代码缺陷手册",
      category: "知识手册",
      bookKind: "short-handbook",
      examId: "sqt-401-bank",
      color: "terracotta",
      url: "short-handbook.html?subject=sqt",
      summary: "92 道简答题与 26 道 Java/Python/SQL 静态代码缺陷实战剖析，支持关键词背诵与自测。",
      keywords: ["92 简答", "26 代码缺陷", "速记自测"],
      quickModes: [
        { label: "手册", url: "short-handbook.html?subject=sqt" },
        { label: "刷题", url: "exam.html?id=sqt-401-bank&mode=drill&type=%E7%AE%80%E7%AD%94%E9%A2%98" },
        { label: "背题", url: "exam.html?id=sqt-401-bank&mode=study&type=%E7%AE%80%E7%AD%94%E9%A2%98" }
      ]
    },
    {
      id: "book-sqt-mistakes",
      subjectId: "sqt",
      title: "错题集与收藏标记",
      category: "错题复盘",
      bookKind: "mistakes",
      color: "plum",
      url: "mistakes.html?subject=sqt",
      summary: "集中管理软件质量测试错题与重点收藏标记，支持错题专项重练与攻克追踪。",
      keywords: ["错题攻克", "重点标记", "专项重练"]
    }
  ]
};
