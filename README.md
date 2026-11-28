# Exam Hub · 多科目复习刷题与错题本平台

面向个人与同学日常复习的轻量级在线刷题平台，采用纯静态前端 + Cloudflare Pages（GitHub 自动同步部署），**免备案、无外部海外依赖、手机与电脑端直连快速打开**。

## 目录结构

```text
exam-hub/
├── index.html                   # 平台首页：多科目导航、刷题进度总览、错题本入口
├── mistakes.html                # 跨科目错题集与重点标记本（按科目/类型筛选）
├── data/
│   ├── catalog.js               # 科目与试卷总目录配置（新增科目/题库在此注册）
│   ├── llm-mock-01.js           # 大模型模拟卷（41 题）题库数据
│   └── java-web-bank.js         # Java Web 专项题库（374 题，迁移精简自 QuizDesk）
├── subjects/
│   ├── llm/
│   │   └── mock-01.html         # 大模型模拟卷 · 整卷刷题页
│   └── java-web/
│       └── practice.html        # Java Web 专项刷题页（逐题专注 + 手机端底部操作栏优化）
├── functions/
│   └── README.md                # Cloudflare Pages Functions 预留目录（后续接账户与云端同步）
└── README.md
```

## 当前已上线模块

1. **大模型技术 · 模拟卷（复习刷题版）**：41 题 / 100 分（单选 / 多选 / 填空 / 判断 / 简答 / 论述），支持刷题/背题、自动判分、主观题自评。
2. **Java Web · 专项题库（源自 QuizDesk 精简重构）**：374 题（169 单选 + 120 判断 + 85 填空，涵盖期中测试与线上测试 1–8），移除原 Tauri 桌面端、多档案与快捷键弹窗等冗余功能，全面重构为手机端拇指友好界面，支持按测试来源/题型/关键词抽题、随机刷题与错题专练。
3. **跨科目错题集与重点标记**：统一汇总各科目错题与标记，支持隐藏解析自测、移出错题与直达原题。

## 自动部署

已绑定 Cloudflare Pages（GitHub 自动同步），修改代码后执行 `git push` 到 `main` 分支即可自动更新线上站点：
- 访问域名：https://exam.zhoushoutong.us.ci
