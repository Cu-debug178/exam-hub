# Exam Hub · 多科目复习刷题与错题本平台

面向个人与同学日常复习的轻量级在线刷题平台，采用纯静态前端 + Cloudflare Pages（GitHub 自动同步部署），**免备案、无外部海外依赖、国内直连快速打开**。

## 目录结构

```text
exam-hub/
├── index.html                 # 平台首页：多科目导航、刷题进度总览、错题本入口
├── mistakes.html              # 跨试卷错题集与重点标记本（当前基于浏览器本地持久化）
├── data/
│   ├── catalog.js             # 科目与试卷总目录配置（新增科目/套卷只需在此注册）
│   └── llm-mock-01.js         # 大模型模拟卷（41 题）题库数据
├── subjects/
│   └── llm/
│       └── mock-01.html       # 大模型模拟卷 · 复习刷题页（支持刷题/背题/护眼/深色/自评）
├── functions/
│   └── README.md              # Cloudflare Pages Functions 预留目录（后续接账户与云端错题同步）
└── README.md
```

## 当前已上线内容

- **大模型技术**：模拟卷 · 复习刷题版（共 41 题，满分 100 分，含单选 / 多选 / 填空 / 判断 / 简答 / 论述）
- **错题集与重点标记**：自动汇总各套试卷交卷后的错题与手动标记的重点题，支持按科目/类型筛选、查看解析、跳转原卷与移出错题本

## 后续规划（Roadmap）

- [ ] 扩充大模型题库：简答题专项、填空判断专项、更多套模拟卷
- [ ] 扩展更多课程科目（复用统一 `data/catalog.js` 注册机制）
- [ ] 接入用户账户系统 + Cloudflare D1 云端错题本与进度跨设备同步

## 自动部署流程

本仓库接入 **Cloudflare Pages Git 集成**：
- 任意代码或题库修改后执行 `git push` 到 `main` 分支，Cloudflare Pages 会在数十秒内自动构建并更新线上站点。
- 构建配置：Build command 留空，Build output directory 为 `/`（项目根目录）。
