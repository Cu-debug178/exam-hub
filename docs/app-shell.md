# Exam Hub App 构建与题库更新

详细方案见仓库外的 `architecture.md`。以下命令均在仓库根目录执行。

## 目录与构建

| 路径 | 用途 |
| --- | --- |
| `src/client/` | Web 与 App 共用的 Svelte 客户端 |
| `public/banks/` | `catalog.json` 和全部随包题库 |
| `vite.app.config.ts` | App 专用 Vite 配置 |
| `scripts/app-bank-manifest.mjs` | 用 Node.js 内置模块生成和校验分发清单 |
| `dist-app/` | App 前端产物，含 `banks/` 和生成后的 `banks-manifest.json` |
| `src-tauri/` | Tauri 原生壳，Android 初始化后工程位于 `src-tauri/gen/android/` |

安装项目依赖后，按顺序构建并核对清单。每次 `app:build` 都会清空 `dist-app/`，需在它完成后生成清单。

```sh
npm run app:build
npm run app:manifest
npm run app:manifest -- --check
```

清单默认输出到 `dist-app/banks-manifest.json`。`--check` 只读比对清单与 `public/banks/`。文件缺失、解析失败、题库 `id` 与文件名不符或清单内容不一致时，脚本以退出码 1 结束。自定义路径时，生成和校验都传 `--out <path>`。

Web 继续用 `npm run build` 输出到 `dist/client/`，App 构建、清单生成和原生打包都不写入或清理该目录。

## 题库发布与客户端更新约定

**在线目录以远程 `/api/catalog` 为准**，科目可见性、激活要求和公告开关由服务端下发。随包 `banks/catalog.json` 仅作离线兜底。`catalogVersion` 只标识随包目录快照，不触发目录下载或切换。

题库变更后重跑上述命令，先发布对应的静态 JSON，再将清单发布到站点根路径 `/banks-manifest.json`。`schema: 1` 的 `banks` 以去掉 `.json` 的文件名为键。`catalogVersion` 和各题库的 `version` 分别取对应文件 SHA-256 的前 12 位，均为十六进制字符串。

1. 启动或手动检查更新时拉取清单，逐库比对完整 `sha256`，目录未变化时也要检查。默认保留本地独有的题库。
2. 仅将新增或摘要变化的题库下载到 `$APPDATA/banks/<id>.json.tmp`。核对 UTF-8 字节数和完整 SHA-256，解析 JSON 并确认 `questions` 是长度等于 `questionCount` 的数组。
3. 每个文件校验通过后，用同目录重命名原子替换 `<id>.json`，记录摘要和下载时间。下载、校验或替换失败时清理临时文件并保留旧版。

读取时先选与远端摘要匹配的本地副本，两份都匹配时优先下载版。离线或两份都不匹配时，默认读已校验的下载版。若随包清单的 `generatedAt` 晚于该库的下载记录时间，调用方传入 `bundledIsNewerThanDownloaded: true`，优先读随包版。只有一份本地副本时直接读取，没有可用副本时才从远端获取。

清单覆盖未列入目录的随包文件。隐藏库仍需服务端校验激活资格，本地有文件不授予访问权限。PK 和同步继续走服务端。

## 原生构建与签名

原生打包需另备 Rust、Cargo 和 Tauri 2 CLI。`src-tauri/tauri.conf.json` 的 `build.beforeBuildCommand` 已串联前端构建和清单生成，打包时自动执行以下命令。

```sh
npm run app:build && npm run app:manifest
```

客户端通过宿主桥接对象识别 App。构建时可用 `VITE_APP_HOST` 覆盖 API 和 WebSocket 的主机名（可含端口，不含协议或路径）。此设置只影响地址拼接，切换主机时还需核对 Tauri 的 CSP 和服务端跨域配置。

- **Windows** 安装 Visual Studio Build Tools 的 C++ 桌面开发组件、Windows SDK 和 WebView2 Runtime，使用 Rust MSVC 工具链。发布安装包时配置 Windows 代码签名，启用 updater 时单独配置更新签名。
- **Android** 安装 Android Studio、JDK、Android SDK 和 NDK，配置 `JAVA_HOME`、`ANDROID_HOME`、`NDK_HOME` 以及目标架构的 Rust 工具链。首次构建前初始化 Android 工程，发布时用正式 keystore 签署 APK 或 AAB。

**updater 私钥、Android keystore、Windows 代码签名私钥和所有签名口令均不得入库。** 使用本机安全存储或 CI 密钥管理，勿放入前端环境变量或分发目录。
