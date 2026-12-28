# PK 像素风特效选型评估

日期：2026-12-26。深度搜索报告：`~/workspace/research_notes/pixel-fx-libraries-20261226-1450/report.md`。

## 结论：混合方案，不为特效迁移引擎

1. **手写 in-loop 像素 FX 层**（`src/client/lib/pk-pixel-fx.ts`，零依赖）：池化方块粒子、斩击、像素冲击波环、碎裂、残影、闪白、trauma 震屏。必须与 hitstop/相机/整数像素网格同步的打击特效全走这一层。
2. **懒加载 canvas-confetti 1.9.4**（vendored，ISC，~6–7kB gzip）：只做 KO/胜利庆祝，决斗开始预载、独立 chunk、不进首包；失败降级到 in-loop 像素 confetti。
3. **pixelfx 本轮未 vendored**：244 个代码绘制像素特效很丰富（MIT，画廊字体除外），但仓库 2026-10 才建、无 npm 发布、移动端成本未验证。留作后续挑选 3–8 个打击/爆炸特效 pin commit 引入。

## 各库淘汰/定位理由

| 库 | 体积量级 | 问题/定位 |
|---|---|---|
| tsParticles | slim ~42kB、full ~68kB gzip | overlay 自有 canvas/loop，无法与 hitstop 同步；配置重。淘汰 |
| PixiJS + filters | ≥61kB、实际约 166kB gzip | 等于重写渲染层，首包倒退。淘汰 |
| Phaser/Excalibur/Kaplay/LittleJS | 引擎级 | 为特效迁移引擎不划算。淘汰 |
| anime.js / GSAP | tween 引擎 | 没有粒子系统；GSAP 非开源（Webflow 自定义许可），开源硬约束排除 |
| howler | 音频库 | 与视觉特效无关；音效已有 WebAudio 自研 |
| canvas-confetti | ~6–7kB gzip，ISC | 方形粒子但物理平滑不贴像素网格、无震屏/闪白/冲击波；只适合 KO/胜利庆祝 |
| pixelfx | 按文件拷贝 | 最丰富像素目录，但太新、无 npm 发布；后续挑选 vendored |

## 性能约束

- 低内部分辨率整数放大、`image-rendering: pixelated`、关平滑
- 粒子上限受控（竞技场 60 粒子预算，引擎池化复用）
- 避免 shadowBlur；`prefers-reduced-motion`/墨水屏降级关闪白震屏、粒子减半
- PkArena 本身懒加载（竞速房不加载擂台），confetti 再懒加载一层
