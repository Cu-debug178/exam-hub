# Functions 目录（预留）

此目录供 **Cloudflare Pages Functions** 使用。

后续需要实现以下后端功能时，可直接在此目录添加路由文件（无需更换托管平台）：

- `functions/api/auth/*`：用户注册、登录、会话校验（可搭配 Cloudflare D1）
- `functions/api/progress.js`：跨设备同步刷题进度、标记与错题集
- `functions/api/mistakes.js`：错题本云端读写接口

当前阶段为纯静态站点，此目录暂不包含可执行函数，不影响静态部署与无限流量额度。
