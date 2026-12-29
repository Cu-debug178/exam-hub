# ExamHub 原生壳

Windows 可执行文件和 Android 动态库共用 `src/lib.rs`。以下命令均在仓库根目录执行。仓库使用 `package-lock.json` 锁定的 Tauri CLI。「App 构建与题库更新」见[验收和发布说明](../docs/app-shell.md)。

## 前端构建

| 命令 | 用途 |
| --- | --- |
| `npm run app:dev` | 启动 1420 端口的 App 前端 |
| `npm run app:build` | 重建 `dist-app/`，包含公开随包题库、配图和自动生成的清单 |
| `npm run app:manifest -- --check` | 校验随包题库目录和清单 |
| `npm run app:tauri -- --help` | 查看项目本地 Tauri CLI 命令 |

Tauri 开发和构建钩子会分别调用 `app:dev` 和 `app:build`。执行 `app:tauri -- dev` 前关闭单独运行的 1420 服务。

## Windows

安装 Rust MSVC 工具链、Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载、Windows SDK 和 WebView2 Runtime。构建 MSI 还需要 Windows 的 VBScript 功能。

~~~powershell
npm run app:tauri -- dev
npm run app:tauri -- build --debug --no-bundle
~~~

调试 EXE 位于 Cargo 目标目录的 `debug/exam-hub.exe`。默认正式构建生成 NSIS 和 MSI，位于 `release/bundle/`。主窗口支持调整尺寸，桌面使用窗口状态插件保存和恢复尺寸与位置。覆盖安装需验证正常、最大化和移除外屏后的启动位置。

## Android

准备 JDK、Android SDK、Platform Tools、Build Tools 和 NDK。编译 SDK 以 `gen/android/app/build.gradle.kts` 为准，最低运行版本为 API 24。配置 `JAVA_HOME`、`ANDROID_HOME` 和 `NDK_HOME`，后者指向具体 NDK 版本目录。当前构建使用 JDK 21。

~~~powershell
rustup target add aarch64-linux-android x86_64-linux-android
npm run app:tauri -- android build --debug --apk --target aarch64
~~~

Android 已有定制工程 `gen/android/`。日常构建直接复用，勿重新运行 `tauri android init` 覆盖 `MainActivity.kt`、Gradle 或清单。输出位置由 CLI 打印。为 x86_64 测试设备构建时使用 `--target x86_64`，避免把该包交给 ARM64 真机。调试签名只用于测试。正式发布使用受控 keystore 和分发流程。

- 音量键和宿主安全区处理位于 `MainActivity.kt`。启用切题时短按翻题，长按不重复翻题。背题、离开刷题和关闭切题时应保留系统音量行为。首末题与填空锁定也需在真机验证。
- Android 系统返回由 Tauri 转发到 WebView 历史。弹层由客户端按层级退出。验证先收软键盘、再次返回再关闭弹层、PK 对局不误退出，以及首页退出行为。
- 横竖屏、分屏、厂商输入法、实体音量键、省电和图文离线，均须在目标设备复测。模拟器只能覆盖其 ABI 和 WebView 版本。

## 本地源、请求与存储

本地源沿用 Tauri 配置。修改 `useHttpsScheme`、应用 ID 或数据目录会影响原有 `localStorage` 和 IndexedDB 可见性。若计划迁移，先验证上版覆盖安装，以及账号进度、离线队列和缓存能否恢复。调试服务器的源与安装包的源应分别测试。

App 请求经 `src/client/lib/platform-adapter.ts` 发送。默认连接生产主机，`VITE_APP_HOST` 可在构建时覆盖主机名和端口。更换主机还需核对 Tauri CSP、服务端 CORS 和 WebSocket Origin。使用本地测试端点的包仅供联调。

| 平台 | 设备令牌的安全存储 |
| --- | --- |
| Windows | Windows 凭据管理器 |
| Android | Android Keystore 管理密钥，SharedPreferences 保存密文 |
| Linux | Secret Service，需有可用的登录会话和守护进程 |
| macOS | 登录钥匙串。此处为代码配置，未在 macOS 验证 |

条目账号为 `device-token`，服务名来自 App ID，调试构建追加 `.debug`。新登录把账号归属与设备令牌一起保存到系统凭据库，冷启动可在联网之前打开正确的学习仓。已有的未绑定令牌仍可读。回退到旧版时可能需要重新登录。令牌不写入浏览器存储或普通文件。退出时清除内存并请求删除系统条目，持久化退出标记阻止再次读取旧令牌。异常时可从控制台看到固定提示。测试应覆盖登录后杀进程重开、退出后重开、吊销设备令牌以及安全存储不可用。

## 原生权限与更新

- 主窗口使用 `default` 能力。Windows 桌面窗口状态权限独立配置。已下载的题库存于 `$APPDATA/banks`，通过受限的文件系统权限访问正文、临时文件和备份。
- `style-src` 单独禁用自动注入 nonce，保留 Tailwind 和 KaTeX 所需的运行时内联样式。脚本由 Tauri 注入授权。`'wasm-unsafe-eval'` 用于 Anki 导出的本地 SQLite WebAssembly。
- 桌面 updater 当前停用，也未授权更新、安装和重启命令。正式启用需要 updater 公钥、HTTPS 更新端点、签名产物以及与实际流程匹配的权限。先在测试渠道验证失败恢复。Android 更新由安装渠道管理。
- Windows 代码签名、桌面 updater 签名、Android 签名和题库清单签名各自配置。私钥和口令留在受控存储中。
