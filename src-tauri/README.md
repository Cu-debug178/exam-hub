# ExamHub 原生壳

Windows 可执行文件和 Android 动态库共用 `src/lib.rs`。以下命令均在仓库根目录执行。

## 前端构建

使用已安装项目依赖的 Node.js 环境。与 Web 构建一样，Vite 用原生配置加载器，避免在共享的只读 `node_modules` 中写入临时配置。

| 命令 | 用途 |
| --- | --- |
| `npm run app:dev` | 在 1420 端口启动 App 前端，端口占用时直接报错 |
| `npm run app:build` | 校验题库后生成 `dist-app/`，包含 `banks/` 和配图，省去指南视频及分片 |
| `npm run app:manifest` | 单独执行题库清单脚本。需要清单时在前端构建后执行，重新构建会清空输出目录 |
| `npm run app:tauri` | 仅提示安装 CLI，暂不启动原生构建 |

## 原生构建准备

安装 Rust 稳定版和 Cargo，另行准备项目本地的 `@tauri-apps/cli` 2.x。当前阶段没有添加 npm 依赖。下方 `npm exec --offline` 使用已安装的 CLI，首次原生构建还需准备好 Cargo 依赖、平台 SDK 和打包工具。已包含蓝底白「题」图标，生成方式见[图标说明](icons/README.md)。

Tauri 的开发和构建钩子会分别调用 `app:dev` 和 `app:build`。启动原生调试前先关闭独立运行的 1420 服务，避免端口冲突。原生打包钩子在前端构建完成后还会运行 app:manifest。

### Windows

使用 Rust MSVC 工具链，安装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载、Windows SDK 和 WebView2 Runtime。构建 MSI 需启用 Windows 的 VBSCRIPT 功能。

```powershell
npm exec --offline -- tauri dev
npm exec --offline -- tauri build
```

主窗口下限保留 360 × 560，允许分屏进入手机布局。桌面 Rust 入口独立于更新开关注册 tauri-plugin-window-state 2，由插件在退出和启动时保存、恢复窗口状态。desktop-window-state 能力限定桌面 main 窗口。当前环境没有 Rust 工具链，尚未编译或验证权限生成。Windows 真机需验证移动、缩放、最大化后退出重开，以及移除外接屏后的可见位置。

默认生成 NSIS 和 MSI 安装包，可在 `src-tauri/target/release/bundle/` 下查看。

### Android

准备 JDK 17、Android SDK、Platform Tools、Build Tools 和 NDK（Side by side）。配置 `JAVA_HOME`、`ANDROID_HOME` 和指向具体 NDK 版本目录的 `NDK_HOME`。最低运行版本为 API 24，编译 SDK 按生成工程的要求安装。

```sh
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
npm exec --offline -- tauri android init
```

首次执行 `tauri android init` 生成 `src-tauri/gen/android/` 后，检查并提交工程源码和 Gradle 包装器。已有工程时跳过初始化。排除本机路径、构建缓存、签名文件与口令。连接调试设备或启动模拟器后运行以下命令。

```sh
npm exec --offline -- tauri android dev
npm exec --offline -- tauri android build
```

### Android 音量键切题（真机未验）

桥接位于 `src-tauri/gen/android/app/src/main/java/ci/us/zhoushoutong/examhub/MainActivity.kt` 的 `dispatchKeyEvent`。当前 `gen/` 未纳入 Git，重新运行 `tauri android init` 前请另存这个文件，生成后需将音量键处理及 WebView 查找逻辑重新应用到 MainActivity，保留新版壳的初始化代码。

每次按下音量键仅首次 ACTION_DOWN 调用 `window.__examhubVolumeKey('up' | 'down')`，长按重复事件被吞掉。`Quiz.svelte` 在 App 内启用切题且非背题时注册。JS 返回布尔值 `true` 表示已消费，包括首末题边界。函数缺失或结果不是 `true` 时由 AudioManager 调节媒体音量并显示系统音量条，找不到 WebView 则交回系统。

真机待验项包括默认方向与换向、长按只翻一题、首末题不改音量也不换组或交卷、填空锁定、切换背题或离开刷题页后调音量，以及关闭开关后的系统音量条。

### Android 返回键（真机未验）

假设 Tauri Android 会将系统返回键或边缘手势转为 WebView 的历史后退并触发 popstate。壳内有弹层时共用一条同 URL 历史标记，每次后退只关最上层，手动关闭最后一层也会回收标记。PK 对局期间先关闭弹层，再提示使用现有的左上角「返回」离房。普通页面继续走 App.svelte 的 URL 路由，Web 不插入标记。

需在手机和平板分别验证软键盘、原生 dialog / popover 的关闭顺序，点叉后退页、连续返回、对局不中断，以及首页无历史时退出。若系统直接结束 Activity，前端无法拦截，需在原生侧确认转发，并避免与 WebView 重复处理。

### Android 的 useHttpsScheme 评估

建议首次正式发包前统一启用 HTTPS 本地源，先验证再固定。当前环境缺少 Tauri 2 CLI、本地配置 schema 和 Android WebView 实测，保留配置默认值。按当前架构，打包后默认源预计为 http://tauri.localhost，启用后为 https://tauri.localhost。开发服务器的来源不能代表安装包。

- localStorage 和 IndexedDB 按源隔离。只要应用数据目录和源保持稳定，两者可以跨启动保留。切换协议后新源读不到旧源的偏好、题库缓存、进度及未上传队列，回切也会分叉。已有安装需先同步或导出待迁移数据，验证升级覆盖与恢复后再切换。
- HTTPS 有利于稳定获得安全上下文。部分内核也信任 HTTP 的 localhost 子域，不能仅凭协议判断。真机核对 location.origin、isSecureContext、crypto.subtle、剪贴板和 Tauri IPC，尤其检查现有 CSP 的 connect-src 是否允许实际 IPC 地址。
- 两个本地源与 https://exam.zhoushoutong.us.ci 都跨源且跨站。WebView fetch 仍需服务端精确允许实际来源，处理预检及 Authorization、X-Subject-Activations 等请求头。WebSocket 另查 Origin。登录 cookie exam_sid 使用 SameSite=Lax，跨站子请求不能靠切换 HTTPS 或 credentials 复用，保持 Web 策略，App 鉴权按设备令牌方案对接。
- src/client/lib/platform.ts 的 apiBase() 在 Web 返回空串，在壳内默认指向生产 HTTPS，VITE_APP_HOST 可覆盖主机。apiUrl / wsUrl 仅在被调用时拼接 HTTPS / WSS。当前仍有相对路径请求，不会因开启此配置自动连到生产 API。此处未改请求、服务端或鉴权。

## 令牌安全存储

App 登录后把设备令牌写入系统安全存储。写入成功且服务端令牌仍有效时，完全退出并重启 App 会恢复登录。退出登录会清除运行时缓存，并请求删除系统条目。条目不存在时，重复删除也会成功。命令仅授权给本地主窗口，条目固定为服务 `ci.us.zhoushoutong.examhub` 下的 `device-token`。

| 平台 | 存储位置 |
| --- | --- |
| Windows | Windows 凭据管理器 |
| Android | Android Keystore 管理加密密钥，SharedPreferences 保存密文 |
| Linux | Secret Service，需有可用的 gnome-keyring、提供 Secret Service 的 KWallet 等守护进程。通过纯 Rust 的 zbus 和 `crypto-rust` 访问，无需为此后端链接 `libdbus`。 |
| macOS | 用户登录钥匙串（Keychain），尚未在 macOS 编译或真机验证 |

iOS 和其他平台会返回不支持安全存储的错误。Linux 没有可用的 Secret Service 时，登录仍可在本次运行中使用。控制台会提示安全存储不可用，重启需重新登录。令牌不会降级写入浏览器存储或普通文件。删除失败时控制台会提示系统凭据的删除未确认。

使用测试账号在各平台真机验证以下场景。

- 登录后完全关闭 App 进程并重开，确认仍为已登录状态。
- 退出登录后关闭进程并重开，确认进入游客态。
- 从另一会话改密或吊销设备令牌，再重开 App 并访问需要登录的功能，确认旧令牌失效。
- 在没有 Secret Service 的 Linux 会话中登录，确认本次运行仍可使用，控制台提示写入失败，完全重启后需要重新登录。

## 权限与更新

- 本地主窗口使用 `default` 能力，桌面额外启用 `desktop-window-state`。WebView 通过本站 HTTPS 和 WSS 联网，保留本机 IPC。缓存使用 `$APPDATA/banks`，随包题库直接由 WebView 读取。
- Tailwind 和 KaTeX 需要运行时内联样式，因此只对 `style-src` 关闭自动注入 nonce，避免浏览器忽略 `'unsafe-inline'`。脚本仍由 Tauri 注入授权，`'wasm-unsafe-eval'` 用于 Anki 导出的本地 SQLite WebAssembly。
- `plugins.updater.active` 是 Rust 入口读取的应用开关。默认不注册桌面更新及重启插件，也不授予前端这两项权限。Android 由安装渠道管理更新。
- 启用桌面更新前，用 `tauri signer generate` 在仓库外生成密钥，将公钥填入 `plugins.updater.pubkey`，并配置 HTTPS 更新地址 `endpoints`。启用 `bundle.createUpdaterArtifacts` 和 `plugins.updater.active`，按实际更新流程单独为 Windows 主窗口配置检查、下载安装及重启权限。私钥与口令只存放在本机安全存储或 CI 密钥管理中。
